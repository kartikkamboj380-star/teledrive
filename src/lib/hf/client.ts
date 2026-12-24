/**
 * Hugging Face Hub client used by the REMOTE worker (GitHub Actions) and by
 * tests. The Android/WebView app must NOT import this module for network
 * calls: the phone submits jobs and reads job status only (see remoteImport.ts).
 *
 * Endpoints (official Hub API, see huggingface_hub `hf_api`):
 *   GET /api/{models|datasets|spaces}/{id}              repo info (+ sha of default revision)
 *   GET /api/{type}s/{id}/revision/{rev}                resolve branch/tag/sha -> commit sha
 *   GET /api/{type}s/{id}/tree/{sha}?recursive=true     full tree; JSON array, paginated via Link: rel="next"
 *   GET /{type}s/{id}/resolve/{sha}/{path}              file bytes (redirects to CDN/Xet storage; Range supported)
 */

export type HfRepoType = "model" | "dataset" | "space";

export const HF_API_BASE = "https://huggingface.co/api";
export const HF_WEB_BASE = "https://huggingface.co";

export interface HfRepoRef {
  type: HfRepoType;
  owner: string;
  name: string;
  fullName: string;
  /** Branch/tag/commit taken from the URL (`/tree/<rev>`, `/blob/<rev>/...`), if any. */
  revision?: string;
  /** Sub-path taken from the URL (`/tree/<rev>/<path>`), if any. */
  subPath?: string;
}

export type HfRequestOpts = {
  signal?: AbortSignal;
  token?: string | null;
  fetchImpl?: typeof fetch;
  /** Attempts for transient errors (network, 429, 5xx). Default 4. */
  maxAttempts?: number;
  /** Sleep hook (tests inject a no-op). */
  sleep?: (ms: number) => Promise<void>;
};

export type HfErrorCode =
  | "INVALID_URL"
  | "NOT_FOUND"
  | "TOKEN_REJECTED"
  | "ACCESS_DENIED"
  | "REVISION_NOT_FOUND"
  | "RATE_LIMITED"
  | "HUB_UNAVAILABLE"
  | "NETWORK"
  | "TIMEOUT"
  | "BAD_RESPONSE"
  | "LISTING_INCOMPLETE";

/** Structured error: stage/code/status/retryable are shown to the user and in job status. */
export class HfError extends Error {
  constructor(
    message: string,
    public readonly code: HfErrorCode,
    public readonly status: number,
    public readonly retryable: boolean,
    public readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = "HfError";
  }
}

export interface HfRepoInfo {
  type: HfRepoType;
  id: string;
  owner: string;
  name: string;
  private: boolean;
  gated: boolean;
  /** Commit sha of the default branch as reported by the Hub. */
  sha: string | null;
}

export interface HfTreeEntry {
  path: string;
  type: "file" | "directory";
  size: number;
  /** Git object id (sha1 for git blobs; for LFS files this is the git blob id of the pointer). */
  oid: string;
  /** LFS object metadata: real object size and sha256 (`oid`). Present for LFS-tracked files. */
  lfsSize?: number;
  lfsOid?: string;
  /** Xet content hash when the Hub reports it (Xet-backed storage). */
  xetHash?: string;
}

export interface HfFileHead {
  size: number;
  /** Final URL after redirects (signed CDN/Xet URL). Expires; re-resolve if it stops working. */
  url: string;
  acceptRanges: boolean;
  etag: string | null;
  contentType: string | null;
}

// ---------------------------------------------------------------------------
// URL parsing
// ---------------------------------------------------------------------------

const TYPE_PREFIX: Record<string, HfRepoType> = {
  models: "model",
  datasets: "dataset",
  spaces: "space",
};

export type ParsedHfUrl =
  | { ok: true; ref: HfRepoRef; kind: "repository" | "tree" | "file" }
  | { ok: false; reason: string };

/**
 * Parse any Hugging Face repository URL (model/dataset/space, optionally with
 * a revision and sub-path). Components are URL-decoded. Bare `owner/name`
 * URLs default to "model" and are confirmed by repository detection.
 */
