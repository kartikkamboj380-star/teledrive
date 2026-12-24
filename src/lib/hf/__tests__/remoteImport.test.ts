import { describe, it, expect, vi, afterEach } from "vitest";
import {
  RemoteJobError,
  newJobId,
  readJobStatus,
  submitRemoteJob,
  writeControl,
  type RemoteConfig,
} from "../remoteImport";

const cfg: RemoteConfig = { token: "gh_test_token", owner: "acme", repo: "tele", ref: "main", channelId: "-1001234" };

function mockFetch(handler: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (u: string, init: RequestInit) => {
    calls.push({ url: String(u), init });
    return handler(String(u), init);
  }));
  return calls;
}

afterEach(() => vi.unstubAllGlobals());

describe("remoteImport (phone side, remote-only)", () => {
  it("newJobId returns a valid, unique job id", () => {
    const a = newJobId();
    const b = newJobId();
    expect(a).toMatch(/^job-[a-f0-9]{24}$/);
    expect(a).not.toBe(b);
  });

  it("dispatches the workflow with no secret inputs", async () => {
    const calls = mockFetch(() => new Response(null, { status: 204 }));
    await submitRemoteJob(cfg, { mode: "import-repo", jobId: "job-abcdef0123", sourceUrl: "https://huggingface.co/o/r", destinationFolder: "/Hugging Face" });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("https://api.github.com/repos/acme/tele/actions/workflows/hf-import.yml/dispatches");
    const body = JSON.parse(String(calls[0].init.body));
    expect(body.ref).toBe("main");
    expect(body.inputs.import_scope).toBe("repo");
    expect(Object.keys(body.inputs).sort()).toEqual(
      ["destination_folder", "hf_token_index", "import_scope", "job_id", "mode", "source_url", "telegram_channel_id"].sort()
    );
    const raw = JSON.stringify(body);
    expect(raw).not.toContain("gh_test_token");
    expect(raw).not.toMatch(/session|api_hash|HF_TOKENS/i);
  });

  it("reports a missing workflow (404) as WORKFLOW_NOT_AVAILABLE and does not claim the job started", async () => {
    mockFetch(() => new Response("not found", { status: 404 }));
    await expect(
      submitRemoteJob(cfg, { mode: "detect-repo", jobId: "job-abcdef0123", sourceUrl: "https://huggingface.co/o/r", destinationFolder: "/x" })
    ).rejects.toMatchObject({ code: "WORKFLOW_NOT_AVAILABLE" });
  });

  it("reads status with the raw media type so large files are not truncated", async () => {
    const status = { jobId: "job-abcdef0123", state: "running" };
    const calls = mockFetch(() => new Response(JSON.stringify(status), { status: 200 }));
    const got = await readJobStatus(cfg, "job-abcdef0123");
    expect(got?.state).toBe("running");
    expect(calls[0].url).toContain("ref=teledrive-jobs");
    expect((calls[0].init.headers as Record<string, string>).Accept).toBe("application/vnd.github.raw");
  });

  it("returns null while the worker has not written a status yet", async () => {
    mockFetch(() => new Response("", { status: 404 }));
    expect(await readJobStatus(cfg, "job-abcdef0123")).toBeNull();
  });

  it("writes a control file with the current sha so the update is accepted", async () => {
    const calls = mockFetch((_url, init) => {
      if (init.method === "PUT") return new Response("{}", { status: 200 });
      return new Response(JSON.stringify({ sha: "abc123" }), { status: 200 });
    });
    await writeControl(cfg, "job-abcdef0123", "pause");
    const put = calls.find((c) => c.init.method === "PUT")!;
    const body = JSON.parse(String(put.init.body));
    expect(body.sha).toBe("abc123");
    expect(body.branch).toBe("teledrive-jobs");
    expect(put.url).toContain("control/job-abcdef0123.json");
    const decoded = JSON.parse(decodeURIComponent(escape(atob(body.content))));
    expect(decoded.action).toBe("pause");
  });

  it("surfaces a failed control write as an error rather than silently succeeding", async () => {
    mockFetch((_u, init) => (init.method === "PUT" ? new Response("", { status: 409 }) : new Response("", { status: 404 })));
    await expect(writeControl(cfg, "job-abcdef0123", "cancel")).rejects.toBeInstanceOf(RemoteJobError);
  });
});

describe("getDownloadUrl web paths", () => {
  it("omits the type prefix for models and keeps it for datasets and spaces", async () => {
    const { getDownloadUrl } = await import("../client");
    expect(getDownloadUrl("model", "AtomicChat", "Muse", "a".repeat(40), "LICENSE")).toBe(
      `https://huggingface.co/AtomicChat/Muse/resolve/${"a".repeat(40)}/LICENSE`
    );
    expect(getDownloadUrl("dataset", "o", "d", "b".repeat(40), "x/y.csv")).toBe(
      `https://huggingface.co/datasets/o/d/resolve/${"b".repeat(40)}/x/y.csv`
    );
    expect(getDownloadUrl("space", "o", "s", "c".repeat(40), "app.py")).toBe(
      `https://huggingface.co/spaces/o/s/resolve/${"c".repeat(40)}/app.py`
    );
  });
});
