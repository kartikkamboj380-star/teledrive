import { createHash } from "node:crypto";
import type { ByteStreamSource, TelegramRequestFactory, TransferClient } from "../transfer";

/** In-memory Telegram: stores uploaded parts per file id, like the real server would. */
export function makeFakeTelegram(opts: {
  failInvokeAfter?: number;
  floodOnce?: boolean;
  staleAfter?: number;
  onInvoke?: (n: number) => void;
} = {}) {
  // `ctl.failAfter` can be changed between runs to simulate a network outage and recovery.
  const ctl: { failAfter?: number } = { failAfter: opts.failInvokeAfter };
  const parts = new Map<string, Map<number, Uint8Array>>();
  const messages = new Map<number, { name: string; caption: string; bytes: Uint8Array; fileId: string; parts: number }>();
  const invokeKeys: string[] = [];
  let invokeCount = 0;
  let nextMsg = 1000;
  let floodUsed = false;
  const deleted: number[] = [];

  const client: TransferClient = {
    async invoke(req: any) {
      invokeCount++;
      opts.onInvoke?.(invokeCount);
      if (ctl.failAfter !== undefined && invokeCount > ctl.failAfter) {
        throw new Error("connection reset by peer");
      }
      if (opts.floodOnce && !floodUsed) {
        floodUsed = true;
        throw Object.assign(new Error("FLOOD_WAIT_1"), { errorMessage: "FLOOD_WAIT_1" });
      }
      if (opts.staleAfter !== undefined && invokeCount > opts.staleAfter) {
        throw new Error("FILE_PART_0_MISSING");
      }
      invokeKeys.push(`${req.fileId}:${req.filePart}`);
      let m = parts.get(req.fileId);
      if (!m) parts.set(req.fileId, (m = new Map()));
      m.set(req.filePart, new Uint8Array(req.bytes));
      return true;
    },
    async sendFile(_peer: string, o: any) {
      const file = o.file as { fileId: string; parts: number; name: string };
      const stored = parts.get(file.fileId);
      if (!stored || stored.size !== file.parts) throw new Error(`incomplete upload ${file.fileId}`);
      const ordered: Uint8Array[] = [];
      for (let i = 0; i < file.parts; i++) ordered.push(stored.get(i)!);
      const total = ordered.reduce((n, p) => n + p.length, 0);
      const bytes = new Uint8Array(total);
      let off = 0;
      for (const p of ordered) {
        bytes.set(p, off);
        off += p.length;
      }
      const id = nextMsg++;
      messages.set(id, { name: file.name, caption: o.caption, bytes, fileId: file.fileId, parts: file.parts });
      return { id };
    },
    async getMessages(_peer: string, o: any) {
      const m = messages.get(o.ids[0]);
      if (!m) return [];
      return [{ id: o.ids[0], media: { document: { size: m.bytes.length } } }];
    },
    async deleteMessages(_peer: string, ids: number[]) {
      for (const id of ids) {
        deleted.push(id);
        messages.delete(id);
      }
    },
  };

  const requests: TelegramRequestFactory = {
    saveBigFilePart: (a) => ({ fileId: a.fileId, filePart: a.filePart, fileTotalParts: a.fileTotalParts, bytes: a.bytes }),
    inputFileBig: (a) => ({ fileId: a.fileId, parts: a.parts, name: a.name }),
  };

  return { client, requests, messages, deleted, invokeKeys, ctl, get invokeCount() { return invokeCount; } };
}

export function makeSource(data: Uint8Array, claimedSize = data.length, chunk = 97): ByteStreamSource {
  return {
    size: claimedSize,
    async open(offset: number) {
      return (async function* () {
        for (let i = offset; i < data.length; i += chunk) {
          yield data.subarray(i, Math.min(i + chunk, data.length));
        }
      })();
    },
  };
}

export function randomBytes(n: number, seed = 1): Uint8Array {
  const out = new Uint8Array(n);
  let x = seed >>> 0 || 1;
  for (let i = 0; i < n; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out[i] = x & 0xff;
  }
  return out;
}

export function sha256Hex(d: Uint8Array): string {
  return createHash("sha256").update(d).digest("hex");
}

export function gitBlobSha1(d: Uint8Array): string {
  return createHash("sha1").update(`blob ${d.length}\0`).update(d).digest("hex");
}