export function parseHfUrlDetailed(input: string): ParsedHfUrl {
  const text = (input ?? "").trim();
  if (!text) return { ok: false, reason: "Paste a Hugging Face repository URL." };
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return { ok: false, reason: "This is not a valid URL." };
  }
  if (u.protocol !== "https:") return { ok: false, reason: "Only https:// Hugging Face URLs are accepted." };
  const host = u.hostname.toLowerCase().replace(/^www\./, "");
  if (host !== "huggingface.co" && host !== "hf.co") {
    return { ok: false, reason: "The URL must point to huggingface.co." };
  }
  const rawParts = u.pathname.split("/").filter((p) => p.length > 0);
  let decoded: string[];
  try {
    decoded = rawParts.map((p) => decodeURIComponent(p));
  } catch {
    return { ok: false, reason: "The URL contains invalid percent-encoding." };
  }
  if (decoded.some((p) => p === "." || p === "..")) {
    return { ok: false, reason: "The URL contains path traversal segments." };
  }

  let type: HfRepoType = "model";
  let idx = 0;
  if (decoded.length >= 1 && decoded[0] in TYPE_PREFIX) {
    type = TYPE_PREFIX[decoded[0]];
    idx = 1;
  }
  const owner = decoded[idx];
  const name = decoded[idx + 1];
  if (!owner || !name) return { ok: false, reason: "The URL must include owner and repository name." };
  if (!/^[A-Za-z0-9._-]+$/.test(owner) || !/^[A-Za-z0-9._-]+$/.test(name)) {
    return { ok: false, reason: "Owner or repository name contains invalid characters." };
  }

  const rest = decoded.slice(idx + 2);
  let revision: string | undefined;
  let subPath: string | undefined;
  let kind: "repository" | "tree" | "file" = "repository";
  if (rest.length > 0) {
    const marker = rest[0];
    if (marker === "tree" || marker === "blob" || marker === "resolve") {
      if (rest.length < 2) return { ok: false, reason: `The URL is missing a branch or commit after /${marker}/.` };
      revision = rest[1];
      const sub = rest.slice(2).join("/");
      subPath = sub || undefined;
      kind = marker === "tree" ? "tree" : "file";
      if (marker === "tree" && !sub) kind = "tree";
    } else {
      return { ok: false, reason: `Unsupported Hugging Face URL section "${marker}".` };
    }
  }
  return {
    ok: true,
    kind,
    ref: {
      type,
      owner,
      name,
      fullName: `${owner}/${name}`,
      revision,
      subPath,
    },
  };
}

/** Backwards-compatible wrapper: returns the ref or null. */
export function parseHfUrl(url: string): HfRepoRef | null {
  const r = parseHfUrlDetailed(url);
  return r.ok ? r.ref : null;
}

// ---------------------------------------------------------------------------
// Request layer
// ---------------------------------------------------------------------------

function authHeaders(token?: string | null): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  return headers;
}

function parseRetryAfterMs(res: Response): number | undefined {
  const v = res.headers.get("retry-after");
  if (!v) return undefined;
  const secs = Number(v);
  return Number.isFinite(secs) ? secs * 1000 : undefined;
}

/** Map an HTTP status to a structured, user-meaningful error. Never includes the token. */
export function classifyHttpStatus(status: number, label: string, retryAfterMs?: number): HfError {
  if (status === 401) {
    return new HfError(`${label}: the Hugging Face token was rejected (HTTP 401).`, "TOKEN_REJECTED", 401, false);
  }
  if (status === 403) {
    return new HfError(
      `${label}: access denied (HTTP 403). The repository may be private or gated; the token owner must have access and accept the terms.`,
      "ACCESS_DENIED",
      403,
      false
    );
  }
  if (status === 404) return new HfError(`${label}: not found (HTTP 404).`, "NOT_FOUND", 404, false);
  if (status === 429) {
    return new HfError(`${label}: rate limited by Hugging Face (HTTP 429).`, "RATE_LIMITED", 429, true, retryAfterMs);
  }
  if (status >= 500) {
    return new HfError(`${label}: Hugging Face is unavailable (HTTP ${status}).`, "HUB_UNAVAILABLE", status, true);
  }
  return new HfError(`${label}: unexpected HTTP ${status}.`, "BAD_RESPONSE", status, false);
}

