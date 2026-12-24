import { logger } from "@/lib/logger";
import { AiApi } from "./api";
import { AiToken, verifyToken } from "./tokens";
import { type AiBackend } from "./api";

/**
 * Connect AI — genuine Model Context Protocol (MCP) stdio server.
 *
 * Implements MCP JSON-RPC 2.0 over stdio. Compatible with MCP clients such
 * as Claude Desktop, Cursor, and other MCP-compatible agents.
 *
 * Authentication: each `tools/call` request includes the access token in
 * `arguments.token`. The server verifies it against the stored SHA-256 hash
 * and enforces scopes on every tool invocation.
 *
 * Designed to run as a local stdio process on the user's device. The
 * frontend webview cannot host a stdio server directly; this module is
 * importable, testable, and startable from any Node entry point (e.g. a
 * Tauri sidecar).
 *
 * Telegram session strings, phone codes, API hashes, and encryption master
 * keys are NEVER exposed to the MCP client.
 */

export interface McpServerOptions {
  backend: AiBackend;
  /** Resolve the token for a request. Receives the raw token and returns
   *  the stored AiToken record. */
  resolveToken: (rawToken: string) => AiToken | null | Promise<AiToken | null>;
}

type JsonRpcRequest = {
  jsonrpc: "2.0";
  id: string | number | null;
  method: string;
  params?: any;
};

type JsonRpcResponse = {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: any;
  error?: { code: number; message: string; data?: any };
};

function makeResult(id: JsonRpcRequest["id"], result: any): JsonRpcResponse {
  return { jsonrpc: "2.0", id, result };
}

function makeError(
  id: JsonRpcRequest["id"],
  code: number,
  message: string,
  data?: any
): JsonRpcResponse {
  return { jsonrpc: "2.0", id, error: { code, message, ...(data ? { data } : {}) } };
}

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

export class McpServer {
  private readonly backend: AiBackend;
  private readonly resolveToken: McpServerOptions["resolveToken"];
  private running = false;

  constructor(opts: McpServerOptions) {
    this.backend = opts.backend;
    this.resolveToken = opts.resolveToken;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.loop();
  }

  stop(): void {
    this.running = false;
  }

