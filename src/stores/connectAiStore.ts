import { create } from "zustand";
import { logger } from "@/lib/logger";
import {
  AiToken,
  AiScope,
  ALL_SCOPES,
  DEFAULT_SCOPES,
  createToken,
} from "@/lib/ai/tokens";
import { saveSecret, getSecret } from "@/lib/secure/vault";

const VAULT_KEY_AI_TOKENS = "ai_tokens";

export interface AiActivityEntry {
  id: string;
  tokenId: string;
  tokenName: string;
  operation: string;
  scope: AiScope;
  path?: string;
  success: boolean;
  error?: string;
  at: number;
}

export interface ConnectAiState {
  tokens: AiToken[];
  scopes: AiScope[];
  creating: boolean;
  createdRawToken: string | null;
  activity: AiActivityEntry[];
  loading: boolean;
  restServerRunning: boolean;
  restServerPort: number | null;
  restServerUrl: string | null;
  mcpServerRunning: boolean;

  loadTokens: () => Promise<void>;
  setScopes: (scopes: AiScope[]) => void;
  toggleScope: (scope: AiScope) => void;
  createIntegrationToken: (name: string, expiresInDays?: number) => Promise<string | null>;
  revokeToken: (id: string) => Promise<void>;
  revokeAllTokens: () => Promise<void>;
  logActivity: (
    tokenId: string,
    tokenName: string,
    operation: string,
    scope: AiScope,
    opts?: { path?: string; success?: boolean; error?: string }
  ) => void;
  getActivityForToken: (tokenId: string) => AiActivityEntry[];
  /** Replace the full token array (used to update lastUsedAt after API calls). */
  setTokens: (tokens: AiToken[]) => void;
  setRestServerStatus: (running: boolean, port: number | null, url: string | null) => void;
  setMcpServerStatus: (running: boolean) => void;
}

const MAX_ACTIVITY = 500;

function loadTokensFromVault(): AiToken[] {
  if (typeof localStorage === "undefined") return [];
  try {
    const raw = localStorage.getItem("teledrive_ai_tokens_cache");
    if (!raw) return [];
    return JSON.parse(raw) as AiToken[];
  } catch {
    return [];
  }
}

function persistTokensCache(tokens: AiToken[]): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem("teledrive_ai_tokens_cache", JSON.stringify(tokens));
  } catch {
    // ignore
  }
}

export const useConnectAiStore = create<ConnectAiState>((set, get) => ({
  tokens: [],
  scopes: [...DEFAULT_SCOPES],
  creating: false,
  createdRawToken: null,
  activity: [],
  loading: false,
  restServerRunning: false,
  restServerPort: null,
  restServerUrl: null,
  mcpServerRunning: false,

  loadTokens: async () => {
    set({ loading: true });
    try {
      let tokens: AiToken[] = [];
      const vaultRaw = await getSecret(VAULT_KEY_AI_TOKENS).catch(() => null);
      if (vaultRaw) {
        try {
          tokens = JSON.parse(vaultRaw) as AiToken[];
        } catch {
          tokens = [];
        }
      } else {
        tokens = loadTokensFromVault();
      }
      set({ tokens });
    } catch (err) {
      logger.error("[connect-ai] loadTokens failed:", err);
    } finally {
      set({ loading: false });
    }
  },

  setScopes: (scopes) => {
    const valid = scopes.filter((s) => ALL_SCOPES.includes(s));
    set({ scopes: valid });
  },

  toggleScope: (scope) =>
    set((state) => {
      const next = new Set(state.scopes);
      if (next.has(scope)) next.delete(scope);
      else next.add(scope);
      return { scopes: Array.from(next) };
    }),

  createIntegrationToken: async (name, expiresInDays) => {
    const { scopes } = get();
    set({ creating: true, createdRawToken: null });
    try {
      const record = createToken({ name, scopes, expiresInDays });
      const tokens = [...get().tokens, { ...record, rawToken: undefined }];
      await saveSecret(VAULT_KEY_AI_TOKENS, JSON.stringify(tokens)).catch((err) => {
        logger.error("[connect-ai] failed to persist token hash:", err);
        throw err;
      });
      persistTokensCache(tokens);
      set({
        tokens,
        creating: false,
        createdRawToken: record.rawToken,
      });
      get().logActivity(
        record.id,
        record.name,
        "token_created",
        "READ",
        { success: true }
      );
      return record.rawToken;
    } catch (err: any) {
      logger.error("[connect-ai] createIntegrationToken failed:", err);
      set({ creating: false });
      return null;
    }
  },

  revokeToken: async (id) => {
    const token = get().tokens.find((t) => t.id === id);
    const next = get().tokens.map((t) =>
      t.id === id ? { ...t, revoked: true } : t
    );
    await saveSecret(VAULT_KEY_AI_TOKENS, JSON.stringify(next)).catch((err) => {
      logger.error("[connect-ai] revokeToken failed:", err);
      throw err;
    });
    persistTokensCache(next);
    set({ tokens: next });
    if (token) {
      get().logActivity(token.id, token.name, "token_revoked", "READ", {
        success: true,
      });
    }
  },

  revokeAllTokens: async () => {
    const next = get().tokens.map((t) => ({ ...t, revoked: true }));
    await saveSecret(VAULT_KEY_AI_TOKENS, JSON.stringify(next)).catch((err) => {
      logger.error("[connect-ai] revokeAllTokens failed:", err);
      throw err;
    });
    persistTokensCache(next);
    set({ tokens: next });
    for (const t of next) {
      get().logActivity(t.id, t.name, "token_revoked", "READ", { success: true });
    }
  },

  logActivity: (tokenId, tokenName, operation, scope, opts = {}) => {
    const entry: AiActivityEntry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      tokenId,
      tokenName,
      operation,
      scope,
      path: opts.path,
      success: opts.success ?? true,
      error: opts.error,
      at: Date.now(),
    };
    set((state) => {
      const next = [entry, ...state.activity].slice(0, MAX_ACTIVITY);
      return { activity: next };
    });
  },

  getActivityForToken: (tokenId) =>
    get().activity.filter((e) => e.tokenId === tokenId).slice(0, 50),

  setTokens: (tokens) => {
    persistTokensCache(tokens);
    set({ tokens });
  },

  setRestServerStatus: (running, port, url) =>
    set({ restServerRunning: running, restServerPort: port, restServerUrl: url }),

  setMcpServerStatus: (running) => set({ mcpServerRunning: running }),
}));

// Hydrate cached tokens synchronously so the UI never flashes empty on reload.
if (typeof localStorage !== "undefined") {
  try {
    const cached = loadTokensFromVault();
    if (cached.length > 0) {
      useConnectAiStore.setState({ tokens: cached });
    }
  } catch {
    // ignore
  }
}