/** Network-level failure (DNS, TLS, reset, timeout). These are NOT "repository not found". */
function classifyNetworkError(err: unknown, label: string): HfError {
  const name = (err as { name?: string })?.name;
  if (name === "TimeoutError" || name === "AbortError") {
    return new HfError(`${label}: the request timed out.`, "TIMEOUT", 0, true);
  }
  const msg = err instanceof Error ? err.message : String(err);
  return new HfError(`${label}: could not reach huggingface.co (${msg}).`, "NETWORK", 0, true);
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 4;

/**
 * JSON GET with bounded retry for transient errors only (network, 429, 5xx).
 * Invalid URLs, 401/403/404 are not retried.
 */
export async function hubGetJson<T>(
  url: string,
  label: string,
  opts: HfRequestOpts = {}
): Promise<{ data: T; res: Response }> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  const sleepFn = opts.sleep ?? sleep;
  const attempts = opts.maxAttempts ?? MAX_ATTEMPTS;
  let lastErr: HfError | null = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (opts.signal?.aborted) throw new HfError(`${label}: cancelled.`, "NETWORK", 0, false);
    let res: Response;
    try {
      res = await fetchImpl(url, {
        headers: authHeaders(opts.token),
        signal: opts.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
        redirect: "follow",
      });
    } catch (err) {
      lastErr = classifyNetworkError(err, label);
      if (attempt + 1 < attempts) await sleepFn(backoffMs(attempt));
      continue;
    }
    if (res.ok) {
      const text = await res.text();
      try {
        return { data: JSON.parse(text) as T, res };
      } catch {
        throw new HfError(`${label}: response was not valid JSON.`, "BAD_RESPONSE", res.status, false);
      }
    }
    const err = classifyHttpStatus(res.status, label, parseRetryAfterMs(res));
    if (!err.retryable) throw err;
    lastErr = err;
    if (attempt + 1 < attempts) await sleepFn(err.retryAfterMs ?? backoffMs(attempt));
  }
  throw lastErr ?? new HfError(`${label}: failed.`, "NETWORK", 0, true);
}

