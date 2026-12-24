import { create } from "zustand";
import { logger } from "@/lib/logger";
import i18n from "@/i18n";
import { HfImportJob, type HfImportManifest } from "@/lib/hf/importer";
import {
  getRepositoryInfo,
  listRepositoryTree,
  parseHfUrl,
  resolveRepositoryType,
  resolveRevision,
  type HfRepoRef,
} from "@/lib/hf/client";
import {
  submitRemoteImport,
  fetchRemoteJobStatus,
  cancelRemoteImport,
  type RemoteImportJob,
  type RemoteImportSubmitResult,
} from "@/lib/hf/remoteImport";
import { getRepoConfig } from "@/lib/hf/remoteImport";

export type HfZoneStatus = "idle" | "detecting" | "summary" | "importing" | "done" | "error";

export interface HfRepoCard {
  type: string;
  owner: string;
  name: string;
  fullName: string;
  revision: string;
  description?: string | null;
  tags?: string[];
  pipelineTag?: string | null;
  library?: string | null;
  downloads?: number;
  likes?: number;
  private?: boolean;
  gated?: boolean;
  defaultBranch?: string | null;
  sha?: string | null;
  fileCount: number;
  totalBytes: number;
  accessState: "public" | "gated" | "private" | "unknown";
}

export interface HfTreeNode {
  path: string;
  name: string;
  type: "file" | "tree";
  size: number;
  lfsSize?: number;
}

export interface HuggingFaceState {
  status: HfZoneStatus;
  error: string | null;
  url: string;
  ref: HfRepoRef | null;
  card: HfRepoCard | null;
  tree: HfTreeNode[];
  expandedFolders: Set<string>;
  selectedRevision: string;
  revisions: string[];
  importJob: HfImportJob | null;
  manifest: HfImportManifest | null;
  token: string | null;
  hasToken: boolean;
  /** Bumped whenever the active job notifies progress; forces UI re-renders. */
  tick: number;

  // Remote import (GitHub Actions worker) state
  remoteJob: RemoteImportJob | null;
  remoteImportMode: boolean;
  remotePollTimer: ReturnType<typeof setInterval> | null;

  setUrl: (url: string) => void;
  detectRepository: () => Promise<void>;
  selectRevision: (revision: string) => void;
  toggleFolder: (path: string) => void;
  setToken: (token: string | null) => void;
  clearToken: () => void;
  startImport: () => Promise<void>;
  pauseImport: () => void;
  resumeImport: () => void;
  cancelImport: () => void;
  reset: () => void;
  retryFailed: () => void;

  // Remote import actions
  setRemoteImportMode: (enabled: boolean) => void;
  startRemoteImport: (hfTokenIndex?: number) => Promise<void>;
  pollRemoteJob: () => Promise<void>;
  stopRemotePolling: () => void;
  cancelRemoteImport: () => Promise<boolean>;
}

const TOKEN_STORAGE_KEY = "teledrive_hf_token";

