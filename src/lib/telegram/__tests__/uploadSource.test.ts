import { describe, expect, it, vi, beforeEach } from "vitest";

const { invokeMock, sendFileMock, getMeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn(),
  sendFileMock: vi.fn(),
  getMeMock: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}));

vi.mock("../client", () => ({
  getClient: () => ({
    connected: true,
    invoke: invokeMock,
    sendFile: sendFileMock,
    getMe: getMeMock,
  }),
}));

import {
  UPLOAD_CHUNK_SIZE,
  resetCachedPremiumStatus,
  type UploadSource,
  uploadFileToTelegram,
} from "../uploader";

const reads: Array<{ offset: number; length: number }> = [];

function makeHugeSource(totalSize: number): UploadSource {
  return {
    getSize: async () => totalSize,
    readRange: async (offset: number, length: number) => {
      reads.push({ offset, length });
      // Simulate the source never materializing more than the requested window.
      return new Uint8Array(length);
    },
  };
}

beforeEach(() => {
  reads.length = 0;
  resetCachedPremiumStatus();
  invokeMock.mockReset().mockResolvedValue(true);
  sendFileMock.mockReset().mockResolvedValue({ id: 500 });
  getMeMock.mockReset().mockResolvedValue({ premium: false });
});

describe("UploadSource bounded reads", () => {
  it("streams an 11 MB file in <= 512 KiB chunks and reconstructs full coverage", async () => {
    const totalSize = 11 * 1024 * 1024; // > 10 MiB → SaveBigFilePart path
    const source = makeHugeSource(totalSize);

    await uploadFileToTelegram(
      "-100123",
      "large.bin",
      totalSize,
      source,
      "/",
      () => {},
      undefined,
      true, // hash
      undefined,
      {}
    );

    expect(reads.length).toBeGreaterThan(1);
    let covered = 0;
    let prevEnd = 0;
    for (const r of reads) {
      expect(r.length).toBeLessThanOrEqual(UPLOAD_CHUNK_SIZE);
      // Never a single read of the whole file.
      expect(r.length).toBeLessThan(totalSize);
      expect(r.offset).toBe(prevEnd);
      prevEnd = r.offset + r.length;
      covered += r.length;
    }
    expect(prevEnd).toBe(totalSize);
    expect(covered).toBe(totalSize);
  });

  it("reports the size of a 70 GB class source without reading it", async () => {
    const totalSize = 70n * 1024n * 1024n * 1024n;
    const source = makeHugeSource(Number(totalSize));
    const size = await source.getSize();
    expect(size).toBe(Number(totalSize));
    expect(reads).toHaveLength(0);
  });
});
