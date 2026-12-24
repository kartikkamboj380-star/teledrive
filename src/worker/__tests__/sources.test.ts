import { describe, it, expect } from "vitest";
import {
  safeFetch, probeDirectUrl, deriveFileName, sanitizeFileName, sanitizeRepoPath,
  hfResolveSource, directUrlSource, SourceError, stageToDisk,
} from "../sources";

const publicLookup = async () => ["93.184.216.34"];
const privateLookup = async () => ["10.0.0.7"];

function routeFetch(map: Record<string, (init?: RequestInit) => Response>) {
  const seen: Array<{ url: string; headers: any }> = [];
  const f = (async (input: any, init?: RequestInit) => {
    const url = String(input);
    seen.push({ url, headers: init?.headers });
    const h = map[url];
    if (!h) return new Response("not mapped " + url, { status: 500 });
    return h(init);
  }) as unknown as typeof fetch;
  return { f, seen };
}

describe("safeFetch SSRF and redirects", () => {
  it("blocks a hostname that resolves to a private address", async () => {
    const { f } = routeFetch({});
    await expect(safeFetch("https://files.example.com/a.bin", { lookup: privateLookup, fetchImpl: f }))
      .rejects.toMatchObject({ code: "BLOCKED_ADDRESS" });
  });
  it("blocks a literal metadata IP without any DNS lookup", async () => {
    const { f } = routeFetch({});
    await expect(safeFetch("http://169.254.169.254/latest/meta-data/", { lookup: publicLookup, fetchImpl: f }))
      .rejects.toMatchObject({ code: "BLOCKED_ADDRESS" });
  });
  it("revalidates every redirect target: public -> private is blocked", async () => {
    const { f, seen } = routeFetch({
      "https://a.example.com/x": () => new Response(null, { status: 302, headers: { location: "https://b.example.com/y" } }),
    });
    const lookup = async (h: string) => (h === "b.example.com" ? ["127.0.0.1"] : ["93.184.216.34"]);
    await expect(safeFetch("https://a.example.com/x", { lookup, fetchImpl: f })).rejects.toMatchObject({ code: "BLOCKED_ADDRESS" });
    expect(seen.length).toBe(1); // never contacted the private target
  });
  it("caps the redirect chain", async () => {
    let n = 0;
    const f = (async () => {
      n++;
      return new Response(null, { status: 301, headers: { location: `https://h${n}.example.com/` } });
    }) as unknown as typeof fetch;
    await expect(safeFetch("https://h0.example.com/", { lookup: publicLookup, fetchImpl: f })).rejects.toMatchObject({ code: "TOO_MANY_REDIRECTS" });
  });
  it("never forwards a token on the direct-URL path", async () => {
    const { f, seen } = routeFetch({ "https://files.example.com/a.bin": () => new Response("x", { status: 200 }) });
    await safeFetch("https://files.example.com/a.bin", { lookup: publicLookup, fetchImpl: f });
    expect(JSON.stringify(seen[0].headers ?? {})).not.toContain("Authorization");
  });
});

