import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { request as httpRequest } from "node:http";
import { hashToken } from "../tokens";

// Mock the backend
const mockFiles: any[] = [];
const mockQueue: any[] = [];

const backend = {
  channelId: Promise.resolve("channel-123"),
  files: () => mockFiles,
  setFiles: (f: any[]) => { mockFiles.length = 0; mockFiles.push(...f); },
  queue: () => mockQueue,
  updateQueueItem: vi.fn(),
  uploadFile: vi.fn().mockResolvedValue({ message: { id: 1 }, hash: "abc" }),
  scheduleIndexSave: vi.fn(),
  onTokenUsed: vi.fn(),
};

const validTokenHash = hashToken("token-valid");
const readOnlyTokenHash = hashToken("token-read");
const revokedTokenHash = hashToken("token-revoked");
const expiredTokenHash = hashToken("token-expired");

const validToken: any = {
  id: "tok-valid",
  name: "Valid Token",
  hash: validTokenHash,
  scopes: ["READ", "DOWNLOAD", "UPLOAD", "MANAGE", "DELETE", "SHARE"],
  createdAt: Date.now(),
  revoked: false,
};

const readOnlyToken: any = {
  id: "tok-read",
  name: "Read Only",
  hash: readOnlyTokenHash,
  scopes: ["READ"],
  createdAt: Date.now(),
  revoked: false,
};

const revokedToken: any = {
  id: "tok-revoked",
  name: "Revoked",
  hash: revokedTokenHash,
  scopes: ["READ"],
  createdAt: Date.now(),
  revoked: true,
};

const expiredToken: any = {
  id: "tok-expired",
  name: "Expired",
  hash: expiredTokenHash,
  scopes: ["READ"],
  createdAt: Date.now() - 100000,
  expiresAt: Date.now() - 1000,
  revoked: false,
};

const resolveToken = vi.fn((raw: string) => {
  if (raw === "token-valid") return validToken;
  if (raw === "token-read") return readOnlyToken;
  if (raw === "token-revoked") return revokedToken;
  if (raw === "token-expired") return expiredToken;
  return null;
});

vi.mock("@/lib/ai/server", () => ({}));
vi.mock("@/lib/ai/telegramBackend", () => ({ telegramBackend: backend }));

import { RestServer, createRestServer } from "../restServer";

function makeRequest(server: RestServer, method: string, path: string, token: string | null, body?: any): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const addr = server.address();
    if (!addr) { reject(new Error("Server not started")); return; }
    const req = httpRequest({
      host: addr.address,
      port: addr.port,
      method,
      path,
      headers: token ? { authorization: `Bearer ${token}` } : {},
    }, (res: any) => {
      let data = "";
      res.on("data", (chunk: string) => { data += chunk; });
      res.on("end", () => {
        resolve({ status: res.statusCode, body: data ? JSON.parse(data) : null });
      });
    });
    req.on("error", reject);
    if (body) req.write(JSON.stringify(body));
    req.end();
  });
}

describe("REST API server", () => {
  let server: RestServer;

  beforeEach(async () => {
    mockFiles.length = 0;
    mockQueue.length = 0;
    resolveToken.mockClear();
    server = new RestServer({ port: 0, host: "127.0.0.1", backend, resolveToken });
    await server.start();
  });

  afterEach(async () => {
    await server.stop();
  });

  it("rejects requests without a token", async () => {
    const res = await makeRequest(server, "GET", "/api/v1/files", null);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("missing_token");
  });

  it("rejects requests with an invalid token", async () => {
    const res = await makeRequest(server, "GET", "/api/v1/files", "token-bogus");
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("invalid_token");
  });

  it("rejects requests with a revoked token", async () => {
    const res = await makeRequest(server, "GET", "/api/v1/files", "token-revoked");
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("token_invalid");
  });

  it("rejects requests with an expired token", async () => {
    const res = await makeRequest(server, "GET", "/api/v1/files", "token-expired");
    expect(res.status).toBe(401);
    expect(res.body.code).toBe("token_invalid");
  });

  it("lists files with a valid READ token", async () => {
    mockFiles.push({ id: "f1", name: "test.txt", size: 100, mime: "text/plain", folderPath: "/", uploadedAt: Date.now(), trashed: false });
    const res = await makeRequest(server, "GET", "/api/v1/files", "token-valid");
    expect(res.status).toBe(200);
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items[0].name).toBe("test.txt");
    // Telegram internals must not be exposed
    expect(res.body.items[0].messageId).toBeUndefined();
    expect(res.body.items[0].channelId).toBeUndefined();
  });

  it("enforces READ scope on list", async () => {
    mockFiles.push({ id: "f1", name: "test.txt", size: 100, mime: "text/plain", folderPath: "/", uploadedAt: Date.now(), trashed: false });
    const res = await makeRequest(server, "GET", "/api/v1/files", "token-read");
    expect(res.status).toBe(200);
  });

  it("enforces MANAGE scope on create folder", async () => {
    const res = await makeRequest(server, "POST", "/api/v1/folders", "token-read", { name: "new", folderPath: "/" });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("insufficient_scope");
  });

  it("enforces DELETE scope on delete file", async () => {
    mockFiles.push({ id: "f1", name: "test.txt", size: 100, mime: "text/plain", folderPath: "/", uploadedAt: Date.now(), trashed: false });
    const res = await makeRequest(server, "DELETE", "/api/v1/files/f1", "token-read");
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("insufficient_scope");
  });

  it("deletes a file with DELETE scope", async () => {
    mockFiles.push({ id: "f1", name: "test.txt", size: 100, mime: "text/plain", folderPath: "/", uploadedAt: Date.now(), trashed: false });
    const res = await makeRequest(server, "DELETE", "/api/v1/files/f1", "token-valid");
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it("returns 404 for unknown file", async () => {
    const res = await makeRequest(server, "GET", "/api/v1/files/nonexistent", "token-valid");
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("not_found");
  });

  it("returns structured JSON errors", async () => {
    const res = await makeRequest(server, "GET", "/api/v1/nonexistent", "token-valid");
    expect(res.status).toBe(404);
    expect(res.body.error).toBe(true);
    expect(res.body.code).toBe("not_found");
  });

  it("returns token info", async () => {
    const res = await makeRequest(server, "GET", "/api/v1/token", "token-valid");
    expect(res.status).toBe(200);
    expect(res.body.id).toBe("tok-valid");
    expect(res.body.scopes).toContain("READ");
    // Raw token must never be returned
    expect(res.body.hash).toBeUndefined();
    expect(res.body.rawToken).toBeUndefined();
  });
});

describe("createRestServer factory", () => {
  it("creates and starts a server on an ephemeral port", async () => {
    const srv = await createRestServer({ port: 0, host: "127.0.0.1", backend, resolveToken });
    const addr = srv.address();
    expect(addr).toBeTruthy();
    expect(addr!.port).toBeGreaterThan(0);
    await srv.stop();
  });
});
