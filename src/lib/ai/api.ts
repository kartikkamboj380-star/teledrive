import { TeleFile, UploadItem } from "@/lib/types";
import {
  AiToken,
  AiScope,
  hasScope,
  isValid,
  verifyToken,
} from "./tokens";
import { type UploadSource } from "@/lib/telegram/uploader";
import { normalizeFolderPath } from "@/lib/files/pathUtils";

export class AiError extends Error {
  constructor(public code: string, public status: number, message: string) {
    super(message);
    this.name = "AiError";
  }
}

function requireScope(token: AiToken, scope: AiScope): void {
  if (!isValid(token)) {
    throw new AiError("token_invalid", 401, "Access token is revoked or expired.");
  }
  if (!hasScope(token, scope)) {
    throw new AiError(
      "insufficient_scope",
      403,
      `Token is missing the "${scope}" scope.`
    );
  }
}

/**
 * File descriptor safe to expose over API/MCP. Never includes Telegram message
 * ids, captions, channel ids, or other implementation internals.
 */
export interface AiFileDescriptor {
  id: string;
  name: string;
  size: number;
  mime: string;
  folderPath: string;
  hash?: string;
  segmentCount?: number;
  uploadedAt: number;
  starred?: boolean;
  trashed?: boolean;
}

function toDescriptor(file: TeleFile): AiFileDescriptor {
  return {
    id: file.id,
    name: file.name,
    size: file.size,
    mime: file.mime,
    folderPath: file.folderPath,
    ...(file.hash ? { hash: file.hash } : {}),
    ...(file.segments ? { segmentCount: file.segments.length } : {}),
    uploadedAt: file.uploadedAt,
    ...(file.starred !== undefined ? { starred: file.starred } : {}),
    ...(file.trashed !== undefined ? { trashed: file.trashed } : {}),
  };
}

export interface AiTransfer {
  id: string;
  name: string;
  status: "pending" | "uploading" | "done" | "error";
  progress: number;
  uploadedBytes: number;
  size: number;
  error?: string;
}

/**
 * Injected platform boundary. The Connect AI UI and any local REST/MCP gateway
 * implement these against the real store/Tauri commands; tests provide mocks.
 * Nothing here touches Telegram credentials: only the app's own channel id and
 * file index are used, and the token is checked on every call.
 */
export interface AiBackend {
  channelId: Promise<string>;
  files: () => TeleFile[];
  setFiles: (files: TeleFile[]) => void;
  /** Queue-tracking helpers mirroring the upload queue UI. */
  queue: () => UploadItem[];
  updateQueueItem: (id: string, patch: Partial<UploadItem>) => void;
  /** Upload one logical file from any bounded source. */
  uploadFile: (
    channelId: string,
    fileName: string,
    size: number,
    source: UploadSource,
    folderPath: string,
    onProgress?: (uploaded: number, total: number) => void
  ) => Promise<any>;
  /** Schedule persistence of the file index to Telegram. */
  scheduleIndexSave: (channelId: string) => void;
  /** Report that a token was used (updates lastUsedAt, audit log). */
  onTokenUsed: (token: AiToken, operation: string) => void;
}

/**
 * Pagination result for list/search operations.
 */
export interface AiPage<T> {
  items: T[];
  nextCursor?: number;
}

export class AiApi {
  constructor(private readonly backend: AiBackend, private readonly token: AiToken) {}

  /** Authenticate a raw token against a stored token record. */
  static authenticate(token: AiToken, rawToken: string): AiToken {
    if (!verifyToken(rawToken, token.hash)) {
      throw new AiError("invalid_token", 401, "Invalid access token.");
    }
    return token;
  }

  private require(scope: AiScope): void {
    requireScope(this.token, scope);
  }

  async listFiles(opts: {
    folderPath?: string;
    cursor?: number;
    pageSize?: number;
    includeTrashed?: boolean;
  }): Promise<AiPage<AiFileDescriptor>> {
    this.require("READ");
    const PAGE_SIZE = Math.min(Math.max(opts.pageSize ?? 50, 1), 200);
    const folderPath = normalizeFolderPath(opts.folderPath ?? "/");
    const all = this.backend.files().filter((f) => {
      if (!opts.includeTrashed && f.trashed) return false;
      return f.folderPath === folderPath;
    });
    const sorted = [...all].sort((a, b) => b.uploadedAt - a.uploadedAt);
    const cursor = opts.cursor ?? 0;
    const page = sorted.slice(cursor, cursor + PAGE_SIZE);
    return {
      items: page.map(toDescriptor),
      ...(cursor + PAGE_SIZE < sorted.length ? { nextCursor: cursor + PAGE_SIZE } : {}),
    };
  }

