#!/usr/bin/env npx tsx
/**
 * Connect AI — Node.js server entry point.
 *
 * Run with: npx tsx src-ai/server.ts [--rest] [--mcp] [--port PORT]
 *
 * Hosts the Connect AI REST HTTP API and/or MCP stdio server in a Node.js
 * process. Reads app vault and session files directly (no React/Zustand
 * stores in this context).
 */

import { createRestServer, startRestServer, stopRestServer } from "@/lib/ai/server";
import { startMcpServer, stopMcpServer } from "@/lib/ai/server";
import { createTelegramBackend } from "@/lib/ai/telegramBackend";
import { type ServerCallbacks } from "@/lib/ai/server";
import { type AiBackend } from "@/lib/ai/api";
import { type AiToken } from "@/lib/ai/tokens";
import { hashToken } from "@/lib/ai/tokens";
import * as fs from "fs";
import * as path from "path";
import * as os from "os";

function vaultPath(): string {
  const base =
    process.env.APPDATA ||
    process.env.XDG_DATA_HOME ||
    path.join(os.homedir(), ".config", "TeleDrive");
  return path.join(base, "teledrive_vault.json");
}

function loadVaultValue(key: string): string | null {
  try {
    const p = vaultPath();
    if (!fs.existsSync(p)) return null;
    const data = JSON.parse(fs.readFileSync(p, "utf8"));
    return data[key] ?? null;
  } catch {
    return null;
  }
}

function saveVaultValue(key: string, value: string): void {
  try {
    const p = vaultPath();
    const dir = path.dirname(p);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    let data: Record<string, string> = {};
    if (fs.existsSync(p)) {
      data = JSON.parse(fs.readFileSync(p, "utf8"));
    }
    data[key] = value;
    fs.writeFileSync(p, JSON.stringify(data, null, 2));
  } catch {
    // ignore
  }
}

function buildBackend(): AiBackend {
  const deps = {
    getPhoneNumber: () => {
      const sess = loadVaultValue("teledrive_session");
      return sess ? (sess as any).phone ?? null : null;
    },
    getFiles: () => [],
    setFiles: () => {},
    getQueue: () => [],
    updateQueueItem: () => {},
    logActivity: () => {},
    setTokens: () => {},
    getTokensSnapshot: () => [],
    saveVaultValue: async (key: string, value: string) =>
      saveVaultValue(key, value),
  };
  return createTelegramBackend(deps as any);
}

const callbacks: ServerCallbacks = {
  resolveToken: async (rawToken: string): Promise<AiToken | null> => {
    const tokensStr = loadVaultValue("ai_tokens");
    if (!tokensStr) return null;
    try {
      const tokens: AiToken[] = JSON.parse(tokensStr);
      const token = tokens.find((t) => hashToken(rawToken) === t.hash);
      return token ?? null;
    } catch {
      return null;
    }
  },
  onRestStatus: (running, port, url) => {
    console.log(
      `[ai] REST server ${running ? "started" : "stopped"} at ${url ?? "-"}`
    );
  },
  onMcpStatus: (running) => {
    console.log(`[ai] MCP server ${running ? "started" : "stopped"}`);
  },
};

async function main() {
  const args = process.argv.slice(2);
  const portArg = args.find((a) => a.startsWith("--port="));
  const port = portArg ? parseInt(portArg.split("=")[1], 10) : 0;
  const restOnly = args.includes("--rest");
  const mcpOnly = args.includes("--mcp");
  const startBoth = !restOnly && !mcpOnly;

  const backend = buildBackend();

  if (startBoth || restOnly) {
    try {
      const restPort = await startRestServer(backend, port, callbacks);
      console.log(`[ai] Connect AI REST API listening on 127.0.0.1:${restPort}`);
    } catch (err) {
      console.error("[ai] Failed to start REST server:", err);
      process.exit(1);
    }
  }

  if (startBoth || mcpOnly) {
    try {
      startMcpServer(backend, callbacks);
      console.log("[ai] Connect AI MCP server started on stdio");
    } catch (err) {
      console.error("[ai] Failed to start MCP server:", err);
      process.exit(1);
    }
  }

  process.on("SIGTERM", async () => {
    await stopRestServer(callbacks);
    stopMcpServer(callbacks);
    process.exit(0);
  });

  process.on("SIGINT", async () => {
    await stopRestServer(callbacks);
    stopMcpServer(callbacks);
    process.exit(0);
  });
}

main().catch((err) => {
  console.error("[ai] Fatal error:", err);
  process.exit(1);
});
