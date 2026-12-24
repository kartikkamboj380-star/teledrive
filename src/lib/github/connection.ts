/**
 * GitHub connection for the Hugging Face remote worker.
 *
 * GitHub Actions repository secrets (HF_TOKENS, TELEGRAM_*, GH_TOKEN, …) are
 * NOT readable by the installed app, so the app never receives them. The app
 * instead uses its own fine-grained personal access token, which the user pastes
 * into Settings. The token is stored in the app's secure vault (the same store
 * as the Telegram session), is sent only to api.github.com, and is never bundled.
 *
 * Owner, repository and branch are non-secret. Build-time defaults can be set
 * with VITE_GITHUB_OWNER / VITE_GITHUB_REPO / VITE_GITHUB_REF; the user can
 * change them in Settings.
 */
import {
  VAULT_KEY_GITHUB_OWNER,
  VAULT_KEY_GITHUB_REF,
  VAULT_KEY_GITHUB_REPO,
  VAULT_KEY_GITHUB_TOKEN,
  deleteSecret,
  getSecret,
  saveSecret,
} from "@/lib/secure/vault";

export const WORKFLOW_FILE = "hf-import.yml";
export const JOBS_BRANCH = "teledrive-jobs";
const GITHUB_API = "https://api.github.com";

const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
export const DEFAULT_GITHUB_OWNER = env.VITE_GITHUB_OWNER || "kartikkamboj380-star";
export const DEFAULT_GITHUB_REPO = env.VITE_GITHUB_REPO || "teledrive";
export const DEFAULT_GITHUB_REF = env.VITE_GITHUB_REF || "main";

export interface GitHubConnection {
  token: string;
  owner: string;
  repo: string;
  /** Branch that contains the workflow file; dispatch runs from this ref. */
  ref: string;
}

export interface GitHubSettingsView {
  owner: string;
  repo: string;
  ref: string;
  hasToken: boolean;
}

export type CheckStatus = "ok" | "fail" | "info";

export interface ConnectionCheck {
  id: "token" | "repo" | "workflow" | "workflowActive" | "jobsBranch" | "actionsWrite";
  status: CheckStatus;
  message: string;
}

export interface ConnectionReport {
  ok: boolean;
  checks: ConnectionCheck[];
  login?: string;
}

/** Thrown when the app cannot talk to GitHub at all (offline, DNS, TLS). */
export class GitHubNetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GitHubNetworkError";
  }
}

export async function loadSettingsView(): Promise<GitHubSettingsView> {
  const [owner, repo, ref, token] = await Promise.all([
    getSecret(VAULT_KEY_GITHUB_OWNER).catch(() => null),
    getSecret(VAULT_KEY_GITHUB_REPO).catch(() => null),
    getSecret(VAULT_KEY_GITHUB_REF).catch(() => null),
    getSecret(VAULT_KEY_GITHUB_TOKEN).catch(() => null),
  ]);
  return {
    owner: owner || DEFAULT_GITHUB_OWNER,
    repo: repo || DEFAULT_GITHUB_REPO,
    ref: ref || DEFAULT_GITHUB_REF,
    hasToken: Boolean(token),
  };
}

/** Full connection (with token) or null when the token is missing. */
export async function loadGitHubConnection(): Promise<GitHubConnection | null> {
  const token = await getSecret(VAULT_KEY_GITHUB_TOKEN).catch(() => null);
  if (!token) return null;
  const view = await loadSettingsView();
  return { token, owner: view.owner, repo: view.repo, ref: view.ref };
}

export function validateConnectionInput(input: { owner: string; repo: string; ref: string }): string | null {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(input.owner.trim())) return "owner";
  if (!/^[A-Za-z0-9._-]{1,100}$/.test(input.repo.trim())) return "repo";
  if (!/^[A-Za-z0-9._\/-]{1,200}$/.test(input.ref.trim()) || input.ref.includes("..")) return "ref";
  return null;
}

/** Saves owner/repo/ref. The token is saved only when a new value is supplied. */
export async function saveGitHubSettings(input: {
  owner: string;
  repo: string;
  ref: string;
  token?: string;
}): Promise<void> {
  const bad = validateConnectionInput(input);
  if (bad) throw new Error(`Invalid GitHub ${bad}.`);
  await saveSecret(VAULT_KEY_GITHUB_OWNER, input.owner.trim());
  await saveSecret(VAULT_KEY_GITHUB_REPO, input.repo.trim());
  await saveSecret(VAULT_KEY_GITHUB_REF, input.ref.trim());
  if (input.token && input.token.trim()) {
    await saveSecret(VAULT_KEY_GITHUB_TOKEN, input.token.trim());
  }
}

