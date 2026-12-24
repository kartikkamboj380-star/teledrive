import { logger } from "@/lib/logger";
import { useAuthStore } from "@/stores/authStore";


/**
 * Remote HF → Telegram Import Client
 *
 * Submits import jobs to a GitHub Actions workflow runner that performs the
 * HF → Telegram transfer. The phone never downloads model bytes — it only
 * submits jobs and receives status/metadata.
 *
 * All secrets (HF_TOKENS) live only in GitHub Actions. The frontend only
 * sends a token INDEX (0-based) and an ephemeral, base64-encoded Telegram
 * session that is never persisted.
 */

export interface RemoteImportJob {
  jobId: string;
  runId: number;
  repoUrl: string;
  owner: string;
  name: string;
  repo: string;
  type: string;
  revision: string;
  commitSha: string;
  destinationFolder: string;
  status:
    | "submitted"
    | "queued"
    | "running"
    | "completed"
    | "failed"
    | "cancelled";
  totalFiles: number;
  completedFiles: number;
  failedFiles: number;
  totalBytes: number;
  submittedAt: number;
  updatedAt: number;
  error?: string;
  manifestUrl?: string; // signed URL to download manifest (diagnostics only)
}

export interface RemoteImportSubmitResult {
  jobId: string;
  runId: number;
  status: "submitted";
}

export interface GitHubWorkflowRun {
  id: number;
  status: "queued" | "in_progress" | "completed";
  conclusion: "success" | "failure" | "cancelled" | "skipped" | null;
  created_at: string;
  updated_at: string;
  head_branch: string;
  head_sha: string;
  workflow_id: number;
  workflow_name: string;
  run_number: number;
  run_attempt: number;
  url: string;
  html_url: string;
  jobs_url: string;
  artifacts_url: string;
  cancel_url: string;
  rerun_url: string;
  previous_attempt_url: string;
}

export interface GitHubJob {
  id: number;
  status: "queued" | "in_progress" | "completed";
  conclusion: "success" | "failure" | "cancelled" | "skipped" | null;
  started_at: string;
  completed_at: string;
  name: string;
  steps: GitHubStep[];
  url: string;
  html_url: string;
}

export interface GitHubStep {
  name: string;
  status: "queued" | "in_progress" | "completed";
  conclusion: "success" | "failure" | "cancelled" | "skipped" | null;
  started_at: string;
  completed_at: string;
  number: number;
}

const GITHUB_API = "https://api.github.com";
const WORKFLOW_FILE = "hf-import.yml";

let cachedGitHubToken: string | null = null;
let githubTokenFetched = false;

// Test-only reset
export function _resetTestCache() {
  cachedGitHubToken = null;
  githubTokenFetched = false;
}

async function getGitHubToken(): Promise<string | null> {
  if (githubTokenFetched) return cachedGitHubToken;
  githubTokenFetched = true;
  try {
    const { getSecret, VAULT_KEY_GITHUB_TOKEN } = await import("@/lib/secure/vault");
    cachedGitHubToken = await getSecret(VAULT_KEY_GITHUB_TOKEN).catch(() => null);
  } catch {
    cachedGitHubToken = null;
  }
  return cachedGitHubToken;
}

export async function getRepoConfig(): Promise<{ owner: string; repo: string } | null> {
  try {
    const {
      getSecret,
      VAULT_KEY_GITHUB_OWNER,
      VAULT_KEY_GITHUB_REPO,
    } = await import("@/lib/secure/vault");
    const owner = await getSecret(VAULT_KEY_GITHUB_OWNER).catch(() => null);
    const repo = await getSecret(VAULT_KEY_GITHUB_REPO).catch(() => null);
    if (owner && repo) return { owner, repo };
  } catch {
    // ignore
  }
  return null;
}

function base64Encode(str: string): string {
  if (typeof btoa !== "undefined") return btoa(unescape(encodeURIComponent(str)));
  // Node fallback
  return Buffer.from(str, "utf8").toString("base64");
}

/**
 * Submit a remote HF import job to GitHub Actions.
 */
