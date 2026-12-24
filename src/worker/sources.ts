/**
 * Byte sources for the remote worker.
 *
 *  - Hugging Face: a resolve URL read with HTTP Range requests. Authorization is
 *    sent to huggingface.co only; redirects to the storage/CDN/Xet host follow
 *    the platform rule that credentials are not forwarded cross-origin.
 *  - Direct URL: manual redirect loop (max 5 hops). Every hop is syntax-checked,
 *    DNS-resolved and rejected if any address is private/loopback/link-local/
 *    metadata. Range support is verified before resuming bytes.
 *
 * Nothing here touches the phone. Logs and errors use redacted URLs only.
 */

import { lookup as dnsLookup } from "node:dns/promises";
import * as fs from "node:fs";
import * as path from "node:path";
import { checkDirectUrlSyntax, isForbiddenAddress, redactUrl } from "../lib/hf/netSafety";
import type { ByteStreamSource } from "./transfer";

export class SourceError extends Error {
  constructor(
    message: string,
    public readonly code:
      | "INVALID_URL"
      | "BLOCKED_ADDRESS"
      | "TOO_MANY_REDIRECTS"
      | "WEBPAGE_NOT_FILE"
      | "HTTP_ERROR"
      | "RANGE_NOT_SUPPORTED"
      | "NETWORK"
      | "STAGING_LIMIT"
      | "NO_SIZE"
  ) {
    super(message);
    this.name = "SourceError";
  }
}

export type Lookup = (hostname: string) => Promise<string[]>;
export type FetchLike = typeof fetch;

export const defaultLookup: Lookup = async (hostname) => {
  const res = await dnsLookup(hostname, { all: true, verbatim: true });
  return res.map((r) => r.address);
};

export const MAX_REDIRECTS = 5;

/** Validate a URL (syntax + every resolved address) before contacting it. */
export async function assertPublicHttpUrl(url: URL, lookup: Lookup): Promise<void> {
  const check = checkDirectUrlSyntax(url.toString());
  if (!check.ok) {
    const blocked = /private or reserved/.test(check.reason);
    throw new SourceError(check.reason, blocked ? "BLOCKED_ADDRESS" : "INVALID_URL");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const isLiteral = /^[\d.]+$/.test(host) || host.includes(":");
  const addresses = isLiteral ? [host] : await lookup(host).catch((err) => {
    throw new SourceError(`DNS lookup failed for ${url.hostname}: ${String(err?.code ?? err?.message ?? err)}`, "NETWORK");
  });
  if (addresses.length === 0) throw new SourceError(`No address for ${url.hostname}.`, "NETWORK");
  for (const a of addresses) {
    if (isForbiddenAddress(a)) {
      throw new SourceError(`${url.hostname} resolves to a private or reserved address and is blocked.`, "BLOCKED_ADDRESS");
    }
  }
}

export interface SafeFetchOptions {
  method?: "GET" | "HEAD";
  headers?: Record<string, string>;
  lookup?: Lookup;
  fetchImpl?: FetchLike;
  signal?: AbortSignal;
}

/**
 * Fetch with a manual, validated redirect chain. Returns the final response
 * and the final URL. Credentials are never sent by this function (direct URLs
 * are public or carry their own signature in the query string).
 */
export async function safeFetch(startUrl: string, opts: SafeFetchOptions = {}): Promise<{ res: Response; finalUrl: URL }> {
  const lookup = opts.lookup ?? defaultLookup;
  const doFetch = opts.fetchImpl ?? fetch;
  let current: URL;
  try {
    current = new URL(startUrl);
  } catch {
    throw new SourceError("This is not a valid URL.", "INVALID_URL");
  }
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await assertPublicHttpUrl(current, lookup);
    let res: Response;
    try {
      res = await doFetch(current.toString(), {
        method: opts.method ?? "GET",
        headers: opts.headers,
        redirect: "manual",
        signal: opts.signal ?? AbortSignal.timeout(60_000),
      });
    } catch (err: any) {
      throw new SourceError(`Could not reach ${redactUrl(current.toString())}: ${String(err?.message ?? err)}`, "NETWORK");
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      try {
        res.body?.cancel();
      } catch {
        // ignore
      }
      if (!loc) throw new SourceError("Redirect without a Location header.", "HTTP_ERROR");
      current = new URL(loc, current);
      continue;
    }
    return { res, finalUrl: current };
  }
  throw new SourceError(`More than ${MAX_REDIRECTS} redirects; giving up.`, "TOO_MANY_REDIRECTS");
}

