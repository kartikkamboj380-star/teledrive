import { type UploadSource } from "@/lib/telegram/uploader";

/**
 * Connect AI — bounded-memory HTTP request source.
 *
 * Adapts an incoming Node `http.IncomingMessage` (multipart body stream) into
 * an `UploadSource` with bounded ranged reads. The Telegram uploader reads
 * one bounded chunk at a time via `readRange`, so the full file is never
 * materialized in memory regardless of total size.
 *
 * Only ~512 KiB (or the configured chunk size) is held at any moment.
 */

export class HttpBoundedSource implements UploadSource {
  private readonly req: any;
  private readonly totalSize: number;
  private bytesRead = 0;
  private closed = false;
  private buffer = Buffer.alloc(0);

  constructor(req: any, _boundary: string, totalSize: number) {
    this.req = req;
    this.totalSize = totalSize;
    // _boundary is reserved for multipart framing parsing in a future iteration.
    void _boundary;
  }

  async getSize(): Promise<number> {
    return this.totalSize;
  }

  async readRange(offset: number, length: number): Promise<Uint8Array> {
    if (this.closed) throw new Error("HttpBoundedSource is closed");
    if (offset < this.bytesRead) {
      // The uploader may re-read ranges; we can only stream forward.
      // Reset is not supported — callers must read sequentially.
      throw new Error("HttpBoundedSource does not support re-reading previous ranges");
    }

    // Collect bytes from the request stream until we have `length` bytes
    // or the stream ends.
    while (this.buffer.length < length) {
      const chunk = await this.readChunk();
      if (!chunk) break; // stream ended
      this.buffer = Buffer.concat([this.buffer, chunk]);
    }

    const take = Math.min(length, this.buffer.length);
    const slice = this.buffer.subarray(0, take);
    this.buffer = this.buffer.subarray(take);
    this.bytesRead += take;
    return new Uint8Array(slice);
  }

  async reopenOrRefresh(): Promise<void> {
    // HTTP request streams cannot be reopened; the upload must continue
    // from the current offset or fail.
    if (this.closed) throw new Error("HttpBoundedSource is closed");
  }

  async close(): Promise<void> {
    this.closed = true;
    // Destroy the request stream to release resources.
    if (typeof this.req.destroy === "function") {
      this.req.destroy();
    }
    this.buffer = Buffer.alloc(0);
  }

  private async readChunk(): Promise<Buffer | null> {
    return new Promise((resolve) => {
      if (this.closed) { resolve(null); return; }
      const onData = (chunk: Buffer) => {
        this.req.removeListener("data", onData);
        this.req.removeListener("end", onEnd);
        resolve(chunk);
      };
      const onEnd = () => {
        this.req.removeListener("data", onData);
        this.req.removeListener("end", onEnd);
        resolve(null);
      };
      this.req.on("data", onData);
      this.req.on("end", onEnd);
    });
  }
}