export async function submitRemoteImport(
  repoUrl: string,
  hfTokenIndex: number,
  destinationFolder: string,
  concurrency = 3
): Promise<RemoteImportSubmitResult> {
  const config = await getRepoConfig();
  if (!config) {
    throw new Error(
      "GitHub repository not configured. Set GITHUB_OWNER and GITHUB_REPO in secure vault."
    );
  }

  const token = await getGitHubToken();
  if (!token) {
    throw new Error("GitHub token not configured. Set GITHUB_TOKEN in secure vault.");
  }

  const authStore = useAuthStore.getState();
  const sessionPayload = JSON.stringify({
    phone: authStore.phoneNumber ?? null,
    session: authStore.sessionString ?? null,
    apiId: authStore.apiId ?? null,
    apiHash: authStore.apiHash ?? null,
    userId: authStore.activeAccountId ?? null,
  });
  const sessionB64 = base64Encode(sessionPayload);

  const channelId = await resolveChannelId();
  if (!channelId) {
    throw new Error("Telegram storage channel not configured. Connect Telegram storage first.");
  }

  const response = await fetch(
    `${GITHUB_API}/repos/${config.owner}/${config.repo}/actions/workflows/${WORKFLOW_FILE}/dispatches`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        ref: "main",
        inputs: {
          repo_url: repoUrl,
          hf_token_index: String(hfTokenIndex),
          telegram_session_b64: sessionB64,
          telegram_channel_id: channelId,
          destination_folder: destinationFolder,
          concurrency: String(concurrency),
        },
      }),
    }
  );

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`Failed to submit import job (HTTP ${response.status}): ${body.slice(0, 500)}`);
  }

  // workflow_dispatch returns 204 No Content on success.
  // Find the run by polling recent runs.
  const runId = await findLatestRunId(config.owner, config.repo, token);

  const jobId = `remote-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  logger.info("[hf] remote import submitted", { jobId, runId, repoUrl });

  return { jobId, runId: runId ?? 0, status: "submitted" };
}

/**
 * Find the most recent workflow run for this workflow file.
 */
async function findLatestRunId(
  owner: string,
  repo: string,
  token: string
): Promise<number | null> {
  try {
    const response = await fetch(
      `${GITHUB_API}/repos/${owner}/${repo}/actions/workflows/${WORKFLOW_FILE}/runs?per_page=5`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      }
    );
    if (!response.ok) return null;
    const data = (await response.json()) as { workflow_runs: GitHubWorkflowRun[] };
    return data.workflow_runs[0]?.id ?? null;
  } catch {
    return null;
  }
}

/**
 * Resolve the Telegram channel ID from auth store or file store.
 */
async function resolveChannelId(): Promise<string | null> {
  const authStore = useAuthStore.getState();
  if (authStore.phoneNumber) {
    try {
      const { getSecret, channelIdKey } = await import("@/lib/secure/vault");
      const channelId = await getSecret(channelIdKey(authStore.phoneNumber)).catch(() => null);
      if (channelId) return channelId;
    } catch {
      // ignore
    }
  }
  try {
    const { getSecret, VAULT_KEY_CHANNEL_ID } = await import("@/lib/secure/vault");
    const channelId = await getSecret(VAULT_KEY_CHANNEL_ID).catch(() => null);
    if (channelId) return channelId;
  } catch {
    // ignore
  }
  return null;
}

/**
 * Poll GitHub Actions for job status. Returns a RemoteImportJob.
 */
export async function fetchRemoteJobStatus(
  owner: string,
  repo: string,
  runId: number,
  token: string | null
): Promise<RemoteImportJob | null> {
  if (!token) return null;

  try {
    const runResponse = await fetch(
      `${GITHUB_API}/repos/${owner}/${repo}/actions/runs/${runId}`,
      {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      }
    );
    if (!runResponse.ok) return null;
    const run = (await runResponse.json()) as GitHubWorkflowRun;

    let status: RemoteImportJob["status"];
    if (run.status === "queued") {
      status = "queued";
    } else if (run.status === "in_progress") {
      status = "running";
    } else if (run.status === "completed") {
      switch (run.conclusion) {
        case "success": status = "completed"; break;
        case "failure": status = "failed"; break;
        case "cancelled": status = "cancelled"; break;
        default: status = "failed";
      }
    } else {
      status = "submitted";
    }

    return {
      jobId: `remote-${runId}`,
      runId,
      repoUrl: "",
      owner,
      name: repo,
      repo,
      type: "",
      revision: "",
      commitSha: "",
      destinationFolder: "",
      status,
      totalFiles: 0,
      completedFiles: 0,
      failedFiles: 0,
      totalBytes: 0,
      submittedAt: new Date(run.created_at).getTime(),
      updatedAt: new Date(run.updated_at).getTime(),
      error: run.conclusion === "failure" ? "Import job failed on remote worker" : undefined,
      manifestUrl: `${GITHUB_API}/repos/${owner}/${repo}/actions/runs/${runId}/artifacts`,
    };
  } catch (err: any) {
    logger.error("[hf] fetchRemoteJobStatus failed:", err);
    return null;
  }
}

/**
 * Cancel a remote import job by canceling the GitHub Actions run.
 */
export async function cancelRemoteImport(
  owner: string,
  repo: string,
  runId: number,
  token: string | null
): Promise<boolean> {
  if (!token) return false;
  try {
    const response = await fetch(
      `${GITHUB_API}/repos/${owner}/${repo}/actions/runs/${runId}/cancel`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      }
    );
    return response.ok;
  } catch {
    return false;
  }
}


// parseHfUrl is not used in this module; kept for potential future use.
// It lives in @/lib/hf/client and is used by the store and importer.

