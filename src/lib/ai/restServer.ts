import { createServer, type Server as HttpServer } from "node:http";
import { parse as parseUrl } from "node:url";
import { logger } from "@/lib/logger";
import { AiError } from "./api";
import { AiApi } from "./api";
import { AiToken, verifyToken } from "./tokens";
import { type AiBackend } from "./api";

/**
 * Connect AI — genuine REST HTTP API server.
 *
 * Runs locally on the user's device (localhost only). Authenticates every
 * request with a Bearer access token whose SHA-256 hash is stored in the
 * app vault. Enforces scopes on every operation. Never exposes Telegram
 * session strings, phone codes, API hashes, or encryption master keys.
 *
 * Designed to run in a Node context (Tauri sidecar / embedded Node worker).
 * The frontend webview cannot host a Node `http` server directly; the server
 * module is importable, testable, and startable from any Node entry point.
 */

export interface RestServerOptions {
  port?: number;
  host?: string;
  backend: AiBackend;
  /** Resolve the token for a request. Receives the raw Bearer token and
   *  must return the stored AiToken record (hash compared internally). */
  resolveToken: (rawToken: string) => AiToken | null | Promise<AiToken | null>;
}

function jsonResponse(
  res: any,
  status: number,
  body: any
): void {
  const payload = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload).toString(),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(payload);
}

function jsonError(res: any, err: AiError | Error): void {
  if (err instanceof AiError) {
    jsonResponse(res, err.status, {
      error: true,
      code: err.code,
      message: err.message,
    });
    return;
  }
  logger.error("[rest] unhandled error:", err);
  jsonResponse(res, 500, {
    error: true,
    code: "internal_error",
    message: "An unexpected error occurred.",
  });
}

function readBody(req: any): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function parseQuery(url: string): Record<string, string> {
  const { query } = parseUrl(url, true);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(query ?? {})) {
    out[key] = Array.isArray(value) ? value[0] : value ?? "";
  }
  return out;
}

function getBearerToken(req: any): string | null {
  const auth = req.headers["authorization"];
  if (!auth || !auth.startsWith("Bearer ")) return null;
  return auth.slice("Bearer ".length).trim();
}

export class RestServer {
  private server: HttpServer | null = null;
  private portValue: number;
  private readonly host: string;
  private readonly backend: AiBackend;
  private readonly resolveToken: RestServerOptions["resolveToken"];

  constructor(opts: RestServerOptions) {
    this.portValue = opts.port ?? 0;
    this.host = opts.host ?? "127.0.0.1";
    this.backend = opts.backend;
    this.resolveToken = opts.resolveToken;
  }

  get port(): number {
    return this.portValue;
  }

  address(): { port: number; family: string; address: string } | null {
    if (!this.server) return null;
    const addr = this.server.address();
    if (!addr || typeof addr === "string") return null;
    return { port: addr.port, family: addr.family, address: addr.address };
  }