describe("probeDirectUrl", () => {
  it("rejects an HTML landing page with a clear message", async () => {
    const { f } = routeFetch({
      "https://share.example.com/p": () => new Response("<!doctype html><html></html>", { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
    });
    const err = await probeDirectUrl("https://share.example.com/p", { lookup: publicLookup, fetchImpl: f }).catch((e) => e);
    expect(err).toBeInstanceOf(SourceError);
    expect(err.code).toBe("WEBPAGE_NOT_FILE");
    expect(err.message).toContain("webpage");
  });
  it("reads name, type, size from a 206 range probe", async () => {
    const { f } = routeFetch({
      "https://cdn.example.com/models/tiny.gguf?sig=SECRET": () =>
        new Response(new Uint8Array([1]), {
          status: 206,
          headers: { "content-type": "application/octet-stream", "content-range": "bytes 0-0/1234567", "content-disposition": 'attachment; filename="tiny model.gguf"' },
        }),
    });
    const p = await probeDirectUrl("https://cdn.example.com/models/tiny.gguf?sig=SECRET", { lookup: publicLookup, fetchImpl: f });
    expect(p.size).toBe(1234567);
    expect(p.fileName).toBe("tiny model.gguf");
    expect(p.acceptRanges).toBe(true);
    expect(p.contentType).toBe("application/octet-stream");
  });
  it("reports a non-2xx response as not a downloadable file", async () => {
    const { f } = routeFetch({ "https://x.example.com/a": () => new Response("", { status: 404 }) });
    await expect(probeDirectUrl("https://x.example.com/a", { lookup: publicLookup, fetchImpl: f })).rejects.toMatchObject({ code: "HTTP_ERROR" });
  });
});

describe("range-safe source reads", () => {
  it("hf source refuses to append when resume is requested but Range is ignored", async () => {
    const data = new Uint8Array(100);
    const f = (async () => new Response(data, { status: 200 })) as unknown as typeof fetch;
    const src = hfResolveSource({ url: "https://huggingface.co/x", token: "hf_secret_value_1234567890", size: 100, fetchImpl: f });
    const it = await src.open(10);
    await expect((async () => { for await (const _ of it) { /* drain */ } })()).rejects.toMatchObject({ code: "RANGE_NOT_SUPPORTED" });
  });
  it("direct source reads a full range and yields exact bytes", async () => {
    const data = new Uint8Array(300).map((_, i) => i % 251);
    const f = (async (_u: any, init: any) => {
      const r = init.headers.Range as string;
      const start = Number(r.match(/bytes=(\d+)-/)![1]);
      const body = data.subarray(start);
      return new Response(body, { status: start > 0 ? 206 : 200, headers: start > 0 ? { "content-range": `bytes ${start}-299/300` } : {} });
    }) as unknown as typeof fetch;
    const src = directUrlSource({ url: "https://files.example.com/d.bin", size: 300, lookup: publicLookup, fetchImpl: f });
    const parts: number[] = [];
    for await (const c of await src.open(0)) parts.push(...c);
    expect(parts.length).toBe(300);
    const resumed: number[] = [];
    for await (const c of await src.open(200)) resumed.push(...c);
    expect(resumed.length).toBe(100);
    expect(resumed[0]).toBe(200 % 251);
  });
});

describe("file names and paths", () => {
  it("derives names from Content-Disposition (RFC 5987) before the URL path", () => {
    expect(deriveFileName("attachment; filename*=UTF-8''my%20file%C3%A9.zip", "https://x/y/zzz")).toBe("my fileé.zip");
    expect(deriveFileName(null, "https://x.example.com/path/data%20set.csv?x=1")).toBe("data set.csv");
  });
  it("sanitizes separators, control characters and reserved names", () => {
    expect(sanitizeFileName("../../etc/passwd")).not.toContain("/");
    expect(sanitizeFileName("..")).toBe("_");
    expect(sanitizeFileName("CON.txt")).toBe("_CON.txt");
    expect(sanitizeFileName("a\u0000b\u0007c.bin")).toBe("abc.bin");
    expect(sanitizeFileName("x".repeat(400) + ".gguf").endsWith(".gguf")).toBe(true);
    expect(sanitizeFileName("")).toBe("download.bin");
  });
  it("keeps folders in repository paths but rejects traversal", () => {
    expect(sanitizeRepoPath("a/b/c.txt")).toBe("a/b/c.txt");
    expect(() => sanitizeRepoPath("a/../../b")).toThrow(SourceError);
  });
});

describe("stageToDisk", () => {
  it("enforces the staging limit and removes the partial file", async () => {
    const { mkdtempSync, readdirSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(tmpdir() + "/stage-");
    const f = (async () => new Response(new Uint8Array(5000), { status: 200 })) as unknown as typeof fetch;
    await expect(stageToDisk({ url: "https://files.example.com/big", dir, maxBytes: 1000, lookup: publicLookup, fetchImpl: f }))
      .rejects.toMatchObject({ code: "STAGING_LIMIT" });
    expect(readdirSync(dir).length).toBe(0);
  });
  it("stages within the limit and reads back exact bytes", async () => {
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(tmpdir() + "/stage-");
    const data = new Uint8Array(3000).map((_, i) => (i * 7) & 0xff);
    const f = (async () => new Response(data, { status: 200 })) as unknown as typeof fetch;
    const st = await stageToDisk({ url: "https://files.example.com/ok", dir, maxBytes: 10000, lookup: publicLookup, fetchImpl: f });
    expect(st.size).toBe(3000);
    const back: number[] = [];
    for await (const c of await st.source.open(0)) back.push(...c);
    expect(Buffer.from(back).equals(Buffer.from(data))).toBe(true);
  });
});
