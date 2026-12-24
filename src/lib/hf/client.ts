import { logger } from "@/lib/logger";
import { getErrorMessage } from "@/lib/utils";

export type HfRepoType = "model" | "dataset" | "space";

const HF_API_BASE = "https://huggingface.co/api";
const RESOLVE_BASE = "https://huggingface.co";

export interface HfRepoRef {
  type: HfRepoType;
  owner: string;
  name: string;
  fullName: string;
  revision?: string;
}

export type HfRequestOpts = {
  signal?: AbortSignal;
  token?: string | null;
};

export interface HfRepoInfo {
  type: HfRepoType;
  id: string;
  owner: string;
  name: string;
  description?: string | null;
  tags?: string[];
  pipelineTag?: string | null;
  library?: string | null;
  downloads?: number | null;
  likes?: number | null;
  private?: boolean | null;
  gated?: boolean | null;
  defaultBranch?: string | null;
  sha?: string | null;
}

export interface HfTreeEntry {
  path: string;
  size: number;
  type: "file" | "tree";
  /** LFS pointer target size (actual object bytes) when the entry is LFS. */
  lfsSize?: number;
  /** LFS object id (sha256) when the entry is LFS. */
  lfsOid?: string;
}

export interface HfFileHead {
  size: number;
  /** Redirect/resolve URL suitable for ranged GET requests. */
  url: string;
}

class HfError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly rateLimitReset?: number
  ) {
    super(message);
    this.name = "HfError";
  }
}

function pathSegment(value: string): string {
  return encodeURIComponent(value);
}

export function parseHfUrl(url: string): HfRepoRef | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const host = u.hostname.replace(/^www\./, "");
  const allowed = ["huggingface.co", "hf.co"];
  if (!allowed.includes(host)) return null;

  const parts = u.pathname
    .split("/")
    .filter((p) => p.length > 0);
  // Expected shapes:
  //   /{owner}/{name}
  //   /{owner}/{name}/tree/{revision}/...
  //   /models/{owner}/{name}[/tree/{revision}/...]
  //   /datasets/{owner}/{name}[/tree/{revision}/...]
  //   /spaces/{owner}/{name}[/tree/{revision}/...]
  let type: HfRepoType | null = null;
  let idx = 0;

  const typeMap: Record<string, HfRepoType> = {
    models: "model",
    model: "model",
    datasets: "dataset",
    dataset: "dataset",
    spaces: "space",
    space: "space",
  };
  if (parts.length >= 2 && parts[0] in typeMap) {
    type = typeMap[parts[0]];
    idx = 1;
  } else if (parts.length >= 2) {
    // Bare owner/name URL: default to model, detection will confirm the real type.
    type = "model";
    idx = 0;
  } else {
    return null;
  }

  const owner = parts[idx];
  const name = parts[idx + 1];
  if (!owner || !name) return null;

  let revision: string | undefined;
  // Consume optional "/tree/<revision>" or "/resolve/<revision>/..." markers.
  const rest = parts.slice(idx + 2);
  if (rest.length >= 2 && (rest[0] === "tree" || rest[0] === "resolve" || rest[0] === "blob")) {
    revision = rest[1];
  }

  return { type, owner, name, fullName: `${owner}/${name}`, revision };
}

/** Detect the real repository type by probing the HF API endpoints in order. */
export async function resolveRepositoryType(
  ref: HfRepoRef,
  opts: HfRequestOpts = {}
): Promise<HfRepoType> {
  const probes: HfRepoType[] = ref.type === "model" ? ["model", "dataset", "space"] : [ref.type];
  const lastErrors: string[] = [];
  for (const type of probes) {
    try {
      await hfFetch<unknown>(`/${type}s/${pathSegment(ref.owner)}/${pathSegment(ref.name)}`, opts);
      return type;
    } catch (err: any) {
      if (err instanceof HfError && err.status === 404) {
        lastErrors.push(`404 for ${type}`);
        continue;
      }
      if (err instanceof HfError && (err.status === 401 || err.status === 403)) {
        // Auth failure means the repo exists but is gated/private; trust the
        // requested type for gated repos so the user can supply a token.
        return ref.type;
      }
      lastErrors.push(getErrorMessage(err, String(err)));
    }
  }
  throw new HfError(
    `Could not resolve Hugging Face repository "${ref.fullName}". ` +
      lastErrors.join("; ") ||
      "Repository not found or unavailable.",
    404
  );
}

