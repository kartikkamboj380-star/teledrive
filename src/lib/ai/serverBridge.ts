import { logger } from "@/lib/logger";
import { invoke } from "@tauri-apps/api/core";
import { useConnectAiStore } from "@/stores/connectAiStore";

/**
 * Connect AI — frontend bridge for managing the REST API and MCP servers.
 *
 * The Connect AI servers (REST HTTP API + MCP stdio) run in a Node.js
 * context, not inside the Tauri webview. This bridge tracks server status
 * in the connectAi store and persists start intent to the vault.
 *
 * To actually run the servers, start a separate Node.js process:
 *   npx tsx src-ai/server.ts --rest      (REST HTTP API)
 *   npx tsx src-ai/server.ts --mcp        (MCP stdio server)
 *   npx tsx src-ai/server.ts              (both)
 *
 * On platforms where a Node.js process can be spawned (desktop), the bridge
 * can be extended to use @tauri-apps/plugin-shell or a custom Tauri command.
 * On mobile, the user starts the server manually and enters the connection
 * details in the Connect AI page.
 *
 * Telegram credentials are never exposed: only scoped access tokens and
 * logical file descriptors cross the process boundary.
 */

let restServerPort: number | null = null;
let restServerUrl: string | null = null;

export async function startRestServerBridge(): Promise<void> {
  const setStatus = useConnectAiStore.getState().setRestServerStatus;

  try {
    // Persist the intent to start the REST server. On desktop, a separate
    // Tauri command or shell plugin can pick this up and launch the Node
    // process. On mobile, the user starts it manually.
    await invoke("save_vault_value", {
      key: "ai_rest_server_intent",
      value: JSON.stringify({
        wanted: true,
        at: Date.now(),
        instruction: "Run: npx tsx src-ai/server.ts --rest",
      }),
    }).catch(() => {});

    // Mark as starting. The port will be updated when the child process
    // reports back (via a future IPC mechanism).
    setStatus(true, null, null);
    logger.info("[ai] REST server start intent persisted");
  } catch (err: any) {
    logger.error("[ai] Failed to persist REST server intent:", err);
    setStatus(false, null, null);
    throw err;
  }
}

export async function stopRestServerBridge(): Promise<void> {
  const setStatus = useConnectAiStore.getState().setRestServerStatus;
  restServerPort = null;
  restServerUrl = null;

  try {
    await invoke("save_vault_value", {
      key: "ai_rest_server_intent",
      value: JSON.stringify({ wanted: false, at: Date.now() }),
    }).catch(() => {});
  } catch {
    // ignore
  }

  setStatus(false, null, null);
}

export async function startMcpServerBridge(): Promise<void> {
  const setStatus = useConnectAiStore.getState().setMcpServerStatus;

  try {
    await invoke("save_vault_value", {
      key: "ai_mcp_server_intent",
      value: JSON.stringify({
        wanted: true,
        at: Date.now(),
        instruction: "Run: npx tsx src-ai/server.ts --mcp",
      }),
    }).catch(() => {});

    setStatus(true);
    logger.info("[ai] MCP server start intent persisted");
  } catch (err: any) {
    logger.error("[ai] Failed to persist MCP server intent:", err);
    setStatus(false);
    throw err;
  }
}

export async function stopMcpServerBridge(): Promise<void> {
  const setStatus = useConnectAiStore.getState().setMcpServerStatus;

  try {
    await invoke("save_vault_value", {
      key: "ai_mcp_server_intent",
      value: JSON.stringify({ wanted: false, at: Date.now() }),
    }).catch(() => {});
  } catch {
    // ignore
  }

  setStatus(false);
}

export async function stopAllServersBridge(): Promise<void> {
  await stopRestServerBridge();
  await stopMcpServerBridge();
}

export function getMcpConfig(): string {
  return JSON.stringify(
    {
      mcpServers: {
        teledrive: {
          command: "npx",
          args: ["tsx", "src-ai/server.ts", "--mcp"],
        },
      },
    },
    null,
    2
  );
}

export function getRestBaseUrl(): string | null {
  return restServerUrl;
}

export function getRestPort(): number | null {
  return restServerPort;
}

export async function persistServerIntent(
  type: "rest" | "mcp",
  running: boolean
): Promise<void> {
  try {
    await invoke("save_vault_value", {
      key: `ai_${type}_server`,
      value: JSON.stringify({ running, at: Date.now() }),
    }).catch(() => {});
  } catch {
    // ignore
  }
}

export async function canSpawnServers(): Promise<boolean> {
  // Tauri v2 @tauri-apps/plugin-process only exposes exit/relaunch,
  // not spawn. Server processes are started manually or via a sidecar.
  return false;
}
