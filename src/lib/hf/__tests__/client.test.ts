import { describe, expect, it } from "vitest";
import { parseHfUrl, type HfRepoRef } from "../client";

describe("parseHfUrl", () => {
  it("parses a bare model URL and defaults to model type", () => {
    const ref = parseHfUrl("https://huggingface.co/bert-base/uncased") as HfRepoRef;
    expect(ref).toMatchObject({ type: "model", owner: "bert-base", name: "uncased" });
  });

  it("parses datasets and spaces prefixes", () => {
    expect(parseHfUrl("https://huggingface.co/datasets/owner/my-data")).toMatchObject({
      type: "dataset",
      owner: "owner",
      name: "my-data",
    });
    expect(parseHfUrl("https://huggingface.co/spaces/owner/my-space")).toMatchObject({
      type: "space",
      owner: "owner",
      name: "my-space",
    });
  });

  it("parses hf.co host and tree/revision markers", () => {
    const ref = parseHfUrl("https://hf.co/owner/repo/tree/main/path/to/file") as HfRepoRef;
    expect(ref).toMatchObject({
      type: "model",
      owner: "owner",
      name: "repo",
      revision: "main",
    });
  });

  it("rejects non-HF URLs", () => {
    expect(parseHfUrl("https://example.com/owner/repo")).toBeNull();
    expect(parseHfUrl("https://huggingface.co/")).toBeNull();
    expect(parseHfUrl("not-a-url")).toBeNull();
    expect(parseHfUrl("https://huggingface.co/onlyone")).toBeNull();
  });
});
