/**
 * Network safety helpers shared by the remote worker and tests.
 *
 *  - SSRF guard for direct download URLs (blocks loopback, private, link-local,
 *    multicast, reserved and cloud-metadata address ranges).
 *  - Redaction of URLs/headers/tokens for logs, diagnostics and job status.
 *
 * Pure functions only: no DNS or network access here (the worker resolves DNS
 * and calls `isForbiddenAddress` on every resolved address).
 */

const IPV4_FORBIDDEN_CIDRS: Array<[string, number]> = [
  ["0.0.0.0", 8], // "this" network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, includes cloud metadata 169.254.169.254
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved
  ["255.255.255.255", 32], // broadcast
];

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let n = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const v = Number(p);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n >>> 0;
}

function inCidrV4(ip: number, base: string, bits: number): boolean {
  const b = ipv4ToInt(base)!;
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return ((ip & mask) >>> 0) === ((b & mask) >>> 0);
}

/** Expand an IPv6 literal to 8 hextets, or null when malformed. Handles embedded IPv4. */
function expandIPv6(ip: string): number[] | null {
  let s = ip.toLowerCase().split("%")[0];
  // embedded IPv4 tail, e.g. ::ffff:1.2.3.4
  const v4 = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const n = ipv4ToInt(v4[1]);
    if (n === null) return null;
    s = s.slice(0, s.length - v4[1].length) + ((n >>> 16).toString(16) + ":" + (n & 0xffff).toString(16));
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 && head.length !== 8) return null;
  if (halves.length === 2 && missing < 1) return null;
  const all = [...head, ...Array(halves.length === 2 ? missing : 0).fill("0"), ...tail];
  if (all.length !== 8) return null;
  const out: number[] = [];
  for (const h of all) {
    if (!/^[0-9a-f]{1,4}$/.test(h)) return null;
    out.push(parseInt(h, 16));
  }
  return out;
}

/**
 * True when the address must never be contacted by the worker for a direct
 * download. Unknown/unparseable addresses are treated as forbidden.
 */
export function isForbiddenAddress(address: string): boolean {
  const addr = address.trim().replace(/^\[|\]$/g, "");
  if (addr.includes(":")) {
    const h = expandIPv6(addr);
    if (!h) return true;
    const allZeroPrefix = h.slice(0, 5).every((x) => x === 0);
    // ::ffff:a.b.c.d (IPv4-mapped) -> check the embedded IPv4
    if (allZeroPrefix && h[5] === 0xffff) {
      const v4 = ((h[6] << 16) | h[7]) >>> 0;
      return isForbiddenAddress(
        `${v4 >>> 24}.${(v4 >>> 16) & 255}.${(v4 >>> 8) & 255}.${v4 & 255}`
      );
    }
    // ::ffff:0:0/96 translated, 64:ff9b::/96 NAT64 -> check embedded IPv4
    if (h[0] === 0x64 && h[1] === 0xff9b && h.slice(2, 6).every((x) => x === 0)) {
      const v4 = ((h[6] << 16) | h[7]) >>> 0;
      return isForbiddenAddress(`${v4 >>> 24}.${(v4 >>> 16) & 255}.${(v4 >>> 8) & 255}.${v4 & 255}`);
    }
    if (h.every((x) => x === 0)) return true; // ::
    if (h.slice(0, 7).every((x) => x === 0) && h[7] === 1) return true; // ::1 loopback
    if ((h[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((h[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    if ((h[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (h[0] === 0x2001 && h[1] === 0x0db8) return true; // documentation
    if (h[0] === 0x0100 && h.slice(1, 4).every((x) => x === 0)) return true; // discard 100::/64
    return false;
  }
  const n = ipv4ToInt(addr);
  if (n === null) return true;
  return IPV4_FORBIDDEN_CIDRS.some(([base, bits]) => inCidrV4(n, base, bits));
}

export type UrlCheck = { ok: true; url: URL } | { ok: false; reason: string };

/**
 * Structural check of a direct download URL: http(s) only, no credentials in
 * the URL, a hostname (not a bare IP literal that is forbidden), and no
 * localhost names. DNS-level checks happen in the worker.
 */
export function checkDirectUrlSyntax(input: string): UrlCheck {
  const text = (input ?? "").trim();
  if (!text) return { ok: false, reason: "Paste a direct file download link." };
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return { ok: false, reason: "This is not a valid URL." };
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    return { ok: false, reason: `The ${u.protocol} scheme is not allowed. Use http:// or https://.` };
  }
  if (u.username || u.password) {
    return { ok: false, reason: "URLs with embedded usernames or passwords are not accepted." };
  }
  const host = u.hostname.toLowerCase();
  if (!host) return { ok: false, reason: "The URL has no host name." };
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return { ok: false, reason: "Local and internal host names are not allowed." };
  }
  const bare = host.replace(/^\[|\]$/g, "");
  if (bare.includes(":") || /^[\d.]+$/.test(bare)) {
    if (isForbiddenAddress(bare)) return { ok: false, reason: "This address is private or reserved and is blocked." };
  }
  return { ok: true, url: u };
}

const SECRET_QUERY_KEYS = /^(sig|signature|x-amz-signature|x-amz-credential|x-amz-security-token|token|access_token|key|api[_-]?key|x-goog-signature|x-goog-credential|sv|se|st|sp|skoid|sktid|skt|ske|sks|skv|sr|spr|sdd|hash|expires|policy|key-pair-id|x-goog-algorithm)$/i;

/**
 * Redact a URL for logs and UI: keep scheme, host and path; replace every
 * query value (signed URLs carry credentials in the query) and drop userinfo.
 */
export function redactUrl(input: string): string {
  try {
    const u = new URL(input);
    const keys = [...new Set([...u.searchParams.keys()])];
    if (keys.length > 0) {
      const names = keys.map((k) => `${k}=${SECRET_QUERY_KEYS.test(k) ? "[REDACTED]" : "[…]"}`);
      u.search = "?" + names.join("&");
    }
    u.username = "";
    u.password = "";
    return u.toString();
  } catch {
    return "[invalid-url]";
  }
}

/** Remove secrets from arbitrary text (tokens, bearer headers, signed query strings, session strings). */
export function redactText(text: string): string {
  return String(text)
    .replace(/hf_[A-Za-z0-9]{20,}/g, "hf_[REDACTED]")
    .replace(/github_pat_[A-Za-z0-9_]{20,}/g, "github_pat_[REDACTED]")
    .replace(/gh[pousr]_[A-Za-z0-9]{20,}/g, "gh_[REDACTED]")
    .replace(/(Bearer|Authorization:?)\s+[A-Za-z0-9._~+\/-]+=*/gi, "$1 [REDACTED]")
    .replace(/https?:\/\/[^\s"'<>)]+/g, (m) => redactUrl(m))
    .replace(/\b1[A-Za-z0-9+/=]{200,}/g, "[REDACTED_SESSION]");
}

/** Short, non-reversible diagnostic id to quote in support messages. */
export function diagnosticId(seed: string): string {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}