export async function getRepositoryInfo(
  ref: HfRepoRef,
  opts: HfRequestOpts = {}
): Promise<HfRepoInfo> {
  const data = await hfFetch<HfRepoInfoRaw>(
    `/${ref.type}s/${pathSegment(ref.owner)}/${pathSegment(ref.name)}`,
    opts
  );
  const id = data.id || `${ref.owner}/${ref.name}`;
  const [owner, name] = id.split("/");
  return {
    type: ref.type,
    id,
    owner: owner ?? ref.owner,
    name: name ?? ref.name,
    description: data.description ?? null,
    tags: data.tags ?? [],
    pipelineTag: data.pipeline_tag ?? null,
    library: data.library ?? null,
    downloads: data.downloads ?? null,
    likes: data.likes ?? null,
    private: data.private ?? null,
    gated: Boolean(data.gated || data.disabled || data.gatedDiscussion),
    defaultBranch: data.defaultBranch ?? null,
    sha: data.sha ?? null,
  };
}

/**
 * Resolve the exact commit SHA for a branch/tag/ref so the import pins a
 * revision that cannot silently change mid-transfer.
 */
export async function resolveRevision(
  ref: HfRepoRef,
  revision: string,
  opts: HfRequestOpts = {}
): Promise<string> {
  const data = await hfFetch<HfCommit[]>(
    `/${ref.type}s/${pathSegment(ref.owner)}/${pathSegment(ref.name)}/commits?branch=${encodeURIComponent(
      revision
    )}&limit=1`,
    opts
  );
  const sha = data[0]?.id;
  if (!sha) {
    throw new HfError(`No commits found for revision "${revision}"`, 404);
  }
  return sha;
}

export interface ListTreeOptions extends HfRequestOpts {
  /** Cursor for paginated tree requests (HF returns `next` cursor when truncated). */
  cursor?: string;
}

/**
 * List the full recursive repository tree at a pinned revision.
 * HF's tree endpoint may paginate very large repositories; this follows
 * `next` cursors until the tree is complete.
 */
