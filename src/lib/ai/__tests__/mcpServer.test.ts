import { describe, expect, it, vi } from "vitest";

const mockFiles: any[] = [];
const mockQueue: any[] = [];

const backend = {
  channelId: Promise.resolve("channel-123"),
  files: () => mockFiles,
  setFiles: vi.fn(),
  queue: () => mockQueue,
  updateQueueItem: vi.fn(),
  uploadFile: vi.fn(),
  scheduleIndexSave: vi.fn(),
  onTokenUsed: vi.fn(),
};

import { hashToken } from "../tokens";
import { McpServer } from "../mcpServer";

const validToken: any = {
  id: "tok-valid",
  name: "Valid Token",
  hash: hashToken("raw-valid"),
  scopes: ["READ", "DOWNLOAD", "UPLOAD", "MANAGE", "DELETE", "SHARE"],
  createdAt: Date.now(),
  revoked: false,
};

const readOnlyToken: any = {
  id: "tok-read",
  name: "Read Only",
  hash: hashToken("raw-read"),
  scopes: ["READ"],
  createdAt: Date.now(),
  revoked: false,
};

const revokedToken: any = {
  id: "tok-revoked",
  name: "Revoked",
  hash: hashToken("raw-revoked"),
  scopes: ["READ"],
  createdAt: Date.now(),
  revoked: true,
};

const resolveToken = vi.fn((raw: string) => {
  if (raw === "raw-valid") return validToken;
  if (raw === "raw-read") return readOnlyToken;
  if (raw === "raw-revoked") return revokedToken;
  return null;
});

async function mcpCall(server: any, method: string, params: any): Promise<any> {
  const line = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method,
    params,
  });
  return server.handleLine(line);
}

describe("MCP server", () => {
  it("lists available tools", async () => {
    const server = new McpServer({ backend, resolveToken });

    const initResp = await mcpCall(server, "initialize", {});
    expect(initResp.result.protocolVersion).toBe("2024-11-05");
    expect(initResp.result.serverInfo.name).toBe("teledrive-connect-ai");

    const toolsResp = await mcpCall(server, "tools/list", {});
    expect(toolsResp.result.tools.length).toBeGreaterThan(0);
    const toolNames = toolsResp.result.tools.map((t: any) => t.name);
    expect(toolNames).toContain("list_files");
    expect(toolNames).toContain("search_files");
    expect(toolNames).toContain("create_folder");
    expect(toolNames).toContain("delete_file");
    expect(toolNames).toContain("import_hf_repository");
    expect(toolNames).toContain("token_info");
  });

  it("rejects missing token", async () => {
    const server = new McpServer({ backend, resolveToken });
    const response = await mcpCall(server, "tools/call", {
      name: "list_files",
      arguments: {},
    });
    expect(response.error.code).toBe(-32602);
    expect(response.error.message).toContain("token");
  });

  it("rejects revoked token", async () => {
    const server = new McpServer({ backend, resolveToken });
    const response = await mcpCall(server, "tools/call", {
      name: "list_files",
      arguments: { token: "raw-revoked" },
    });
    expect(response.error!.code).toBe(-32602);
  });

  it("enforces MANAGE scope on create_folder", async () => {
    const server = new McpServer({ backend, resolveToken });
    const response = await mcpCall(server, "tools/call", {
      name: "create_folder",
      arguments: { token: "raw-read", name: "new", folderPath: "/" },
    });
    expect(response.error!.code).toBe(-32602);
  });

  it("enforces READ scope on list_files", async () => {
    const server = new McpServer({ backend, resolveToken });
    mockFiles.push({ id: "f1", name: "test.txt", size: 100, mime: "text/plain", folderPath: "/", uploadedAt: Date.now(), trashed: false });

    const response = await mcpCall(server, "tools/call", {
      name: "list_files",
      arguments: { token: "raw-read" },
    });
    expect(response.error).toBeUndefined();
    expect(response.result.items).toHaveLength(1);
    expect(response.result.items[0].name).toBe("test.txt");
  });

  it("rejects unknown method", async () => {
    const server = new McpServer({ backend, resolveToken });
    const response = await mcpCall(server, "unknown/method", {});
    expect(response.error!.code).toBe(-32601);
  });

  it("handles parse error", async () => {
    const server = new McpServer({ backend, resolveToken });
    const response = await server.handleLine("not json");
    expect(response.error!.code).toBe(-32700);
  });

  it("handles invalid request", async () => {
    const server = new McpServer({ backend, resolveToken });
    const response = await server.handleLine(JSON.stringify({ jsonrpc: "2.0" }));
    expect(response.error!.code).toBe(-32600);
  });

  it("token_info returns token details without hash", async () => {
    const server = new McpServer({ backend, resolveToken });
    const response = await mcpCall(server, "tools/call", {
      name: "token_info",
      arguments: { token: "raw-valid" },
    });
    expect(response.error).toBeUndefined();
    expect(response.result.id).toBe("tok-valid");
    expect(response.result.scopes).toContain("READ");
    expect(response.result.hash).toBeUndefined();
  });
});
