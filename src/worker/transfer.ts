/**
 * Bounded streaming transfer engine: source bytes -> Telegram storage.
 *
 * Runs on the remote worker. Memory is bounded to roughly
 * `concurrency * PART_SIZE` plus one stream chunk. Files are split into
 * Telegram segments exactly like the app's uploader (`name.partNNN`,
 * `buildUploadCaption` metadata), so the existing TeleDrive index and download
 * path can read them.
 *
 * Verification: SHA-256 and git-blob SHA-1 are computed over the bytes as they
 * stream. The file is only reported complete when the byte count and the
 * source checksum match. On mismatch the uploaded segment messages are deleted.
 *
 * The Telegram client is injected (`TransferClient`) so the engine is unit
 * tested with a fake; the real GramJS client is passed in by the worker.
 */

import { createHash } from "node:crypto";
import { buildUploadCaption } from "../lib/storage/channelFileParser";
import type { FileResume, FileResumeSegment } from "../lib/hf/jobTypes";

export const PART_SIZE = 512 * 1024;
export const SEGMENT_BYTES_DEFAULT = 1_900 * 1024 * 1024;
export const MAX_PARTS_PER_SEGMENT = 4000; // Telegram non-Premium cap used by the app

/** Anything that yields the source bytes of `[offset, end)` in order. */
export interface ByteStreamSource {
  /** Total number of bytes in the source. */
  readonly size: number;
  /** Yields bytes starting at `offset` until the end of the source. */
  open(offset: number): Promise<AsyncIterable<Uint8Array>>;
}

/** Minimal Telegram surface used by the engine (GramJS TelegramClient satisfies it). */
export interface TransferClient {
  invoke(request: unknown): Promise<any>;
  sendFile(peer: string, options: Record<string, unknown>): Promise<any>;
  getMessages?(peer: string, options: Record<string, unknown>): Promise<any[]>;
  deleteMessages?(peer: string, ids: number[]): Promise<unknown>;
}

/** Builds the Telegram request objects; injected so tests do not depend on GramJS classes. */
export interface TelegramRequestFactory {
  saveBigFilePart(args: { fileId: string; filePart: number; fileTotalParts: number; bytes: Uint8Array }): unknown;
  inputFileBig(args: { fileId: string; parts: number; name: string }): unknown;
}

export type ChecksumExpectation = { algorithm: "sha256" | "git-blob-sha1"; value: string };

export interface TransferOptions {
  client: TransferClient;
  requests: TelegramRequestFactory;
  channelPeer: string;
  fileName: string;
  folderPath: string;
  source: ByteStreamSource;
  expected?: ChecksumExpectation;
  resume?: FileResume;
  concurrency?: number;
  segmentBytes?: number;
  partSize?: number;
  signal?: AbortSignal;
  /** Called after each contiguous acknowledged part and each completed segment. */
  onCheckpoint?: (resume: FileResume, uploadedBytes: number) => void;
  onRetry?: (info: { label: string; attempt: number; waitMs: number; error: string }) => void;
  /** Sleep hook for tests; defaults to setTimeout. */
  sleep?: (ms: number) => Promise<void>;
}

export interface TransferSegmentResult {
  index: number;
  name: string;
  size: number;
  messageId: number;
}

export interface TransferResult {
  bytes: number;
  sha256: string;
  gitBlobSha1: string;
  segments: TransferSegmentResult[];
  uploadedBytes: number;
  resumedSegments: number;
}

export class TransferError extends Error {
  constructor(
    message: string,
    public readonly code:
      | "SOURCE_SIZE_MISMATCH"
      | "SOURCE_SHORT_READ"
      | "UPLOAD_FAILED"
      | "CHECKSUM_MISMATCH"
      | "SEGMENT_VERIFY_FAILED"
      | "CANCELLED"
  ) {
    super(message);
    this.name = "TransferError";
  }
}

