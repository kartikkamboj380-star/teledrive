/**
 * Phone-side controller for remote Hugging Face / direct-URL jobs.
 *
 * The phone NEVER contacts Hugging Face or a download host and never receives
 * file bytes. It only:
 *   1. writes a small selection file (chosen paths + pinned commit) to the
 *      `teledrive-jobs` branch, then dispatches the workflow `hf-import.yml`;
 *   2. reads the small job status JSON from that branch;
 *   3. writes small control files (pause / resume / cancel).
 *
 * Secrets stay in GitHub Actions (HF_TOKENS, TELEGRAM_SESSION_STRING,
 * TELEGRAM_API_ID, TELEGRAM_API_HASH). The GitHub token used here is the user's
 * own fine-grained token, stored in the app vault (see lib/github/connection).
 */

import { logger } from "@/lib/logger";
import {
  JOBS_BRANCH,
  controlPath,
  requestPath,
  type JobSelection,
  isValidJobId,
  statusPath,
  type JobControl,
  type JobMode,
  type JobStatus,
} from "./jobTypes";
import {
  GitHubNetworkError,
  WORKFLOW_FILE,
  loadGitHubConnection,
  loadSettingsView,
} from "@/lib/github/connection";
import { getSecret } from "@/lib/secure/vault";
import { VAULT_KEY_PHONE, channelIdKey } from "@/lib/secure/vault";

export { WORKFLOW_FILE };
const GITHUB_API = "https://api.github.com";

export class RemoteJobError extends Error {
  constructor(
    message: string,
    public readonly code:
      | "NOT_CONFIGURED"
      | "GITHUB_AUTH"
      | "GITHUB_PERMISSION"
      | "WORKFLOW_NOT_AVAILABLE"
      | "INVALID_INPUT"
      | "GITHUB_UNAVAILABLE"
      | "NETWORK"
      | "STATUS_UNREADABLE",
    public readonly status = 0
  ) {
    super(message);
    this.name = "RemoteJobError";
  }
}

export interface RemoteConfig {
  token: string;
  owner: string;
  repo: string;
  /** Branch the workflow file lives on; dispatch runs from this ref. */
  ref: string;
  /** Telegram storage channel id for this account (non-secret); empty = worker finds it. */
  channelId: string;
}

export interface SubmitInput {
  mode: JobMode;
  jobId: string;
  sourceUrl: string;
  destinationFolder: string;
  hfTokenIndex?: number;
}

export type { JobSelection };

/** Generate a short, URL-safe job id (idempotency key for retries). */
export function newJobId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `job-${hex}`;
}

/** Loads the GitHub connection plus the storage channel for the logged-in account. */
export async function loadRemoteConfig(): Promise<RemoteConfig | null> {
  const conn = await loadGitHubConnection();
  if (!conn) return null;
  const phone = await getSecret(VAULT_KEY_PHONE).catch(() => null);
  const channelId = phone ? await getSecret(channelIdKey(phone)).catch(() => null) : null;
  return { ...conn, channelId: channelId ?? "" };
}

/** Same as loadRemoteConfig, but explains what is missing instead of returning null. */
export async function requireRemoteConfig(): Promise<RemoteConfig> {
  const cfg = await loadRemoteConfig();
  if (cfg) return cfg;
  const view = await loadSettingsView();
  throw new RemoteJobError(
    view.hasToken
      ? "GitHub is not fully configured. Open Settings → GitHub Worker and check owner and repository."
      : "GitHub is not connected. Open Settings → GitHub Worker, paste a GitHub token with Actions and Contents access, and tap Save & verify.",
    "NOT_CONFIGURED"
  );
}

function ghHeaders(token: string): Record<string, string> {
  return {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "X-GitHub-Api-Version": "2022-11-28",
  };
}

async function ghFetch(url: string, init: RequestInit, token: string): Promise<Response> {
  try {
    return await fetch(url, { ...init, headers: { ...ghHeaders(token), ...(init.headers ?? {}) } });
  } catch (err) {
    throw new RemoteJobError(
      `Could not reach GitHub (${err instanceof GitHubNetworkError || err instanceof Error ? err.message : String(err)}). The job was NOT started.`,
      "NETWORK"
    );
  }
}

function repoUrl(cfg: RemoteConfig, suffix: string): string {
  return `${GITHUB_API}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}${suffix}`;
}

