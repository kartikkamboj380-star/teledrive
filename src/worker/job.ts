/**
 * Job orchestration for the remote worker (runs on GitHub Actions only).
 *
 * Modes:
 *   detect-repo   resolve repo type, pin commit, list ALL files (every page)
 *   import-repo   detect, then transfer every listed file to Telegram
 *   detect-direct probe a direct file URL (size, name, range support, webpage check)
 *   import-direct transfer a direct file URL to Telegram
 *
 * Guarantees:
 *   - a job is `complete` only when every listed file is verified in Telegram;
 *     otherwise `partial` (some files stored) or `failed` (none stored);
 *   - re-running with the same job id resumes from the saved checkpoint and
 *     never re-uploads acknowledged parts or completed segments;
 *   - pause/cancel are read from the control branch and honoured at file
 *     boundaries and during in-flight transfers (aborts keep the checkpoint).
 *
 * All dependencies (HTTP, DNS, Telegram, status store, clock) are injected so
 * the whole flow is unit-tested with fakes; the real wiring is in main.ts.
 */

import {
  getDownloadUrl,
  getRepositoryInfo,
  listRepositoryTree,
  parseHfUrlDetailed,
  resolveRepositoryType,
  resolveRevision,
  HfError,
  type HfRepoRef,
  type HfTreeEntry,
} from "../lib/hf/client";
import { redactText, redactUrl, diagnosticId } from "../lib/hf/netSafety";
import {
  JOB_SCHEMA_VERSION,
  isTerminal,
  type FileState,
  type JobError,
  type JobFileRecord,
  type JobMode,
  type JobStage,
  type JobState,
  type JobStatus,
  type JobSelection,
} from "../lib/hf/jobTypes";
import { transferFile, TransferError, type TelegramRequestFactory, type TransferClient, type ByteStreamSource } from "./transfer";
import {
  SourceError,
  directUrlSource,
  hfResolveSource,
  probeDirectUrl,
  sanitizeRepoPath,
  stageToDisk,
  type Lookup,
  type FetchLike,
} from "./sources";
import type { StatusStore } from "./statusStore";

export interface JobEnv {
  mode: JobMode;
  jobId: string;
  sourceUrl: string;
  destinationFolder: string;
  hfTokens: string[];
  hfTokenIndex: number;
  /** "repo" = whole repository; "path" = only the sub-path in the URL. */
  scope: "repo" | "path";
  concurrency: number;
  runUrl?: string;
  stageDir: string;
  stageMaxBytes: number;
}

export interface TelegramTarget {
  client: TransferClient;
  requests: TelegramRequestFactory;
  channelPeer: string;
}

export interface JobDeps {
  env: JobEnv;
  store: StatusStore;
  fetchImpl: FetchLike;
  lookup?: Lookup;
  telegram: TelegramTarget | null;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How often to read the control branch while running (ms). */
  controlPollMs?: number;
  /** Maximum time to stay paused before exiting with state `paused` (ms). */
  maxPauseMs?: number;
  /** Minimum interval between non-forced status writes (ms). */
  statusIntervalMs?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

const MAX_FILE_ATTEMPTS = 3;

class JobAbort extends Error {
  constructor(public readonly kind: "cancel" | "pause") {
    super(kind);
  }
}

function ghSafeMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactText(raw).slice(0, 500);
}

export function toJobError(err: unknown, stage: JobStage, path?: string): JobError {
  const id = diagnosticId(`${stage}|${path ?? ""}|${ghSafeMessage(err)}`);
  if (err instanceof HfError) {
    return { stage, code: err.code, message: err.message, retryable: err.retryable, httpStatus: err.status, path, diagnosticId: id };
  }
  if (err instanceof SourceError) {
    return { stage, code: err.code, message: ghSafeMessage(err), retryable: err.code === "NETWORK", path, diagnosticId: id };
  }
  if (err instanceof TransferError) {
    return {
      stage: err.code === "CHECKSUM_MISMATCH" || err.code === "SEGMENT_VERIFY_FAILED" ? "verifying" : "uploading_to_telegram",
      code: err.code,
      message: ghSafeMessage(err),
      retryable: err.code === "UPLOAD_FAILED",
      path,
      diagnosticId: id,
    };
  }
  return { stage, code: "WORKER_ERROR", message: ghSafeMessage(err), retryable: false, path, diagnosticId: id };
}