export function planSegments(size: number, segmentBytes: number = SEGMENT_BYTES_DEFAULT) {
  if (size <= 0) throw new TransferError("Cannot transfer an empty file.", "SOURCE_SIZE_MISMATCH");
  const count = Math.max(1, Math.ceil(size / segmentBytes));
  const segs: Array<{ index: number; offset: number; length: number }> = [];
  for (let i = 0; i < count; i++) {
    const offset = i * segmentBytes;
    segs.push({ index: i, offset, length: Math.min(segmentBytes, size - offset) });
  }
  return segs;
}

export function segmentDocumentName(fileName: string, index: number, total: number): string {
  if (total <= 1) return fileName;
  return `${fileName}.part${String(index + 1).padStart(3, "0")}`;
}

/** Random positive int64 as decimal string (Telegram upload file ids). */
export function randomFileId(): string {
  const hi = Math.floor(Math.random() * 0x7fffffff) + 1;
  const lo = Math.floor(Math.random() * 0xffffffff);
  return (BigInt(hi) * 4294967296n + BigInt(lo)).toString();
}

function sleepDefault(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Telegram FLOOD_WAIT_n -> n seconds; null otherwise. */
export function floodWaitSeconds(err: unknown): number | null {
  const msg = String((err as any)?.errorMessage ?? (err as any)?.message ?? err);
  const m = msg.match(/FLOOD_WAIT_(\d+)/);
  if (m) return Number(m[1]);
  const secs = (err as any)?.seconds;
  if (typeof secs === "number" && /FLOOD/i.test(msg)) return secs;
  return null;
}

/** Errors meaning the server no longer knows this upload id (restart the segment). */
export function isStaleUploadError(err: unknown): boolean {
  const msg = String((err as any)?.errorMessage ?? (err as any)?.message ?? err);
  return /FILE_PART_\d+_MISSING|FILE_ID_INVALID|FILE_PARTS_INVALID|PART_INVALID|UPLOAD_ID_INVALID/i.test(msg);
}

async function withRetry<T>(
  label: string,
  fn: () => Promise<T>,
  opts: { attempts: number; sleep: (ms: number) => Promise<void>; onRetry?: TransferOptions["onRetry"]; signal?: AbortSignal }
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= opts.attempts; attempt++) {
    if (opts.signal?.aborted) throw new TransferError("Transfer cancelled.", "CANCELLED");
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (isStaleUploadError(err)) throw err;
      const flood = floodWaitSeconds(err);
      const waitMs = flood !== null ? (flood + 1) * 1000 : Math.min(60_000, 1_000 * 2 ** attempt) + Math.floor(Math.random() * 300);
      if (attempt === opts.attempts) break;
      opts.onRetry?.({ label, attempt, waitMs, error: String((err as any)?.message ?? err) });
      await opts.sleep(waitMs);
    }
  }
  throw lastErr;
}

/**
 * Yields parts of exactly `partSize` bytes (the last part of the segment may
 * be shorter). Stops reading the source as soon as `maxBytes` are produced, so
 * a segment never pulls in bytes of the next segment.
 */
