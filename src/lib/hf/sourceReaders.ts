import { logger } from "@/lib/logger";
import {
  type UploadSource,
  LocalFileSource,
  BrowserFileSource,
} from "@/lib/telegram/uploader";
import {
  type HfRepoRef,
  getDownloadUrl,
  headFile,
  readFileRange,
  HfError,
} from "./client";

/**
 * Hugging Face remote source adapter (Feature D).
 *
 * Reads bounded byte ranges from a Hugging Face resolve URL over authenticated
 * HTTP with Range support — never materializes the whole file in memory or on
 * disk. Signed/resolve URLs can expire mid-transfer; `reopenOrRefresh` re-resolves
 * the URL and `readRange` retries once automatically after a refresh.
 */
export class HfRemoteSource implements UploadSource {
  private url: string;
  private token: string | undefined;
  private resolvedUrl: string | null = null;
  private size: number | null = null;
  private closed = false;

  constructor(ref: { repo: HfRepoRef; revision: string; path: string; token?: string }) {
    this.url = getDownloadUrl(
      ref.repo.type,
      ref.repo.owner,
      ref.repo.name,
      ref.revision,
      ref.path
    );
    this.token = ref.token;
  }

  static create(ref: {
    repo: HfRepoRef;
    revision: string;
    path: string;
    token?: string;
  }): HfRemoteSource {
    return new HfRemoteSource(ref);
  }

  async getSize(): Promise<number> {
    if (this.closed) throw new Error("HfRemoteSource is closed");
    const head = await headFile(this.url, { token: this.token });
    this.resolvedUrl = head.url;
    if (head.size > 0) this.size = head.size;
    return this.size ?? 0;
  }

  async readRange(
    offset: number,
    length: number,
    signal?: AbortSignal
  ): Promise<Uint8Array> {
    if (this.closed) throw new Error("HfRemoteSource is closed");
    if (!this.resolvedUrl) await this.getSize();

    let lastError: unknown = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const bytes = await readFileRange(this.resolvedUrl!, offset, length, {
          signal,
          token: this.token,
        });
        return bytes;
      } catch (err: any) {
        lastError = err;
        // Signed/resolve URLs expire and gated files reject missing tokens:
        // re-resolve once and retry rather than failing the whole transfer.
        if (
          err instanceof HfError &&
          (err.status === 401 || err.status === 403 || err.status === 410) &&
          attempt === 0
        ) {
          logger.debug("[hf] refresh needed for range read", {
            path: this.url,
            status: err.status,
          });
          await this.reopenOrRefresh();
          continue;
        }
        throw err;
      }
    }
    throw lastError;
  }

  /** Re-resolve the download URL (e.g. after a signed URL expires). */
  async reopenOrRefresh(): Promise<void> {
    if (this.closed) throw new Error("HfRemoteSource is closed");
    const head = await headFile(this.url, { token: this.token });
    this.resolvedUrl = head.url;
    if (head.size > 0) this.size = head.size;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.resolvedUrl = null;
  }
}

/**
 * Factory: builds an UploadSource for any import source. Local files keep the
 * existing Tauri `read_file_chunk` path; browser File objects use slice(); HF
 * repositories use bounded ranged reads.
 */
export function createImportSource(input: {
  kind: "local";
  path: string;
  size: number;
}): UploadSource;
export function createImportSource(input: {
  kind: "browser";
  file: File;
}): UploadSource;
export function createImportSource(input: {
  kind: "hf";
  repo: HfRepoRef;
  revision: string;
  path: string;
  token?: string;
}): UploadSource;
export function createImportSource(input: any): UploadSource {
  if (input.kind === "local") {
    return new LocalFileSource(input.path, input.size);
  }
  if (input.kind === "browser") {
    return new BrowserFileSource(input.file);
  }
  if (input.kind === "hf") {
    return HfRemoteSource.create(input);
  }
  throw new Error(`Unknown import source kind: ${input.kind}`);
}

export { type HfRepoRef };
export default { HfRemoteSource, createImportSource, LocalFileSource, BrowserFileSource };
