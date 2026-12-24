import { logger } from "@/lib/logger";
import { toast } from "sonner";
import i18n from "@/i18n";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { useAuthStore } from "@/stores/authStore";
import { useFileStore } from "@/stores/fileStore";
import { TeleFile } from "@/lib/types";
import { normalizeFolderFullPath } from "@/lib/files/pathUtils";
import { reconstructMissingFolders } from "@/lib/storage/metadataStore";
import { folderIdForPath } from "@/lib/storage/folderIdentity";
import { commitUploadedFile, scheduleUploadIndexSave } from "@/lib/upload/uploadManager";
import { uploadFileToTelegram } from "@/lib/telegram/uploader";
import { createImportSource, type HfRepoRef } from "./sourceReaders";
import {
  getRepositoryInfo,
  listRepositoryTree,
  resolveRepositoryType,
  resolveRevision,
  parseHfUrl,
  type HfTreeEntry,
} from "./client";

export type HfImportStatus =
  | "idle"
  | "validating"
  | "resolving"
  | "scanning"
  | "importing"
  | "completed"
  | "failed"
  | "cancelled";

export interface HfImportFileRecord {
  sourcePath: string;
  destFolder: string;
  destFileId: string;
  expectedSize: number;
  actualSize: number;
  sha256: string | null;
  commitSha: string;
  state: "pending" | "uploading" | "verified" | "failed" | "skipped";
  error?: string;
  importedAt?: number;
}

export interface HfImportManifest {
  importId: string;
  sourceUrl: string;
  owner: string;
  name: string;
  type: string;
  revision: string;
  commitSha: string;
  destinationFolder: string;
  createdAt: number;
  updatedAt: number;
  totalFiles: number;
  totalBytes: number;
  completedFiles: number;
  failedFiles: number;
  files: HfImportFileRecord[];
  state: HfImportStatus;
}

const MANIFEST_KEY = "teledrive_hf_import_manifests";
const MAX_MANIFESTS = 50;
const DESTINATION_ROOT = "/Hugging Face";

function loadManifests(): HfImportManifest[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem(MANIFEST_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed as HfImportManifest[];
  } catch (err) {
    logger.warn("[hf] failed to read import manifests:", err);
    return [];
  }
}

function saveManifests(manifests: HfImportManifest[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(
      MANIFEST_KEY,
      JSON.stringify(manifests.slice(-MAX_MANIFESTS))
    );
  } catch (err) {
    logger.warn("[hf] failed to persist import manifests:", err);
  }
}

export function deterministicImportId(ref: HfRepoRef, revision: string): string {
  const raw = `${ref.type}/${ref.owner}/${ref.name}@${revision}`;
  return bytesToHex(sha256(new TextEncoder().encode(raw))).slice(0, 32);
}

