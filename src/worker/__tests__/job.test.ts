import { describe, it, expect } from "vitest";
import { runJob, type JobDeps, type JobEnv, emptyDirectories } from "../job";
import { MemoryStatusStore } from "../statusStore";
import { makeFakeTelegram, randomBytes, sha256Hex, gitBlobSha1 } from "./transferFake";
import type { HfTreeEntry } from "../../lib/hf/client";
import type { JobStatus } from "../../lib/hf/jobTypes";
import { probeDirectUrl } from "../sources";

const COMMIT = "9".repeat(40);
const publicLookup = async () => ["93.184.216.34"];

interface RepoFile { data: Uint8Array; lfs?: boolean; resolveStatus?: number }

/** Fake Hugging Face Hub: repo info, revision, paginated recursive tree, resolve with Range. */
function fakeHub(opts: { type?: "model" | "dataset" | "space"; owner: string; name: string; files: Record<string, RepoFile>; token?: string; pageSize?: number; denyToken?: boolean }) {
  const base = `${opts.type ?? "model"}s/${opts.owner}/${opts.name}`; // API base (/api/models/...)
  const webBase = (opts.type ?? "model") === "model" ? `${opts.owner}/${opts.name}` : base; // web download base
  const pageSize = opts.pageSize ?? 2;
  const calls: string[] = [];
  const fetchImpl = (async (input: any, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(url.toString());
    const auth = (init?.headers as any)?.Authorization ?? (init?.headers as any)?.authorization;
    if (url.hostname === "huggingface.co" && url.pathname === `/api/${base}`) {
      if (opts.denyToken && auth) return new Response("", { status: 401 });
      return new Response(JSON.stringify({ id: `${opts.owner}/${opts.name}`, sha: COMMIT, private: false }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.hostname === "huggingface.co" && url.pathname === `/api/${base}/revision/main`) {
      return new Response(JSON.stringify({ sha: COMMIT }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.hostname === "huggingface.co" && url.pathname.startsWith(`/api/${base}/tree/`)) {
      const cursor = Number(url.searchParams.get("cursor") ?? "0");
      const all: any[] = [];
      const dirs = new Set<string>();
      for (const [p, f] of Object.entries(opts.files)) {
        all.push({ type: "file", path: p, oid: gitBlobSha1(f.data), size: f.data.length, ...(f.lfs ? { lfs: { oid: sha256Hex(f.data), size: f.data.length } } : {}) });
        const parts = p.split("/");
        for (let i = 1; i < parts.length; i++) dirs.add(parts.slice(0, i).join("/"));
      }
      for (const d of dirs) all.push({ type: "directory", path: d, oid: "0".repeat(40), size: 0 });
      const page = all.slice(cursor, cursor + pageSize);
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (cursor + pageSize < all.length) {
        headers.link = `<${url.origin}${url.pathname}?recursive=true&cursor=${cursor + pageSize}>; rel="next"`;
      }
      return new Response(JSON.stringify(page), { status: 200, headers });
    }
    if (url.hostname === "huggingface.co" && url.pathname.startsWith(`/${webBase}/resolve/${COMMIT}/`)) {
      const rel = decodeURIComponent(url.pathname.slice(`/${webBase}/resolve/${COMMIT}/`.length));
      const f = opts.files[rel];
      if (!f || f.resolveStatus) return new Response("", { status: f?.resolveStatus ?? 404 });
      const range = (init?.headers as any)?.Range ?? (init?.headers as any)?.range;
      const total = f.data.length;
      if (range) {
        const m = String(range).match(/bytes=(\d+)-(\d*)/)!;
        const start = Number(m[1]);
        const end = m[2] ? Math.min(Number(m[2]), total - 1) : total - 1;
        if (start >= total) return new Response("", { status: 416 });
        return new Response(f.data.subarray(start, end + 1) as unknown as BodyInit, { status: 206, headers: { "content-range": `bytes ${start}-${end}/${total}`, "accept-ranges": "bytes" } });
      }
      return new Response(f.data as unknown as BodyInit, { status: 200, headers: { "content-length": String(total), "accept-ranges": "bytes" } });
    }
    return new Response("unmapped " + url.toString(), { status: 500 });
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function env(over: Partial<JobEnv>): JobEnv {
  return {
    mode: "import-repo",
    jobId: "job-testrun-0001",
    sourceUrl: "https://huggingface.co/o/r",
    destinationFolder: "/Hugging Face",
    hfTokens: [],
    hfTokenIndex: 0,
    scope: "repo",
    concurrency: 2,
    stageDir: "/tmp",
    stageMaxBytes: 1 << 30,
    ...over,
  };
}

function deps(e: JobEnv, fetchImpl: typeof fetch, store = new MemoryStatusStore(), tg = makeFakeTelegram()) {
  const d: JobDeps = {
    env: e,
    store,
    fetchImpl,
    lookup: publicLookup,
    telegram: { client: tg.client, requests: tg.requests, channelPeer: "-1001" },
    sleep: async () => {},
    now: () => Date.now(),
    controlPollMs: 1e9,
    statusIntervalMs: 0,
  };
  return { d, store, tg };
}

const repoFiles = (): Record<string, RepoFile> => ({
  "README.md": { data: new TextEncoder().encode("# Demo model\n") },
  "config.json": { data: new TextEncoder().encode('{"a":1}') },
  "weights/model-00001.safetensors": { data: randomBytes(700_000, 3), lfs: true },
  "weights/shards/model-00002.safetensors": { data: randomBytes(123_457, 4), lfs: true },
  ".gitattributes": { data: new TextEncoder().encode("*.safetensors filter=lfs\n") },
  "tokenizer/vocab.txt": { data: randomBytes(5_000, 5) },
});

describe("detect-repo: complete manifest from all pages", () => {
  it("lists every file across pages, pins the commit and marks the listing complete", async () => {
    const hub = fakeHub({ owner: "o", name: "r", files: repoFiles(), pageSize: 2 });
    const { d, store } = deps(env({ mode: "detect-repo" }), hub.fetchImpl);
    const st = await runJob(d);
    expect(st.state).toBe("detected");
    expect(st.listingComplete).toBe(true);
    expect(st.listingPages).toBeGreaterThan(2);
    expect(st.totalFiles).toBe(6);
    expect(st.repo?.commitSha).toBe(COMMIT);
    expect(st.files.map((f) => f.path).sort()).toEqual(Object.keys(repoFiles()).sort());
    expect(st.emptyDirectories).toEqual([]);
    expect((await store.read(st.jobId))?.state).toBe("detected");
  });
});

describe("import-repo: every file, exact bytes, verified", () => {
  it("imports all files with nested folder paths and reconstructs each one from Telegram exactly", async () => {
    const files = repoFiles();
    const hub = fakeHub({ owner: "o", name: "r", files, pageSize: 3 });
    const { d, tg } = deps(env({}), hub.fetchImpl);
    const st = await runJob(d);
    expect(st.state).toBe("complete");
    expect(st.completedFiles).toBe(6);
    expect(st.failedFiles).toBe(0);
    expect(st.totalFiles).toBe(Object.keys(files).length);
    for (const rec of st.files) {
      expect(rec.state).toBe("complete");
      const pieces = rec.telegramMessageIds.map((id) => tg.messages.get(id)!.bytes);
      const joined = Buffer.concat(pieces.map((p) => Buffer.from(p)));
      expect(joined.equals(Buffer.from(files[rec.path].data))).toBe(true);
      const cap = tg.messages.get(rec.telegramMessageIds[0])!.caption;
      expect(cap).toContain("teledrive_file:");
      expect(cap).toContain("/Hugging Face/o--r");
    }
    // LFS file was verified with its sha256; plain file with git blob sha1.
    const lfs = st.files.find((f) => f.path === "weights/model-00001.safetensors")!;
    expect(lfs.expected?.algorithm).toBe("sha256");
    expect(lfs.sha256).toBe(sha256Hex(files["weights/model-00001.safetensors"].data));
    const plain = st.files.find((f) => f.path === "config.json")!;
    expect(plain.expected?.algorithm).toBe("git-blob-sha1");
    expect(plain.expected?.value).toBe(gitBlobSha1(files["config.json"].data));
  });

  it("marks a missing file failed and the job partial instead of claiming success", async () => {
    const files = repoFiles();
    files["broken.bin"] = { data: randomBytes(1000, 9), resolveStatus: 404 };
    const hub = fakeHub({ owner: "o", name: "r", files });
    const { d } = deps(env({}), hub.fetchImpl);
    const st = await runJob(d);
    expect(st.state).toBe("partial");
    const broken = st.files.find((f) => f.path === "broken.bin")!;
    expect(broken.state).toBe("failed");
    expect(broken.error).toContain("404");
    expect(st.completedFiles).toBe(Object.keys(files).length - 1);
  });

  it("reports a rejected token as a structured failure without transferring anything", async () => {
    const hub = fakeHub({ owner: "o", name: "r", files: repoFiles(), denyToken: true });
    const { d, tg } = deps(env({ hfTokens: ["hf_bad_token_value_123456789"] }), hub.fetchImpl);
    const st = await runJob(d);
    expect(st.state).toBe("failed");
    expect(st.error?.code).toBe("TOKEN_REJECTED");
    expect(st.error?.stage).toBe("resolving_repository");
    expect(tg.invokeCount).toBe(0);
    expect(JSON.stringify(st)).not.toContain("hf_bad_token_value");
  });

  it("does nothing when the job id already finished (duplicate dispatch protection)", async () => {
    const hub = fakeHub({ owner: "o", name: "r", files: repoFiles() });
    const { d, tg, store } = deps(env({}), hub.fetchImpl);
    await runJob(d);
    const invokes = tg.invokeCount;
    const again = await runJob(d);
    expect(again.state).toBe("complete");
    expect(tg.invokeCount).toBe(invokes);
    expect(store.statuses.length).toBeGreaterThan(0);
  });

  it("pause stops at a boundary, keeps the checkpoint, and a re-run completes without re-uploading finished files", async () => {
    const files = repoFiles();
    const hub = fakeHub({ owner: "o", name: "r", files });
    const store = new MemoryStatusStore();
    const tg = makeFakeTelegram();
    const { d } = deps(env({ concurrency: 1 }), hub.fetchImpl, store, tg);
    // Ask for pause as soon as the first file has been stored.
    let stored = 0;
    const origWrite = store.write.bind(store);
    store.write = async (s: JobStatus) => {
      await origWrite(s);
      if (s.files.filter((f) => f.state === "complete").length >= 1 && stored === 0) {
        stored = 1;
        store.controls.set("job-testrun-0001", { action: "pause", requestedAt: Date.now() });
      }
    };
    const first = await runJob({ ...d, controlPollMs: 0 });
    expect(first.state).toBe("paused");
    expect(first.completedFiles).toBeGreaterThanOrEqual(1);
    expect(first.completedFiles).toBeLessThan(Object.keys(files).length);

    store.controls.delete("job-testrun-0001");
    store.write = origWrite;
    const invokesBefore = tg.invokeCount;
    const done = await runJob({ ...d, controlPollMs: 1e9 });
    expect(done.state).toBe("complete");
    expect(done.completedFiles).toBe(Object.keys(files).length);
    // Files completed before the pause were not uploaded again.
    const completedBefore = first.files.filter((f) => f.state === "complete").map((f) => f.path);
    for (const p of completedBefore) {
      const rec = done.files.find((f) => f.path === p)!;
      expect(rec.attempts).toBe(1);
    }
    expect(tg.invokeCount).toBeGreaterThan(invokesBefore);
  });
});

describe("file selection: only the chosen files are imported", () => {
  const selFiles = (): Record<string, RepoFile> => ({
    "README.md": { data: new TextEncoder().encode("# Demo\n") },
    "config.json": { data: new TextEncoder().encode('{"a":1}') },
    "weights/model-00001.safetensors": { data: randomBytes(300_000, 11), lfs: true },
    "tokenizer/vocab.txt": { data: randomBytes(4_000, 12) },
  });

  it("imports exactly the selected paths, keeps folder structure, and pins the chosen commit", async () => {
    const files = selFiles();
    const hub = fakeHub({ owner: "o", name: "r", files, pageSize: 2 });
    const store = new MemoryStatusStore();
    store.selections.set("job-testrun-0001", { commitSha: COMMIT, paths: ["weights/model-00001.safetensors", "config.json"] });
    const { d, tg } = deps(env({}), hub.fetchImpl, store);
    const st = await runJob(d);
    expect(st.state).toBe("complete");
    expect(st.files.map((f) => f.path).sort()).toEqual(["config.json", "weights/model-00001.safetensors"]);
    expect(st.totalFiles).toBe(2);
    expect(st.repo?.commitSha).toBe(COMMIT);
    // The unselected files are never fetched from Hugging Face.
    expect(hub.calls.some((u) => u.includes("README.md") && u.includes("/resolve/"))).toBe(false);
    expect(hub.calls.some((u) => u.includes("tokenizer/vocab.txt") && u.includes("/resolve/"))).toBe(false);
    const rec = st.files.find((f) => f.path === "weights/model-00001.safetensors")!;
    const joined = Buffer.concat(rec.telegramMessageIds.map((id) => Buffer.from(tg.messages.get(id)!.bytes)));
    expect(joined.equals(Buffer.from(files["weights/model-00001.safetensors"].data))).toBe(true);
  });

  it("records a selected path that is missing from the repository as failed and the job as partial", async () => {
    const hub = fakeHub({ owner: "o", name: "r", files: selFiles() });
    const store = new MemoryStatusStore();
    store.selections.set("job-testrun-0001", { commitSha: COMMIT, paths: ["config.json", "does/not-exist.bin"] });
    const { d } = deps(env({}), hub.fetchImpl, store);
    const st = await runJob(d);
    expect(st.state).toBe("partial");
    expect(st.completedFiles).toBe(1);
    const missing = st.files.find((f) => f.path === "does/not-exist.bin");
    expect(missing?.state).toBe("failed");
    expect(st.failedFiles).toBeGreaterThanOrEqual(1);
  });

  it("fails the job without transferring anything when the selection is empty", async () => {
    const hub = fakeHub({ owner: "o", name: "r", files: selFiles() });
    const store = new MemoryStatusStore();
    store.selections.set("job-testrun-0001", { paths: [] });
    const { d, tg } = deps(env({}), hub.fetchImpl, store);
    const st = await runJob(d);
    expect(st.state).toBe("failed");
    expect(st.error?.message).toMatch(/No files were selected/);
    expect(tg.messages.size).toBe(0);
  });

  it("rejects a malformed selection (non-string path) before any transfer", async () => {
    const hub = fakeHub({ owner: "o", name: "r", files: selFiles() });
    const store = new MemoryStatusStore();
    store.selections.set("job-testrun-0001", { paths: [42 as unknown as string] });
    const { d, tg } = deps(env({}), hub.fetchImpl, store);
    const st = await runJob(d);
    expect(st.state).toBe("failed");
    expect(st.error?.message).toMatch(/malformed/);
    expect(tg.messages.size).toBe(0);
  });

  it("rejects a malformed pinned commit", async () => {
    const hub = fakeHub({ owner: "o", name: "r", files: selFiles() });
    const store = new MemoryStatusStore();
    store.selections.set("job-testrun-0001", { commitSha: "main", paths: ["config.json"] });
    const { d, tg } = deps(env({}), hub.fetchImpl, store);
    const st = await runJob(d);
    expect(st.state).toBe("failed");
    expect(st.error?.message).toMatch(/commit is malformed/);
    expect(tg.messages.size).toBe(0);
  });
});

describe("direct URL import", () => {
  it("rejects a webpage that is not a file", async () => {
    const fetchImpl = (async () => new Response("<!doctype html><html></html>", { status: 200, headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
    const { d, tg } = deps(env({ mode: "import-direct", sourceUrl: "https://share.example.com/p" }), fetchImpl);
    const st = await runJob(d);
    expect(st.state).toBe("failed");
    expect(st.error?.code).toBe("WEBPAGE_NOT_FILE");
    expect(tg.invokeCount).toBe(0);
  });

  it("imports a file with a redirect and verifies the stored bytes", async () => {
    const data = randomBytes(300_000, 42);
    const fetchImpl = (async (input: any, init?: any) => {
      const u = String(input);
      if (u === "https://short.example.com/x") return new Response(null, { status: 302, headers: { location: "https://cdn.example.com/files/data%20set.csv?sig=SECRET" } });
      if (u.startsWith("https://cdn.example.com/files/data%20set.csv")) {
        const range = init?.headers?.Range as string | undefined;
        if (range) {
          const start = Number(range.match(/bytes=(\d+)-/)![1]);
          return new Response(data.subarray(start) as unknown as BodyInit, { status: start ? 206 : 206, headers: { "content-range": `bytes ${start}-${data.length - 1}/${data.length}`, "content-type": "text/csv", "content-disposition": "attachment; filename=\"data set.csv\"" } });
        }
        return new Response(data as unknown as BodyInit, { status: 200, headers: { "content-type": "text/csv", "content-length": String(data.length) } });
      }
      return new Response("", { status: 500 });
    }) as unknown as typeof fetch;
    const { d, tg } = deps(env({ mode: "import-direct", sourceUrl: "https://short.example.com/x" }), fetchImpl);
    const st = await runJob(d);
    expect(st.state).toBe("complete");
    expect(st.file?.name).toBe("data set.csv");
    const rec = st.files[0];
    const joined = Buffer.concat(rec.telegramMessageIds.map((id) => Buffer.from(tg.messages.get(id)!.bytes)));
    expect(joined.equals(Buffer.from(data))).toBe(true);
    expect(tg.messages.get(rec.telegramMessageIds[0])!.caption).toContain("/Hugging Face/direct");
    expect(JSON.stringify(st)).not.toContain("SECRET");
  });

  it("probe rejects a URL that resolves to a private host", async () => {
    const fetchImpl = (async () => new Response("x", { status: 200 })) as unknown as typeof fetch;
    await expect(probeDirectUrl("https://internal.example.com/a", { fetchImpl, lookup: async () => ["10.0.0.5"] })).rejects.toMatchObject({ code: "BLOCKED_ADDRESS" });
  });
});

describe("helpers", () => {
  it("lists directories that contain no files", () => {
    const entries: HfTreeEntry[] = [
      { path: "a", type: "directory", size: 0, oid: "" },
      { path: "a/b", type: "directory", size: 0, oid: "" },
      { path: "a/b/c.txt", type: "file", size: 1, oid: "" },
      { path: "empty", type: "directory", size: 0, oid: "" },
    ];
    expect(emptyDirectories(entries)).toEqual(["empty"]);
  });
});