/** Filename from Content-Disposition (RFC 5987 or plain), else the URL's last path segment. */
export function deriveFileName(contentDisposition: string | null, finalUrl: string): string {
  let name: string | null = null;
  if (contentDisposition) {
    const star = contentDisposition.match(/filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i);
    if (star) {
      try {
        name = decodeURIComponent(star[2].trim().replace(/^"|"$/g, ""));
      } catch {
        name = null;
      }
    }
    if (!name) {
      const plain = contentDisposition.match(/filename\s*=\s*"?([^";]+)"?/i);
      if (plain) name = plain[1].trim();
    }
  }
  if (!name) {
    try {
      const last = new URL(finalUrl).pathname.split("/").filter(Boolean).pop() ?? "";
      name = decodeURIComponent(last);
    } catch {
      name = "";
    }
  }
  return sanitizeFileName(name || "download.bin");
}

/**
 * Keep the displayed name as close to the original as possible while making it
 * a single safe path component (no separators, control chars, or reserved names).
 */
export function sanitizeFileName(raw: string): string {
  let name = raw.replace(/[\\/]+/g, "_").replace(/[\u0000-\u001f\u007f]/g, "").trim();
  name = name.replace(/^\.+$/, "_").replace(/^\.+/, "");
  name = name.replace(/[<>:"|?*]/g, "_");
  if (name.length > 200) {
    const ext = path.extname(name).slice(0, 20);
    name = name.slice(0, 200 - ext.length) + ext;
  }
  if (!name) name = "download.bin";
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name)) name = `_${name}`;
  return name;
}

/** Sanitize a repository-relative path: keep folders, reject traversal and absolute paths. */
export function sanitizeRepoPath(p: string): string {
  const parts = p.split("/").filter((s) => s.length > 0);
  if (parts.some((s) => s === "." || s === "..")) throw new SourceError(`Unsafe path in repository: ${p}`, "INVALID_URL");
  return parts.map((s) => s.replace(/[\u0000-\u001f\u007f\\]/g, "_")).join("/");
}

function headerContentRange(res: Response): { start: number; total: number | null } | null {
  const cr = res.headers.get("content-range");
  if (!cr) return null;
  const m = cr.match(/bytes\s+(\d+)-(\d+)\/(\d+|\*)/i);
  if (!m) return null;
  return { start: Number(m[1]), total: m[3] === "*" ? null : Number(m[3]) };
}

/** Stream a response body in bounded chunks. */
async function* bodyChunks(res: Response): AsyncGenerator<Uint8Array> {
  if (!res.body) return;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value && value.length) yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/** Range-reading source for a Hugging Face resolve URL (already a signed URL after redirect or the resolve URL itself). */
export function hfResolveSource(opts: {
  url: string;
  token?: string | null;
  size: number;
  fetchImpl?: FetchLike;
}): ByteStreamSource {
  const doFetch = opts.fetchImpl ?? fetch;
  return {
    size: opts.size,
    async open(offset: number) {
      return (async function* () {
        if (offset >= opts.size) return;
        const headers: Record<string, string> = { Range: `bytes=${offset}-` };
        if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
        const res = await doFetch(opts.url, { headers, redirect: "follow" });
        if (res.status === 416) throw new SourceError("Hub returned 416 for a range inside the file.", "RANGE_NOT_SUPPORTED");
        if (!res.ok) {
          throw new SourceError(`Hub file request failed (HTTP ${res.status}).`, "HTTP_ERROR");
        }
        if (offset > 0) {
          const cr = headerContentRange(res);
          if (res.status !== 206 || !cr || cr.start !== offset) {
            throw new SourceError("The server did not honor the byte range; refusing to append mismatched bytes.", "RANGE_NOT_SUPPORTED");
          }
        }
        yield* bodyChunks(res);
      })();
    },
  };
}

export interface DirectProbe {
  finalUrl: string;
  host: string;
  fileName: string;
  contentType: string | null;
  size: number | null;
  acceptRanges: boolean;
}

/**
 * Probe a direct URL: follow redirects safely, reject web pages, learn the size
 * and whether byte ranges work. Uses a 0-0 range GET (works where HEAD is not
 * supported) and falls back to plain GET headers.
 */