  async start(): Promise<void> {
    if (this.server) return;
    this.server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        logger.error("[rest] request handler failed:", err);
        jsonError(res, err);
      });
    });

    return new Promise<void>((resolve, reject) => {
      this.server!.listen(this.portValue, this.host, () => {
        const addr = this.server!.address();
        if (addr && typeof addr !== "string") {
          this.portValue = addr.port;
        }
        logger.info(`[rest] Connect AI REST API listening on ${this.host}:${this.portValue}`);
        resolve();
      });
      this.server!.on("error", (err: Error) => {
        logger.error("[rest] server error:", err);
        reject(err);
      });
    });
  }

  stop(): Promise<void> {
    if (!this.server) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.server!.close(() => {
        this.server = null;
        resolve();
      });
    });
  }

  private async handleRequest(req: any, res: any): Promise<void> {
    const parsed = parseUrl(req.url ?? "/");
    const pathname = parsed.pathname ?? "/";
    const method = (req.method ?? "GET").toUpperCase();
    const query = parseQuery(req.url ?? "/");

    // CORS preflight
    if (method === "OPTIONS") {
      res.writeHead(204, {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "authorization, content-type",
        "Access-Control-Max-Age": "86400",
      });
      res.end();
      return;
    }

    // All API routes require authentication
    const rawToken = getBearerToken(req);
    if (!rawToken) {
      jsonResponse(res, 401, { error: true, code: "missing_token", message: "Authorization: Bearer <token> required." });
      return;
    }

    let token: AiToken;
    try {
      const resolved = await this.resolveToken(rawToken);
      if (!resolved || !verifyToken(rawToken, resolved.hash)) {
        jsonResponse(res, 401, { error: true, code: "invalid_token", message: "Invalid or revoked access token." });
        return;
      }
      token = resolved;
    } catch (err) {
      jsonError(res, err as Error);
      return;
    }

    // CORS headers
    res.setHeader("Access-Control-Allow-Origin", "*");

    const api = new AiApi(this.backend, token);

    try {
      // --- Files ---
      if (method === "GET" && pathname === "/api/v1/files") {
        const result = await api.listFiles({
          folderPath: query.folderPath || undefined,
          cursor: query.cursor ? Number(query.cursor) : undefined,
          pageSize: query.pageSize ? Number(query.pageSize) : undefined,
          includeTrashed: query.includeTrashed === "true",
        });
        jsonResponse(res, 200, result);
        return;
      }

      if (method === "GET" && pathname === "/api/v1/files/search") {
        if (!query.q) {
          jsonResponse(res, 400, { error: true, code: "missing_query", message: "Query parameter `q` is required." });
          return;
        }
        const result = await api.searchFiles({
          query: query.q,
          folderPath: query.folderPath || undefined,
          cursor: query.cursor ? Number(query.cursor) : undefined,
          pageSize: query.pageSize ? Number(query.pageSize) : undefined,
        });
        jsonResponse(res, 200, result);
        return;
      }

      const fileIdMatch = pathname.match(/^\/api\/v1\/files\/([^/]+)$/);
      if (fileIdMatch && method === "GET") {
        const result = await api.getFileMetadata(fileIdMatch[1]);
        jsonResponse(res, 200, result);
        return;
      }

      if (fileIdMatch && method === "DELETE") {
        await api.deleteFile({ fileId: fileIdMatch[1] });
        jsonResponse(res, 200, { success: true });
        return;
      }

      const downloadMatch = pathname.match(/^\/api\/v1\/files\/([^/]+)\/download$/);
      if (downloadMatch && method === "GET") {
        const result = await api.downloadFile({ fileId: downloadMatch[1] });
        jsonResponse(res, 200, result);
        return;
      }

      // --- Folders ---
      if (method === "POST" && pathname === "/api/v1/folders") {
        const body = JSON.parse(await readBody(req) || "{}");
        const result = await api.createFolder({ name: body.name, folderPath: body.folderPath || "/" });
        jsonResponse(res, 201, result);
        return;
      }

      // --- Rename / Move ---
      if (fileIdMatch && method === "PUT") {
        const body = JSON.parse(await readBody(req) || "{}");
        if (body.name) {
          const result = await api.renameFile({ fileId: fileIdMatch[1], name: body.name });
          jsonResponse(res, 200, result);
          return;
        }
        if (body.folderPath) {
          const result = await api.moveFile({ fileId: fileIdMatch[1], folderPath: body.folderPath });
          jsonResponse(res, 200, result);
          return;
        }
        jsonResponse(res, 400, { error: true, code: "missing_field", message: "Provide `name` or `folderPath`." });
        return;
      }

      // --- Upload ---
      if (method === "POST" && pathname === "/api/v1/files/upload") {
        // Multipart upload via bounded stream. The client streams the file
        // body; the server reads it in bounded chunks through UploadSource.
        const contentType = req.headers["content-type"] ?? "";
        const boundaryMatch = contentType.match(/boundary=([^;\s]+)/);
        if (!boundaryMatch) {
          jsonResponse(res, 400, { error: true, code: "missing_boundary", message: "multipart/form-data boundary required." });
          return;
        }
        const boundary = boundaryMatch[1];
        const fileName = query.name || "upload";
        const folderPath = query.folderPath || "/";
        const size = Number(query.size || "0");

        const { HttpBoundedSource } = await import("./boundedSource");
        const source = new HttpBoundedSource(req, boundary, size);

        const result = await api.uploadFile({
          name: fileName,
          size,
          source,
          folderPath,
          onProgress: (uploaded, total) => {
            // Progress is logged; the client polls /transfers for live updates.
            logger.debug(`[rest] upload progress ${uploaded}/${total}`);
          },
        });
        jsonResponse(res, 200, result);
        return;
      }

      // --- Download info ---
      if (fileIdMatch && method === "GET" && pathname.endsWith("/download")) {
        const result = await api.downloadFile({ fileId: fileIdMatch[1] });
        jsonResponse(res, 200, result);
        return;
      }

      // --- Transfers ---
      if (method === "GET" && pathname === "/api/v1/transfers") {
        const result = await api.listTransfers();
        jsonResponse(res, 200, result);
        return;
      }

      const transferMatch = pathname.match(/^\/api\/v1\/transfers\/([^/]+)\/cancel$/);
      if (transferMatch && method === "POST") {
        await api.cancelTransfer(transferMatch[1]);
        jsonResponse(res, 200, { success: true });
        return;
      }

      // --- HF import ---
      if (method === "POST" && pathname === "/api/v1/import/hf") {
        const body = JSON.parse(await readBody(req) || "{}");
        if (!body.url) {
          jsonResponse(res, 400, { error: true, code: "missing_url", message: "Request body must include `url`." });
          return;
        }
        const result = await api.importHfRepository({ url: body.url });
        jsonResponse(res, 202, result);
        return;
      }

      // --- Token info ---
      if (method === "GET" && pathname === "/api/v1/token") {
        jsonResponse(res, 200, {
          id: token.id,
          name: token.name,
          scopes: token.scopes,
          createdAt: token.createdAt,
          expiresAt: token.expiresAt,
          lastUsedAt: token.lastUsedAt,
          revoked: token.revoked,
        });
        return;
      }

      jsonResponse(res, 404, { error: true, code: "not_found", message: `Unknown endpoint ${method} ${pathname}` });
    } catch (err: any) {
      if (err instanceof AiError) {
        jsonResponse(res, err.status, {
          error: true,
          code: err.code,
          message: err.message,
        });
        return;
      }
      jsonError(res, err);
    }
  }
}

/** Create and start a REST server. */
export async function createRestServer(opts: RestServerOptions): Promise<RestServer> {
  const server = new RestServer(opts);
  await server.start();
  return server;
}
