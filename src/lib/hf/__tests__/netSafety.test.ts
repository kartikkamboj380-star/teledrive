import { describe, it, expect } from "vitest";
import { isForbiddenAddress, checkDirectUrlSyntax, redactUrl, redactText, diagnosticId } from "../netSafety";

describe("isForbiddenAddress", () => {
  it.each([
    "127.0.0.1", "10.1.2.3", "172.16.0.5", "172.31.255.1", "192.168.1.1", "169.254.169.254",
    "100.64.0.1", "0.0.0.0", "224.0.0.1", "240.0.0.1", "255.255.255.255",
    "::1", "::", "fe80::1", "fc00::1", "fd12:3456::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:169.254.169.254",
    "64:ff9b::a9fe:a9fe",
  ])("blocks %s", (ip) => {
    expect(isForbiddenAddress(ip)).toBe(true);
  });
  it.each(["8.8.8.8", "1.1.1.1", "172.32.0.1", "104.18.2.3", "2606:4700:4700::1111"])("allows public %s", (ip) => {
    expect(isForbiddenAddress(ip)).toBe(false);
  });
  it("treats malformed addresses as forbidden", () => {
    expect(isForbiddenAddress("not-an-ip")).toBe(true);
    expect(isForbiddenAddress("999.1.1.1")).toBe(true);
  });
});

describe("checkDirectUrlSyntax", () => {
  it("accepts https and http file URLs", () => {
    expect(checkDirectUrlSyntax("https://example.com/files/a.zip").ok).toBe(true);
    expect(checkDirectUrlSyntax("http://example.com/a.bin").ok).toBe(true);
  });
  it.each([
    ["file:///etc/passwd", "scheme"],
    ["ftp://example.com/a", "scheme"],
    ["data:text/plain,hi", "scheme"],
    ["javascript:alert(1)", "scheme"],
    ["http://localhost:8080/x", "Local"],
    ["http://intranet.internal/x", "Local"],
    ["http://127.0.0.1/x", "private"],
    ["http://169.254.169.254/latest/meta-data", "private"],
    ["http://user:pass@example.com/a", "passwords"],
    ["not a url", "valid URL"],
  ])("rejects %s", (url, reason) => {
    const r = checkDirectUrlSyntax(url);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason.toLowerCase()).toContain(reason.toLowerCase());
  });
});

describe("redaction", () => {
  it("removes signed query values but keeps host and path", () => {
    const out = redactUrl("https://cdn.example.com/a/model.gguf?X-Amz-Signature=abc123&X-Amz-Credential=zzz&part=2");
    expect(out).toContain("https://cdn.example.com/a/model.gguf");
    expect(out).not.toContain("abc123");
    expect(out).not.toContain("zzz");
    expect(out).toContain("X-Amz-Signature=[REDACTED]");
  });
  it("redacts tokens and bearer headers from free text", () => {
    const text = "failed with Authorization: Bearer hf_abcdefghijklmnopqrstuvwxyz0123 at https://x.y/z?sig=SECRET";
    const out = redactText(text);
    expect(out).not.toContain("hf_abcdefghijklmnopqrstuvwxyz0123");
    expect(out).not.toContain("SECRET");
  });
  it("produces a stable short diagnostic id", () => {
    expect(diagnosticId("abc")).toBe(diagnosticId("abc"));
    expect(diagnosticId("abc")).toMatch(/^[0-9a-f]{8}$/);
  });
});
