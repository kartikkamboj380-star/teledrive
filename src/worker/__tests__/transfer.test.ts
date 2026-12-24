import { describe, it, expect } from "vitest";
import {
  transferFile,
  planSegments,
  segmentDocumentName,
  TransferError,
  floodWaitSeconds,
  isStaleUploadError,
} from "../transfer";
import type { FileResume } from "../../lib/hf/jobTypes";
import { makeFakeTelegram, makeSource, randomBytes, sha256Hex, gitBlobSha1 } from "./transferFake";

const PART = 128;
const noSleep = async () => {};

function reconstruct(tg: ReturnType<typeof makeFakeTelegram>, messageIds: number[]): Uint8Array {
  const pieces = messageIds.map((id) => tg.messages.get(id)!.bytes);
  const total = pieces.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of pieces) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

describe("segment planning", () => {
  it("splits into segments of the given size with a shorter tail", () => {
    const segs = planSegments(1000, 300);
    expect(segs.map((s) => [s.offset, s.length])).toEqual([
      [0, 300],
      [300, 300],
      [600, 300],
      [900, 100],
    ]);
  });
  it("uses the app's .partNNN naming for multi-segment files", () => {
    expect(segmentDocumentName("model.bin", 0, 1)).toBe("model.bin");
    expect(segmentDocumentName("model.bin", 0, 3)).toBe("model.bin.part001");
    expect(segmentDocumentName("model.bin", 2, 3)).toBe("model.bin.part003");
  });
  it("rejects empty files", () => {
    expect(() => planSegments(0)).toThrow(TransferError);
  });
});

describe("transferFile: single and multi segment integrity", () => {
  it("uploads a single-segment file whose reconstructed bytes equal the source", async () => {
    const data = randomBytes(1000, 7);
    const tg = makeFakeTelegram();
    const res = await transferFile({
      client: tg.client, requests: tg.requests, channelPeer: "-1001", fileName: "a.bin", folderPath: "/HF/x",
      source: makeSource(data), partSize: PART, sleep: noSleep,
      expected: { algorithm: "sha256", value: sha256Hex(data) },
    });
    expect(res.bytes).toBe(1000);
    expect(res.segments).toHaveLength(1);
    expect(res.sha256).toBe(sha256Hex(data));
    expect(res.gitBlobSha1).toBe(gitBlobSha1(data));
    expect(Buffer.from(reconstruct(tg, res.segments.map((s) => s.messageId))).equals(Buffer.from(data))).toBe(true);
    expect(tg.messages.get(res.segments[0].messageId)!.caption).toContain("teledrive_file:");
  });

  it("splits a large file into named segments and reconstructs it exactly", async () => {
    const data = randomBytes(1000, 9);
    const tg = makeFakeTelegram();
    const res = await transferFile({
      client: tg.client, requests: tg.requests, channelPeer: "-1001", fileName: "weights.safetensors",
      folderPath: "/HF/owner--repo/sub", source: makeSource(data), segmentBytes: 300, partSize: PART,
      sleep: noSleep, expected: { algorithm: "sha256", value: sha256Hex(data) },
    });
    expect(res.segments.map((s) => [s.name, s.size])).toEqual([
      ["weights.safetensors.part001", 300],
      ["weights.safetensors.part002", 300],
      ["weights.safetensors.part003", 300],
      ["weights.safetensors.part004", 100],
    ]);
    expect(Buffer.from(reconstruct(tg, res.segments.map((s) => s.messageId))).equals(Buffer.from(data))).toBe(true);
    expect(tg.messages.get(res.segments[1].messageId)!.caption).toContain("teledrive_file_part:");
  });

  it("verifies git-blob sha1 when the source gives that checksum", async () => {
    const data = randomBytes(500, 3);
    const tg = makeFakeTelegram();
    const res = await transferFile({
      client: tg.client, requests: tg.requests, channelPeer: "-1001", fileName: "README.md", folderPath: "/",
      source: makeSource(data), partSize: PART, sleep: noSleep,
      expected: { algorithm: "git-blob-sha1", value: gitBlobSha1(data) },
    });
    expect(res.gitBlobSha1).toBe(gitBlobSha1(data));
  });
});