  async searchFiles(opts: {
    query: string;
    folderPath?: string;
    cursor?: number;
    pageSize?: number;
  }): Promise<AiPage<AiFileDescriptor>> {
    this.require("READ");
    const q = opts.query.toLowerCase();
    const folderPath = opts.folderPath ? normalizeFolderPath(opts.folderPath) : undefined;
    const all = this.backend.files().filter((f) => {
      if (f.trashed) return false;
      if (folderPath && f.folderPath !== folderPath) return false;
      const match =
        f.name.toLowerCase().includes(q) ||
        f.mime.toLowerCase().includes(q) ||
        (f.hash ? f.hash.includes(q) : false);
      return match;
    });
    const sorted = [...all].sort((a, b) => b.uploadedAt - a.uploadedAt);
    const cursor = opts.cursor ?? 0;
    const PAGE_SIZE = Math.min(Math.max(opts.pageSize ?? 50, 1), 200);
    const page = sorted.slice(cursor, cursor + PAGE_SIZE);
    return {
      items: page.map(toDescriptor),
      ...(cursor + PAGE_SIZE < sorted.length ? { nextCursor: cursor + PAGE_SIZE } : {}),
    };
  }

  async getFileMetadata(fileId: string): Promise<AiFileDescriptor> {
    this.require("READ");
    const file = this.backend.files().find((f) => f.id === fileId);
    if (!file) {
      throw new AiError("not_found", 404, `File "${fileId}" not found.`);
    }
    return toDescriptor(file);
  }

  async createFolder(opts: { name: string; folderPath: string }): Promise<AiFileDescriptor> {
    this.require("MANAGE");
    const { folderIdForPath } = require("@/lib/storage/folderIdentity");
    const { reconstructMissingFolders } = require("@/lib/storage/metadataStore");
    const channelId = await this.backend.channelId;
    const parent = normalizeFolderPath(opts.folderPath);
    const full = normalizeFolderPath(`${parent}/${opts.name}`);
    if (
      this.backend.files().some(
        (f) =>
          f.mime === "inode/directory" && normalizeFolderPath(f.folderPath) === parent && f.name === opts.name
      )
    ) {
      throw new AiError("already_exists", 409, `Folder "${opts.name}" already exists.`);
    }
    const folder: TeleFile = {
      id: folderIdForPath(full),
      name: opts.name,
      size: 0,
      mime: "inode/directory",
      folderPath: parent,
      messageId: 0,
      channelId,
      uploadedAt: Date.now(),
      starred: false,
      trashed: false,
    };
    const next = [...this.backend.files(), folder];
    const { healedFiles } = reconstructMissingFolders(next, channelId);
    this.backend.setFiles(healedFiles);
    this.backend.scheduleIndexSave(channelId);
    this.backend.onTokenUsed(this.token, "create_folder");
    return toDescriptor(folder);
  }

  async renameFile(opts: { fileId: string; name: string }): Promise<AiFileDescriptor> {
    this.require("MANAGE");
    const channelId = await this.backend.channelId;
    const files = this.backend.files();
    const file = files.find((f) => f.id === opts.fileId);
    if (!file) throw new AiError("not_found", 404, `File "${opts.fileId}" not found.`);
    if (file.mime === "inode/directory") {
      // folder rename not exposed via API yet
      throw new AiError("unsupported", 400, "Folder rename is not supported via API.");
    }
    const next = files.map((f) =>
      f.id === opts.fileId ? { ...f, name: opts.name } : f
    );
    this.backend.setFiles(next);
    this.backend.scheduleIndexSave(channelId);
    this.backend.onTokenUsed(this.token, "rename_file");
    return toDescriptor(next.find((f) => f.id === opts.fileId)!);
  }

  async moveFile(opts: { fileId: string; folderPath: string }): Promise<AiFileDescriptor> {
    this.require("MANAGE");
    const channelId = await this.backend.channelId;
    const files = this.backend.files();
    const file = files.find((f) => f.id === opts.fileId);
    if (!file) throw new AiError("not_found", 404, `File "${opts.fileId}" not found.`);
    const next = files.map((f) =>
      f.id === opts.fileId ? { ...f, folderPath: normalizeFolderPath(opts.folderPath) } : f
    );
    this.backend.setFiles(next);
    this.backend.scheduleIndexSave(channelId);
    this.backend.onTokenUsed(this.token, "move_file");
    return toDescriptor(next.find((f) => f.id === opts.fileId)!);
  }

