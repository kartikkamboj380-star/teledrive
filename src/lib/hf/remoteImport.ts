/**
 * Phone-side controller for remote Hugging Face / direct-URL jobs.
 *
 * The phone NEVER contacts Hugging Face or the download host, and never
 * receives file bytes. It only:
 *   1. dispatches the GitHub Actions workflow `hf-import.yml` (inputs contain
 *      no secrets: mode, job id, source URL, token index, channel id, folder);
 *   2. reads the small job status JSON from the `teledrive-jobs` branch;
 *   3. writes small control files (pause / resume / cancel) to that branch.
 *
 * Secrets live only in GitHub Actions Secrets: HF_TOKENS, TELEGRAM_SESSION_STRING,
 * TELEGRAM_API_ID, TELEGRAM_API_HASH. The Telegram session is never sent from
 * the phone.
 */

import { logger } from "@/lib/logger";
import {
  JOBS_BRANCH,
  controlPath,
  isValidJobId,
  statusPath,
  type JobControl,
  type JobMode,
  type JobStatus,
} from "./jobTypes";

export const WORKFLOW_FILE = "hf-import.yml";
const GITHUB_API = "https://api.github.com";

export class RemoteJobError extends Error {
  constructor(
    message: string,
    public readonly code:
      | "NOT_CONFIGURED"
      | "GITHUB_AUTH"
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
  /** Branch the workflow file lives on (default branch once merged). */
  ref: string;
  /** Telegram storage channel id for this account (non-secret). */
  channelId: string;
}

export interface SubmitInput {
  mode: JobMode;
  jobId: string;
  sourceUrl: string;
  destinationFolder: string;
  hfTokenIndex?: number;
}

/** Generate a short, URL-safe job id (idempotency key for retries). */
export function newJobId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `job-${hex}`;
}

/** Load GitHub + storage configuration from the secure vault (never from the bundle). */
export async function loadRemoteConfig(): Promise<RemoteConfig | null> {
  const vault = await import("@/lib/secure/vault");
  const token = await vault.getSecret(vault.VAULT_KEY_GITHUB_TOKEN).catch(() => null);
  const owner = await vault.getSecret(vault.VAULT_KEY_GITHUB_OWNER).catch(() => null);
  const repo = await vault.getSecret(vault.VAULT_KEY_GITHUB_REPO).catch(() => null);
  const phone = await vault.getSecret(vault.VAULT_KEY_PHONE).catch(() => null);
  const channelId = phone ? await vault.getSecret(vault.channelIdKey(phone)).catch(() => null) : null;
  if (!token || !owner || !repo) return null;
  return {
    token,
    owner,
    repo,
    ref: (await vault.getSecret("github_ref").catch(() => null)) || "main",
    channelId: channelId ?? "",
  };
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
      `Could not reach GitHub (${err instanceof Error ? err.message : String(err)}). The job was NOT started.`,
      "NETWORK"
    );
  }
}

/**
 * Dispatch the remote worker. Success here means GitHub accepted the request;
 * the worker's own status appears later on the jobs branch.
 */
export async function submitRemoteJob(cfg: RemoteConfig, input: SubmitInput): Promise<void> {
  if (!isValidJobId(input.jobId)) throw new RemoteJobError("Invalid job id.", "INVALID_INPUT");
  const res = await ghFetch(
    `${GITHUB_API}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/actions/workflows/${WORKFLOW_FILE}/dispatches`,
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
        },
      }),
    },
    cfg.token
  );
  if (res.status === 204) return;
  const body = (await res.text().catch(() => "")).slice(0, 300);
  if (res.status === 401 || res.status === 403) {
    throw new RemoteJobError(
      "GitHub rejected the token (needs Actions: write permission on this repository). The job was NOT started.",
      "GITHUB_AUTH",
      res.status
    );
  }
  if (res.status === 404) {
    throw new RemoteJobError(
      `The workflow ${WORKFLOW_FILE} is not available on branch "${cfg.ref}". It must be on the default branch before the app can start jobs. The job was NOT started.`,
      "WORKFLOW_NOT_AVAILABLE",
      404
    );
  }
  if (res.status === 422) {
    throw new RemoteJobError(`GitHub rejected the workflow inputs: ${body}`, "INVALID_INPUT", 422);
  }
  throw new RemoteJobError(`GitHub returned HTTP ${res.status} while starting the job. ${body}`, "GITHUB_UNAVAILABLE", res.status);
}

/**
 * Read the job status. Returns null while the worker has not written its
 * first status yet (the job is queued on GitHub).
 */
export async function readJobStatus(cfg: RemoteConfig, jobId: string): Promise<JobStatus | null> {
  const url = `${GITHUB_API}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${statusPath(jobId)}?ref=${JOBS_BRANCH}`;
  // Raw media type: the JSON form of the Contents API omits files over 1 MB,
  // which large repositories can exceed.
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
  const base = `${GITHUB_API}/repos/${encodeURIComponent(cfg.owner)}/${encodeURIComponent(cfg.repo)}/contents/${controlPath(jobId)}`;
  const current = await ghFetch(`${base}?ref=${JOBS_BRANCH}`, { method: "GET" }, cfg.token);
  let sha: string | undefined;
  if (current.ok) sha = ((await current.json()) as { sha?: string }).sha;
  const payload: JobControl = { action, requestedAt: Date.now() };
  const content = btoa(unescape(encodeURIComponent(JSON.stringify(payload))));
  const res = await ghFetch(
    base,
    {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        message: `control ${action} ${jobId}`,
        content,
        branch: JOBS_BRANCH,
        ...(sha ? { sha } : {}),
      }),
    },
    cfg.token
  );
  if (!res.ok) {
    throw new RemoteJobError(`Could not send ${action} to the worker (HTTP ${res.status}).`, "GITHUB_UNAVAILABLE", res.status);
  }
}

export function describeRemoteError(err: unknown): string {
  if (err instanceof RemoteJobError) return err.message;
  return err instanceof Error ? err.message : String(err);
}
