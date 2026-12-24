/**
 * Worker entry point (GitHub Actions only). Reads configuration from the
 * environment, builds the real dependencies and runs one job.
 *
 * Secrets come ONLY from the Actions environment: HF_TOKENS (newline-separated,
 * index selected), TELEGRAM_SESSION_STRING, TELEGRAM_API_ID, TELEGRAM_API_HASH.
 * Nothing secret is printed; errors are redacted before logging.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runJob, initialStatus, toJobError, type JobEnv } from "./job";
import { GitStatusStore } from "./statusStore";
import { connectTelegram, resolveChannelPeer, telegramRequests, asTransferClient } from "./telegram";
import { isValidJobId, type JobMode } from "../lib/hf/jobTypes";
import { redactText } from "../lib/hf/netSafety";

const MODES: JobMode[] = ["detect-repo", "import-repo", "detect-direct", "import-direct"];

function need(name: string): string {
  const v = process.env[name];
  if (!v || !v.trim()) throw new Error(`${name} is required`);
  return v.trim();
}

function log(msg: string, data?: Record<string, unknown>) {
  const line = data ? `${msg} ${JSON.stringify(data)}` : msg;
  console.log(`[${new Date().toISOString()}] ${redactText(line)}`);
}

async function main(): Promise<number> {
  const mode = need("JOB_MODE") as JobMode;
  if (!MODES.includes(mode)) throw new Error(`JOB_MODE must be one of ${MODES.join(", ")}`);
  const jobId = need("JOB_ID");
  if (!isValidJobId(jobId)) throw new Error("JOB_ID has an invalid format");
  const hfTokens = (process.env.HF_TOKENS ?? "")
    .split(/\r?\n/)
    .map((t) => t.trim())
    .filter(Boolean);
  const tokenIndex = Number(process.env.HF_TOKEN_INDEX ?? "0");
  const jobsDir = process.env.JOBS_DIR ?? path.join(os.tmpdir(), "teledrive-jobs");
  const stageDir = process.env.STAGE_DIR ?? path.join(os.tmpdir(), "teledrive-stage");
  const env: JobEnv = {
    mode,
    jobId,
    sourceUrl: need("SOURCE_URL"),
    destinationFolder: (process.env.DESTINATION_FOLDER ?? "/Hugging Face").trim() || "/Hugging Face",
    hfTokens,
    hfTokenIndex: Number.isFinite(tokenIndex) ? tokenIndex : 0,
    scope: process.env.IMPORT_SCOPE === "path" ? "path" : "repo",
    concurrency: Math.min(4, Math.max(1, Number(process.env.CONCURRENCY ?? "2") || 2)),
    runUrl: process.env.RUN_URL,
    stageDir,
    stageMaxBytes: Math.min(Number(process.env.DIRECT_STAGE_MAX_BYTES ?? 20 * 1024 ** 3), 40 * 1024 ** 3),
  };

  const store = new GitStatusStore(jobsDir, log);
  let telegram: { client: ReturnType<typeof asTransferClient>; requests: typeof telegramRequests; channelPeer: string } | null = null;
  const needsTelegram = mode === "import-repo" || mode === "import-direct";
  if (needsTelegram) {
    const apiId = Number(need("TELEGRAM_API_ID"));
    const apiHash = need("TELEGRAM_API_HASH");
    const sessionString = need("TELEGRAM_SESSION_STRING");
    const channelId = need("TELEGRAM_CHANNEL_ID");
    try {
      const client = await connectTelegram({ apiId, apiHash, sessionString });
      const peer = await resolveChannelPeer(client, channelId);
      telegram = { client: asTransferClient(client), requests: telegramRequests, channelPeer: peer };
      log("telegram connected", { channel: peer });
    } catch (err) {
      // Record the failure in the job status so the app shows it (never leave the job "queued").
      const status = initialStatus(env, Date.now());
      status.state = "failed";
      status.stage = "starting";
      status.error = toJobError(err, "starting");
      await store.write(status);
      log("job failed", { stage: "starting", code: status.error.code, diagnosticId: status.error.diagnosticId });
      return 1;
    }
  }

  const status = await runJob({
    env,
    store,
    fetchImpl: fetch,
    telegram,
    log,
    controlPollMs: 20_000,
    statusIntervalMs: 15_000,
  });
  log("job finished", { state: status.state, completed: status.completedFiles, failed: status.failedFiles, total: status.totalFiles });
  if (status.state === "complete" || status.state === "detected") return 0;
  if (status.state === "paused") return 0;
  if (status.state === "cancelled") return 0;
  return 1;
}

main()
  .then((code) => {
    fs.writeFileSync(path.join(os.tmpdir(), "teledrive-worker-exit"), String(code));
    process.exit(code);
  })
  .catch((err) => {
    console.error(`[${new Date().toISOString()}] worker fatal: ${redactText(String(err?.message ?? err)).slice(0, 800)}`);
    process.exit(1);
  });
