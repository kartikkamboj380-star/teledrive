import { describe, expect, it, vi, beforeEach } from "vitest";

const { headMock, rangeMock } = vi.hoisted(() => ({
  headMock: vi.fn(),
  rangeMock: vi.fn(),
}));

vi.mock("../client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../client")>();
  return {
    ...actual,
    headFile: headMock,
    readFileRange: rangeMock,
    getDownloadUrl: vi.fn((type: string, owner: string, name: string, revision: string, path: string) =>
      `https://huggingface.co/${type}s/${owner}/${name}/resolve/${revision}/${path}`
    ),
  };
});

import {
  HfRemoteSource,
  createImportSource,
  type HfRepoRef,
} from "../sourceReaders";
import { HfError } from "../client";
import { LocalFileSource, BrowserFileSource } from "@/lib/telegram/uploader";

const repo: HfRepoRef = { type: "model", owner: "owner", name: "repo", fullName: "owner/repo" };

beforeEach(() => {
  headMock.mockReset();
  rangeMock.mockReset();
});

describe("createImportSource", () => {
  it("builds local, browser and hf sources", () => {
    const local = createImportSource({ kind: "local", path: "/tmp/file.bin", size: 123 });
    expect(local).toBeInstanceOf(LocalFileSource);
    const file = new File([new Uint8Array(4)], "f.bin");
    const browser = createImportSource({ kind: "browser", file });
    expect(browser).toBeInstanceOf(BrowserFileSource);
    const hf = createImportSource({
      kind: "hf",
      repo,
      revision: "main",
      path: "weights.safetensors",
    });
    expect(hf).toBeInstanceOf(HfRemoteSource);
  });
});

describe("HfRemoteSource", () => {
  it("resolves size from HEAD and reads bounded ranges", async () => {
    headMock.mockResolvedValue({ size: 1024, url: "https://cdn/hf/resolved" });
    rangeMock.mockResolvedValue(new Uint8Array([1, 2, 3]));

    const source = HfRemoteSource.create({ repo, revision: "main", path: "model.safetensors" });
    const size = await source.getSize();
    expect(size).toBe(1024);
    expect(headMock).toHaveBeenCalledTimes(1);

    const chunk = await source.readRange(0, 512);
    expect(chunk.length).toBe(3);
    expect(rangeMock).toHaveBeenCalledWith(
      "https://cdn/hf/resolved",
      0,
      512,
      expect.objectContaining({ token: undefined })
    );
    await source.close();
  });

  it("refreshes the URL on 401 and retries the range read once", async () => {
    headMock.mockResolvedValue({ size: 100, url: "https://cdn/first" });
    rangeMock
      .mockRejectedValueOnce(new HfError("unauthorized", 401))
      .mockResolvedValue(new Uint8Array([9]));

    const source = HfRemoteSource.create({ repo, revision: "main", path: "x.bin" });
    await source.getSize();

    headMock.mockResolvedValueOnce({ size: 100, url: "https://cdn/refreshed" });
    const chunk = await source.readRange(10, 20);
    expect(chunk.length).toBe(1);
    expect(chunk[0]).toBe(9);
    expect(headMock).toHaveBeenCalledTimes(2);
    expect(rangeMock).toHaveBeenLastCalledWith(
      "https://cdn/refreshed",
      10,
      20,
      expect.anything()
    );
    await source.close();
  });
});