export async function listRepositoryTree(
  ref: HfRepoRef,
  revision: string,
  opts: ListTreeOptions = {}
): Promise<{ entries: HfTreeEntry[]; truncated: boolean }> {
  const entries: HfTreeEntry[] = [];
  let cursor: string | undefined = opts.cursor;
  let pages = 0;
  const MAX_PAGES = 50; // safety bound for pathological repositories

  do {
    const url = `/${ref.type}s/${pathSegment(ref.owner)}/${pathSegment(ref.name)}/tree/${encodeURIComponent(
      revision
    )}?recursive=true${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    const data = await hfFetch<HfTreeResponse>(url, opts);
    const batch = (data.tree ?? []).map((e) => ({
      path: e.path,
      size: Number(e.size ?? 0),
      type: (e.type === "tree" ? "tree" : "file") as "file" | "tree",
      lfsSize: e.lfs?.size != null ? Number(e.lfs.size) : undefined,
      lfsOid: e.lfs?.oid ?? undefined,
    }));
    entries.push(...batch);
    cursor = data.next ?? undefined;
    pages++;
    if (pages > MAX_PAGES) {
      logger.warn("[hf] Tree listing stopped at page cap", { pages: MAX_PAGES });
      break;
    }
  } while (cursor);

  return { entries, truncated: Boolean(cursor) };
}

/**
 * Resolve a download URL for a single file. The returned URL supports ranged
 * GET requests (HF redirects to the storage backend, which honors Range).
 * Callers must send `Authorization: Bearer <token>` for gated/private files
 * and refresh the URL on 401/403/410 (signed URLs expire).
 */
export function getDownloadUrl(
  type: HfRepoType,
  owner: string,
  name: string,
  revision: string,
  path: string
): string {
  const encodedPath = path.split("/").map(pathSegment).join("/");
  return `${RESOLVE_BASE}/${type}s/${owner}/${name}/resolve/${encodeURIComponent(revision)}/${encodedPath}`;
}

/**
 * HEAD a resolve URL to learn the real content size and follow redirects.
 * Returns the final URL and size. Throws HfError on auth/gated problems.
 */
export async function headFile(
  url: string,
  opts: HfRequestOpts = {}
): Promise<HfFileHead> {
  const controller = new AbortController();
  const res = await fetch(url, {
    method: "HEAD",
    headers: authHeaders(opts.token),
    signal: opts.signal ?? controller.signal,
    redirect: "follow",
  });
  if (!res.ok) {
    await handleHfError(res, "HEAD");
  }
  const size = res.headers.get("x-linked-size") ?? res.headers.get("content-length");
  return {
    size: size != null ? Number(size) : 0,
    url: res.url,
  };
}

/**
 * Read a bounded byte range from a resolve URL. The caller is responsible for
 * re-requesting `getDownloadUrl` (via `reopenOrRefresh`) on 401/403/410.
 * On 416 (range not satisfiable) returns empty bytes so callers can treat the
 * source as exhausted.
 */
export async function readFileRange(
  url: string,
  offset: number,
  length: number,
  opts: HfRequestOpts = {}
): Promise<Uint8Array> {
  const end = offset + length - 1;
  const controller = new AbortController();
  const res = await fetch(url, {
    headers: { ...authHeaders(opts.token), Range: `bytes=${offset}-${end}` },
    signal: opts.signal ?? controller.signal,
    redirect: "follow",
  });
  if (res.status === 416) return new Uint8Array(0);
  if (!res.ok) {
    await handleHfError(res, "range GET");
  }
  const buffer = await res.arrayBuffer();
  return new Uint8Array(buffer);
}

function authHeaders(token?: string | null): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) headers["Authorization"] = `Bearer ${token}`;
  return headers;
}

async function hfFetch<T>(
  apiPath: string,
  opts: HfRequestOpts = {}
): Promise<T> {
  const controller = new AbortController();
  const maxAttempts = 4;
  let lastErr: any = null;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = await fetch(`${HF_API_BASE}${apiPath}`, {
        headers: authHeaders(opts.token),
        signal: opts.signal ?? controller.signal,
        redirect: "follow",
      });

      if (res.status === 429) {
        const reset = res.headers.get("retry-after");
        const waitMs = reset ? parseInt(reset, 10) * 1000 : 2_000 * (attempt + 1);
        logger.warn("[hf] rate limited, retrying", { attempt, waitMs });
        await sleep(waitMs);
        continue;
      }

      if (!res.ok) {
        const reset = res.headers.get("retry-after");
        await handleHfError(res, "HF API", reset ? parseInt(reset, 10) * 1000 : undefined);
      }

      const text = await res.text();
      if (!text) return undefined as T;
      return JSON.parse(text) as T;
    } catch (err: any) {
      if (err instanceof HfError) throw err;
      if (err.name === "AbortError") throw err;
      lastErr = err;
      await sleep(1_000 * (attempt + 1));
    }
  }
  throw lastErr || new Error("Hugging Face request failed");
}

async function handleHfError(
  res: Response,
  label: string,
  retryAfterMs?: number
): Promise<never> {
  const status = res.status;
  let body: string | null = null;
  try {
    body = await res.text();
  } catch {
    // ignore
  }
  let message = `${label} failed (HTTP ${status})`;
  if (body) {
    try {
      const json = JSON.parse(body);
      message = json.error || json.message || message;
    } catch {
      message = body.slice(0, 300) || message;
    }
  }
  throw new HfError(message, status, retryAfterMs);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --- raw API shapes -------------------------------------------------------

interface HfRepoInfoRaw {
  id: string;
  description?: string | null;
  tags?: string[];
  pipeline_tag?: string | null;
  library?: string | null;
  downloads?: number;
  likes?: number;
  private?: boolean;
  gated?: boolean;
  disabled?: boolean;
  gatedDiscussion?: boolean;
  defaultBranch?: string | null;
  sha?: string | null;
}

interface HfCommit {
  id: string;
  title?: string;
  date?: string;
}

interface HfTreeRaw {
  path: string;
  size: number;
  type: "file" | "tree" | "lfs";
  lfs?: { oid: string; size: number };
}

interface HfTreeResponse {
  tree: HfTreeRaw[];
  next?: string;
}

export { HfError };
export default {
  parseHfUrl,
  resolveRepositoryType,
  getRepositoryInfo,
  resolveRevision,
  listRepositoryTree,
  getDownloadUrl,
  headFile,
  readFileRange,
};