function isTransientTransferError(err: unknown): boolean {
  if (err instanceof TransferError) return err.code === "UPLOAD_FAILED";
  if (err instanceof SourceError) return err.code === "NETWORK" || err.code === "HTTP_ERROR";
  if (err instanceof HfError) return err.retryable;
  return false;
}

/** Directory paths that contain no file (the API may list folders; they are recorded, not transferred). */
export function emptyDirectories(entries: HfTreeEntry[]): string[] {
  const filePaths = entries.filter((e) => e.type === "file").map((e) => e.path);
  const dirs = entries.filter((e) => e.type === "directory").map((e) => e.path);
  return dirs
    .filter((d) => !filePaths.some((f) => f.startsWith(d + "/")))
    .sort();
}

/** Pick the expected checksum the source provides, if any. */
export function expectedChecksumFor(entry: HfTreeEntry): { algorithm: "sha256" | "git-blob-sha1"; value: string } | undefined {
  if (entry.lfsOid && /^[0-9a-f]{64}$/i.test(entry.lfsOid)) return { algorithm: "sha256", value: entry.lfsOid.toLowerCase() };
  if (entry.oid && /^[0-9a-f]{40}$/i.test(entry.oid)) return { algorithm: "git-blob-sha1", value: entry.oid.toLowerCase() };
  return undefined;
}

export function initialStatus(env: JobEnv, now: number): JobStatus {
  return {
    schemaVersion: JOB_SCHEMA_VERSION,
    jobId: env.jobId,
    mode: env.mode,
    sourceDisplay: redactUrl(env.sourceUrl),
    destinationFolder: env.destinationFolder,
    state: "queued",
    stage: "starting",
    listingComplete: false,
    listingPages: 0,
    totalFiles: 0,
    completedFiles: 0,
    failedFiles: 0,
    totalBytes: 0,
    uploadedBytes: 0,
    emptyDirectories: [],
    warnings: [],
    files: [],
    runUrl: env.runUrl,
    startedAt: now,
    updatedAt: now,
  };
}

interface Ctl {
  current: AbortController | null;
  pause: boolean;
  cancel: boolean;
}

interface Ctx {
  deps: JobDeps;
  env: JobEnv;
  status: JobStatus;
  ctl: Ctl;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (msg: string, data?: Record<string, unknown>) => void;
  persist: (force?: boolean) => Promise<void>;
  fail: (stage: JobStage, err: unknown, path?: string) => Promise<JobStatus>;
  checkBoundary: () => void;
  maybePoll: () => Promise<void>;
}

export async function runJob(deps: JobDeps): Promise<JobStatus> {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = deps.log ?? (() => {});
  const env = deps.env;
  const controlPollMs = deps.controlPollMs ?? 20_000;
  const statusIntervalMs = deps.statusIntervalMs ?? 10_000;

  const existing = await deps.store.read(env.jobId);
  if (existing && isTerminal(existing.state)) {
    log("job already finished; nothing to do", { jobId: env.jobId, state: existing.state });
    return existing;
  }
  const status: JobStatus = existing ?? initialStatus(env, now());
  status.state = "running";
  status.runUrl = env.runUrl ?? status.runUrl;

  let lastWrite = 0;
  const persist = async (force = false) => {
    status.updatedAt = now();
    status.completedFiles = status.files.filter((f) => f.state === "complete").length;
    status.failedFiles = status.files.filter((f) => f.state === "failed").length;
    status.uploadedBytes = status.files.reduce((n, f) => n + f.uploadedBytes, 0);
    if (!force && now() - lastWrite < statusIntervalMs) return;
    lastWrite = now();
    await deps.store.write(JSON.parse(JSON.stringify(status)) as JobStatus);
  };
  const fail = async (stage: JobStage, err: unknown, path?: string) => {
    status.stage = stage;
    status.error = toJobError(err, stage, path);
    status.state = "failed";
    await persist(true);
    log("job failed", { stage, code: status.error.code, diagnosticId: status.error.diagnosticId });
    return status;
  };

  const ctl: Ctl = { current: null, pause: false, cancel: false };
  let lastPoll = -Infinity;
  const pollControl = async () => {
    lastPoll = now();
    const c = await deps.store.readControl(env.jobId).catch(() => null);
    if (c?.action === "cancel") {
      ctl.cancel = true;
      ctl.current?.abort();
    } else if (c?.action === "pause") {
      if (!ctl.pause) {
        ctl.pause = true;
        ctl.current?.abort();
      }
    } else if (c?.action === "resume") {
      ctl.pause = false;
    }
  };
  const checkBoundary = () => {
    if (ctl.cancel) throw new JobAbort("cancel");
    if (ctl.pause) throw new JobAbort("pause");
  };
  // Throttled control read: at file boundaries and on checkpoints (never per part).
  const maybePoll = async () => {
    if (now() - lastPoll >= controlPollMs) await pollControl();
  };
  const ctx: Ctx = { deps, env, status, ctl, now, sleep, log, persist, fail, checkBoundary, maybePoll };

  const timer = setInterval(() => void pollControl(), controlPollMs);
  try {
    if (env.mode === "detect-direct" || env.mode === "import-direct") {
      return await runDirectJob(ctx);
    }
    return await runRepoJob(ctx);
  } catch (err) {
    if (err instanceof JobAbort) {
      // Abort raised outside a file (e.g. during detection): keep checkpoint, report state.
      status.state = err.kind === "cancel" ? "cancelled" : "paused";
      await persist(true);
      return status;
    }
    throw err;
  } finally {
    clearInterval(timer);
  }
}