  async deleteFile(opts: { fileId: string; permanent?: boolean }): Promise<void> {
    this.require("DELETE");
    const channelId = await this.backend.channelId;
    const files = this.backend.files();
    const file = files.find((f) => f.id === opts.fileId);
    if (!file) throw new AiError("not_found", 404, `File "${opts.fileId}" not found.`);
    if (opts.permanent) {
      const next = files.filter((f) => f.id !== opts.fileId);
      this.backend.setFiles(next);
    } else {
      const next = files.map((f) =>
        f.id === opts.fileId ? { ...f, trashed: true } : f
      );
      this.backend.setFiles(next);
    }
    this.backend.scheduleIndexSave(channelId);
    this.backend.onTokenUsed(this.token, "delete_file");
  }

  async uploadFile(opts: {
    name: string;
    size: number;
    source: UploadSource;
    folderPath: string;
    onProgress?: (uploaded: number, total: number) => void;
  }): Promise<AiFileDescriptor> {
    this.require("UPLOAD");
    const channelId = await this.backend.channelId;
    const result = await this.backend.uploadFile(
      channelId,
      opts.name,
      opts.size,
      opts.source,
      normalizeFolderPath(opts.folderPath),
      opts.onProgress
    );
    const newFile: TeleFile = {
      id: crypto.randomUUID(),
      name: opts.name,
      size: opts.size,
      mime: "application/octet-stream",
      folderPath: normalizeFolderPath(opts.folderPath),
      messageId: Number(result?.message?.id ?? 0),
      channelId,
      uploadedAt: Date.now(),
      ...(result?.hash ? { hash: result.hash } : {}),
      ...(result?.segments ? { segments: result.segments } : {}),
      starred: false,
      trashed: false,
    };
    const next = [...this.backend.files(), newFile];
    this.backend.setFiles(next);
    this.backend.scheduleIndexSave(channelId);
    this.backend.onTokenUsed(this.token, "upload_file");
    return toDescriptor(newFile);
  }

  async downloadFile(opts: { fileId: string }) {
    this.require("DOWNLOAD");
    const file = this.backend.files().find((f) => f.id === opts.fileId);
    if (!file) throw new AiError("not_found", 404, `File "${opts.fileId}" not found.`);
    // Streaming is performed by the caller (REST/MCP gateway) using the
    // downloader's bounded chunk iterator; the API returns the plan, not bytes.
    return {
      file: toDescriptor(file),
      segments: file.segments?.map((s) => ({ size: s.size })) ?? [],
      size: file.size,
      note: "Download the file bytes via the drive download endpoint; streams are bounded.",
    };
  }

  async listTransfers(): Promise<AiTransfer[]> {
    this.require("READ");
    return this.backend.queue().map((item) => ({
      id: item.id,
      name: item.name,
      status: item.status as AiTransfer["status"],
      progress: item.progress,
      uploadedBytes: item.uploadedBytes ?? 0,
      size: item.size,
      error: item.error,
    }));
  }

  async cancelTransfer(transferId: string): Promise<void> {
    this.require("READ");
    const item = this.backend.queue().find((i) => i.id === transferId);
    if (!item) throw new AiError("not_found", 404, `Transfer "${transferId}" not found.`);
    // The queue processor marks failed items; a retry/resume is driven by the UI.
    this.backend.onTokenUsed(this.token, "cancel_transfer");
  }

  async importHfRepository(opts: { url: string }): Promise<{ importId: string }> {
    this.require("UPLOAD");
    return submitHfRepositoryImport(opts.url);
  }
}

/**
 * Submits a Hugging Face repository import to the GitHub Actions worker. The
 * phone never downloads model bytes; the returned id is the remote job id.
 */
export async function submitHfRepositoryImport(url: string): Promise<{ importId: string }> {
  const { loadRemoteConfig, newJobId, submitRemoteJob } = await import("@/lib/hf/remoteImport");
  const cfg = await loadRemoteConfig();
  if (!cfg) throw new Error("GitHub is not configured; connect GitHub in Settings before importing.");
  const jobId = newJobId();
  await submitRemoteJob(cfg, { mode: "import-repo", jobId, sourceUrl: url, destinationFolder: "/Hugging Face", hfTokenIndex: 0 });
  return { importId: jobId };
}