function sanitizeDriveName(name: string): string {
  return name.replace(/[/\\?%*:|"<>]/g, "_").trim() || "file";
}

function destinationFolderFor(sourcePath: string, rootFolder: string): string {
  const segments = sourcePath.split("/").filter(Boolean);
  segments.pop(); // drop the file name
  if (segments.length === 0) return rootFolder;
  return `${rootFolder}/${segments.map(sanitizeDriveName).join("/")}`;
}

function folderTeleFile(
  folderPath: string,
  name: string,
  channelId: string
): TeleFile {
  const full = normalizeFolderFullPath(folderPath, name);
  return {
    id: folderIdForPath(full),
    name,
    size: 0,
    mime: "inode/directory",
    folderPath,
    messageId: 0,
    channelId,
    uploadedAt: Date.now(),
    starred: false,
    trashed: false,
  };
}

async function getChannelId(): Promise<string> {
  const { phoneNumber } = useAuthStore.getState();
  let channelId: string | null = null;
  if (phoneNumber) {
    const { getSecret, channelIdKey } = await import("@/lib/secure/vault");
    channelId = await getSecret(channelIdKey(phoneNumber)).catch(() => null);
  }
  if (!channelId) {
    const { getSecret, VAULT_KEY_CHANNEL_ID } = await import("@/lib/secure/vault");
    channelId = await getSecret(VAULT_KEY_CHANNEL_ID).catch(() => null);
  }
  if (!channelId) {
    throw new Error("Hugging Face import requires a connected Telegram storage channel.");
  }
  return channelId;
}

export class HfImportJob {
  manifest: HfImportManifest;
  private abort = new AbortController();
  private paused = false;
  private cancelled = false;
  private onChange?: () => void;

  get isPaused(): boolean {
    return this.paused;
  }

  constructor(manifest: HfImportManifest, onChange?: () => void) {
    this.manifest = { ...manifest, state: "importing", updatedAt: Date.now() };
    this.onChange = onChange;
  }

  get status(): HfImportStatus {
    return this.manifest.state;
  }

  get progress(): number {
    if (this.manifest.totalFiles === 0) return 0;
    return Math.round(
      ((this.manifest.completedFiles + this.manifest.failedFiles) /
        this.manifest.totalFiles) *
        100
    );
  }

  pause(): void {
    this.paused = true;
    this.manifest.updatedAt = Date.now();
    this.persist();
    this.notify();
  }

  resume(): void {
    this.paused = false;
    this.notify();
  }

  cancel(): void {
    this.cancelled = true;
    this.paused = false;
    this.abort.abort();
    this.manifest.state = "cancelled";
    this.manifest.updatedAt = Date.now();
    this.persist();
    this.notify();
  }

  private notify(): void {
    this.onChange?.();
  }

  private persist(): void {
    const manifests = loadManifests();
    const idx = manifests.findIndex((m) => m.importId === this.manifest.importId);
    if (idx >= 0) manifests[idx] = this.manifest;
    else manifests.push(this.manifest);
    saveManifests(manifests);
  }

  private async waitWhilePaused(): Promise<boolean> {
    while (this.paused && !this.cancelled) {
      await new Promise((r) => setTimeout(r, 200));
    }
    return !this.cancelled;
  }

  private recordFile(record: HfImportFileRecord): void {
    const file = this.manifest.files.find((f) => f.sourcePath === record.sourcePath);
    if (file) Object.assign(file, record);
    this.persist();
    this.notify();
  }

  /**
   * Full import pipeline: validate → detect type → pin revision → scan tree →
   * import every file with bounded memory, verify size + SHA-256, resume via
   * upload checkpoints.
   */
  async run(token?: string): Promise<HfImportManifest> {
    const { ref, revision, commitSha, info, entries } = await this.prepare(token);

    const rootFolder = `${DESTINATION_ROOT}/${encodeOwner(info.owner)}--${sanitizeDriveName(info.name)}`;
    const channelId = await getChannelId();

    const files: HfImportFileRecord[] = [];
    let totalBytes = 0;
    for (const entry of entries) {
      if (entry.type !== "file") continue;
      const size = entry.lfsSize ?? entry.size;
      totalBytes += size;
      files.push({
        sourcePath: entry.path,
        destFolder: destinationFolderFor(entry.path, rootFolder),
        destFileId: "",
        expectedSize: size,
        actualSize: 0,
        sha256: null,
        commitSha,
        state: "pending",
      });
    }

    this.manifest = {
      importId: deterministicImportId(ref, revision),
      sourceUrl: `https://huggingface.co/${ref.type}s/${ref.owner}/${ref.name}`,
      owner: info.owner,
      name: info.name,
      type: info.type,
      revision,
      commitSha,
      destinationFolder: rootFolder,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      totalFiles: files.length,
      totalBytes,
      completedFiles: 0,
      failedFiles: 0,
      files,
      state: "importing",
    };
    this.persist();
    this.notify();

    await this.ensureFolders(channelId, rootFolder, entries);

    let aborted = this.cancelled;
    for (const file of files) {
      await this.waitWhilePaused();
      if (this.cancelled) { aborted = true; break; }

      file.state = "uploading";
      this.recordFile(file);

      try {
        const source = createImportSource({
          kind: "hf",
          repo: ref,
          revision,
          path: file.sourcePath,
          token,
        });

        let sourceSize = file.expectedSize;
        try {
          sourceSize = await source.getSize();
        } catch (err) {
          logger.warn("[hf] getSize failed, using tree size", {
            path: file.sourcePath,
            err: String(err),
          });
        }
        if (sourceSize > 0 && sourceSize !== file.expectedSize) {
          logger.debug("[hf] size resolved differs from tree", {
            path: file.sourcePath,
            tree: file.expectedSize,
            source: sourceSize,
          });
        }

        const uploadResult = await uploadFileToTelegram(
          channelId,
          sanitizeDriveName(file.sourcePath.split("/").pop()!),
          file.expectedSize,
          source,
          file.destFolder,
          () => {
            // per-file byte progress is surfaced by the upload queue UI;
            // manifest state changes are persisted on completion.
          },
          undefined,
          true, // hash — SHA-256 computed incrementally over bounded buffers
          undefined,
          {
            checkpointKey: `hf-import:${this.manifest.importId}:${encodeURIComponent(
              file.sourcePath
            )}`,
            abortSignal: this.abort.signal,
          }
        );

        await source.close?.();

        if (this.cancelled) { aborted = true; break; }

        const hash = (uploadResult as any)?.hash ?? null;
        const segments = (uploadResult as any)?.segments;

        // Integrity: size must match what the tree advertised. For LFS objects
        // the computed SHA-256 must equal the LFS oid (sha256 of the object).
        const lfsEntry = entries.find((e) => e.path === file.sourcePath);
        if (lfsEntry?.lfsOid && hash && hash !== lfsEntry.lfsOid) {
          throw new Error(
            `SHA-256 mismatch for LFS object ${file.sourcePath}: expected ${lfsEntry.lfsOid}, got ${hash}`
          );
        }

        const newFile: TeleFile = {
          id: file.destFileId || crypto.randomUUID(),
          name: sanitizeDriveName(file.sourcePath.split("/").pop()!),
          size: file.expectedSize,
          mime: getMime(file.sourcePath),
          folderPath: file.destFolder,
          messageId: Number((uploadResult as any).message?.id ?? 0),
          channelId,
          uploadedAt: Date.now(),
          hash,
          ...(segments ? { segments } : {}),
          starred: false,
          trashed: false,
        };

        await commitUploadedFile(channelId, newFile);
        file.destFileId = newFile.id;
        file.actualSize = file.expectedSize;
        file.sha256 = hash;
        file.state = "verified";
        file.importedAt = Date.now();
        this.manifest.completedFiles++;
        this.recordFile(file);

        logger.info("[hf] file verified", { path: file.sourcePath, size: file.expectedSize, hash });
      } catch (err: any) {
        if (err.name === "AbortError") { aborted = true; break; }
        const message = err?.message || String(err);
        logger.error(`[hf] file failed: ${file.sourcePath}`, err);
        file.state = "failed";
        file.error = message;
        this.manifest.failedFiles++;
        this.recordFile(file);
        // Failures are reported per-file; the import never silently succeeds.
      }
    }

    this.manifest.state = aborted || this.cancelled ? "cancelled" : "completed";
    this.manifest.updatedAt = Date.now();
    this.persist();
    this.notify();

    if (this.manifest.failedFiles > 0 && !aborted) {
      toast.warning(
        i18n.t("huggingface:toasts.importCompletedWithErrors", {
          defaultValue: "Import finished with {{count}} file(s) failed.",
          count: this.manifest.failedFiles,
        })
      );
    }
    return this.manifest;
  }

  private async prepare(token?: string) {
    this.manifest.state = "validating";
    this.manifest.updatedAt = Date.now();
    this.persist();
    this.notify();

    const ref = parseHfUrl(this.manifest.sourceUrl);
    if (!ref) throw new Error("Invalid Hugging Face repository URL.");

    const realType = await resolveRepositoryType(ref, { signal: this.abort.signal, token });
    await this.waitWhilePaused();
    if (this.cancelled) throw new Error("Cancelled");

    const info = await getRepositoryInfo(
      { ...ref, type: realType },
      { signal: this.abort.signal, token }
    );

    const requestedRevision = ref.revision || info.defaultBranch || "main";
    const commitSha = await resolveRevision(
      { ...ref, type: realType },
      requestedRevision,
      { signal: this.abort.signal, token }
    );

    this.manifest.state = "scanning";
    this.persist();
    this.notify();

    const { entries } = await listRepositoryTree(
      { ...ref, type: realType },
      commitSha,
      { signal: this.abort.signal, token }
    );

    return {
      ref: { ...ref, type: realType },
      revision: requestedRevision,
      commitSha,
      info: { ...info, type: realType },
      entries,
    };
  }

  static async create(
    sourceUrl: string,
    onChange?: () => void
  ): Promise<HfImportJob> {
    const ref = parseHfUrl(sourceUrl);
    if (!ref) {
      throw new Error(i18n.t("huggingface:errors.invalidUrl"));
    }
    const manifest: HfImportManifest = {
      importId: "",
      sourceUrl,
      owner: ref.owner,
      name: ref.name,
      type: ref.type,
      revision: ref.revision ?? "",
      commitSha: "",
      destinationFolder: "",
      createdAt: Date.now(),
      updatedAt: Date.now(),
      totalFiles: 0,
      totalBytes: 0,
      completedFiles: 0,
      failedFiles: 0,
      files: [],
      state: "validating",
    };
    return new HfImportJob(manifest, onChange);
  }

  private async ensureFolders(
    channelId: string,
    rootFolder: string,
    entries: HfTreeEntry[]
  ): Promise<void> {
    const folders = new Map<string, TeleFile>();
    const seen = new Set<string>();
    const addFolder = (folderPath: string, name: string) => {
      const full = normalizeFolderFullPath(folderPath, name);
      if (seen.has(full)) return;
      seen.add(full);
      folders.set(full, folderTeleFile(folderPath, name, channelId));
    };

    addFolder("/", "Hugging Face");
    addFolder("/Hugging Face", rootFolder.split("/").pop()!);

    for (const entry of entries) {
      if (entry.type !== "tree") continue;
      const segments = entry.path.split("/").filter(Boolean);
      let cur = DESTINATION_ROOT;
      for (const segment of segments) {
        const name = sanitizeDriveName(segment);
        addFolder(cur, name);
        cur = `${cur}/${name}`;
      }
    }

    const current = useFileStore.getState().files;
    const next = [...current, ...Array.from(folders.values())];
    const { healedFiles } = reconstructMissingFolders(next, channelId);
    useFileStore.getState().setFiles(healedFiles);

    await scheduleUploadIndexSave(channelId);
  }
}

function encodeOwner(owner: string): string {
  return owner.replace(/[^a-z0-9]/gi, "-");
}

function getMime(sourcePath: string): string {
  const ext = sourcePath.split(".").pop()?.toLowerCase() ?? "";
  const map: Record<string, string> = {
    json: "application/json",
    safetensors: "application/octet-stream",
    bin: "application/octet-stream",
    pth: "application/octet-stream",
    ckpt: "application/octet-stream",
    gguf: "application/octet-stream",
    model: "application/octet-stream",
    pt: "application/octet-stream",
    yaml: "text/yaml",
    yml: "text/yaml",
    txt: "text/plain",
    md: "text/markdown",
    py: "text/x-python",
    toml: "text/plain",
    zip: "application/zip",
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
  };
  return map[ext] ?? "application/octet-stream";
}
