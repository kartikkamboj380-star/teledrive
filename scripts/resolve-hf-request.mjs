// Resolves one HF/direct-URL job request into GITHUB_ENV (Actions) or stdout (local).
// Inputs come from workflow_dispatch env vars or from .github/hf-requests/*.json on push.
// Values are written as KEY=VALUE lines so spaces (e.g. "/Hugging Face") are safe.
import fs from "node:fs";
import path from "node:path";

const MODES = ["detect-repo", "import-repo", "detect-direct", "import-direct"];
// Same rule as src/lib/hf/jobTypes.ts isValidJobId.
const JOB_ID = /^[a-z0-9][a-z0-9-]{7,63}$/;

function fromDispatch(env) {
  return {
    mode: env.IN_MODE,
    job_id: env.IN_JOB_ID,
    source_url: env.IN_URL,
    hf_token_index: env.IN_TOKEN_INDEX || "0",
    telegram_channel_id: env.IN_CHANNEL || "",
    destination_folder: env.IN_FOLDER || "/Hugging Face",
    import_scope: env.IN_SCOPE || "repo",
  };
}

function fromRequestFile(dir) {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".json")).sort() : [];
  if (files.length === 0) throw new Error("no request file in .github/hf-requests");
  return JSON.parse(fs.readFileSync(path.join(dir, files[0]), "utf8"));
}

export function resolveRequest(req) {
  const out = {
    mode: String(req.mode ?? ""),
    jobId: String(req.job_id ?? ""),
    sourceUrl: String(req.source_url ?? ""),
    tokenIndex: String(req.hf_token_index ?? "0"),
    channelId: String(req.telegram_channel_id ?? ""),
    folder: String(req.destination_folder || "/Hugging Face"),
    scope: String(req.import_scope || "repo"),
  };
  if (!MODES.includes(out.mode)) throw new Error(`invalid mode "${out.mode}"`);
  if (!JOB_ID.test(out.jobId)) throw new Error("invalid job_id (lowercase letters, digits, dashes; 8-64 chars)");
  if (!/^https:\/\//.test(out.sourceUrl)) throw new Error("source_url must be https");
  if (!/^\d{1,2}$/.test(out.tokenIndex)) throw new Error("hf_token_index must be a small integer");
  if (out.scope !== "repo" && out.scope !== "path") throw new Error("import_scope must be repo or path");
  return out;
}

function main() {
  const source = process.env.EVENT === "workflow_dispatch" ? fromDispatch({
    IN_MODE: process.env.IN_MODE, IN_JOB_ID: process.env.IN_JOB_ID, IN_URL: process.env.IN_URL,
    IN_TOKEN_INDEX: process.env.IN_TOKEN_INDEX, IN_CHANNEL: process.env.IN_CHANNEL,
    IN_FOLDER: process.env.IN_FOLDER, IN_SCOPE: process.env.IN_SCOPE,
  }) : fromRequestFile(process.env.REQUEST_DIR || ".github/hf-requests");
  const r = resolveRequest(source);
  const lines = [
    `JOB_MODE=${r.mode}`,
    `JOB_ID=${r.jobId}`,
    `SOURCE_URL=${r.sourceUrl}`,
    `HF_TOKEN_INDEX=${r.tokenIndex}`,
    `TELEGRAM_CHANNEL_ID=${r.channelId}`,
    `DESTINATION_FOLDER=${r.folder}`,
    `IMPORT_SCOPE=${r.scope}`,
    `RUN_URL=${process.env.RUN_URL || ""}`,
  ].join("\n") + "\n";
  if (process.env.GITHUB_ENV) fs.appendFileSync(process.env.GITHUB_ENV, lines);
  else process.stdout.write(lines);
  console.log(`request: mode=${r.mode} job=${r.jobId} scope=${r.scope}`);
}

if (import.meta.url === `file://${process.argv[1]}`) main();
