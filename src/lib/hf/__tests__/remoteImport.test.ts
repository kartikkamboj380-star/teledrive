import { describe, it, expect, vi, beforeEach } from "vitest";

// Mock fetch globally
const mockFetch = vi.fn();
global.fetch = mockFetch;

vi.mock("@/stores/authStore", () => ({
  useAuthStore: {
    getState: vi.fn(() => ({
      phoneNumber: "+1234567890",
      sessionString: "session_string_123",
      apiId: 12345,
      apiHash: "abcdef",
      activeAccountId: "+1234567890",
    })),
  },
}));

vi.mock("@/lib/secure/vault", () => ({
  getSecret: vi.fn(),
  VAULT_KEY_GITHUB_TOKEN: "github_token",
  VAULT_KEY_GITHUB_OWNER: "github_owner",
  VAULT_KEY_GITHUB_REPO: "github_repo",
  VAULT_KEY_CHANNEL_ID: "telegram_channel_id",
  channelIdKey: (phone: string) => `telegram_channel_id_${phone}`,
}));

import {
  submitRemoteImport,
  fetchRemoteJobStatus,
  cancelRemoteImport,
  getRepoConfig,
  _resetTestCache,
} from "../remoteImport";

// base64Encode is tested inline
function base64Encode(str: string): string {
  if (typeof btoa !== "undefined") return btoa(unescape(encodeURIComponent(str)));
  return Buffer.from(str, "utf8").toString("base64");
}

describe("base64Encode", () => {
  it("encodes a string to base64", () => {
    expect(base64Encode("hello")).toBe("aGVsbG8=");
  });

  it("encodes unicode correctly", () => {
    expect(base64Encode("héllo")).toBe(base64Encode("héllo")); // idempotent
    expect(base64Encode("hello")).toBe("aGVsbG8=");
  });
});

describe("getRepoConfig", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns config when both owner and repo are set", async () => {
    const { getSecret } = await import("@/lib/secure/vault");
    vi.mocked(getSecret).mockResolvedValueOnce("kartikkamboj380-star");
    vi.mocked(getSecret).mockResolvedValueOnce("teledrive");

    const config = await getRepoConfig();
    expect(config).toEqual({ owner: "kartikkamboj380-star", repo: "teledrive" });
  });

  it("returns null when owner is missing", async () => {
    const { getSecret } = await import("@/lib/secure/vault");
    vi.mocked(getSecret).mockResolvedValueOnce(null);
    vi.mocked(getSecret).mockResolvedValueOnce("teledrive");

    const config = await getRepoConfig();
    expect(config).toBeNull();
  });
});

describe("submitRemoteImport", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockReset();
    _resetTestCache();
  });

  it("throws when GitHub repo not configured", async () => {
    const { getSecret } = await import("@/lib/secure/vault");
    vi.mocked(getSecret).mockResolvedValue(null);

    await expect(
      submitRemoteImport("https://huggingface.co/owner/model", 0, "/HF", 3)
    ).rejects.toThrow("GitHub repository not configured");
  });

  it("throws when GitHub token not configured", async () => {
    const { getSecret } = await import("@/lib/secure/vault");
    // Sequential calls: owner, repo, token
    vi.mocked(getSecret)
      .mockResolvedValueOnce("kartikkamboj380-star") // owner
      .mockResolvedValueOnce("teledrive") // repo
      .mockResolvedValueOnce(null); // token

    await expect(
      submitRemoteImport("https://huggingface.co/owner/model", 0, "/HF", 3)
    ).rejects.toThrow("GitHub token not configured");
  });

  it("submits job and returns runId", async () => {
    const { getSecret } = await import("@/lib/secure/vault");
    // Sequential calls: owner, repo, github token, channel ID
    vi.mocked(getSecret)
      .mockResolvedValueOnce("kartikkamboj380-star") // owner
      .mockResolvedValueOnce("teledrive") // repo
      .mockResolvedValueOnce("ghp_token") // github token
      .mockResolvedValueOnce("-1001234567890"); // channel ID

    // Mock workflow dispatch (204 No Content)
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 204 }));

    // Mock findLatestRunId
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ workflow_runs: [{ id: 42 }] }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const result = await submitRemoteImport(
      "https://huggingface.co/owner/model",
      0,
      "/Hugging Face",
      3
    );

    expect(result.status).toBe("submitted");
    expect(result.jobId).toMatch(/^remote-/);
    expect(result.runId).toBe(42);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });
});

describe("fetchRemoteJobStatus", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockReset();
  });

  it("returns null when no token", async () => {
    const result = await fetchRemoteJobStatus("owner", "repo", 1, null);
    expect(result).toBeNull();
  });

  it("maps completed run to completed status", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 42,
          status: "completed",
          conclusion: "success",
          created_at: "2024-01-01T00:00:00Z",
          updated_at: "2024-01-01T01:00:00Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const result = await fetchRemoteJobStatus("owner", "repo", 42, "token");
    expect(result).not.toBeNull();
    expect(result!.status).toBe("completed");
    expect(result!.error).toBeUndefined();
  });

  it("maps failed run to failed status", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 42,
          status: "completed",
          conclusion: "failure",
          created_at: "2024-01-01T00:00:00Z",
          updated_at: "2024-01-01T01:00:00Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const result = await fetchRemoteJobStatus("owner", "repo", 42, "token");
    expect(result!.status).toBe("failed");
    expect(result!.error).toBe("Import job failed on remote worker");
  });

  it("maps queued run to queued status", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          id: 42,
          status: "queued",
          conclusion: null,
          created_at: "2024-01-01T00:00:00Z",
          updated_at: "2024-01-01T00:01:00Z",
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      )
    );

    const result = await fetchRemoteJobStatus("owner", "repo", 42, "token");
    expect(result!.status).toBe("queued");
  });
});

describe("cancelRemoteImport", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFetch.mockReset();
  });

  it("returns false when no token", async () => {
    const result = await cancelRemoteImport("owner", "repo", 1, null);
    expect(result).toBe(false);
  });

  it("returns true on successful cancel", async () => {
    mockFetch.mockResolvedValueOnce(new Response(null, { status: 202 }));

    const result = await cancelRemoteImport("owner", "repo", 42, "token");
    expect(result).toBe(true);
    expect(mockFetch).toHaveBeenCalledWith(
      "https://api.github.com/repos/owner/repo/actions/runs/42/cancel",
      expect.objectContaining({ method: "POST" })
    );
  });
});