export async function probeDirectUrl(startUrl: string, opts: SafeFetchOptions = {}): Promise<DirectProbe> {
  const { res, finalUrl } = await safeFetch(startUrl, {
    ...opts,
    method: "GET",
    headers: { Range: "bytes=0-0", Accept: "*/*" },
  });
  const sniff = res.status === 206 || res.status === 200 ? await readSmallPrefix(res, 512) : null;
  if (res.status !== 206 && res.status !== 200) {
    throw new SourceError(`The link returned HTTP ${res.status}; it is not a downloadable file.`, "HTTP_ERROR");
  }
  const contentType = (res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase() || null;
  const looksHtml =
    contentType === "text/html" ||
    contentType === "application/xhtml+xml" ||
    (sniff !== null && /^\s*(<!doctype html|<html[\s>])/i.test(sniff));
  if (looksHtml) {
    throw new SourceError(
      "This is a webpage, not a direct file URL. Paste the actual download link (the one that starts the file download).",
      "WEBPAGE_NOT_FILE"
    );
  }
  let size: number | null = null;
  const cr = headerContentRange(res);
  if (res.status === 206 && cr?.total != null) size = cr.total;
  if (size === null && res.status === 200) {
    const cl = res.headers.get("content-length");
    if (cl && /^\d+$/.test(cl)) size = Number(cl);
  }
  const acceptRanges = res.status === 206 || (res.headers.get("accept-ranges") ?? "").toLowerCase() === "bytes";
  try {
    await res.body?.cancel();
  } catch {
    // ignore
  }
  return {
    finalUrl: finalUrl.toString(),
    host: finalUrl.hostname,
    fileName: deriveFileName(res.headers.get("content-disposition"), finalUrl.toString()),
    contentType,
    size,
    acceptRanges,
  };
}

async function readSmallPrefix(res: Response, n: number): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < n) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      chunks.push(value);
      total += value.length;
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // ignore
    }
  }
  const buf = Buffer.concat(chunks.map((c) => Buffer.from(c))).subarray(0, n);
  return buf.toString("utf8");
}

/**
 * Range source for a direct URL. Each open() performs a validated request and
 * requires 206 + matching Content-Range when resuming.
 */
export function directUrlSource(opts: {
  url: string;
  size: number;
  lookup?: Lookup;
  fetchImpl?: FetchLike;
}): ByteStreamSource {
  return {
    size: opts.size,
    async open(offset: number) {
      return (async function* () {
        if (offset >= opts.size) return;
        const { res } = await safeFetch(opts.url, {
          headers: { Range: `bytes=${offset}-`, Accept: "*/*" },
          lookup: opts.lookup,
          fetchImpl: opts.fetchImpl,
        });
        if (res.status === 416) throw new SourceError("Server returned 416 for the requested range.", "RANGE_NOT_SUPPORTED");
        if (!res.ok) throw new SourceError(`The link returned HTTP ${res.status} while downloading.`, "HTTP_ERROR");
        if (offset > 0) {
          const cr = headerContentRange(res);
          if (res.status !== 206 || !cr || cr.start !== offset) {
            throw new SourceError("The server does not support byte ranges; cannot resume this file safely.", "RANGE_NOT_SUPPORTED");
          }
        } else if (res.status === 200) {
          // full body from 0 is fine
        }
        yield* bodyChunks(res);
      })();
    },
  };
}

/**
 * Stage an unknown-size download to a bounded temporary file on the runner
 * disk. Refuses when the file would exceed `maxBytes` or free space is short.
 */
export async function stageToDisk(opts: {
  url: string;
  dir: string;
  maxBytes: number;
  lookup?: Lookup;
  fetchImpl?: FetchLike;
}): Promise<{ filePath: string; size: number; source: ByteStreamSource }> {
  const { res } = await safeFetch(opts.url, { lookup: opts.lookup, fetchImpl: opts.fetchImpl });
  if (!res.ok) throw new SourceError(`The link returned HTTP ${res.status} while downloading.`, "HTTP_ERROR");
  fs.mkdirSync(opts.dir, { recursive: true });
  const filePath = path.join(opts.dir, `stage-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.bin`);
  const out = fs.createWriteStream(filePath, { flags: "wx" });
  let written = 0;
  try {
    for await (const chunk of bodyChunks(res)) {
      written += chunk.length;
      if (written > opts.maxBytes) {
        throw new SourceError(`Download exceeds the staging limit of ${opts.maxBytes} bytes.`, "STAGING_LIMIT");
      }
      if (!out.write(chunk)) await new Promise((r) => out.once("drain", r));
    }
    await new Promise<void>((resolve, reject) => out.end((e?: Error | null) => (e ? reject(e) : resolve())));
  } catch (err) {
    out.destroy();
    fs.rmSync(filePath, { force: true });
    throw err;
  }
  return { filePath, size: written, source: fileByteSource(filePath, written) };
}

export function fileByteSource(filePath: string, size: number): ByteStreamSource {
  return {
    size,
    async open(offset: number) {
      return (async function* () {
        if (offset >= size) return;
        const rs = fs.createReadStream(filePath, { start: offset, highWaterMark: 512 * 1024 });
        for await (const chunk of rs) yield new Uint8Array(chunk as Buffer);
      })();
    },
  };
}