/** Writes a small JSON file to the jobs branch (create or update). */
async function putJsonFile(cfg: RemoteConfig, path: string, payload: unknown, message: string): Promise<void> {
  const base = repoUrl(cfg, `/contents/${path}`);
  const current = await ghFetch(`${base}?ref=${JOBS_BRANCH}`, { method: "GET" }, cfg.token);
  let sha: string | undefined;
  if (current.ok) sha = ((await current.json()) as { sha?: string }).sha;
  const content = btoa(unescape(encodeURIComponent(JSON.stringify(payload, null, 1) + "\n")));
  const res = await ghFetch(
    base,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message, content, branch: JOBS_BRANCH, ...(sha ? { sha } : {}) }),
    },
    cfg.token
  );
  if (!res.ok) {
    throw new RemoteJobError(`Could not write ${path} to ${JOBS_BRANCH} (HTTP ${res.status}).`, "GITHUB_UNAVAILABLE", res.status);
  }
}

/**
 * Stores the chosen files for a job, then dispatches it. The worker reads the
 * selection from the jobs branch, so the dispatch input stays small.
 */
export async function submitRemoteJob(cfg: RemoteConfig, input: SubmitInput, selection?: JobSelection): Promise<void> {
  if (!isValidJobId(input.jobId)) throw new RemoteJobError("Invalid job id.", "INVALID_INPUT");
  if (selection) {
    await putJsonFile(cfg, requestPath(input.jobId), selection, `request ${input.jobId}`);
  }
  const res = await ghFetch(
    repoUrl(cfg, `/actions/workflows/${WORKFLOW_FILE}/dispatches`),
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        ref: cfg.ref,
        inputs: {
          mode: input.mode,
          job_id: input.jobId,
          source_url: input.sourceUrl,
          hf_token_index: String(input.hfTokenIndex ?? 0),
          telegram_channel_id: cfg.channelId,
          destination_folder: input.destinationFolder,
          // Scope is the URL-level scope only. A file selection travels in requests/<jobId>.json.
          import_scope: "repo",
        },
      }),
    },
    cfg.token
  );
  if (res.status === 204) return;
  const body = (await res.text().catch(() => "")).slice(0, 300);
  if (res.status === 401) {
    throw new RemoteJobError("GitHub rejected the token (expired or wrong). Save a new token in Settings → GitHub Worker. The job was NOT started.", "GITHUB_AUTH", 401);
  }
  if (res.status === 403) {
    throw new RemoteJobError("GitHub denied the request. The token needs Actions: read & write and Contents: read & write on this repository. The job was NOT started.", "GITHUB_PERMISSION", 403);
  }
  if (res.status === 404 || res.status === 422) {
    throw new RemoteJobError(
      `The workflow ${WORKFLOW_FILE} cannot be dispatched from branch "${cfg.ref}". Check the branch in Settings → GitHub Worker (it must contain the workflow). ${body}`.trim(),
      "WORKFLOW_NOT_AVAILABLE",
      res.status
    );
  }
  throw new RemoteJobError(`GitHub returned HTTP ${res.status} while starting the job. ${body}`, "GITHUB_UNAVAILABLE", res.status);
}

/**
 * Read the job status. Returns null while the worker has not written its
 * first status yet (the job is queued on GitHub).
 */
export async function readJobStatus(cfg: RemoteConfig, jobId: string): Promise<JobStatus | null> {
  const url = repoUrl(cfg, `/contents/${statusPath(jobId)}?ref=${JOBS_BRANCH}`);
  // Raw media type: the JSON form of the Contents API omits files over 1 MB.
  const res = await ghFetch(url, { method: "GET", headers: { Accept: "application/vnd.github.raw" } }, cfg.token);
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new RemoteJobError(`Could not read job status (HTTP ${res.status}).`, "STATUS_UNREADABLE", res.status);
  }
  const text = await res.text();
  if (!text.trim()) {
    throw new RemoteJobError("Job status file is empty or unreadable.", "STATUS_UNREADABLE", res.status);
  }
  try {
    return JSON.parse(text) as JobStatus;
  } catch (err) {
    logger.warn("[hf-remote] status JSON unreadable", err);
    throw new RemoteJobError("Job status file is corrupt; the worker will rewrite it.", "STATUS_UNREADABLE");
  }
}

/** Request pause / resume / cancel. The worker honours it at the next safe boundary. */
export async function writeControl(cfg: RemoteConfig, jobId: string, action: JobControl["action"]): Promise<void> {
  const payload: JobControl = { action, requestedAt: Date.now() };
  await putJsonFile(cfg, controlPath(jobId), payload, `control ${action} ${jobId}`);
}

export function describeRemoteError(err: unknown): string {
  if (err instanceof RemoteJobError) return err.message;
  return err instanceof Error ? err.message : String(err);
}