describe("transferFile: integrity failures", () => {
  it("rejects a checksum mismatch and removes the uploaded copies", async () => {
    const data = randomBytes(400, 11);
    const tg = makeFakeTelegram();
    await expect(
      transferFile({
        client: tg.client, requests: tg.requests, channelPeer: "-1001", fileName: "x.bin", folderPath: "/",
        source: makeSource(data), segmentBytes: 250, partSize: PART, sleep: noSleep,
        expected: { algorithm: "sha256", value: "0".repeat(64) },
      })
    ).rejects.toMatchObject({ code: "CHECKSUM_MISMATCH" });
    expect(tg.deleted.length).toBe(2);
    expect(tg.messages.size).toBe(0);
  });

  it("detects a source that ends early (size claim does not match bytes)", async () => {
    const data = randomBytes(400, 12);
    const tg = makeFakeTelegram();
    await expect(
      transferFile({
        client: tg.client, requests: tg.requests, channelPeer: "-1001", fileName: "x.bin", folderPath: "/",
        source: makeSource(data, 500), partSize: PART, sleep: noSleep,
      })
    ).rejects.toMatchObject({ code: "SOURCE_SHORT_READ" });
  });

  it("retries FLOOD_WAIT and still completes correctly", async () => {
    const data = randomBytes(600, 13);
    const tg = makeFakeTelegram({ floodOnce: true });
    const waits: number[] = [];
    const res = await transferFile({
      client: tg.client, requests: tg.requests, channelPeer: "-1001", fileName: "f.bin", folderPath: "/",
      source: makeSource(data), partSize: PART, sleep: async (ms) => { waits.push(ms); },
      expected: { algorithm: "sha256", value: sha256Hex(data) },
    });
    expect(waits).toContain(2000);
    expect(Buffer.from(reconstruct(tg, res.segments.map((s) => s.messageId))).equals(Buffer.from(data))).toBe(true);
  });

  it("resets the segment checkpoint on a stale upload id", async () => {
    const data = randomBytes(600, 14);
    const tg = makeFakeTelegram({ staleAfter: 2 });
    let last: FileResume | undefined;
    await expect(
      transferFile({
        client: tg.client, requests: tg.requests, channelPeer: "-1001", fileName: "f.bin", folderPath: "/",
        source: makeSource(data), partSize: PART, sleep: noSleep, concurrency: 1,
        onCheckpoint: (r) => { last = r; },
      })
    ).rejects.toMatchObject({ code: "UPLOAD_FAILED" });
    expect(last?.segments[0].completedParts).toBe(0);
    expect(isStaleUploadError(new Error("FILE_PART_0_MISSING"))).toBe(true);
    expect(floodWaitSeconds(new Error("FLOOD_WAIT_42"))).toBe(42);
  });
});

describe("transferFile: resume without duplicate parts", () => {
  it("resumes after an interruption on the same server: no acknowledged part is re-sent and bytes are exact", async () => {
    const data = randomBytes(1000, 21);
    const tg = makeFakeTelegram({ failInvokeAfter: 5 });
    let checkpoint: FileResume | undefined;
    await expect(
      transferFile({
        client: tg.client, requests: tg.requests, channelPeer: "-1001", fileName: "big.bin", folderPath: "/",
        source: makeSource(data), segmentBytes: 400, partSize: PART, sleep: noSleep, concurrency: 1,
        onCheckpoint: (r) => { checkpoint = r; },
      })
    ).rejects.toBeInstanceOf(TransferError);
    expect(checkpoint).toBeDefined();
    const ackedBefore = new Set(
      checkpoint!.segments.flatMap((s) => Array.from({ length: s.completedParts }, (_, p) => `${s.fileId}:${p}`))
    );
    expect(ackedBefore.size).toBeGreaterThan(0);

    // Network recovers; resume with the saved checkpoint against the same server.
    tg.ctl.failAfter = undefined;
    tg.invokeKeys.length = 0;
    const res = await transferFile({
      client: tg.client, requests: tg.requests, channelPeer: "-1001", fileName: "big.bin", folderPath: "/",
      source: makeSource(data), segmentBytes: 400, partSize: PART, sleep: noSleep, concurrency: 1,
      resume: checkpoint,
      expected: { algorithm: "sha256", value: sha256Hex(data) },
    });
    for (const key of tg.invokeKeys) expect(ackedBefore.has(key)).toBe(false);
    expect(res.bytes).toBe(1000);
    expect(res.sha256).toBe(sha256Hex(data));
    expect(Buffer.from(reconstruct(tg, res.segments.map((s) => s.messageId))).equals(Buffer.from(data))).toBe(true);
  });

  it("does not re-upload segments that are already complete", async () => {
    const data = randomBytes(800, 22);
    const tg = makeFakeTelegram();
    let checkpoint: FileResume | undefined;
    const first = await transferFile({
      client: tg.client, requests: tg.requests, channelPeer: "-1001", fileName: "d.bin", folderPath: "/",
      source: makeSource(data), segmentBytes: 400, partSize: PART, sleep: noSleep,
      onCheckpoint: (r) => { checkpoint = r; },
    });
    const invokesFirst = tg.invokeCount;
    const again = await transferFile({
      client: tg.client, requests: tg.requests, channelPeer: "-1001", fileName: "d.bin", folderPath: "/",
      source: makeSource(data), segmentBytes: 400, partSize: PART, sleep: noSleep,
      resume: checkpoint,
      expected: { algorithm: "sha256", value: sha256Hex(data) },
    });
    expect(tg.invokeCount).toBe(invokesFirst); // zero new part uploads
    expect(again.resumedSegments).toBe(2);
    expect(again.segments.map((s) => s.messageId)).toEqual(first.segments.map((s) => s.messageId));
    expect(again.sha256).toBe(sha256Hex(data));
  });
});