export const useHuggingFaceStore = create<HuggingFaceState>((set, get) => ({
  status: "idle",
  error: null,
  url: "",
  ref: null,
  card: null,
  tree: [],
  expandedFolders: new Set([""]),
  selectedRevision: "",
  revisions: [],
  importJob: null,
  manifest: null,
  token: null,
  hasToken: false,
  tick: 0,
  remoteJob: null,
  remoteImportMode: false,
  remotePollTimer: null,

  setUrl: (url) => set({ url, error: null, status: "idle" }),

  detectRepository: async () => {
    const { url } = get();
    set({ status: "detecting", error: null });
    try {
      const ref = parseHfUrl(url);
      if (!ref) throw new Error(i18n.t("huggingface:errors.invalidUrl"));
      const realType = await resolveRepositoryType(ref, {
        token: get().token,
      });
      const info = await getRepositoryInfo({ ...ref, type: realType }, {
        token: get().token,
      });
      const defaultBranch = info.defaultBranch || "main";
      let commitSha = "";
      try {
        commitSha = await resolveRevision({ ...ref, type: realType }, defaultBranch, {
          token: get().token,
        });
      } catch (err) {
        logger.warn("[hf] revision resolve failed (detection preview):", err);
      }
      const { entries } = await listRepositoryTree(
        { ...ref, type: realType },
        commitSha || defaultBranch,
        { token: get().token }
      );
      const files = entries.filter((e) => e.type === "file");
      const totalBytes = files.reduce((sum, e) => sum + (e.lfsSize ?? e.size), 0);
      const card: HfRepoCard = {
        type: realType,
        owner: info.owner,
        name: info.name,
        fullName: info.id,
        revision: defaultBranch,
        description: info.description ?? null,
        tags: info.tags ?? [],
        pipelineTag: info.pipelineTag ?? null,
        library: info.library ?? null,
        downloads: info.downloads ?? undefined,
        likes: info.likes ?? undefined,
        private: info.private ?? undefined,
        gated: Boolean(info.gated),
        defaultBranch,
        sha: (commitSha || info.sha) ?? null,
        fileCount: files.length,
        totalBytes,
        accessState: info.gated
          ? "gated"
          : info.private ?? false
          ? "private"
          : "public",
      };
      const tree: HfTreeNode[] = entries.map((e) => ({
        path: e.path,
        name: e.path.split("/").pop()!,
        type: e.type,
        size: e.lfsSize ?? e.size,
        lfsSize: e.lfsSize,
      }));
      set({
        ref: { ...ref, type: realType },
        card,
        tree,
        selectedRevision: defaultBranch,
        revisions: [defaultBranch],
        status: "summary",
      });
    } catch (err: any) {
      logger.error("[hf] detectRepository failed:", err);
      set({
        status: "error",
        error: err?.message || i18n.t("messages:common.unknownError"),
      });
    }
  },

  selectRevision: (revision) => set({ selectedRevision: revision }),

  toggleFolder: (path) =>
    set((state) => {
      const next = new Set(state.expandedFolders);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return { expandedFolders: next };
    }),

  setToken: (token) => {
    set({ token, hasToken: Boolean(token) });
    if (token) {
      try {
        localStorage.setItem(TOKEN_STORAGE_KEY, token);
      } catch {
        // ignore
      }
    }
  },

  clearToken: () => {
    set({ token: null, hasToken: false });
    try {
      localStorage.removeItem(TOKEN_STORAGE_KEY);
    } catch {
      // ignore
    }
  },

  startImport: async () => {
    const { url, token } = get();
    if (!url) return;
    try {
      const job = await HfImportJob.create(url, () => set((s) => ({ tick: s.tick + 1 })));
      set({ importJob: job, status: "importing", error: null });
      const manifest = await job.run(token ?? undefined);
      set({
        manifest,
        status: manifest.state === "completed" ? "done" : manifest.state === "failed" ? "error" : "importing",
        tick: 0,
      });
    } catch (err: any) {
      logger.error("[hf] startImport failed:", err);
      set({ status: "error", error: err?.message || String(err) });
    }
  },

  pauseImport: () => {
    const job = get().importJob;
    if (job) job.pause();
  },

  resumeImport: () => {
    const job = get().importJob;
    if (job) job.resume();
  },

  cancelImport: () => {
    const job = get().importJob;
    if (job) job.cancel();
  },

  reset: () => {
    const job = get().importJob;
    if (job) job.cancel();
    set({
      status: "idle",
      error: null,
      url: "",
      ref: null,
      card: null,
      tree: [],
      expandedFolders: new Set([""]),
      selectedRevision: "",
      revisions: [],
      importJob: null,
      manifest: null,
    });
  },

  retryFailed: () => {
    // Not implemented at the store level; individual failed files are retried
    // by restarting the import (checkpoints resume completed segments).
  },

  // --- Remote import (GitHub Actions worker) ---

  setRemoteImportMode: (enabled) => {
    set({ remoteImportMode: enabled });
    if (!enabled) {
      get().stopRemotePolling();
    }
  },

  startRemoteImport: async (hfTokenIndex = 0) => {
    const { url, remoteImportMode } = get();
    if (!url || !remoteImportMode) return;

    set({ status: "importing", error: null });

    try {
      const config = await getRepoConfig();
      if (!config) {
        throw new Error(
          "GitHub repository not configured. Set GITHUB_OWNER and GITHUB_REPO in secure vault."
        );
      }

      const result: RemoteImportSubmitResult = await submitRemoteImport(
        url,
        hfTokenIndex,
        `/Hugging Face`,
        3
      );

      const job: RemoteImportJob = {
        jobId: result.jobId,
        runId: result.runId,
        repoUrl: url,
        owner: config.owner,
        name: config.repo,
        repo: config.repo,
        type: "",
        revision: "",
        commitSha: "",
        destinationFolder: `/Hugging Face`,
        status: "submitted",
        totalFiles: 0,
        completedFiles: 0,
        failedFiles: 0,
        totalBytes: 0,
        submittedAt: Date.now(),
        updatedAt: Date.now(),
      };

      set({ remoteJob: job, status: "importing" });

      // Start polling
      get().stopRemotePolling();
      const timer = setInterval(async () => {
        await get().pollRemoteJob();
      }, 10000);
      set({ remotePollTimer: timer });

      // Do an immediate poll
      await get().pollRemoteJob();
    } catch (err: any) {
      logger.error("[hf] startRemoteImport failed:", err);
      set({
        status: "error",
        error: err?.message || String(err),
      });
    }
  },

  pollRemoteJob: async () => {
    const { remoteJob, remoteImportMode } = get();
    if (!remoteJob || !remoteImportMode) return;

    const config = await getRepoConfig();
    if (!config) return;

    const token = await (async () => {
      try {
        const { getSecret, VAULT_KEY_GITHUB_TOKEN } = await import("@/lib/secure/vault");
        return await getSecret(VAULT_KEY_GITHUB_TOKEN).catch(() => null);
      } catch {
        return null;
      }
    })();

    const updated = await fetchRemoteJobStatus(config.owner, config.repo, remoteJob.runId, token);
    if (!updated) return;

    const merged: RemoteImportJob = {
      ...updated,
      jobId: remoteJob.jobId,
      repoUrl: remoteJob.repoUrl,
      owner: remoteJob.owner,
      name: remoteJob.name,
      type: remoteJob.type,
      revision: remoteJob.revision,
      commitSha: remoteJob.commitSha,
      destinationFolder: remoteJob.destinationFolder,
    };

    set({ remoteJob: merged });

    // Update main status based on remote job
    if (merged.status === "completed") {
      set((s) => ({ status: "done", tick: s.tick + 1 }));
      get().stopRemotePolling();
    } else if (merged.status === "failed" || merged.status === "cancelled") {
      set({ status: "error", error: merged.error });
      get().stopRemotePolling();
    } else {
      set((s) => ({ status: "importing", tick: s.tick + 1 }));
    }
  },

  stopRemotePolling: () => {
    const timer = get().remotePollTimer;
    if (timer) {
      clearInterval(timer);
      set({ remotePollTimer: null });
    }
  },

  cancelRemoteImport: async () => {
    const { remoteJob } = get();
    if (!remoteJob) return false;

    const config = await getRepoConfig();
    if (!config) return false;

    const token = await (async () => {
      try {
        const { getSecret, VAULT_KEY_GITHUB_TOKEN } = await import("@/lib/secure/vault");
        return await getSecret(VAULT_KEY_GITHUB_TOKEN).catch(() => null);
      } catch {
        return null;
      }
    })();

    const cancelled = await cancelRemoteImport(config.owner, config.repo, remoteJob.runId, token);
    if (cancelled) {
      set({ remoteJob: null, status: "idle", remoteImportMode: false });
      get().stopRemotePolling();
    }
    return cancelled;
  },
}));

// Hydrate persisted HF token on module load without side effects in tests.
if (typeof localStorage !== "undefined") {
  try {
    const stored = localStorage.getItem(TOKEN_STORAGE_KEY);
    if (stored) {
      useHuggingFaceStore.setState({ token: stored, hasToken: true });
    }
  } catch {
    // ignore
  }
}
