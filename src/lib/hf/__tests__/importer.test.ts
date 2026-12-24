import { describe, expect, it, vi, beforeEach } from "vitest";

const storage = new Map<string, string>();
vi.stubGlobal(
  "localStorage",
  {
    getItem: (k: string) => storage.get(k) ?? null,
    setItem: (k: string, v: string) => storage.set(k, v),
    removeItem: (k: string) => storage.delete(k),
    clear: () => storage.clear(),
  } as unknown as Storage
);

const {
  resolveTypeMock,
  infoMock,
  resolveRevMock,
  listTreeMock,
  uploadMock,
  commitMock,
  scheduleMock,
  getSecretMock,
} = vi.hoisted(() => ({
  resolveTypeMock: vi.fn(),
  infoMock: vi.fn(),
  resolveRevMock: vi.fn(),
  listTreeMock: vi.fn(),
  uploadMock: vi.fn(),
  commitMock: vi.fn(),
  scheduleMock: vi.fn(),
  getSecretMock: vi.fn(),
}));

vi.mock("../client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../client")>();
  return {
    ...actual,
    resolveRepositoryType: resolveTypeMock,
    getRepositoryInfo: infoMock,
    resolveRevision: resolveRevMock,
    listRepositoryTree: listTreeMock,
    parseHfUrl: vi.fn((url: string) => {
      let m = url.match(
        /huggingface\.co\/(?:models|datasets|spaces)?\/([^/]+)\/([^/]+)/
      );
      if (!m) {
        m = url.match(/huggingface\.co\/([^/]+)\/([^/]+)/);
      }
      if (!m) return null;
      return {
        type: "model",
        owner: m[1],
        name: m[2],
        fullName: `${m[1]}/${m[2]}`,
        revision: undefined,
      };
    }),
  };
});

vi.mock("@/lib/telegram/uploader", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/telegram/uploader")>();
  return {
    ...actual,
    uploadFileToTelegram: uploadMock,
  };
});

vi.mock("@/lib/upload/uploadManager", () => ({
  commitUploadedFile: commitMock,
  scheduleUploadIndexSave: scheduleMock,
}));

vi.mock("@/lib/secure/vault", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/secure/vault")>();
  return {
    ...actual,
    getSecret: getSecretMock,
    saveSecret: vi.fn(),
    deleteSecret: vi.fn(),
  };
});

import { HfImportJob } from "../importer";
import { HfTreeEntry } from "../client";

beforeEach(() => {
  vi.resetAllMocks();
  storage.clear();
  getSecretMock.mockResolvedValue("channel-123");
  resolveTypeMock.mockResolvedValue("model");
  infoMock.mockResolvedValue({
    id: "owner/demo-model",
    owner: "owner",
    name: "demo-model",
    description: null,
    tags: [],
    pipelineTag: null,
    library: null,
    downloads: null,
    likes: null,
    private: false,
    gated: false,
    defaultBranch: "main",
    sha: null,
  });
  resolveRevMock.mockResolvedValue("abc123commit");
  listTreeMock.mockResolvedValue({
    entries: [
      { path: "README.md", size: 100, type: "file" } as HfTreeEntry,
      {
        path: "config.json",
        size: 200,
        type: "file",
        lfsSize: undefined,
        lfsOid: undefined,
      } as HfTreeEntry,
      {
        path: "model.safetensors",
        size: 99,
        lfsSize: 5_000_000,
        lfsOid: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
        type: "file",
      } as HfTreeEntry,
    ],
    truncated: false,
  });
  uploadMock.mockResolvedValue({
    message: { id: 777 },
    hash: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
    segments: [{ messageId: 777, size: 5_000_000 }],
  });
  commitMock.mockResolvedValue([]);
});

describe("HfImportJob", () => {
  it("imports all files, verifies size + hash, and records a manifest", async () => {
    const job = await HfImportJob.create("https://huggingface.co/owner/demo-model");
    const manifest = await job.run();

    expect(resolveTypeMock).toHaveBeenCalled();
    expect(resolveRevMock).toHaveBeenCalledWith(
      expect.objectContaining({ type: "model", owner: "owner", name: "demo-model" }),
      "main",
      expect.anything()
    );
    expect(uploadMock).toHaveBeenCalledTimes(3);
    for (const call of uploadMock.mock.calls) {
      const opts = call[9];
      expect(opts.checkpointKey).toContain("hf-import:");
      expect(opts.abortSignal).toBeDefined();
      expect(call[7]).toBe(true); // hash
    }
    const lfsCall = uploadMock.mock.calls.find((c) => c[2] === 5_000_000);
    expect(lfsCall).toBeTruthy();

    expect(manifest.state).toBe("completed");
    expect(manifest.totalFiles).toBe(3);
    expect(manifest.completedFiles).toBe(3);
    expect(manifest.failedFiles).toBe(0);
    expect(manifest.commitSha).toBe("abc123commit");
    expect(manifest.destinationFolder).toBe("/Hugging Face/owner--demo-model");

    const stored = storage.get("teledrive_hf_import_manifests");
    expect(stored).toBeTruthy();
    const parsed = JSON.parse(stored!) as any[];
    const saved = parsed.find((m) => m.importId === manifest.importId);
    expect(saved).toBeTruthy();
    expect(saved.state).toBe("completed");
    expect(saved.files.every((f: any) => f.state === "verified")).toBe(true);
    expect(saved.files.find((f: any) => f.sourcePath === "model.safetensors")?.sha256).toBe(
      "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
    );
  });

  it("records per-file failures without failing the whole import", async () => {
    uploadMock
      .mockResolvedValueOnce({ message: { id: 1 }, hash: "aa", segments: [] })
      .mockRejectedValueOnce(new Error("range expired"))
      .mockResolvedValueOnce({ message: { id: 3 }, hash: "bb", segments: [] });
    // In this scenario model.safetensors uploads successfully, so its LFS oid
    // must match the returned hash for verification to pass.
    listTreeMock.mockResolvedValue({
      entries: [
        { path: "README.md", size: 100, type: "file" } as HfTreeEntry,
        { path: "config.json", size: 200, type: "file" } as HfTreeEntry,
        {
          path: "model.safetensors",
          size: 99,
          lfsSize: 5_000_000,
          lfsOid: "bb",
          type: "file",
        } as HfTreeEntry,
      ],
      truncated: false,
    });

    const job = await HfImportJob.create("https://huggingface.co/owner/demo-model");
    const manifest = await job.run();

    expect(manifest.state).toBe("completed");
    expect(manifest.completedFiles).toBe(2);
    expect(manifest.failedFiles).toBe(1);
    const failed = manifest.files.find((f) => f.state === "failed");
    expect(failed).toBeTruthy();
    expect(failed!.error).toContain("range expired");
  });

  it("honours cancellation and leaves files incomplete", async () => {
    uploadMock.mockResolvedValue({ message: { id: 1 }, hash: "cc", segments: [] });
    const job = await HfImportJob.create("https://huggingface.co/owner/demo-model");
    const promise = job.run();
    setTimeout(() => job.cancel(), 10);
    const manifest = await promise;
    expect(manifest.state).toBe("cancelled");
  });
});
