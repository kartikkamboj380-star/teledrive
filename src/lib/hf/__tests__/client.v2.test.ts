import { describe, it, expect } from "vitest";
import { parseHfUrlDetailed, listRepositoryTree, resolveRepositoryType, parseNextLink, resolveRevision, HfError } from "../client";

type Route = (url: string, init?: RequestInit) => Response | Promise<Response>;
function fakeFetch(routes: Route) {
  const calls: string[] = [];
  const f = (async (input: any, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    return routes(url, init);
  }) as unknown as typeof fetch;
  return { f, calls };
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("parseHfUrlDetailed", () => {
  it("parses model, dataset and space URLs", () => {
    expect(parseHfUrlDetailed("https://huggingface.co/owner/repo")).toMatchObject({ ok: true, ref: { type: "model", owner: "owner", name: "repo" } });
    expect(parseHfUrlDetailed("https://huggingface.co/datasets/o/d")).toMatchObject({ ok: true, ref: { type: "dataset", owner: "o", name: "d" } });
    expect(parseHfUrlDetailed("https://huggingface.co/spaces/o/s")).toMatchObject({ ok: true, ref: { type: "space", owner: "o", name: "s" } });
  });
  it("parses tree and blob variants with branch, commit and sub-path", () => {
    const tree = parseHfUrlDetailed("https://huggingface.co/owner/repo/tree/main/sub%20dir/x");
    expect(tree).toMatchObject({ ok: true, kind: "tree", ref: { revision: "main", subPath: "sub dir/x" } });
    const blob = parseHfUrlDetailed("https://huggingface.co/datasets/o/d/blob/v1.0/data/a.parquet");
    expect(blob).toMatchObject({ ok: true, kind: "file", ref: { type: "dataset", revision: "v1.0", subPath: "data/a.parquet" } });
    const sha = "a".repeat(40);
    expect(parseHfUrlDetailed(`https://hf.co/o/r/tree/${sha}`)).toMatchObject({ ok: true, ref: { revision: sha } });
  });
  it("rejects malformed and foreign URLs with a reason", () => {
    expect(parseHfUrlDetailed("")).toMatchObject({ ok: false });
    expect(parseHfUrlDetailed("http://huggingface.co/o/r")).toMatchObject({ ok: false });
    expect(parseHfUrlDetailed("https://example.com/o/r")).toMatchObject({ ok: false });
    expect(parseHfUrlDetailed("https://huggingface.co/o")).toMatchObject({ ok: false });
    expect(parseHfUrlDetailed("https://huggingface.co/o/r/tree")).toMatchObject({ ok: false });
    expect(parseHfUrlDetailed("https://huggingface.co/o/r/../../x")).toMatchObject({ ok: false });
    expect(parseHfUrlDetailed("https://huggingface.co/o/r/%E0%A4%A")).toMatchObject({ ok: false });
  });
});

describe("parseNextLink", () => {
  it("extracts rel=next from a Link header", () => {
    const link = '<https://huggingface.co/api/models/o/r/tree/abc?cursor=2>; rel="next", <https://x/prev>; rel="prev"';
    expect(parseNextLink(link, "https://huggingface.co/")).toBe("https://huggingface.co/api/models/o/r/tree/abc?cursor=2");
    expect(parseNextLink(null, "https://x/")).toBeNull();
  });
});

describe("listRepositoryTree follows every page", () => {
  it("lists nested folders across 3 pages and returns the complete file set", async () => {
    const sha = "b".repeat(40);
    const p1 = "https://huggingface.co/api/models/o/r/tree/" + sha + "?recursive=true&cursor=p2";
    const p2 = "https://huggingface.co/api/models/o/r/tree/" + sha + "?recursive=true&cursor=p3";
    const { f, calls } = fakeFetch((url) => {
      if (url.includes("cursor=p2")) return json([{ type: "file", path: "sub/a.bin", size: 5, oid: "1" }], 200, { link: `<${p2}>; rel="next"` });
      if (url.includes("cursor=p3")) return json([{ type: "file", path: "sub/deeper/b.safetensors", size: 9, oid: "2", lfs: { oid: "f".repeat(64), size: 900 } }, { type: "directory", path: "sub/deeper", size: 0, oid: "3" }]);
      return json([{ type: "file", path: "README.md", size: 3, oid: "4" }, { type: "directory", path: "sub", size: 0, oid: "5" }], 200, { link: `<${p1}>; rel="next"` });
    });
    const ref = { type: "model" as const, owner: "o", name: "r", fullName: "o/r" };
    const { entries, pages } = await listRepositoryTree(ref, sha, { fetchImpl: f });
    expect(pages).toBe(3);
    expect(calls.length).toBe(3);
    const files = entries.filter((e) => e.type === "file").map((e) => e.path);
    expect(files).toEqual(["README.md", "sub/a.bin", "sub/deeper/b.safetensors"]);
    const lfs = entries.find((e) => e.path === "sub/deeper/b.safetensors")!;
    expect(lfs.lfsSize).toBe(900);
    expect(lfs.lfsOid).toHaveLength(64);
  });

  it("fails with a structured error on a network failure instead of returning a partial list", async () => {
    const f = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    const ref = { type: "model" as const, owner: "o", name: "r", fullName: "o/r" };
    await expect(listRepositoryTree(ref, "c".repeat(40), { fetchImpl: f, maxAttempts: 2, sleep: async () => {} })).rejects.toMatchObject({ code: "NETWORK", retryable: true });
  });
});

describe("resolveRepositoryType error mapping", () => {
  const ref = { type: "model" as const, owner: "o", name: "r", fullName: "o/r" };
  it("probes model, dataset, space and returns the one that exists", async () => {
    const { f, calls } = fakeFetch((url) => (url.includes("/datasets/") ? json({ id: "o/r", sha: "d".repeat(40) }) : new Response("", { status: 404 })));
    const r = await resolveRepositoryType(ref, { fetchImpl: f });
    expect(r.type).toBe("dataset");
    expect(calls.length).toBe(2);
  });
  it("does NOT report a network failure as 'not found'", async () => {
    const f = (async () => {
      throw new TypeError("Failed to fetch");
    }) as unknown as typeof fetch;
    const err = await resolveRepositoryType(ref, { fetchImpl: f, maxAttempts: 2, sleep: async () => {} }).catch((e) => e);
    expect(err).toBeInstanceOf(HfError);
    expect(err.code).toBe("NETWORK");
    expect(err.message).not.toMatch(/not found/i);
  });
  it("reports a rejected token as TOKEN_REJECTED and does not retry it", async () => {
    const { f, calls } = fakeFetch(() => new Response("", { status: 401 }));
    await expect(resolveRepositoryType(ref, { fetchImpl: f, token: "hf_x" })).rejects.toMatchObject({ code: "TOKEN_REJECTED" });
    expect(calls.length).toBe(1);
  });
  it("asks for a token when a repository is gated and no token was given", async () => {
    const { f } = fakeFetch(() => new Response("", { status: 403 }));
    await expect(resolveRepositoryType(ref, { fetchImpl: f })).rejects.toMatchObject({ code: "ACCESS_DENIED" });
  });
  it("retries 429 with Retry-After and then succeeds", async () => {
    let n = 0;
    const { f } = fakeFetch(() => {
      n++;
      if (n === 1) return new Response("", { status: 429, headers: { "retry-after": "0" } });
      return json({ id: "o/r", sha: "e".repeat(40) });
    });
    const r = await resolveRepositoryType(ref, { fetchImpl: f });
    expect(r.type).toBe("model");
    expect(n).toBe(2);
  });
});

describe("resolveRevision", () => {
  it("resolves a branch via the /revision endpoint to a 40-char sha", async () => {
    const sha = "c".repeat(40);
    const { f, calls } = fakeFetch(() => json({ sha }));
    const ref = { type: "dataset" as const, owner: "o", name: "d", fullName: "o/d" };
    expect(await resolveRevision(ref, "main", { fetchImpl: f })).toBe(sha);
    expect(calls[0]).toContain("/api/datasets/o/d/revision/main");
  });
});
