/**
 * Job status + control storage on the `teledrive-jobs` branch.
 *
 * The workflow checks that branch out into JOBS_DIR. Status files are written
 * there and pushed with the workflow's GITHUB_TOKEN (contents: write). Only
 * small JSON is stored here; file bytes never are.
 *
 * git is invoked with argument arrays (no shell) so job ids/paths cannot inject
 * commands.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  JOBS_STATUS_DIR,
  JOBS_CONTROL_DIR,
  JOBS_REQUEST_DIR,
  controlPath,
  requestPath,
  statusPath,
  type JobControl,
  type JobSelection,
  type JobStatus,
} from "../lib/hf/jobTypes";

export interface StatusStore {
  read(jobId: string): Promise<JobStatus | null>;
  write(status: JobStatus): Promise<void>;
  readControl(jobId: string): Promise<JobControl | null>;
  /** Files chosen in the app (and the pinned commit); null when the whole repo is imported. */
  readSelection(jobId: string): Promise<JobSelection | null>;
}

function git(dir: string, args: string[]): string {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

function safeJoin(dir: string, rel: string): string {
  const full = path.resolve(dir, rel);
  if (!full.startsWith(path.resolve(dir) + path.sep)) throw new Error("path escapes the jobs directory");
  return full;
}

/** Git-backed store. `commit()` pushes; retries once on non-fast-forward by rebasing. */
export class GitStatusStore implements StatusStore {
  constructor(private readonly dir: string, private readonly log: (m: string) => void = () => {}) {
    fs.mkdirSync(path.join(dir, JOBS_STATUS_DIR), { recursive: true });
    fs.mkdirSync(path.join(dir, JOBS_CONTROL_DIR), { recursive: true });
    fs.mkdirSync(path.join(dir, JOBS_REQUEST_DIR), { recursive: true });
  }

  async read(jobId: string): Promise<JobStatus | null> {
    const file = safeJoin(this.dir, statusPath(jobId));
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as JobStatus;
  }

  async readControl(jobId: string): Promise<JobControl | null> {
    try {
      git(this.dir, ["pull", "--rebase", "--autostash", "--quiet", "origin", "teledrive-jobs"]);
    } catch (err) {
      this.log(`control pull failed (continuing with local copy): ${String((err as Error).message).slice(0, 200)}`);
    }
    const file = safeJoin(this.dir, controlPath(jobId));
    if (!fs.existsSync(file)) return null;
    try {
      return JSON.parse(fs.readFileSync(file, "utf8")) as JobControl;
    } catch {
      return null;
    }
  }

  async readSelection(jobId: string): Promise<JobSelection | null> {
    try {
      git(this.dir, ["pull", "--rebase", "--autostash", "--quiet", "origin", "teledrive-jobs"]);
    } catch (err) {
      this.log(`selection pull failed (continuing with local copy): ${String((err as Error).message).slice(0, 200)}`);
    }
    const file = safeJoin(this.dir, requestPath(jobId));
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, "utf8")) as JobSelection;
  }

  async write(status: JobStatus): Promise<void> {
    const file = safeJoin(this.dir, statusPath(status.jobId));
    fs.writeFileSync(file, JSON.stringify(status, null, 1) + "\n");
    git(this.dir, ["add", "--", statusPath(status.jobId)]);
    const diff = git(this.dir, ["diff", "--cached", "--name-only"]).trim();
    if (!diff) return;
    git(this.dir, ["-c", "user.name=teledrive-worker", "-c", "user.email=worker@teledrive.invalid", "commit", "-q", "-m", `job ${status.jobId}: ${status.state} (${status.stage})`]);
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        git(this.dir, ["push", "--quiet", "origin", "HEAD:teledrive-jobs"]);
        return;
      } catch (err) {
        this.log(`push attempt ${attempt} failed: ${String((err as Error).message).slice(0, 200)}`);
        git(this.dir, ["pull", "--rebase", "--quiet", "origin", "teledrive-jobs"]);
      }
    }
    throw new Error("could not push job status to teledrive-jobs after 3 attempts");
  }
}

/** In-memory store for tests. */
export class MemoryStatusStore implements StatusStore {
  statuses: JobStatus[] = [];
  controls = new Map<string, JobControl>();
  async read(jobId: string) {
    const last = [...this.statuses].reverse().find((s) => s.jobId === jobId);
    return last ? (JSON.parse(JSON.stringify(last)) as JobStatus) : null;
  }
  async write(status: JobStatus) {
    this.statuses.push(JSON.parse(JSON.stringify(status)));
  }
  async readControl(jobId: string) {
    return this.controls.get(jobId) ?? null;
  }
  selections = new Map<string, JobSelection>();
  async readSelection(jobId: string) {
    return this.selections.get(jobId) ?? null;
  }
}
