import { create } from "zustand";
import { logger } from "@/lib/logger";
import i18n from "@/i18n";
import {
  describeRemoteError,
  newJobId,
  readJobStatus,
  requireRemoteConfig,
  submitRemoteJob,
  writeControl,
  type RemoteConfig,
} from "@/lib/hf/remoteImport";
import { isTerminal, type JobMode, type JobStatus } from "@/lib/hf/jobTypes";

/**
 * Hugging Face Zone state. Remote-only: this store never calls Hugging Face or
 * any download host. Detection and import run in the GitHub Actions worker; the
 * phone submits small job requests and reads small status JSON.
 */

export type HfZoneStatus = "idle" | "detecting" | "summary" | "importing" | "done" | "partial" | "error";
export type HfSource = "repo" | "direct";

export interface HfRepoCard {
  type: string;
  owner: string;
  name: string;
  fullName: string;
  revision: string;
  sha: string | null;
  fileCount: number;
  totalBytes: number;
  gated: boolean;
  private: boolean;
  accessState: "public" | "gated" | "private" | "unknown";
}

export interface HfTreeNode {
  path: string;
  name: string;
  type: "file" | "tree";
  size: number;
}

export interface HfDirectCard {
  name: string;
  size: number | null;
  contentType: string | null;
  sourceHost: string;
  acceptRanges: boolean;
}

const POLL_MS = 10_000;
const MAX_POLL_MS = 1000 * 60 * 60 * 12;

export interface HuggingFaceState {
  source: HfSource;
  status: HfZoneStatus;
  error: string | null;
  url: string;
  card: HfRepoCard | null;
  directCard: HfDirectCard | null;
  tree: HfTreeNode[];
  /** Latest status JSON written by the worker for the active job. */
  job: JobStatus | null;
  jobId: string | null;
  /** Last submitted request, re-sent on resume (same job id = checkpoint reuse). */
  lastRequest: { mode: JobMode; sourceUrl: string } | null;
  busy: boolean;
  /** Repository paths the user chose to import (repo mode). */
  selected: string[];
  pollTimer: ReturnType<typeof setInterval> | null;
  pollStartedAt: number;

  setSource: (source: HfSource) => void;
  setUrl: (url: string) => void;
  detect: () => Promise<void>;
  toggleFile: (path: string) => void;
  toggleFolder: (folderPath: string) => void;
  selectAll: () => void;
  selectNone: () => void;
  startImport: () => Promise<void>;
  pauseImport: () => Promise<void>;
  resumeImport: () => Promise<void>;
  cancelImport: () => Promise<void>;
  refresh: () => Promise<void>;
  stopPolling: () => void;
  reset: () => void;
}

/** Read per action so a change in Settings applies immediately. */
const config = (): Promise<RemoteConfig> => requireRemoteConfig();

function t(key: string, fallback: string): string {
  return i18n.t(key, { defaultValue: fallback }) as unknown as string;
}

function accessOf(job: JobStatus): HfRepoCard["accessState"] {
  if (!job.repo) return "unknown";
  if (job.repo.accessDenied) return "gated";
  if (job.repo.gated) return "gated";
  if (job.repo.private) return "private";
  return "public";
}

function cardFromJob(job: JobStatus): HfRepoCard | null {
  if (!job.repo) return null;
  const [owner, ...rest] = job.repo.id.split("/");
  const name = rest.join("/") || job.repo.id;
  const totalBytes = job.files.reduce((n, f) => n + f.size, 0);
  return {
    type: job.repo.type,
    owner: owner || "",
    name,
    fullName: job.repo.id,
    revision: job.repo.requestedRevision,
    sha: job.repo.commitSha || null,
    fileCount: job.files.length,
    totalBytes,
    gated: job.repo.gated,
    private: job.repo.private,
    accessState: accessOf(job),
  };
}

function treeFromJob(job: JobStatus): HfTreeNode[] {
  return job.files.map((f) => ({
    path: f.path,
    name: f.path.split("/").pop() ?? f.path,
    type: "file" as const,
    size: f.size,
  }));
}