async function* chunkIntoParts(
  src: AsyncIterable<Uint8Array>,
  partSize: number,
  maxBytes: number
): AsyncGenerator<Uint8Array> {
  let produced = 0;
  let buf: Uint8Array = new Uint8Array(0);
  for await (const piece of src) {
    if (piece.length === 0) continue;
    buf = buf.length ? concat(buf, piece) : piece;
    while (buf.length >= partSize && produced + partSize <= maxBytes) {
      yield buf.subarray(0, partSize);
      produced += partSize;
      buf = buf.subarray(partSize);
    }
    const remaining = maxBytes - produced;
    if (remaining < partSize && buf.length >= remaining) {
      if (remaining > 0) yield buf.subarray(0, remaining);
      return;
    }
  }
  const rem = Math.min(buf.length, maxBytes - produced);
  if (rem > 0) yield buf.subarray(0, rem);
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/**
 * Transfer one logical file. Returns checksums and segment message ids only
 * after the whole file has been verified.
 */
export async function transferFile(opts: TransferOptions): Promise<TransferResult> {
  const sleep = opts.sleep ?? sleepDefault;
  const partSize = opts.partSize ?? PART_SIZE;
  const segmentBytes = opts.segmentBytes ?? SEGMENT_BYTES_DEFAULT;
  const concurrency = Math.max(1, opts.concurrency ?? 3);
  const segs = planSegments(opts.source.size, segmentBytes);
  if (segs.some((s) => Math.ceil(s.length / partSize) > MAX_PARTS_PER_SEGMENT)) {
    throw new TransferError("Segment would exceed the Telegram part limit; lower the segment size.", "UPLOAD_FAILED");
  }

  const resume: FileResume = { segments: [...(opts.resume?.segments ?? [])] };
  const stateOf = (i: number): FileResumeSegment => {
    let s = resume.segments.find((x) => x.index === i);
    if (!s) {
      s = { index: i, fileId: randomFileId(), completedParts: 0, done: false };
      resume.segments.push(s);
    }
    return s;
  };

  const sha256 = createHash("sha256");
  const sha1 = createHash("sha1");
  sha1.update(`blob ${opts.source.size}\0`);
  let bytesSeen = 0;
  let uploadedBytes = 0;
  const messages: TransferSegmentResult[] = [];
  let resumedSegments = 0;

  const emitCheckpoint = () => opts.onCheckpoint?.({ segments: resume.segments.map((s) => ({ ...s })) }, uploadedBytes);

  for (const seg of segs) {
    if (opts.signal?.aborted) throw new TransferError("Transfer cancelled.", "CANCELLED");
    const name = segmentDocumentName(opts.fileName, seg.index, segs.length);
    const st = stateOf(seg.index);
    const totalParts = Math.ceil(seg.length / partSize);

    if (st.done && st.messageId) {
      // Already stored in Telegram: only read through the bytes to keep hashes complete.
      resumedSegments++;
      let consumed = 0;
      for await (const piece of await opts.source.open(seg.offset)) {
        if (consumed >= seg.length) break;
        const take = Math.min(piece.length, seg.length - consumed);
        const part = piece.subarray(0, take);
        sha256.update(part);
        sha1.update(part);
        consumed += take;
        bytesSeen += take;
      }
      if (consumed !== seg.length) {
        throw new TransferError(`Source ended early in segment ${seg.index + 1}.`, "SOURCE_SHORT_READ");
      }
      messages.push({ index: seg.index, name, size: seg.length, messageId: st.messageId });
      uploadedBytes += seg.length;
      continue;
    }

    // Stream this segment, uploading parts with bounded concurrency.
    // Parts below st.completedParts were acknowledged by Telegram earlier: they
    // are hashed again but not re-uploaded.
    const startPart = st.completedParts;
    const inFlight = new Set<Promise<void>>();
    const acked = new Set<number>();
    for (let p = 0; p < startPart; p++) acked.add(p);
    let contiguous = startPart;
    let sawError: unknown = null;
    const sendPart = (partIndex: number, bytes: Uint8Array): Promise<void> =>
      withRetry(
        `part ${partIndex + 1}/${totalParts} of ${name}`,
        () =>
          opts.client.invoke(
            opts.requests.saveBigFilePart({ fileId: st.fileId, filePart: partIndex, fileTotalParts: totalParts, bytes })
          ),
        { attempts: 6, sleep, onRetry: opts.onRetry, signal: opts.signal }
      ).then((ok) => {
        if (ok !== true) throw new Error(`SaveBigFilePart returned ${String(ok)} for part ${partIndex}`);
        acked.add(partIndex);
        while (acked.has(contiguous)) contiguous++;
        st.completedParts = contiguous;
        uploadedBytes += bytes.length;
        emitCheckpoint();
      });

    try {
      const stream = await opts.source.open(seg.offset);
      let partIndex = 0;
      let segBytes = 0;
      for await (const part of chunkIntoParts(stream, partSize, seg.length)) {
        if (opts.signal?.aborted) throw new TransferError("Transfer cancelled.", "CANCELLED");
        if (sawError) break;
        sha256.update(part);
        sha1.update(part);
        bytesSeen += part.length;
        segBytes += part.length;
        if (partIndex >= startPart) {
          while (inFlight.size >= concurrency) await Promise.race(inFlight);
          const copy = new Uint8Array(part); // detach from the stream buffer
          const p: Promise<void> = sendPart(partIndex, copy).catch((e) => {
            sawError ??= e;
          });
          inFlight.add(p);
          void p.finally(() => inFlight.delete(p));
        }
        partIndex++;
      }
      while (inFlight.size > 0) await Promise.race(inFlight);
      if (sawError) throw sawError;
      if (segBytes !== seg.length) {
        throw new TransferError(
          `Source ended early in segment ${seg.index + 1}: got ${segBytes} of ${seg.length} bytes.`,
          "SOURCE_SHORT_READ"
        );
      }
      if (contiguous !== totalParts) {
        throw new Error(`Only ${contiguous} of ${totalParts} parts were acknowledged.`);
      }
    } catch (err) {
      if (err instanceof TransferError) throw err;
      if (isStaleUploadError(err)) {
        // Telegram forgot this upload id: reset the segment checkpoint so the next
        // attempt starts it fresh. Hashes are per-call, so the file restarts cleanly.
        st.fileId = randomFileId();
        st.completedParts = 0;
        emitCheckpoint();
      }
      throw new TransferError(
        `Upload failed for ${name}: ${String((err as any)?.message ?? err)}`,
        "UPLOAD_FAILED"
      );
    }

    // All parts acknowledged: finalize the segment as one Telegram document.
    const inputFile = opts.requests.inputFileBig({ fileId: st.fileId, parts: totalParts, name });
    const caption = buildUploadCaption({
      folderPath: opts.folderPath,
      fileName: opts.fileName,
      seg: seg.index,
      totalSegs: segs.length,
    });
    const sent = await withRetry(
      `finalize ${name}`,
      () =>
        opts.client.sendFile(opts.channelPeer, {
          file: inputFile,
          forceDocument: true,
          caption,
          parseMode: false,
        }),
      { attempts: 4, sleep, onRetry: opts.onRetry, signal: opts.signal }
    );
    const messageId = Number(sent?.id);
    if (!Number.isFinite(messageId) || messageId <= 0) {
      throw new TransferError(`Telegram did not return a message id for ${name}.`, "UPLOAD_FAILED");
    }
    if (opts.client.getMessages) {
      const [msg] = await opts.client.getMessages(opts.channelPeer, { ids: [messageId] });
      const storedSize = Number(msg?.media?.document?.size ?? -1);
      if (storedSize !== seg.length) {
        throw new TransferError(
          `Stored size check failed for ${name}: Telegram has ${storedSize} bytes, expected ${seg.length}.`,
          "SEGMENT_VERIFY_FAILED"
        );
      }
    }
    st.done = true;
    st.messageId = messageId;
    st.name = name;
    messages.push({ index: seg.index, name, size: seg.length, messageId });
    emitCheckpoint();
  }

  if (bytesSeen !== opts.source.size) {
    throw new TransferError(
      `Byte count mismatch: read ${bytesSeen}, expected ${opts.source.size}.`,
      "SOURCE_SIZE_MISMATCH"
    );
  }
  const sha256Hex = sha256.digest("hex");
  const sha1Hex = sha1.digest("hex");

  if (opts.expected) {
    const actual = opts.expected.algorithm === "sha256" ? sha256Hex : sha1Hex;
    if (actual.toLowerCase() !== opts.expected.value.toLowerCase()) {
      await deleteSegments(opts, messages);
      throw new TransferError(
        `Checksum mismatch (${opts.expected.algorithm}): source says ${opts.expected.value}, streamed bytes produced ${actual}. Telegram copies were removed.`,
        "CHECKSUM_MISMATCH"
      );
    }
  }

  return {
    bytes: bytesSeen,
    sha256: sha256Hex,
    gitBlobSha1: sha1Hex,
    segments: messages,
    uploadedBytes,
    resumedSegments,
  };
}

async function deleteSegments(opts: TransferOptions, messages: TransferSegmentResult[]): Promise<void> {
  if (!opts.client.deleteMessages || messages.length === 0) return;
  try {
    await opts.client.deleteMessages(
      opts.channelPeer,
      messages.map((m) => m.messageId)
    );
  } catch {
    // best effort; the job status still records the ids for manual cleanup
  }
}
