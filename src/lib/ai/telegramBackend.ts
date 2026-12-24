import { logger } from "@/lib/logger";
import { AiBackend } from "./api";
import { AiToken } from "./tokens";
import { getStorageChannelId } from "@/lib/telegram/channelManager";
import {
  uploadFileToTelegram,
  type UploadSource,
} from "@/lib/telegram/uploader";
import { HfImportJob } from "@/lib/hf/importer";
import { normalizeFolderPath } from "@/lib/files/pathUtils";
import { TeleFile } from "@/lib/types";

/**
 * Connect AI — real Telegram-backed backend for the REST API and MCP server.
 *
 * Every operation goes through the app's own authenticated Telegram session
 * and file index. Telegram session strings, phone codes, API hashes, and
 * encryption master keys are NEVER exposed to the AI client — only the app's
 * own channel id and logical file descriptors are used.
 *
 * This factory accepts injected store callbacks so the same backend works in
 * both the browser (React/Zustand stores) and a Node.js sidecar process
 * (file-system/vault-backed stores).
 */

export interface TelegramBackendDeps {
  /** Current authenticated phone number. */
  getPhoneNumber: () => string | null;
  /** Current file index from the drive store. */
  getFiles: () => TeleFile[];
  /** Replace the file index (persisted by the caller). */
  setFiles: (files: TeleFile[]) => void;
  /** Current upload queue. */
  getQueue: () => any[];
  /** Update a queue item. */
  updateQueueItem: (id: string, patch: Partial<any>) => void;
  /** Log an AI token usage event. */
  logActivity: (
    tokenId: string,
    tokenName: string,
    operation: string,
    scope: string,
    opts?: { path?: string; success?: boolean; error?: string }
  ) => void;
  /** Replace the full token array (e.g. to update lastUsedAt). */
  setTokens?: (tokens: AiToken[]) => void;
  /** Snapshot of current token records (for lastUsedAt updates). */
  getTokensSnapshot?: () => AiToken[];
  /** Save a vault value (hashes only — never raw tokens). */
  saveVaultValue: (key: string, value: string) => Promise<void>;
}

/** Default deps that throw if called without real implementations — catches
 *  misconfiguration early instead of silently failing. */
function emptyDeps(): TelegramBackendDeps {
  const fail = (name: string) => () => {
    throw new Error(`TelegramBackend dependency "${name}" is not implemented.`);
  };
  const failAsync = (name: string) => async () => {
    throw new Error(`TelegramBackend dependency "${name}" is not implemented.`);
  };
  return {
    getPhoneNumber: fail("getPhoneNumber"),
    getFiles: fail("getFiles"),
    setFiles: fail("setFiles"),
    getQueue: fail("getQueue"),
    updateQueueItem: fail("updateQueueItem"),
    logActivity: fail("logActivity"),
    setTokens: fail("setTokens"),
    saveVaultValue: failAsync("saveVaultValue"),
  };
}

async function resolveChannelId(deps: TelegramBackendDeps): Promise<string> {
  const phone = deps.getPhoneNumber();
  if (!phone) {
    throw new Error(
      "No Telegram account connected. Connect your Telegram account first."
    );
  }
  const channelId = await getStorageChannelId(phone).catch(() => null);
  if (!channelId) {
    throw new Error(
      "No Telegram storage channel configured. Connect your Telegram account first."
    );
  }
  return channelId;
}

export function createTelegramBackend(
  deps: Partial<TelegramBackendDeps> = {}
): AiBackend {
  const d: TelegramBackendDeps = { ...emptyDeps(), ...deps };

  return {
    channelId: resolveChannelId(d),

    files: () => d.getFiles(),

    setFiles: (files) => d.setFiles(files),

    queue: () => d.getQueue(),

    updateQueueItem: (id, patch) => {
      d.updateQueueItem(id, patch);
    },

    uploadFile: async (
      channelId: string,
      fileName: string,
      size: number,
      source: UploadSource,
      folderPath: string,
      onProgress?: (uploaded: number, total: number) => void
    ) => {
      // Stream through bounded buffers — never materializes the full file.
      const result = await uploadFileToTelegram(
        channelId,
        fileName,
        size,
        source,
        normalizeFolderPath(folderPath),
        onProgress,
        undefined,
        true, // hash — SHA-256 computed incrementally
        undefined,
        { abortSignal: undefined }
      );
      // Commit to the store so the UI and AI API see the same index.
      const newFile: TeleFile = {
        id: crypto.randomUUID(),
        name: fileName,
        size,
        mime: "application/octet-stream",
        folderPath: normalizeFolderPath(folderPath),
        messageId: Number(result?.message?.id ?? 0),
        channelId,
        uploadedAt: Date.now(),
        ...(result?.hash ? { hash: result.hash } : {}),
        ...(result?.segments ? { segments: result.segments } : {}),
        starred: false,
        trashed: false,
      };
      const next = [...d.getFiles(), newFile];
      d.setFiles(next);
      const { scheduleUploadIndexSave } = await import(
        "@/lib/upload/uploadManager"
      );
      scheduleUploadIndexSave(channelId, true);
      return result;
    },

    scheduleIndexSave: (channelId: string) => {
      const { scheduleUploadIndexSave } = require("@/lib/upload/uploadManager");
      scheduleUploadIndexSave(channelId);
    },

    onTokenUsed: (token: AiToken, operation: string) => {
      const now = Date.now();
      d.logActivity(
        token.id,
        token.name,
        operation,
        token.scopes[0] ?? "READ",
        { success: true }
      );
      // Update lastUsedAt on the token record via injected setter + vault.
      const nextTokens = (d.getTokensSnapshot?.() ?? []).map((t: AiToken) =>
        t.id === token.id ? { ...t, lastUsedAt: now } : t
      );
      d.setTokens?.(nextTokens);
      void d.saveVaultValue("ai_tokens", JSON.stringify(nextTokens)).catch(
        () => {}
      );
    },
  };
}

/** Backend factory used by the REST and MCP servers in a Node.js context.
 *  In the browser, the caller must inject real store callbacks. */
export function createTelegramBackendFactory(
  makeDeps: () => Partial<TelegramBackendDeps>
) {
  return () => createTelegramBackend(makeDeps());
}

/**
 * Convert an upload result into a TeleFile record for store commit.
 */
export function descriptorFromUpload(
  channelId: string,
  fileName: string,
  size: number,
  folderPath: string,
  result: any
): TeleFile {
  return {
    id: crypto.randomUUID(),
    name: fileName,
    size,
    mime: "application/octet-stream",
    folderPath: normalizeFolderPath(folderPath),
    messageId: Number(result?.message?.id ?? 0),
    channelId,
    uploadedAt: Date.now(),
    ...(result?.hash ? { hash: result.hash } : {}),
    ...(result?.segments ? { segments: result.segments } : {}),
    starred: false,
    trashed: false,
  };
}

/** Import an HF repository through the real importer (bounded memory, SHA-256 verified). */
export async function runHfImport(url: string): Promise<{ importId: string }> {
  const job = await HfImportJob.create(url);
  void job.run().catch((err) => {
    logger.error("[hf] API import failed:", err);
  });
  return { importId: job.manifest.importId };
}