function backoffMs(attempt: number): number {
  const base = Math.min(30_000, 1_000 * 2 ** attempt);
  return base + Math.floor(Math.random() * 250);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const seg = (v: string) => encodeURIComponent(v);

// ---------------------------------------------------------------------------
// Repository detection
// ---------------------------------------------------------------------------

interface HfRepoInfoRaw {
  id?: string;
  private?: boolean;
  gated?: boolean | string;
  disabled?: boolean;
  sha?: string;
}

/**
 * Detect the repository type. The URL may say "model" while the repo is a
 * dataset or space, so probe in order. 404 means "not this type". Network,
 * token and rate-limit errors are surfaced as-is (never reported as 404).
 * A 401/403 means the repository exists but access is denied, so the requested
 * type is returned together with `accessDenied` so the caller can explain it.
 */
export async function resolveRepositoryType(
  ref: HfRepoRef,
  opts: HfRequestOpts = {}
): Promise<{ type: HfRepoType; accessDenied: boolean; info: HfRepoInfo | null }> {
  const probes: HfRepoType[] = ref.type === "model" ? ["model", "dataset", "space"] : [ref.type];
  let notFound = 0;
  let firstAccessError: HfError | null = null;
  for (const type of probes) {
    const id = `${ref.owner}/${ref.name}`;
    try {
      const { data } = await hubGetJson<HfRepoInfoRaw>(
        `${HF_API_BASE}/${type}s/${seg(ref.owner)}/${seg(ref.name)}`,
        `Repository detection (${type})`,
        opts
      );
      return { type, accessDenied: false, info: toRepoInfo(type, id, data) };
    } catch (err) {
      if (err instanceof HfError && err.code === "NOT_FOUND") {
        notFound++;
        continue;
      }
      if (err instanceof HfError && err.code === "ACCESS_DENIED") {
        firstAccessError ??= err;
        continue;
      }
      throw err;
    }
  }
  if (firstAccessError) {
    if (!opts.token) {
      throw new HfError(
        "This repository is private or gated. Add an HF token in GitHub Secrets (HF_TOKENS) and accept the model's terms on huggingface.co.",
        "ACCESS_DENIED",
        403,
        false
      );
    }
    return { type: ref.type, accessDenied: true, info: null };
  }
  if (notFound === probes.length) {
    throw new HfError(
      `Repository "${ref.fullName}" was not found on Hugging Face (checked ${probes.join(", ")}). Check the URL.`,
      "NOT_FOUND",
      404,
      false
    );
  }
  throw new HfError(`Repository "${ref.fullName}" could not be detected.`, "NOT_FOUND", 404, false);
}

function toRepoInfo(type: HfRepoType, fallbackId: string, data: HfRepoInfoRaw): HfRepoInfo {
  const id = data.id || fallbackId;
  const [owner, name] = id.split("/");
  return {
    type,
    id,
    owner: owner ?? fallbackId.split("/")[0],
    name: name ?? fallbackId.split("/")[1],
    private: Boolean(data.private),
    gated: Boolean(data.gated) || Boolean(data.disabled),
    sha: data.sha ?? null,
  };
}

export async function getRepositoryInfo(ref: HfRepoRef, opts: HfRequestOpts = {}): Promise<HfRepoInfo> {
  const { data } = await hubGetJson<HfRepoInfoRaw>(
    `${HF_API_BASE}/${ref.type}s/${seg(ref.owner)}/${seg(ref.name)}`,
    "Repository info",
    opts
  );
  return toRepoInfo(ref.type, `${ref.owner}/${ref.name}`, data);
}

/**
 * Resolve a branch, tag or commit to an immutable commit SHA. The import pins
 * this SHA so every file belongs to one repository snapshot.
 */
export async function resolveRevision(ref: HfRepoRef, revision: string, opts: HfRequestOpts = {}): Promise<string> {
  if (/^[0-9a-f]{40}$/i.test(revision)) return revision.toLowerCase();
  try {
    const { data } = await hubGetJson<{ sha?: string }>(
      `${HF_API_BASE}/${ref.type}s/${seg(ref.owner)}/${seg(ref.name)}/revision/${seg(revision)}`,
      "Revision resolution",
      opts
    );
    if (!data.sha || !/^[0-9a-f]{40}$/i.test(data.sha)) {
      throw new HfError(`Revision "${revision}" did not resolve to a commit.`, "BAD_RESPONSE", 200, false);
    }
    return data.sha.toLowerCase();
  } catch (err) {
    if (err instanceof HfError && err.code === "NOT_FOUND") {
      throw new HfError(`Revision "${revision}" was not found in ${ref.fullName}.`, "REVISION_NOT_FOUND", 404, false);
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Tree listing (all pages)
// ---------------------------------------------------------------------------

interface HfTreeRaw {
  type?: string;
  oid?: string;
  size?: number;
  path?: string;
  lfs?: { oid?: string; size?: number; pointerSize?: number };
  xetHash?: string;
}

/** Extract the rel="next" URL from a Link header, or null. */
export function parseNextLink(linkHeader: string | null, base: string): string | null {
  if (!linkHeader) return null;
  for (const part of linkHeader.split(",")) {
    const m = part.match(/<([^>]+)>\s*;\s*rel="?next"?/i);
    if (m) return new URL(m[1], base).toString();
  }
  return null;
}

/**
 * List the complete recursive tree at a pinned commit. Follows every page
 * (Link rel="next") and fails with LISTING_INCOMPLETE rather than returning a
 * partial list. Directories are returned too (the caller ignores them for
 * downloads but may record empty folders).
 */
export async function listRepositoryTree(
  ref: HfRepoRef,
  commitSha: string,
  opts: HfRequestOpts & { maxPages?: number } = {}
): Promise<{ entries: HfTreeEntry[]; pages: number }> {
  const maxPages = opts.maxPages ?? 10_000;
  const entries: HfTreeEntry[] = [];
  let url: string | null =
    `${HF_API_BASE}/${ref.type}s/${seg(ref.owner)}/${seg(ref.name)}/tree/${seg(commitSha)}?recursive=true&expand=false&limit=1000`;
  let pages = 0;
  while (url) {
    if (pages >= maxPages) {
      throw new HfError(`Repository listing exceeded ${maxPages} pages; refusing to import a partial listing.`, "LISTING_INCOMPLETE", 0, false);
    }
    const { data, res } = await hubGetJson<HfTreeRaw[] | { tree?: HfTreeRaw[] }>(url, "File listing", opts);
    const raw = Array.isArray(data) ? data : (data.tree ?? []);
    if (!Array.isArray(raw)) {
      throw new HfError("File listing returned an unexpected shape.", "BAD_RESPONSE", res.status, false);
    }
    for (const e of raw) {
      if (!e.path || (e.type !== "file" && e.type !== "directory" && e.type !== "tree" && e.type !== "lfs")) {
        continue;
      }
      const isDir = e.type === "directory" || e.type === "tree";
      entries.push({
        path: e.path,
        type: isDir ? "directory" : "file",
        size: Number(e.size ?? e.lfs?.size ?? 0),
        oid: e.oid ?? "",
        lfsSize: e.lfs?.size != null ? Number(e.lfs.size) : undefined,
        lfsOid: e.lfs?.oid ?? undefined,
        xetHash: e.xetHash ?? undefined,
      });
    }
    pages++;
    url = parseNextLink(res.headers.get("link"), url);
  }
  return { entries, pages };
}

// ---------------------------------------------------------------------------
// File resolution / download helpers
// ---------------------------------------------------------------------------

export function getDownloadUrl(type: HfRepoType, owner: string, name: string, commitSha: string, path: string): string {
  const encodedPath = path.split("/").map(seg).join("/");
  // Web/download paths: models have no prefix (huggingface.co/owner/name/resolve/...);
  // datasets and Spaces are prefixed (huggingface.co/datasets/..., huggingface.co/spaces/...).
  const prefix = type === "model" ? "" : `${type}s/`;
  return `${HF_WEB_BASE}/${prefix}${seg(owner)}/${seg(name)}/resolve/${seg(commitSha)}/${encodedPath}`;
}

/**
 * HEAD the resolve URL. Follows redirects and returns the final (signed) URL,
 * size, range support and etag. The caller must treat `url` as a secret.
 */
export async function headFile(url: string, opts: HfRequestOpts = {}): Promise<HfFileHead> {
  const fetchImpl = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "HEAD",
      headers: authHeaders(opts.token),
      signal: opts.signal ?? AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
      redirect: "follow",
    });
  } catch (err) {
    throw classifyNetworkError(err, "File metadata");
  }
  if (!res.ok) throw classifyHttpStatus(res.status, "File metadata", parseRetryAfterMs(res));
  const sizeHeader = res.headers.get("x-linked-size") ?? res.headers.get("content-length");
  return {
    size: sizeHeader != null ? Number(sizeHeader) : 0,
    url: res.url || url,
    acceptRanges: (res.headers.get("accept-ranges") ?? "").toLowerCase() === "bytes",
    etag: res.headers.get("x-linked-etag") ?? res.headers.get("etag"),
    contentType: res.headers.get("content-type"),
  };
}

export default {
  parseHfUrl,
  parseHfUrlDetailed,
  resolveRepositoryType,
  getRepositoryInfo,
  resolveRevision,
  listRepositoryTree,
  getDownloadUrl,
  headFile,
};