export async function disconnectGitHub(): Promise<void> {
  await deleteSecret(VAULT_KEY_GITHUB_TOKEN);
}

async function gh(path: string, token: string, init: RequestInit = {}): Promise<Response> {
  try {
    return await fetch(`${GITHUB_API}${path}`, {
      ...init,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        ...(init.headers ?? {}),
      },
    });
  } catch (err) {
    throw new GitHubNetworkError(err instanceof Error ? err.message : String(err));
  }
}

/**
 * Verifies the connection with read-only calls. Every check reports what it
 * found; nothing is reported as OK unless GitHub confirmed it.
 *
 * "actionsWrite" is not verifiable without starting a run, so it is reported as
 * info. A missing permission then appears as a clear error on the first dispatch.
 */
export async function verifyGitHubConnection(c: GitHubConnection): Promise<ConnectionReport> {
  const checks: ConnectionCheck[] = [];
  const base = `/repos/${encodeURIComponent(c.owner)}/${encodeURIComponent(c.repo)}`;

  const userRes = await gh("/user", c.token);
  let login: string | undefined;
  if (userRes.status === 401) {
    checks.push({ id: "token", status: "fail", message: "GitHub rejected the token (expired or wrong). Create a new token and save it." });
    return { ok: false, checks };
  }
  if (userRes.ok) {
    login = ((await userRes.json()) as { login?: string }).login;
    checks.push({ id: "token", status: "ok", message: `Token accepted${login ? ` (signed in as ${login})` : ""}.` });
  } else {
    // Fine-grained tokens may not read /user; continue with the repository check.
    checks.push({ id: "token", status: "info", message: `Token check returned HTTP ${userRes.status}; continuing with repository access.` });
  }

  const repoRes = await gh(base, c.token);
  if (repoRes.status === 404) {
    checks.push({ id: "repo", status: "fail", message: `Repository ${c.owner}/${c.repo} not found, or this token has no access to it. Grant the token access to this repository.` });
    return { ok: false, checks, login };
  }
  if (!repoRes.ok) {
    checks.push({ id: "repo", status: "fail", message: `GitHub returned HTTP ${repoRes.status} for the repository.` });
    return { ok: false, checks, login };
  }
  const repoJson = (await repoRes.json()) as { permissions?: Record<string, boolean> };
  const canPush = Boolean(repoJson.permissions?.push || repoJson.permissions?.admin);
  checks.push(
    canPush
      ? { id: "repo", status: "ok", message: `Repository ${c.owner}/${c.repo} is accessible with write permission.` }
      : { id: "repo", status: "fail", message: "The token can read the repository but cannot write to it. The worker needs Contents: read & write." }
  );

  const wfRes = await gh(`${base}/contents/.github/workflows/${WORKFLOW_FILE}?ref=${encodeURIComponent(c.ref)}`, c.token);
  if (wfRes.ok) {
    checks.push({ id: "workflow", status: "ok", message: `Workflow ${WORKFLOW_FILE} found on branch ${c.ref}.` });
  } else if (wfRes.status === 404) {
    checks.push({ id: "workflow", status: "fail", message: `Workflow ${WORKFLOW_FILE} is not on branch "${c.ref}". Choose the branch that contains it.` });
  } else {
    checks.push({ id: "workflow", status: "fail", message: `GitHub returned HTTP ${wfRes.status} while looking for the workflow.` });
  }

  const wfMeta = await gh(`${base}/actions/workflows/${WORKFLOW_FILE}`, c.token);
  if (wfMeta.ok) {
    const meta = (await wfMeta.json()) as { state?: string };
    checks.push(
      meta.state === "active"
        ? { id: "workflowActive", status: "ok", message: "The workflow is active." }
        : { id: "workflowActive", status: "fail", message: `The workflow state is "${meta.state}". Enable it in GitHub Actions.` }
    );
  } else if (wfMeta.status === 403) {
    checks.push({ id: "workflowActive", status: "fail", message: "The token cannot read GitHub Actions. Grant it Actions: read & write." });
  } else {
    checks.push({ id: "workflowActive", status: "info", message: `Workflow status returned HTTP ${wfMeta.status}.` });
  }

  const jobsRes = await gh(`${base}/branches/${JOBS_BRANCH}`, c.token);
  checks.push(
    jobsRes.ok
      ? { id: "jobsBranch", status: "ok", message: `Status branch ${JOBS_BRANCH} exists.` }
      : { id: "jobsBranch", status: "info", message: `Status branch ${JOBS_BRANCH} will be created by the first job.` }
  );

  checks.push({
    id: "actionsWrite",
    status: "info",
    message: "Actions: write is confirmed when the first job is started. A permission error is shown then.",
  });

  const ok = checks.every((x) => x.status !== "fail");
  return { ok, checks, login };
}