/** Reads the app's selection and rejects malformed content (never trusts it blindly). */
async function readValidSelection(
  store: StatusStore,
  jobId: string,
  log?: (m: string, d?: Record<string, unknown>) => void
): Promise<JobSelection | null> {
  const sel = await store.readSelection(jobId).catch((err: unknown) => {
    log?.("selection unreadable", { error: String((err as Error).message).slice(0, 200) });
    throw err;
  });
  if (!sel) return null;
  if (!Array.isArray(sel.paths) || sel.paths.some((p) => typeof p !== "string" || p.length === 0 || p.length > 1024)) {
    throw new HfError("The selected file list is malformed.", "INVALID_URL", 400, false);
  }
  if (sel.commitSha !== undefined && !/^[0-9a-f]{40}$/i.test(sel.commitSha)) {
    throw new HfError("The pinned commit is malformed.", "INVALID_URL", 400, false);
  }
  return { commitSha: sel.commitSha?.toLowerCase(), paths: sel.paths };
}

async function runRepoJob(ctx: Ctx): Promise<JobStatus> {
  const { deps, env, status, now, sleep, persist, fail, checkBoundary, maybePoll } = ctx;
  const parsed = parseHfUrlDetailed(env.sourceUrl);
  if (!parsed.ok) return await fail("resolving_repository", new HfError(parsed.reason, "INVALID_URL", 400, false));
  const ref: HfRepoRef = parsed.ref;
  if (env.hfTokens.length > 0 && (env.hfTokenIndex < 0 || env.hfTokenIndex >= env.hfTokens.length)) {
    return await fail("resolving_repository", new HfError("HF token index is out of range for the HF_TOKENS secret.", "INVALID_URL", 400, false));
  }
  const token = env.hfTokens[env.hfTokenIndex] ?? null;
  const hf = { token, fetchImpl: deps.fetchImpl, sleep, lookup: deps.lookup };

  // Files chosen in the app (and the commit the user saw). Read once per run.
  let selection: JobSelection | null;
  try {
    selection = await readValidSelection(deps.store, env.jobId, deps.log);
  } catch (err) {
    return await fail("resolving_repository", err);
  }
  if (selection && selection.paths.length === 0) {
    return await fail("resolving_repository", new HfError("No files were selected.", "INVALID_URL", 400, false));
  }

  // Detection runs once; later runs reuse the pinned commit from the checkpoint.
  if (!status.repo) {
    status.stage = "resolving_repository";
    await persist(true);
    let det;
    try {
      det = await resolveRepositoryType({ ...ref }, hf);
    } catch (err) {
      return await fail("resolving_repository", err);
    }
    if (det.accessDenied) {
      return await fail(
        "resolving_repository",
        new HfError(
          `Access denied for ${ref.fullName}. The HF token does not have access (private or gated repository; the token owner must accept the terms).`,
          "ACCESS_DENIED",
          403,
          false
        )
      );
    }
    try {
      const info = det.info ?? (await getRepositoryInfo({ ...ref, type: det.type }, hf));
      let commitSha: string;
      if (selection?.commitSha) commitSha = selection.commitSha;
      else if (ref.revision && /^[0-9a-f]{40}$/i.test(ref.revision)) commitSha = ref.revision.toLowerCase();
      else if (ref.revision) commitSha = await resolveRevision({ ...ref, type: det.type }, ref.revision, hf);
      else {
        if (!info.sha) throw new HfError("The Hub did not report a commit for the default revision.", "BAD_RESPONSE", 200, false);
        commitSha = info.sha;
      }
      status.repo = {
        type: det.type,
        id: info.id,
        requestedRevision: selection?.commitSha ? `commit ${selection.commitSha}` : ref.revision ?? "(default branch)",
        commitSha,
        private: info.private,
        gated: info.gated,
        accessDenied: false,
      };
    } catch (err) {
      return await fail("resolving_repository", err);
    }
  }
  const repo = status.repo!;
  const repoRef: HfRepoRef = { ...ref, type: repo.type, fullName: repo.id };

  status.stage = "listing_files";
  await persist(true);
  let entries: HfTreeEntry[];
  try {
    const listing = await listRepositoryTree(repoRef, repo.commitSha, hf);
    entries = listing.entries;
    status.listingPages = listing.pages;
    status.listingComplete = true;
  } catch (err) {
    return await fail("listing_files", err);
  }

  let files = entries.filter((e) => e.type === "file");
  if (selection) {
    // Only the chosen files. A chosen path that is missing at the pinned commit is
    // recorded as a failed file, so the job can never report success for it.
    const want = new Set(selection.paths.map((p) => sanitizeRepoPath(p)));
    const present = new Set(files.map((f) => f.path));
    const missing = [...want].filter((p) => !present.has(p));
    files = files.filter((f) => want.has(f.path));
    for (const p of missing) {
      status.files.push({
        path: p,
        size: 0,
        state: "failed",
        telegramMessageIds: [],
        segmentCount: 0,
        uploadedBytes: 0,
        attempts: 0,
        error: "Selected file is not in the repository at the pinned commit.",
        updatedAt: now(),
      });
    }
    status.warnings.push(`Import limited to ${want.size} selected file(s) at commit ${repo.commitSha.slice(0, 12)}.`);
  }
  if (env.scope === "path" && ref.subPath) {
    const prefix = sanitizeRepoPath(ref.subPath);
    files = files.filter((f) => f.path === prefix || f.path.startsWith(prefix + "/"));
    status.warnings.push(`Only the selected path "${prefix}" is imported (${files.length} files).`);
  } else if (ref.subPath) {
    status.warnings.push("The URL points inside the repository; the whole repository was imported.");
  }
  status.emptyDirectories = emptyDirectories(entries);
  status.totalBytes = files.reduce((n, f) => n + (f.lfsSize ?? f.size), 0);
  status.totalFiles = files.length + (selection ? status.files.filter((f) => f.state === "failed").length : 0);
  const known = new Set(status.files.map((f) => f.path));
  for (const f of files) {
    if (known.has(f.path)) continue;
    status.files.push({
      path: f.path,
      size: f.lfsSize ?? f.size,
      state: "queued",
      telegramMessageIds: [],
      segmentCount: 0,
      uploadedBytes: 0,
      attempts: 0,
      expected: expectedChecksumFor(f),
      updatedAt: now(),
    });
  }
  if (files.some((f) => !expectedChecksumFor(f))) {
    status.warnings.push("Some files have no checksum from the Hub; those are verified by size only.");
  }
  if (files.some((f) => (f.lfsSize ?? f.size) === 0)) {
    status.warnings.push("Zero-byte files cannot be stored in Telegram and are listed as failed.");
  }

  if (env.mode === "detect-repo") {
    status.state = "detected";
    status.stage = "done";
    await persist(true);
    return status;
  }
  if (!deps.telegram) return await fail("uploading_to_telegram", new Error("Telegram is not configured for this job."));
  const tg = deps.telegram;
  const byPath = new Map(files.map((f) => [f.path, f]));
  const folderFor = (p: string) => {
    const dir = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
    const base = `${env.destinationFolder.replace(/\/+$/, "")}/${repo.id.replace("/", "--")}`;
    return dir ? `${base}/${dir}` : base;
  };

  const [owner, name] = repo.id.split("/");
  status.stage = "downloading_file";
  await persist(true);
  // Pool over not-yet-complete files. Pause/cancel are honoured between files and inside transfers.
  for (;;) {
    const queue = status.files.filter((r) => r.state !== "complete" && r.state !== "failed" && byPath.has(r.path));
    if (queue.length === 0) break;
    let stop: JobAbort | null = null;
    let fatal: unknown = null;
    const worker = async () => {
      while (!stop && !fatal) {
        const rec = queue.shift();
        if (!rec) return;
        try {
          await maybePoll();
          checkBoundary();
          const entry = byPath.get(rec.path)!;
          const size = entry.lfsSize ?? entry.size;
          if (size <= 0) {
            rec.state = "failed";
            rec.error = "Zero-byte file cannot be stored in Telegram (recorded in manifest only).";
            rec.updatedAt = now();
            await persist(true);
            continue;
          }
          const url = getDownloadUrl(repo.type, owner, name, repo.commitSha, rec.path);
          await transferWithRetries(ctx, {
            rec,
            source: hfResolveSource({ url, token, size, fetchImpl: deps.fetchImpl }),
            fileName: rec.path.split("/").pop() || rec.path,
            folderPath: folderFor(rec.path),
            expected: rec.expected,
            tg,
            concurrency: 2,
          });
        } catch (err) {
          if (err instanceof JobAbort) {
            stop = err;
            return;
          }
          fatal = err;
          return;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.max(1, env.concurrency) }, worker));
    if (fatal) return await fail("uploading_to_telegram", fatal);
    if (stop) throw stop;
    break;
  }

  return await finalize(ctx);
}