/** Polls the worker status until the job reaches `until(job)` or a terminal state. */
async function pollUntil(
  cfg: RemoteConfig,
  jobId: string,
  until: (job: JobStatus) => boolean,
  onUpdate: (job: JobStatus) => void,
  isStopped: () => boolean
): Promise<JobStatus | null> {
  const started = Date.now();
  while (!isStopped()) {
    let job: JobStatus | null = null;
    try {
      job = await readJobStatus(cfg, jobId);
    } catch (err) {
      logger.warn("[hf] status read failed; retrying", describeRemoteError(err));
    }
    if (job) {
      onUpdate(job);
      if (until(job) || isTerminal(job.state)) return job;
    }
    if (Date.now() - started > MAX_POLL_MS) return job;
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  return null;
}

export const useHuggingFaceStore = create<HuggingFaceState>((set, get) => {
  let pollGeneration = 0;
  const stopped = (gen: number) => () => gen !== pollGeneration;

  const launch = async (mode: JobMode, sourceUrl: string, jobId: string) => {
    const cfg = await config();
    await submitRemoteJob(cfg, {
      mode,
      jobId,
      sourceUrl,
      destinationFolder: "/Hugging Face",
      hfTokenIndex: 0,
    });
  };

  const track = (
    jobId: string,
    until: (job: JobStatus) => boolean,
    finish: (job: JobStatus) => void
  ) => {
    const gen = ++pollGeneration;
    set({ busy: true });
    void (async () => {
      try {
        const cfg = await config();
        const job = await pollUntil(
          cfg,
          jobId,
          until,
          (j) => {
            if (gen !== pollGeneration) return;
            set({ job: j });
          },
          stopped(gen)
        );
        if (gen !== pollGeneration || !job) return;
        finish(job);
      } catch (err) {
        logger.error("[hf] tracking failed", err);
        if (gen === pollGeneration) set({ status: "error", error: describeRemoteError(err), busy: false });
      }
    })();
  };

  return {
    source: "repo",
    status: "idle",
    error: null,
    url: "",
    card: null,
    directCard: null,
    tree: [],
    job: null,
    jobId: null,
    lastRequest: null,
    busy: false,
    selected: [],
    pollTimer: null,
    pollStartedAt: 0,

    toggleFile: (path) =>
      set((st) => ({
        selected: st.selected.includes(path) ? st.selected.filter((p) => p !== path) : [...st.selected, path],
      })),

    toggleFolder: (folderPath) =>
      set((st) => {
        const prefix = folderPath + "/";
        const inFolder = st.tree.filter((n) => n.path.startsWith(prefix)).map((n) => n.path);
        const allOn = inFolder.length > 0 && inFolder.every((p) => st.selected.includes(p));
        const rest = st.selected.filter((p) => !inFolder.includes(p));
        return { selected: allOn ? rest : [...rest, ...inFolder] };
      }),

    selectAll: () => set((st) => ({ selected: st.tree.map((n) => n.path) })),
    selectNone: () => set({ selected: [] }),

    setSource: (source) => {
      get().reset();
      set({ source });
    },

    setUrl: (url) => set({ url, error: null, status: "idle" }),

    detect: async () => {
      const { url, source } = get();
      const trimmed = url.trim();
      if (!trimmed) return;
      const mode: JobMode = source === "repo" ? "detect-repo" : "detect-direct";
      const jobId = newJobId();
      pollGeneration++;
      set({
        status: "detecting",
        error: null,
        card: null,
        directCard: null,
        tree: [],
        selected: [],
        job: null,
        jobId,
        lastRequest: { mode, sourceUrl: trimmed },
        busy: true,
      });
      try {
        await launch(mode, trimmed, jobId);
      } catch (err) {
        set({ status: "error", error: describeRemoteError(err), busy: false });
        return;
      }
      track(
        jobId,
        (j) => j.state === "detected",
        (job) => {
          if (job.state === "detected") {
            if (source === "repo") {
              set({
                card: cardFromJob(job),
                tree: treeFromJob(job),
                selected: treeFromJob(job).map((n) => n.path),
                status: "summary",
                busy: false,
              });
            } else {
              const f = job.file;
              set({
                directCard: f
                  ? { name: f.name, size: f.size, contentType: f.contentType, sourceHost: f.sourceHost, acceptRanges: f.acceptRanges }
                  : null,
                status: "summary",
                busy: false,
              });
            }
          } else {
            set({
              status: "error",
              error: job.error?.message || t("huggingface:errors.detectFailed", "Detection failed."),
              busy: false,
            });
          }
        }
      );
    },

    startImport: async () => {
      const { source, url, card, selected } = get();
      const trimmed = url.trim();
      if (!trimmed) return;
      const isRepo = source === "repo";
      if (isRepo && selected.length === 0) {
        set({ error: t("huggingface:errors.noneSelected", "Select at least one file to import.") });
        return;
      }
      const mode: JobMode = isRepo ? "import-repo" : "import-direct";
      const jobId = newJobId();
      pollGeneration++;
      set({ status: "importing", error: null, job: null, jobId, lastRequest: { mode, sourceUrl: trimmed }, busy: true });
      try {
        const cfg = await config();
        await submitRemoteJob(
          cfg,
          { mode, jobId, sourceUrl: trimmed, destinationFolder: "/Hugging Face", hfTokenIndex: 0 },
          isRepo && card?.sha ? { commitSha: card.sha, paths: selected } : isRepo ? { paths: selected } : undefined
        );
      } catch (err) {
        set({ status: "error", error: describeRemoteError(err), busy: false });
        return;
      }
      trackImport(jobId);
    },

    pauseImport: async () => {
      const { jobId } = get();
      if (!jobId) return;
      try {
        const cfg = await config();
        await writeControl(cfg, jobId, "pause");
      } catch (err) {
        set({ error: describeRemoteError(err) });
      }
    },

    resumeImport: async () => {
      // Resume = clear the pause flag, then re-dispatch the SAME job id. The worker
      // reuses the checkpoint, so completed files are not uploaded again.
      const { jobId, lastRequest } = get();
      if (!jobId || !lastRequest) return;
      set({ status: "importing", error: null, busy: true });
      try {
        const cfg = await config();
        await writeControl(cfg, jobId, "resume");
        // The selection file for this job id is already on the jobs branch.
        await submitRemoteJob(cfg, {
          mode: lastRequest.mode,
          jobId,
          sourceUrl: lastRequest.sourceUrl,
          destinationFolder: "/Hugging Face",
          hfTokenIndex: 0,
        });
      } catch (err) {
        set({ status: "error", error: describeRemoteError(err), busy: false });
        return;
      }
      trackImport(jobId);
    },

    cancelImport: async () => {
      const { jobId } = get();
      if (!jobId) return;
      try {
        const cfg = await config();
        await writeControl(cfg, jobId, "cancel");
      } catch (err) {
        set({ error: describeRemoteError(err) });
      }
    },

    refresh: async () => {
      const { jobId } = get();
      if (!jobId) return;
      try {
        const cfg = await config();
        const job = await readJobStatus(cfg, jobId);
        if (job) set({ job });
      } catch (err) {
        set({ error: describeRemoteError(err) });
      }
    },

    stopPolling: () => {
      pollGeneration++;
      set({ busy: false });
    },

    reset: () => {
      pollGeneration++;
      set({
        status: "idle",
        error: null,
        url: "",
        card: null,
        directCard: null,
        tree: [],
        selected: [],
        job: null,
        jobId: null,
        lastRequest: null,
        busy: false,
      });
    },
  };

  function trackImport(jobId: string) {
    // Stops at a pause (a checkpoint the user can resume) or at any terminal state.
    track(
      jobId,
      (j) => j.state === "paused",
      (job) => {
        const status: HfZoneStatus =
          job.state === "complete"
            ? "done"
            : job.state === "partial"
            ? "partial"
            : job.state === "failed"
            ? "error"
            : job.state === "cancelled"
            ? "idle"
            : "importing";
        set({
          job,
          busy: false,
          status,
          error: job.state === "failed" ? job.error?.message ?? null : null,
        });
      }
    );
  }
});
