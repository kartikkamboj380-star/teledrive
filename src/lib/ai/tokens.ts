import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, randomBytes } from "@noble/hashes/utils.js";

/**
 * Connect AI (Feature A) — scoped, revocable access tokens for AI clients
 * and agents. Tokens are separate from Telegram credentials: a raw token is
 * shown exactly once at creation time, and only its SHA-256 hash is ever
 * stored (vault/local state, never logs). Never a Telegram session string,
 * phone code, API hash, or encryption master key.
 */

export type AiScope = "READ" | "DOWNLOAD" | "UPLOAD" | "MANAGE" | "DELETE" | "SHARE";

export const ALL_SCOPES: AiScope[] = [
  "READ",
  "DOWNLOAD",
  "UPLOAD",
  "MANAGE",
  "DELETE",
  "SHARE",
] as const;

export interface AiScopeSpec {
  label: string;
  description: string;
  destructive: boolean;
}

export const SCOPE_SPECS: Record<AiScope, AiScopeSpec> = {
  READ: {
    label: "Read files & metadata",
    description: "List, search, and read file metadata and sizes.",
    destructive: false,
  },
  DOWNLOAD: {
    label: "Download & stream files",
    description: "Download or stream files, including large segmented files.",
    destructive: false,
  },
  UPLOAD: {
    label: "Upload files",
    description: "Upload new files to the drive using bounded-memory streaming.",
    destructive: false,
  },
  MANAGE: {
    label: "Manage folders",
    description: "Create folders, rename and move files.",
    destructive: false,
  },
  DELETE: {
    label: "Delete files",
    description: "Move files to trash or permanently delete them.",
    destructive: true,
  },
  SHARE: {
    label: "Share links",
    description: "Create and revoke share links (not yet implemented in TeleDrive).",
    destructive: false,
  },
} as const;

export const DEFAULT_SCOPES: AiScope[] = []; // least privilege: nothing by default

export interface AiToken {
  id: string;
  name: string;
  hash: string; // SHA-256 of the raw token — the raw value is never stored
  scopes: AiScope[];
  createdAt: number;
  expiresAt?: number;
  lastUsedAt?: number;
  revoked: boolean;
}

export interface NewTokenRequest {
  name: string;
  scopes: AiScope[];
  expiresInDays?: number;
}

/** 43 random bytes → 86 hex chars, ~344 bits of entropy. */
export function generateToken(): string {
  return bytesToHex(randomBytes(43));
}

export function hashToken(token: string): string {
  return bytesToHex(sha256(new TextEncoder().encode(token)));
}

export function verifyToken(raw: string, hash: string): boolean {
  try {
    return hashToken(raw) === hash;
  } catch {
    return false;
  }
}

export function createToken(request: NewTokenRequest): AiToken & { rawToken: string } {
  const rawToken = generateToken();
  const now = Date.now();
  const scopes = Array.from(new Set((request.scopes ?? []).filter((s) => ALL_SCOPES.includes(s))));
  return {
    id: bytesToHex(sha256(new TextEncoder().encode(`${rawToken}:${now}`))).slice(0, 24),
    name: request.name.trim() || "Untitled integration",
    hash: hashToken(rawToken),
    scopes,
    createdAt: now,
    ...(request.expiresInDays && request.expiresInDays > 0
      ? { expiresAt: now + request.expiresInDays * 86_400_000 }
      : {}),
    lastUsedAt: undefined,
    revoked: false,
    rawToken,
  };
}

export function hasScope(token: AiToken, scope: AiScope): boolean {
  return !token.revoked && token.scopes.includes(scope);
}

export function isExpired(token: AiToken): boolean {
  return token.expiresAt != null && Date.now() > token.expiresAt;
}

export function isValid(token: AiToken): boolean {
  return !token.revoked && !isExpired(token);
}

export function scopesCover(scopes: AiScope[], required: AiScope[]): boolean {
  return required.every((scope) => scopes.includes(scope));
}

export function isFullAccess(scopes: AiScope[]): boolean {
  return ALL_SCOPES.every((scope) => scopes.includes(scope));
}

export function invalidScopes(scopes: AiScope[]): AiScope[] {
  return scopes.filter((s) => !ALL_SCOPES.includes(s));
}
