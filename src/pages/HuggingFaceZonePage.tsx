import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  ArrowLeft,
  Layers,
  RefreshCw,
  Pause,
  Play,
  FileText,
  ChevronRight,
  ChevronDown,
  CloudUpload,
  AlertCircle,
  Link as LinkIcon,
  Settings as SettingsIcon,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { useHuggingFaceStore, type HfSource, type HfTreeNode } from "@/stores/huggingfaceStore";
import { useGitHubConnected } from "@/lib/github/useGitHubConnected";

function bytesToHuman(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "—";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let size = bytes;
  let i = 0;
  while (size >= 1024 && i < units.length - 1) {
    size /= 1024;
    i++;
  }
  return `${size.toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

type TreeNode = {
  path: string;
  name: string;
  type: "file" | "tree";
  size: number;
  children?: TreeNode[];
};

function nestTree(tree: HfTreeNode[]): TreeNode[] {
  const roots: TreeNode[] = [];
  const byPath = new Map<string, TreeNode>();
  for (const node of tree) {
    const parts = node.path.split("/");
    let parent: TreeNode | null = null;
    for (let i = 0; i < parts.length - 1; i++) {
      const prefix = parts.slice(0, i + 1).join("/");
      let folder = byPath.get(prefix);
      if (!folder) {
        folder = { path: prefix, name: parts[i], type: "tree", size: 0, children: [] };
        byPath.set(prefix, folder);
        if (i === 0) roots.push(folder);
        else parent?.children?.push(folder);
      }
      parent = folder;
    }
    const leaf: TreeNode = { path: node.path, name: parts[parts.length - 1], type: "file", size: node.size };
    if (parent) parent.children?.push(leaf);
    else roots.push(leaf);
  }
  return roots;
}

const CARD = "border border-slate-200/50 dark:border-white/[0.04]";
const MUTED = "text-[#666] dark:text-[#9ca3af]";
const STRONG = "text-[#1f1f1f] dark:text-[#e3e3e3] font-medium";
const ERROR_BOX = "p-3 rounded border border-[#f4edee]/50 bg-[#f4edee]/40 text-[#7a1f2d] text-sm break-words";

export default function HuggingFaceZonePage() {
  const { t } = useTranslation("huggingface");
  const navigate = useNavigate();
  const connected = useGitHubConnected();
  const {
    source,
    status,
    error,
    card,
    directCard,
    tree,
    selected,
    job,
    jobId,
    busy,
    setSource,
    setUrl,
    detect,
    startImport,
    pauseImport,
    resumeImport,
    cancelImport,
    refresh,
    reset,
    toggleFile,
    toggleFolder,
    selectAll,
    selectNone,
  } = useHuggingFaceStore();

  const [inputUrl, setInputUrl] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());

  const isRepo = source === "repo";
  const roots = useMemo(() => nestTree(tree), [tree]);
  const selectedSet = useMemo(() => new Set(selected), [selected]);

  const handleSource = (next: HfSource) => {
    setInputUrl("");
    setSource(next);
  };

  const handleDetect = async () => {
    setUrl(inputUrl.trim());
    await detect();
  };

  const labelForType = (type: string) => {
    if (type === "model") return t("model", "Model");
    if (type === "dataset") return t("dataset", "Dataset");
    if (type === "space") return t("space", "Space");
    return t("unknown", "Unknown");
  };

  const folderState = (node: TreeNode): "all" | "some" | "none" => {
    const files: string[] = [];
    const walk = (n: TreeNode) => {
      if (n.type === "file") files.push(n.path);
      n.children?.forEach(walk);
    };
    walk(node);
    const on = files.filter((p) => selectedSet.has(p)).length;
    if (files.length > 0 && on === files.length) return "all";
    return on > 0 ? "some" : "none";
  };

  const renderTree = (nodes: TreeNode[]) => (
    <ul className="py-1 space-y-0.5">
      {nodes.map((node) => {
        const isFolder = node.type === "tree";
        const isOpen = expanded.has(node.path);
        const state = isFolder ? folderState(node) : selectedSet.has(node.path) ? "all" : "none";
        return (
          <li key={node.path} className="flex items-center gap-1 min-w-0">
            {isFolder ? (
              <button
                type="button"
                aria-label={isOpen ? t("collapse", "Collapse") : t("expand", "Expand")}
                onClick={() => {
                  const next = new Set(expanded);
                  if (isOpen) next.delete(node.path);
                  else next.add(node.path);
                  setExpanded(next);
                }}
                className="p-1 hover:bg-[#e9eef6] dark:hover:bg-[#161719] rounded shrink-0"
              >
                {isOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
              </button>
            ) : (
              <div className="h-3 w-3 shrink-0" />
            )}
            <input
              type="checkbox"
              className="h-3.5 w-3.5 accent-[#0b57d0] shrink-0"
              checked={state === "all"}
              ref={(el) => {
                if (el) el.indeterminate = state === "some";
              }}
              onChange={() => (isFolder ? toggleFolder(node.path) : toggleFile(node.path))}
              aria-label={node.path}
            />
            {isFolder ? (
              <span className={`text-xs ${MUTED} truncate`}>{node.name}/</span>
            ) : (
              <div className="flex items-center gap-1 text-xs text-[#444746] dark:text-[#c4c7c5] w-full min-w-0">
                <FileText className="h-3 w-3 text-[#9ca3af] shrink-0" />
                <span className="truncate">{node.name}</span>
                <span className="ml-auto text-[#666] shrink-0">{bytesToHuman(node.size)}</span>
              </div>
            )}
            {isFolder && isOpen && node.children && (
              <div className="w-full">{renderTree(node.children)}</div>
            )}
          </li>
        );
      })}
    </ul>
  );

  const jobStateLabel = (state: string) => t(`jobState.${state}`, state);
  const showJob = Boolean(job && jobId);
  const progressPct =
    job && job.totalFiles > 0 ? Math.min(100, (job.completedFiles / job.totalFiles) * 100) : 0;

  return (
    <div className="flex flex-col h-full w-full bg-background">
      <div className="flex-shrink-0 px-6 py-4 border-b border-slate-200/50 dark:border-white/[0.04] bg-background/50">
        <Button
          variant="outline"
          size="sm"
          onClick={() => navigate("/drive/my-drive")}
          className="text-[#444746] dark:text-[#c4c7c5] hover:bg-[#e9eef6] dark:hover:bg-[#161719]"
        >
          <ArrowLeft className="h-4 w-4" /> {t("backToDrive", "Back to Drive")}
        </Button>
        <div className="mt-3 flex items-center gap-2">
          <Layers className="h-5 w-5 text-[#0b57d0] dark:text-[#a8c7fa]" />
          <h1 className="text-sm font-semibold text-[#1f1f1f] dark:text-[#e3e3e3]">
            {t("title", "Hugging Face Zone")}
          </h1>
        </div>
        <p className={`text-xs ${MUTED} mt-1`}>
          {t(
            "description",
            "Import Hugging Face repositories or direct download links into your Telegram-backed TeleDrive. Transfers run on a remote worker; no file data is stored on this device."
          )}
        </p>
      </div>

      <div className="flex-1 overflow-y-auto p-4 sm:p-6">
        <div className="max-w-3xl mx-auto space-y-6">
          {connected === false && (
            <Card className={`${CARD} border-amber-400/50`}>
              <CardContent className="pt-6 space-y-3">
                <div className="flex items-start gap-3">
                  <SettingsIcon className="h-5 w-5 text-[#b45309] shrink-0 mt-0.5" />
                  <div className="space-y-1 min-w-0">
                    <p className={`text-sm ${STRONG}`}>{t("notConnectedTitle", "GitHub worker is not connected")}</p>
                    <p className={`text-xs ${MUTED}`}>
                      {t(
                        "notConnectedDesc",
                        "Imports run on GitHub Actions. Add a GitHub token in Settings, then return here."
                      )}
                    </p>
                  </div>
                </div>
                <Button size="sm" variant="outline" onClick={() => navigate("/settings?section=github")}>
                  {t("openGitHubSettings", "Open GitHub Worker settings")}
                </Button>
              </CardContent>
            </Card>
          )}

          {/* Two separate options */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={isRepo}
              onClick={() => handleSource("repo")}
              className={`flex items-start gap-2 rounded-lg border p-3 text-left min-w-0 ${
                isRepo
                  ? "border-[#0b57d0] dark:border-[#a8c7fa] bg-[#e9eef6] dark:bg-[#161719]"
                  : "border-slate-200/50 dark:border-white/[0.04]"
              }`}
            >
              <Layers className="h-4 w-4 shrink-0 mt-0.5" />
              <span className="min-w-0">
                <span className="block text-sm font-medium text-[#1f1f1f] dark:text-[#e3e3e3]">
                  {t("sourceRepo", "Hugging Face Repository")}
                </span>
                <span className={`block text-xs ${MUTED} mt-0.5`}>
                  {t("sourceRepoDesc", "Model, dataset or Space. Choose the files to import.")}
                </span>
              </span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={!isRepo}
              onClick={() => handleSource("direct")}
              className={`flex items-start gap-2 rounded-lg border p-3 text-left min-w-0 ${
                !isRepo
                  ? "border-[#0b57d0] dark:border-[#a8c7fa] bg-[#e9eef6] dark:bg-[#161719]"
                  : "border-slate-200/50 dark:border-white/[0.04]"
              }`}
            >
              <LinkIcon className="h-4 w-4 shrink-0 mt-0.5" />
              <span className="min-w-0">
                <span className="block text-sm font-medium text-[#1f1f1f] dark:text-[#e3e3e3]">
                  {t("sourceDirect", "Direct Download URL")}
                </span>
                <span className={`block text-xs ${MUTED} mt-0.5`}>
                  {t("sourceDirectDesc", "Any HTTPS file link. Private or internal addresses are refused.")}
                </span>
              </span>
            </button>
          </div>

          {/* Input */}
          <Card className={CARD}>
            <CardHeader>
              <CardTitle className="text-sm font-semibold">
                {isRepo ? t("pasteUrl", "Repository URL or ID") : t("pasteDirectUrl", "Direct download URL")}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <Input
                value={inputUrl}
                onChange={(e) => setInputUrl(e.target.value)}
                placeholder={
                  isRepo
                    ? t("urlPlaceholder", "https://huggingface.co/owner/model-name or owner/model-name")
                    : t("directUrlPlaceholder", "https://example.com/file.bin")
                }
                aria-label={isRepo ? t("pasteUrl", "Repository URL or ID") : t("pasteDirectUrl", "Direct download URL")}
                className="text-sm font-mono"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
              />
              <p className={`text-xs ${MUTED}`}>
                {t(
                  "remoteStorageDesc",
                  "Transfers run on GitHub Actions. Hugging Face tokens are stored only as GitHub Secrets, never on this device."
                )}
              </p>
              <Button
                onClick={handleDetect}
                disabled={busy || !inputUrl.trim() || connected === false}
                className="w-full"
              >
                {status === "detecting" ? (
                  <>
                    <RefreshCw className="h-4 w-4 animate-spin" />
                    {t("detecting", "Detecting…")}
                  </>
                ) : (
                  <>
                    <CloudUpload className="h-4 w-4" />
                    {isRepo ? t("importButton", "Detect repository") : t("detectDirect", "Check link")}
                  </>
                )}
              </Button>
              {status === "detecting" && (
                <p className={`text-xs ${MUTED}`}>
                  {t("detectingHint", "The GitHub worker is reading the repository. This usually takes under a minute.")}
                </p>
              )}
              {error && <div className={ERROR_BOX}>{error}</div>}
            </CardContent>
          </Card>

          {/* Repository card */}
          {isRepo && card && status !== "detecting" && (
            <Card className={CARD}>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-semibold break-all">{card.name}</CardTitle>
                <CardDescription className={`text-xs ${MUTED} break-all`}>{card.fullName}</CardDescription>
              </CardHeader>
              <CardContent className="pt-0 space-y-3">
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
                  <div className="min-w-0">
                    <div className={MUTED}>{t("type", "Type")}</div>
                    <div className={STRONG}>{labelForType(card.type)}</div>
                  </div>
                  <div className="min-w-0">
                    <div className={MUTED}>{t("revision", "Revision")}</div>
                    <div className={`${STRONG} truncate`}>{card.revision}</div>
                  </div>
                  <div className="min-w-0">
                    <div className={MUTED}>{t("commitSha", "Commit")}</div>
                    <div className={`${STRONG} font-mono truncate`} title={card.sha ?? ""}>
                      {card.sha ? card.sha.slice(0, 12) : "—"}
                    </div>
                  </div>
                  <div className="min-w-0">
                    <div className={MUTED}>{t("accessState", "Access")}</div>
                    <div className={STRONG}>
                      {card.accessState === "public"
                        ? t("public", "Public")
                        : card.accessState === "gated"
                          ? t("gated", "Gated")
                          : card.accessState === "private"
                            ? t("private", "Private")
                            : t("unknown", "Unknown")}
                    </div>
                  </div>
                </div>
                <div className="grid grid-cols-2 gap-3 text-xs border-t border-slate-200/50 dark:border-white/[0.04] pt-2">
                  <div>
                    <div className={MUTED}>{t("files", "Files")}</div>
                    <div className={STRONG}>{card.fileCount}</div>
                  </div>
                  <div>
                    <div className={MUTED}>{t("totalBytes", "Total size")}</div>
                    <div className={STRONG}>{bytesToHuman(card.totalBytes)}</div>
                  </div>
                </div>
              </CardContent>
            </Card>
          )}

          {/* Direct URL card */}
          {!isRepo && directCard && status !== "detecting" && (
            <Card className={CARD}>
              <CardHeader className="pb-2">
                <CardTitle className="text-sm font-semibold break-all">{directCard.name}</CardTitle>
                <CardDescription className={`text-xs ${MUTED}`}>{directCard.sourceHost}</CardDescription>
              </CardHeader>
              <CardContent className="pt-0 grid grid-cols-2 md:grid-cols-3 gap-3 text-xs">
                <div>
                  <div className={MUTED}>{t("totalBytes", "Total size")}</div>
                  <div className={STRONG}>{bytesToHuman(directCard.size)}</div>
                </div>
                <div className="min-w-0">
                  <div className={MUTED}>{t("contentType", "Content type")}</div>
                  <div className={`${STRONG} truncate`}>{directCard.contentType ?? "—"}</div>
                </div>
                <div>
                  <div className={MUTED}>{t("resumable", "Resumable")}</div>
                  <div className={STRONG}>{directCard.acceptRanges ? t("yes", "Yes") : t("no", "No")}</div>
                </div>
              </CardContent>
            </Card>
          )}

          {/* File selection */}
          {isRepo && card && tree.length > 0 && status !== "detecting" && (
            <Card className={CARD}>
              <CardHeader className="pb-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <CardTitle className="text-sm font-semibold">{t("fileTree", "Files to import")}</CardTitle>
                  <div className="flex items-center gap-2">
                    <Button size="sm" variant="outline" onClick={selectAll}>
                      {t("selectAll", "Select all")}
                    </Button>
                    <Button size="sm" variant="outline" onClick={selectNone}>
                      {t("selectNone", "Clear")}
                    </Button>
                  </div>
                </div>
                <CardDescription className={`text-xs ${MUTED}`}>
                  {t("selectedCount", "{{count}} of {{total}} files selected", {
                    count: selected.length,
                    total: tree.length,
                  })}
                </CardDescription>
              </CardHeader>
              <CardContent className="pt-0">
                <div className="max-h-72 overflow-y-auto border border-slate-200/50 dark:border-white/[0.04] rounded-md">
                  {renderTree(roots)}
                </div>
              </CardContent>
            </Card>
          )}

          {/* Summary + start */}
          {((isRepo && card) || (!isRepo && directCard)) && status === "summary" && (
            <Card className={CARD}>
              <CardHeader>
                <CardTitle className="text-sm font-semibold">{t("preImportSummary", "Pre-import summary")}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <p className="text-sm text-[#444746] dark:text-[#c4c7c5]">
                  {isRepo
                    ? t("summaryNote", "The selected files will be imported into this Telegram folder:")
                    : t("summaryNoteDirect", "The file will be imported into this Telegram folder:")}
                </p>
                <div className="bg-background border rounded p-2 text-xs font-mono text-[#444746] dark:text-[#c4c7c5] break-all">
                  {isRepo && card ? `/Hugging Face/${card.owner}--${card.name}` : "/Hugging Face/direct"}
                </div>
                <Button
                  onClick={() => void startImport()}
                  disabled={busy || (isRepo && selected.length === 0)}
                  className="w-full"
                >
                  <CloudUpload className="h-4 w-4" />
                  {isRepo
                    ? t("startRemoteImport", "Import {{count}} selected file(s)", { count: selected.length })
                    : t("startDirectImport", "Import file")}
                </Button>
              </CardContent>
            </Card>
          )}

          {status === "importing" && !job && (
            <p className={`text-xs ${MUTED} text-center`}>
              {t("waitingWorker", "Waiting for the GitHub worker to start…")}
            </p>
          )}

          {/* Job status (worker JSON; the phone holds no file data) */}
          {showJob && job && (
            <Card className={CARD}>
              <CardHeader>
                <CardTitle className="text-sm font-semibold">{t("remoteJobStatus", "Import status")}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="flex items-center justify-between gap-3 text-sm">
                  <span className="text-[#444746] dark:text-[#c4c7c5]">{t("jobId", "Job ID")}</span>
                  <span className={`${STRONG} font-mono text-xs truncate`}>{job.jobId}</span>
                </div>
                <div className="flex items-center justify-between gap-3 text-sm">
                  <span className="text-[#444746] dark:text-[#c4c7c5]">{t("jobStatus", "Status")}</span>
                  <span
                    className={`font-medium ${
                      job.state === "complete"
                        ? "text-[#16a34a]"
                        : job.state === "failed" || job.state === "cancelled"
                          ? "text-[#dc2626]"
                          : job.state === "partial"
                            ? "text-[#b45309]"
                            : "text-[#2563eb]"
                    }`}
                  >
                    {job.state === "partial" ? t("partial", "Partial") : jobStateLabel(job.state)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-3 text-sm">
                  <span className="text-[#444746] dark:text-[#c4c7c5]">{t("stageLabel", "Stage")}</span>
                  <span className={STRONG}>{t(`stage.${job.stage}`, job.stage)}</span>
                </div>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-[#444746] dark:text-[#c4c7c5]">{t("completedFiles", "Completed")}</span>
                  <span className={STRONG}>
                    {job.completedFiles} / {job.totalFiles}
                  </span>
                </div>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-[#444746] dark:text-[#c4c7c5]">{t("failedFiles", "Failed")}</span>
                  <span className={STRONG}>{job.failedFiles}</span>
                </div>
                {job.totalFiles > 0 && (
                  <div
                    className="w-full bg-[#e0e2ec] dark:bg-[#161719] rounded-full h-2"
                    role="progressbar"
                    aria-valuenow={Math.round(progressPct)}
                    aria-valuemin={0}
                    aria-valuemax={100}
                  >
                    <div
                      className="h-full bg-[#0b57d0] dark:bg-[#a8c7fa] rounded-full transition-all"
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                )}
                {job.state === "partial" && (
                  <div className={ERROR_BOX}>
                    {t(
                      "partialNote",
                      "Partial: some files did not import. This job is not reported as successful. Retry to import the missing files; completed files are not uploaded twice."
                    )}
                  </div>
                )}
                {job.error && (
                  <div className={ERROR_BOX}>
                    {job.error.message}
                    <div className="text-[10px] mt-1 opacity-70">ID {job.error.diagnosticId}</div>
                  </div>
                )}
                {job.files.some((f) => f.state === "failed" && f.error) && (
                  <ul className="text-xs text-[#7a1f2d] list-disc pl-4 space-y-0.5">
                    {job.files
                      .filter((f) => f.state === "failed" && f.error)
                      .slice(0, 10)
                      .map((f) => (
                        <li key={f.path} className="break-all">
                          {f.path}: {f.error}
                        </li>
                      ))}
                  </ul>
                )}
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#666] dark:text-[#9ca3af]">
                  <span>
                    {t("updatedAt", "Last updated")} {new Date(job.updatedAt).toLocaleTimeString()}
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button size="sm" variant="outline" onClick={() => void refresh()} aria-label={t("refresh", "Refresh")}>
                      <RefreshCw className="h-3.5 w-3.5" />
                    </Button>
                    {(job.state === "running" || job.state === "queued") && (
                      <Button size="sm" onClick={() => void pauseImport()}>
                        <Pause className="h-3.5 w-3.5" />
                        {t("pause", "Pause")}
                      </Button>
                    )}
                    {job.state === "paused" && (
                      <Button size="sm" onClick={() => void resumeImport()}>
                        <Play className="h-3.5 w-3.5" />
                        {t("resume", "Resume")}
                      </Button>
                    )}
                    {(job.state === "failed" || job.state === "partial") && (
                      <Button size="sm" onClick={() => void resumeImport()}>
                        <RefreshCw className="h-3.5 w-3.5" />
                        {t("retry", "Retry")}
                      </Button>
                    )}
                    {(job.state === "running" || job.state === "queued" || job.state === "paused") && (
                      <Button size="sm" variant="destructive" onClick={() => void cancelImport()}>
                        <Trash2 className="h-3.5 w-3.5" />
                        {t("cancel", "Cancel")}
                      </Button>
                    )}
                    {(job.state === "complete" || job.state === "partial" || job.state === "failed" || job.state === "cancelled") && (
                      <Button size="sm" variant="outline" onClick={reset}>
                        <AlertCircle className="h-3.5 w-3.5" />
                        {t("newImport", "New import")}
                      </Button>
                    )}
                  </div>
                </div>
              </CardContent>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
