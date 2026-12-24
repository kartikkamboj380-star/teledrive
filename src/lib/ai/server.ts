import { logger } from "@/lib/logger";
import { RestServer, createRestServer } from "./restServer";
import { McpServer, createMcpServer } from "./mcpServer";
import { type AiBackend } from "./api";
import { type AiToken } from "./tokens";

/**
 * Connect AI — server lifecycle orchestration.
 *
 * The REST HTTP API and MCP stdio server run locally on the user's device
 * (localhost only). They authenticate every request with scoped, revocable
 * access tokens and enforce least privilege. Telegram credentials are never
 * exposed.
 *
 * These servers run in a Node context. The Tauri webview frontend cannot
 * host a Node `http` server or stdio server directly; this module exposes
 * start/stop functions that work in a Node entry point (Tauri sidecar,
 * embedded Node worker, or standalone dev process).
 *
 * The caller supplies the `AiBackend`, `resolveToken`, and status callbacks.
 * This module does not import React/Zustand stores, so it is safe to import
 * in a pure Node process.
 */

export interface AiServers {
  rest: RestServer | null;
  mcp: McpServer | null;
  restPort: number | null;
  restUrl: string | null;
}

export interface ServerCallbacks {
  /** Resolve a raw Bearer token to a stored AiToken record. Hash is verified
   *  internally by the server/MCP handlers. */
  resolveToken: (rawToken: string) => AiToken | null | Promise<AiToken | null>;
  /** Called when REST server start/stop status changes. */
  onRestStatus?: (running: boolean, port: number | null, url: string | null) => void;
  /** Called when MCP server start/stop status changes. */
  onMcpStatus?: (running: boolean) => void;
}

let servers: AiServers = { rest: null, mcp: null, restPort: null, restUrl: null };

export function getServers(): AiServers {
  return { ...servers };
}

export async function startRestServer(
  backend: AiBackend,
  port: number = 0,
  callbacks: ServerCallbacks
): Promise<number> {
  if (servers.rest) return servers.restPort!;

  const server = await createRestServer({
    port,
    host: "127.0.0.1",
    backend,
    resolveToken: callbacks.resolveToken,
  });
  servers.rest = server;
  const addr = server.address();
  servers.restPort = addr ? addr.port : port;
  servers.restUrl = `http://127.0.0.1:${servers.restPort}`;
  logger.info(`[ai] REST API server started at ${servers.restUrl}`);
  callbacks.onRestStatus?.(true, servers.restPort, servers.restUrl);
  return servers.restPort;
}

export async function stopRestServer(callbacks?: ServerCallbacks): Promise<void> {
  if (servers.rest) {
    await servers.rest.stop();
    servers.rest = null;
  }
  servers.restPort = null;
  servers.restUrl = null;
  callbacks?.onRestStatus?.(false, null, null);
}

export function startMcpServer(
  backend: AiBackend,
  callbacks: ServerCallbacks
): void {
  if (servers.mcp) return;

  const mcp = createMcpServer({
    backend,
    resolveToken: callbacks.resolveToken,
  });
  servers.mcp = mcp;
  mcp.start();
  logger.info("[ai] MCP stdio server started");
  callbacks.onMcpStatus?.(true);
}

export function stopMcpServer(callbacks?: ServerCallbacks): void {
  if (servers.mcp) {
    servers.mcp.stop();
    servers.mcp = null;
  }
  callbacks?.onMcpStatus?.(false);
}

export async function stopAllServers(callbacks?: ServerCallbacks): Promise<void> {
  await stopRestServer(callbacks);
  stopMcpServer(callbacks);
}

export { createTelegramBackend } from "./telegramBackend";
export type { TelegramBackendDeps } from "./telegramBackend";
