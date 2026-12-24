import { describe, expect, it } from "vitest";
import {
  AiScope,
  ALL_SCOPES,
  createToken,
  DEFAULT_SCOPES,
  generateToken,
  hashToken,
  hasScope,
  invalidScopes,
  isExpired,
  isFullAccess,
  isValid,
  scopesCover,
  verifyToken,
} from "../tokens";

describe("AiScope", () => {
  it("lists six scopes with read/download/upload/manage/delete/share", () => {
    expect(ALL_SCOPES).toEqual([
      "READ",
      "DOWNLOAD",
      "UPLOAD",
      "MANAGE",
      "DELETE",
      "SHARE",
    ]);
  });

  it("defaults to least privilege (no scopes)", () => {
    expect(DEFAULT_SCOPES).toEqual([]);
  });
});

describe("generateToken", () => {
  it("produces unique 86-char hex tokens", () => {
    const a = generateToken();
    const b = generateToken();
    expect(a).toMatch(/^[0-9a-f]{86}$/);
    expect(a).not.toBe(b);
  });
});

describe("hashToken / verifyToken", () => {
  it("hashes and verifies tokens; rejects wrong tokens", () => {
    const token = generateToken();
    const hash = hashToken(token);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyToken(token, hash)).toBe(true);
    expect(verifyToken("wrong-token", hash)).toBe(false);
    expect(hashToken(token)).toBe(hash); // deterministic
  });
});

describe("createToken", () => {
  it("exposes rawToken once and stores only the hash", () => {
    const record = createToken({ name: "My Agent", scopes: ["READ", "DOWNLOAD"] });
    expect(typeof record.rawToken).toBe("string");
    expect(record.rawToken.length).toBe(86);
    expect(record.hash).not.toBe(record.rawToken);
    expect(verifyToken(record.rawToken, record.hash)).toBe(true);
    expect(record.scopes).toEqual(["READ", "DOWNLOAD"]);
    expect(record.revoked).toBe(false);
    expect(record.createdAt).toBeLessThanOrEqual(Date.now());
    expect(record.id.length).toBe(24);
  });

  it("defaults to no scopes (least privilege)", () => {
    const record = createToken({ name: "Empty", scopes: [] });
    expect(record.scopes).toEqual([]);
  });

  it("supports explicit expiry", () => {
    const record = createToken({ name: "Expiring", scopes: ["READ"], expiresInDays: 7 });
    expect(record.expiresAt).toBeGreaterThan(Date.now());
    expect(isExpired(record)).toBe(false);
    expect(isValid(record)).toBe(true);
  });
});

describe("scope helpers", () => {
  const token: AiScope[] = ["READ", "DOWNLOAD"];

  it("checks single scopes", () => {
    expect(hasScope({ scopes: token, revoked: false } as any, "READ")).toBe(true);
    expect(hasScope({ scopes: token, revoked: false } as any, "UPLOAD")).toBe(false);
    expect(hasScope({ scopes: token, revoked: true } as any, "READ")).toBe(false);
  });

  it("detects full access only when every scope is selected", () => {
    expect(isFullAccess([...ALL_SCOPES])).toBe(true);
    expect(isFullAccess(["READ", "DOWNLOAD"])).toBe(false);
  });

  it("covers required scopes", () => {
    expect(scopesCover(["READ", "DOWNLOAD", "UPLOAD"], ["READ", "DOWNLOAD"])).toBe(true);
    expect(scopesCover(["READ"], ["READ", "DELETE"])).toBe(false);
  });

  it("flags invalid scopes", () => {
    expect(invalidScopes(["READ", "NOPE" as unknown as AiScope])).toEqual([
      "NOPE",
    ]);
    expect(invalidScopes(["READ"])).toEqual([]);
  });
});