async function finalize(ctx: Ctx): Promise<JobStatus> {
  const { status, persist, env } = ctx;
  const complete = status.files.filter((f) => f.state === "complete").length;
  const failed = status.files.filter((f) => f.state === "failed").length;
  status.stage = "done";
  if (failed === 0 && complete === status.files.length && status.listingComplete) {
    status.state = "complete";
  } else if (complete > 0) {
    status.state = "partial";
    status.warnings.push(`${failed} file(s) failed; the import is partial. Each failed file lists its reason.`);
  } else {
    status.state = "failed";
    status.error = status.error ?? {
      stage: "uploading_to_telegram",
      code: "NO_FILES_IMPORTED",
      message: "No file could be imported.",
      retryable: true,
      diagnosticId: diagnosticId(env.jobId),
    };
  }
  await persist(true);
  return status;
}

async function runDirectJob(ctx: Ctx): Promise<JobStatus> {
  const { deps, env, status, persist, fail, now, log, checkBoundary, maybePoll } = ctx;
  const lookup = deps.lookup;
  await maybePoll();
  status.stage = "detecting_file";
  await persist(true);
  let probe;
  try {
    probe = await probeDirectUrl(env.sourceUrl, { fetchImpl: deps.fetchImpl, lookup });
  } catch (err) {
    return await fail("detecting_file", err);
  }
  status.file = { name: probe.fileName, contentType: probe.contentType, size: probe.size, sourceHost: probe.host, acceptRanges: probe.acceptRanges };
  status.sourceDisplay = redactUrl(probe.finalUrl);
  if (probe.size === null) status.warnings.push("The server did not report a file size; the file will be staged on the worker disk (bounded).");
  if (!probe.acceptRanges) status.warnings.push("The server does not advertise byte ranges; an interrupted transfer restarts from the beginning.");
  if (env.mode === "detect-direct") {
    status.state = "detected";
    status.stage = "done";
    await persist(true);
    return status;
  }
  if (!deps.telegram) return await fail("uploading_to_telegram", new Error("Telegram is not configured for this job."));

  let source: ByteStreamSource;
  let staged: string | null = null;
  if (probe.size !== null) {
    source = directUrlSource({ url: probe.finalUrl, size: probe.size, lookup, fetchImpl: deps.fetchImpl });
  } else {
    try {
      const st = await stageToDisk({ url: probe.finalUrl, dir: env.stageDir, maxBytes: env.stageMaxBytes, lookup, fetchImpl: deps.fetchImpl });
      staged = st.filePath;
      source = st.source;
    } catch (err) {
      return await fail("downloading_file", err);
    }
  }
  try {
    if (status.files.length === 0) {
      status.files.push({ path: probe.fileName, size: source.size, state: "queued", telegramMessageIds: [], segmentCount: 0, uploadedBytes: 0, attempts: 0, updatedAt: now() });
    }
    status.totalFiles = 1;
    status.totalBytes = source.size;
    const rec = status.files[0];
    status.stage = "uploading_to_telegram";
    await persist(true);
    try {
      checkBoundary();
      await transferWithRetries(ctx, {
        rec,
        source,
        fileName: probe.fileName,
        folderPath: `${env.destinationFolder.replace(/\/+$/, "")}/direct`,
        expected: undefined,
        tg: deps.telegram,
        concurrency: 2,
      });
    } catch (err) {
      if (err instanceof JobAbort) {
        status.state = err.kind === "cancel" ? "cancelled" : "paused";
        rec.state = err.kind === "cancel" ? "cancelled" : "paused";
        await persist(true);
        return status;
      }
      throw err;
    }
    log("direct import finished", { state: rec.state });
    if (rec.state === "complete") {
      status.stage = "done";
      status.state = "complete";
    } else {
      status.stage = "done";
      status.state = "failed";
      status.error = {
        stage: "uploading_to_telegram",
        code: "IMPORT_FAILED",
        message: rec.error ?? "The file could not be imported.",
        retryable: true,
        diagnosticId: diagnosticId(env.jobId + (rec.error ?? "")),
      };
    }
    await persist(true);
    return status;
  } finally {
    if (staged) {
      const fsMod = await import("node:fs");
      fsMod.rmSync(staged, { force: true });
    }
  }
}