  private async loop(): Promise<void> {
    const stdin = process.stdin;
    const stdout = process.stdout;

    stdin.setEncoding("utf8");
    let buffer = "";

    stdin.on("data", (chunk: string) => {
      buffer += chunk;
      let idx: number;
      while ((idx = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (line) {
          void this.handleLine(line).then((response) => {
            stdout.write(JSON.stringify(response) + "\n");
          });
        }
      }
    });

    stdin.on("end", () => {
      this.running = false;
    });
  }

  async handleLine(line: string): Promise<JsonRpcResponse> {
    let request: JsonRpcRequest;
    try {
      request = JSON.parse(line);
    } catch {
      return makeError(null, PARSE_ERROR, "Parse error");
    }

    if (!request || typeof request !== "object" || typeof request.method !== "string") {
      return makeError(request?.id ?? null, INVALID_REQUEST, "Invalid Request");
    }

    const { method, id, params = {} } = request;

    try {
      switch (method) {
        case "initialize":
          return makeResult(id, {
            protocolVersion: "2024-11-05",
            capabilities: {
              tools: {},
            },
            serverInfo: {
              name: "teledrive-connect-ai",
              version: "0.1.0",
            },
          });

        case "tools/list":
          return makeResult(id, {
            tools: this.listTools(),
          });

        case "tools/call": {
          const result = await this.callTool(params);
          return makeResult(id, result);
        }

        default:
          return makeError(id, METHOD_NOT_FOUND, `Method not found: ${method}`);
      }
    } catch (err: any) {
      logger.error("[mcp] tool error:", err);
      if (err instanceof Error && (err as any).code) {
        return makeError(id, INVALID_PARAMS, err.message, { code: (err as any).code });
      }
      return makeError(id, INTERNAL_ERROR, err?.message ?? "Internal error");
    }
  }

  private listTools(): Array<{
    name: string;
    description: string;
    inputSchema: any;
  }> {
    return [
      {
        name: "list_files",
        description: "List files and folders in a TeleDrive folder (READ scope).",
        inputSchema: {
          type: "object",
          properties: {
            token: { type: "string", description: "Connect AI access token" },
            folderPath: { type: "string", description: "Folder path, e.g. \"/\"" },
            cursor: { type: "number", description: "Pagination cursor" },
            pageSize: { type: "number", description: "Page size (max 200)" },
            includeTrashed: { type: "boolean", description: "Include trashed files" },
          },
          required: ["token"],
        },
      },
      {
        name: "search_files",
        description: "Search files by name, mime, or hash (READ scope).",
        inputSchema: {
          type: "object",
          properties: {
            token: { type: "string", description: "Connect AI access token" },
            query: { type: "string", description: "Search query" },
            folderPath: { type: "string", description: "Optional folder to scope the search" },
            cursor: { type: "number" },
            pageSize: { type: "number" },
          },
          required: ["token", "query"],
        },
      },
      {
        name: "get_file_metadata",
        description: "Get metadata for a single file by ID (READ scope).",
        inputSchema: {
          type: "object",
          properties: {
            token: { type: "string", description: "Connect AI access token" },
            fileId: { type: "string", description: "File ID" },
          },
          required: ["token", "fileId"],
        },
      },
      {
        name: "create_folder",
        description: "Create a new folder (MANAGE scope).",
        inputSchema: {
          type: "object",
          properties: {
            token: { type: "string", description: "Connect AI access token" },
            name: { type: "string", description: "Folder name" },
            folderPath: { type: "string", description: "Parent folder path" },
          },
          required: ["token", "name", "folderPath"],
        },
      },
      {
        name: "rename_file",
        description: "Rename a file (MANAGE scope).",
        inputSchema: {
          type: "object",
          properties: {
            token: { type: "string", description: "Connect AI access token" },
            fileId: { type: "string", description: "File ID" },
            name: { type: "string", description: "New file name" },
          },
          required: ["token", "fileId", "name"],
        },
      },
      {
        name: "move_file",
        description: "Move a file to a different folder (MANAGE scope).",
        inputSchema: {
          type: "object",
          properties: {
            token: { type: "string", description: "Connect AI access token" },
            fileId: { type: "string", description: "File ID" },
            folderPath: { type: "string", description: "Destination folder path" },
          },
          required: ["token", "fileId", "folderPath"],
        },
      },
      {
        name: "delete_file",
        description: "Delete or trash a file (DELETE scope).",
        inputSchema: {
          type: "object",
          properties: {
            token: { type: "string", description: "Connect AI access token" },
            fileId: { type: "string", description: "File ID" },
            permanent: { type: "boolean", description: "Permanently delete instead of trash" },
          },
          required: ["token", "fileId"],
        },
      },
      {
        name: "list_transfers",
        description: "List active upload/download transfers (READ scope).",
        inputSchema: {
          type: "object",
          properties: {
            token: { type: "string", description: "Connect AI access token" },
          },
          required: ["token"],
        },
      },
      {
        name: "cancel_transfer",
        description: "Cancel a transfer by ID (READ scope).",
        inputSchema: {
          type: "object",
          properties: {
            token: { type: "string", description: "Connect AI access token" },
            transferId: { type: "string", description: "Transfer ID" },
          },
          required: ["token", "transferId"],
        },
      },
      {
        name: "import_hf_repository",
        description: "Import a Hugging Face repository by URL (UPLOAD scope).",
        inputSchema: {
          type: "object",
          properties: {
            token: { type: "string", description: "Connect AI access token" },
            url: { type: "string", description: "Hugging Face repository URL" },
          },
          required: ["token", "url"],
        },
      },
      {
        name: "token_info",
        description: "Return information about the current access token (READ scope).",
        inputSchema: {
          type: "object",
          properties: {
            token: { type: "string", description: "Connect AI access token" },
          },
          required: ["token"],
        },
      },
    ];
  }

  private async callTool(params: any): Promise<any> {
    const args = params?.arguments ?? {};
    const rawToken = args?.token;
    if (!rawToken) {
      const err: any = new Error("Missing `token` argument.");
      err.code = "missing_token";
      throw err;
    }

    let token: AiToken;
    try {
      const resolved = await this.resolveToken(rawToken);
      if (!resolved || !verifyToken(rawToken, resolved.hash)) {
        const err: any = new Error("Invalid or revoked access token.");
        err.code = "invalid_token";
        throw err;
      }
      token = resolved;
    } catch (err) {
      throw err;
    }

    const api = new AiApi(this.backend, token);
    const name = params?.name;

    switch (name) {
      case "list_files":
        return await api.listFiles({
          folderPath: args.folderPath,
          cursor: args.cursor,
          pageSize: args.pageSize,
          includeTrashed: args.includeTrashed,
        });
      case "search_files":
        return await api.searchFiles({
          query: args.query,
          folderPath: args.folderPath,
          cursor: args.cursor,
          pageSize: args.pageSize,
        });
      case "get_file_metadata":
        return await api.getFileMetadata(args.fileId);
      case "create_folder":
        return await api.createFolder({ name: args.name, folderPath: args.folderPath });
      case "rename_file":
        return await api.renameFile({ fileId: args.fileId, name: args.name });
      case "move_file":
        return await api.moveFile({ fileId: args.fileId, folderPath: args.folderPath });
      case "delete_file":
        return await api.deleteFile({ fileId: args.fileId, permanent: args.permanent });
      case "list_transfers":
        return await api.listTransfers();
      case "cancel_transfer":
        return await api.cancelTransfer(args.transferId);
      case "import_hf_repository":
        return await api.importHfRepository({ url: args.url });
      case "token_info":
        return {
          id: token.id,
          name: token.name,
          scopes: token.scopes,
          createdAt: token.createdAt,
          expiresAt: token.expiresAt,
          lastUsedAt: token.lastUsedAt,
          revoked: token.revoked,
        };
      default:
        const err: any = new Error(`Unknown tool: ${name}`);
        err.code = "unknown_tool";
        throw err;
    }
  }
}

/** Create an MCP server instance. */
export function createMcpServer(opts: McpServerOptions): McpServer {
  return new McpServer(opts);
}