/** Shared retry loop for one logical file. Checkpoints are kept between attempts. */
async function transferWithRetries(
  ctx: Ctx,
  args: {
    rec: JobFileRecord;
    source: ByteStreamSource;
    fileName: string;
    folderPath: string;
    expected?: { algorithm: "sha256" | "git-blob-sha1"; value: string };
    tg: TelegramTarget;
    concurrency: number;
  }
): Promise<void> {
  const { rec, tg } = args;
  const { ctl, now, sleep, log, persist, checkBoundary, maybePoll } = ctx;
  for (let attempt = 1; attempt <= MAX_FILE_ATTEMPTS; attempt++) {
    await maybePoll();
    checkBoundary();
    rec.attempts++;
    rec.state = "uploading";
    rec.error = undefined;
    rec.updatedAt = now();
    await persist(true);
    const controller = new AbortController();
    ctl.current = controller;
    try {
      const res = await transferFile({
        client: tg.client,
        requests: tg.requests,
        channelPeer: tg.channelPeer,
        fileName: args.fileName,
        folderPath: args.folderPath,
        source: args.source,
        expected: args.expected,
        resume: rec.resume,
        concurrency: args.concurrency,
        signal: controller.signal,
        sleep,
        onRetry: (info) => log("telegram retry", { file: rec.path, ...info, error: redactText(info.error).slice(0, 200) }),
        onCheckpoint: (resume, uploaded) => {
          rec.resume = resume;
          rec.uploadedBytes = uploaded;
          rec.updatedAt = now();
          void persist(false);
          void maybePoll().then(() => {
            if (ctl.current && (ctl.cancel || ctl.pause)) ctl.current.abort();
          });
        },
      });
      ctl.current = null;
      rec.state = "complete";
      rec.telegramMessageIds = res.segments.map((s) => s.messageId);
      rec.segmentCount = res.segments.length;
      rec.uploadedBytes = res.uploadedBytes;
      rec.sha256 = res.sha256;
      rec.size = res.bytes;
      rec.error = undefined;
      rec.updatedAt = now();
      await persist(true);
      return;
    } catch (err) {
      ctl.current = null;
      if (controller.signal.aborted) {
        // Aborted by the control branch: keep the checkpoint and report pause/cancel.
        rec.state = ctl.cancel ? "cancelled" : "paused";
        rec.updatedAt = now();
        await persist(true);
        throw new JobAbort(ctl.cancel ? "cancel" : "pause");
      }
      const message = ghSafeMessage(err);
      rec.error = message;
      rec.updatedAt = now();
      const restart =
        (err instanceof TransferError && (err.code === "CHECKSUM_MISMATCH" || err.code === "SOURCE_SHORT_READ")) ||
        (err instanceof SourceError && err.code === "RANGE_NOT_SUPPORTED");
      if (restart) {
        rec.resume = undefined;
        rec.uploadedBytes = 0;
      }
      const retryable = isTransientTransferError(err) || restart;
      if (!retryable || attempt === MAX_FILE_ATTEMPTS) {
        rec.state = "failed";
        rec.error = `${message}${attempt > 1 ? ` (after ${attempt} attempts)` : ""}`;
        rec.updatedAt = now();
        await persist(true);
        return;
      }
      rec.state = "retrying";
      await persist(true);
      await sleep(Math.min(120_000, 5_000 * attempt));
    }
  }
}

export type { FileState, JobState };
