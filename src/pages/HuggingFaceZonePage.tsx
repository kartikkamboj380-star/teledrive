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
  Monitor,
  Link as LinkIcon,
  Trash2,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { useHuggingFaceStore, type HfSource, type HfTreeNode } from "@/stores/huggingfaceStore";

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

export default function HuggingFaceZonePage() {
  const { t } = useTranslation("settings");
  const navigate = useNavigate();
  const {
    source,
    status,
    error,
    card,
    directCard,
    tree,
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
  } = useHuggingFaceStore();

  const [inputUrl, setInputUrl] = useState("");
  const [expanded, setExpanded] = useState<Set<string>>(new Set([""]));

  const cT = (key: string, fallback: string) =>
    (t(`huggingFace.${key}` as any) as string) || fallback;

  const handleSource = (next: HfSource) => {
    setInputUrl("");
    setSource(next);
  };

  const handleDetect = async () => {
    setUrl(inputUrl.trim());
    await detect();
  };

  const roots = useMemo(() => nestTree(tree), [tree]);

  const labelForType = (type: string) => {
    if (type === "model") return cT("model", "Model");
    if (type === "dataset") return cT("dataset", "Dataset");
    if (type === "space") return cT("space", "Space");
    return cT("unknown", "Unknown");
  };

  const jobStateLabel = (state: string) => cT(`jobState.${state}`, state);

  const renderTree = (nodes: TreeNode[]) => (
    <ul className="py-1 space-y-0.5">
      {nodes.map((node) => {
        const isFolder = node.type === "tree";
        const isOpen = expanded.has(node.path);
        return (
          <li key={node.path} className="flex items-center gap-1">
            {isFolder ? (
              <button
                onClick={() => {
                  const next = new Set(expanded);
                  if (isOpen) next.delete(node.path);
                  else next.add(node.path);
                  setExpanded(next);
                }}
                className="p-1 hover:bg-[#e9eef6] dark:hover:bg-[#161719] rounded"
              >
                {isOpen ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
              </button>
            ) : (
              <div className="h-3 w-3" />
            )}
            {isFolder ? (
              <span className={`text-xs ${MUTED}`}>{node.name}/</span>
            ) : (
              <div className="flex items-center gap-1 text-xs text-[#444746] dark:text-[#c4c7c5] w-full">
                <FileText className="h-3 w-3 text-[#9ca3af]" />
                <span>{node.name}</span>
                <span className="ml-auto text-[#666]">{bytesToHuman(node.size)}</span>
              </div>
            )}
            {isFolder && isOpen && node.children && renderTree(node.children)}
          </li>
        );
      })}
    </ul>
  );

  const isRepo = source === "repo";
  const progressPct =
    job && job.totalFiles > 0 ? Math.min(100, (job.completedFiles / job.totalFiles) * 100) : 0;
  const showJob = Boolean(job && jobId && (status === "importing" || status === "done" || status === "partial" || status === "error" || job.state === "paused"));

  return (
    <div className="flex flex-col h-full w-full bg-background">
      <div className="flex-shrink-0 px-6 py-4 border-b border-slate-200/50 dark:border-white/[0.04] bg-background/50">
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => navigate("/drive/my-drive")}
            className="text-[#444746] dark:text-[#c4c7c5] hover:bg-[#e9eef6] dark:hover:bg-[#161719]"
          >
            <ArrowLeft className="h-4 w-4" /> {t("settings.page.backToDrive", "Back to Drive")}
          </Button>
        </div>
        <div className="mt-3 flex items-center gap-2">
          <Layers className="h-5 w-5 text-[#0b57d0] dark:text-[#a8c7fa]" />
          <h1 className="text-sm font-semibold text-[#1f1f1f] dark:text-[#e3e3e3]">
            {cT("title", "Hugging Face Zone")}
          </h1>
        </div>
        <p className={`text-xs ${MUTED} mt-1`}>
          {cT(
            "description",
            "Import Hugging Face repositories or direct download links into your Telegram-backed TeleDrive. Transfers run on a remote worker; no file data is stored on this device."
          )}
        </p>
      </div>

      <div className="flex-1 overflow-y-auto p-6">
        <div className="max-w-3xl mx-auto space-y-6">
          {/* Source selector: two separate options */}
          <div className="grid grid-cols-2 gap-3" role="tablist">
            <button
              role="tab"
              aria-selected={isRepo}
              onClick={() => handleSource("repo")}
              className={`flex items-center gap-2 rounded-lg border p-3 text-left text-sm ${
                isRepo
                  ? "border-[#0b57d0] dark:border-[#a8c7fa] bg-[#e9eef6] dark:bg-[#161719]"
                  : "border-slate-200/50 dark:border-white/[0.04]"
              }`}
            >
              <Layers className="h-4 w-4 shrink-0" />
              <span className="font-medium text-[#1f1f1f] dark:text-[#e3e3e3]">
                {cT("sourceRepo", "Hugging Face Repository")}
              </span>
            </button>
            <button
              role="tab"
              aria-selected={!isRepo}
              onClick={() => handleSource("direct")}
              className={`flex items-center gap-2 rounded-lg border p-3 text-left text-sm ${
                !isRepo
                  ? "border-[#0b57d0] dark:border-[#a8c7fa] bg-[#e9eef6] dark:bg-[#161719]"
                  : "border-slate-200/50 dark:border-white/[0.04]"
              }`}
            >
              <LinkIcon className="h-4 w-4 shrink-0" />
              <span className="font-medium text-[#1f1f1f] dark:text-[#e3e3e3]">
                {cT("sourceDirect", "Direct Download URL")}
              </span>
            </button>
          </div>
          <p className={`text-xs ${MUTED}`}>
            {isRepo
              ? cT("sourceRepoDesc", "Model, Dataset or Space. Every file and folder, including LFS/Xet files, is imported.")
              : cT("sourceDirectDesc", "Any direct file link (HTTPS). Private or internal addresses are refused.")}
          </p>

          {/* Input */}
          <Card className={CARD}>
            <CardHeader>
              <CardTitle className="text-sm font-semibold">
                {isRepo ? cT("pasteUrl", "Repository URL") : cT("pasteDirectUrl", "Direct download URL")}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <Input
                value={inputUrl}
                onChange={(e) => setInputUrl(e.target.value)}
                placeholder={
                  isRepo
                    ? cT("urlPlaceholder", "https://huggingface.co/owner/model-name")
                    : cT("directUrlPlaceholder", "https://example.com/file.bin")
                }
                className="text-sm"
              />
              <div className="space-y-2">
                <Label className="text-sm font-medium text-[#444746] dark:text-[#c4c7c5] flex items-center gap-2">
                  <Monitor className="h-4 w-4" />
                  {cT("remoteStorage", "Remote worker")}
                </Label>
                <p className={`text-xs ${MUTED}`}>
                  {cT(
                    "remoteStorageDesc",
                    "Transfers run on GitHub Actions. Hugging Face tokens are stored only as GitHub Secrets, never on this device."
                  )}
                </p>
              </div>
              <Button onClick={handleDetect} disabled={busy || !inputUrl.trim()} className="w-full">
                {status === "detecting" ? (
                  <>
                    <RefreshCw className="h-4 w-4 animate-spin" />
                    {cT("detecting", "Detecting…")}
                  </>
                ) : (
                  <>
                    <CloudUpload className="h-4 w-4" />
                    {isRepo ? cT("importButton", "Detect repository") : cT("detectDirect", "Check link")}
                  </>
                )}
              </Button>
              {error && (
                <div className="p-3 rounded border border-[#f4edee]/50 bg-[#f4edee]/40 text-[#7a1f2d] text-sm">
                  {error}
                </div>
              )}
            </CardContent>
          </Card>

          {/* Repository card */}
          {isRepo && card && status !== "detecting" && (
            <Card className={CARD}>
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardTitle className="text-sm font-semibold">{card.name}</CardTitle>
                <CardDescription className={`text-xs ${MUTED}`}>{card.fullName}</CardDescription>
              </CardHeader>
              <CardContent className="pt-0 space-y-3">
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
                  <div>
                    <div className={MUTED}>{cT("type", "Type")}</div>
                    <div className={STRONG}>{labelForType(card.type)}</div>
                  </div>
                  <div>
                    <div className={MUTED}>{cT("revision", "Revision")}</div>
                    <div className={STRONG}>{card.revision}</div>
                  </div>
                  <div>
                    <div className={MUTED}>{cT("commitSha", "Commit SHA")}</div>
                    <div className={`${STRONG} truncate`} title={card.sha ?? ""}>
                      {card.sha ? card.sha.slice(0, 12) : "—"}
                    </div>
                  </div>
                  <div>
                    <div className={MUTED}>{cT("accessState", "Access")}</div>
                    <div className={STRONG}>
                      {card.accessState === "public"
                        ? cT("public", "Public")
                        : card.accessState === "gated"
                        ? cT("gated", "Gated")
                        : card.accessState === "private"
                        ? cT("private", "Private")
                        : cT("unknown", "Unknown")}
                    </div>
                  </div>
                </div>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs mt-2 border-t border-slate-200/50 dark:border-white/[0.04] pt-2">
                  <div>
                    <div className={MUTED}>{cT("files", "Files")}</div>
                    <div className={STRONG}>{card.fileCount}</div>
                  </div>
                  <div>
                    <div className={MUTED}>{cT("totalBytes", "Total size")}</div>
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
                <CardTitle className="text-sm font-semibold">{directCard.name}</CardTitle>
                <CardDescription className={`text-xs ${MUTED}`}>{directCard.sourceHost}</CardDescription>
              </CardHeader>
              <CardContent className="pt-0 grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
                <div>
                  <div className={MUTED}>{cT("totalBytes", "Total size")}</div>
                  <div className={STRONG}>{bytesToHuman(directCard.size)}</div>
                </div>
                <div>
                  <div className={MUTED}>{cT("contentType", "Content type")}</div>
                  <div className={STRONG}>{directCard.contentType ?? "—"}</div>
                </div>
                <div>
                  <div className={MUTED}>{cT("resumable", "Resumable")}</div>
                  <div className={STRONG}>{directCard.acceptRanges ? cT("yes", "Yes") : cT("no", "No")}</div>
                </div>
              </CardContent>
            </Card>
          )}

          {/* File tree */}
          {isRepo && card && tree.length > 0 && (
            <Card className={CARD}>
              <CardHeader className="flex items-center justify-between space-y-0 pb-2">
                <CardTitle className="text-sm font-semibold">{cT("fileTree", "File tree")}</CardTitle>
                <CardDescription className={`text-xs ${MUTED}`}>
                  {tree.length} {cT("entries", "files")}
                </CardDescription>
              </CardHeader>
              <CardContent className="pt-0">
                <div className="max-h-64 overflow-y-auto border border-slate-200/50 dark:border-white/[0.04] rounded-md">
                  {renderTree(roots)}
                </div>
              </CardContent>
            </Card>
          )}

          {/* Pre-import summary + actions */}
          {((isRepo && card) || (!isRepo && directCard)) && status === "summary" && (
            <Card className={CARD}>
              <CardHeader>
                <CardTitle className="text-sm font-semibold">{cT("preImportSummary", "Pre-import summary")}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <p className="text-sm text-[#444746] dark:text-[#c4c7c5]">
                  {isRepo
                    ? cT("summaryNote", "All repository files will be imported into:")
                    : cT("summaryNoteDirect", "The file will be imported into:")}
                </p>
                <div className="bg-background border rounded p-2 text-xs font-mono text-[#444746] dark:text-[#c4c7c5]">
                  {isRepo && card
                    ? `/Hugging Face/${card.owner}--${card.name}`
                    : "/Hugging Face/direct"}
                </div>
                <Button onClick={() => void startImport()} className="w-full">
                  <Monitor className="h-4 w-4" />
                  {cT("startRemoteImport", "Start remote import")}
                </Button>
              </CardContent>
            </Card>
          )}

          {status === "importing" && !job && (
            <p className={`text-xs ${MUTED} text-center`}>
              {cT("waitingWorker", "Waiting for the GitHub worker to start…")}
            </p>
          )}

          {/* Job status (worker JSON; the phone holds no file data) */}
          {showJob && job && (
            <Card className={CARD}>
              <CardHeader>
                <CardTitle className="text-sm font-semibold">{cT("remoteJobStatus", "Remote job status")}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="flex items-center justify-between text-sm">
                  <span className="text-[#444746] dark:text-[#c4c7c5]">{cT("jobId", "Job ID")}</span>
                  <span className={`${STRONG} truncate max-w-xs`}>{job.jobId}</span>
                </div>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-[#444746] dark:text-[#c4c7c5]">{cT("jobStatus", "Status")}</span>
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
                    {job.state === "partial" ? cT("partial", "Partial") : jobStateLabel(job.state)}
                  </span>
                </div>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-[#444746] dark:text-[#c4c7c5]">{cT("stage", "Stage")}</span>
                  <span className={STRONG}>{cT(`stage.${job.stage}`, job.stage)}</span>
                </div>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-[#444746] dark:text-[#c4c7c5]">{cT("completedFiles", "Completed")}</span>
                  <span className={STRONG}>
                    {job.completedFiles} / {job.totalFiles}
                  </span>
                </div>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-[#444746] dark:text-[#c4c7c5]">{cT("failedFiles", "Failed")}</span>
                  <span className={STRONG}>{job.failedFiles}</span>
                </div>
                {job.totalFiles > 0 && (
                  <div className="w-full bg-[#e0e2ec] dark:bg-[#161719] rounded-full h-2">
                    <div
                      className="h-full bg-[#0b57d0] dark:bg-[#a8c7fa] rounded-full transition-all"
                      style={{ width: `${progressPct}%` }}
                    />
                  </div>
                )}
                {job.state === "partial" && (
                  <div className="p-3 rounded border border-[#f4edee]/50 bg-[#f4edee]/40 text-[#7a1f2d] text-sm">
                    {cT(
                      "partialNote",
                      "Partial: some files did not import. This job is not reported as successful. Check the failed files and run the job again; completed files are not uploaded twice."
                    )}
                  </div>
                )}
                {job.error && (
                  <div className="p-3 rounded border border-[#f4edee]/50 bg-[#f4edee]/40 text-[#7a1f2d] text-sm">
                    {job.error.message}
                    <div className="text-[10px] mt-1 opacity-70">ID {job.error.diagnosticId}</div>
                  </div>
                )}
                {job.warnings.length > 0 && (
                  <ul className={`text-xs ${MUTED} list-disc pl-4`}>
                    {job.warnings.slice(0, 5).map((w, i) => (
                      <li key={i}>{w}</li>
                    ))}
                  </ul>
                )}
                <div className="flex items-center justify-between gap-2 text-xs text-[#666] dark:text-[#9ca3af]">
                  <span>
                    {cT("updatedAt", "Last updated")} {new Date(job.updatedAt).toLocaleTimeString()}
                  </span>
                  <div className="flex items-center gap-2">
                    <Button size="sm" variant="outline" onClick={() => void refresh()}>
                      <RefreshCw className="h-3.5 w-3.5" />
                    </Button>
                    {(job.state === "running" || job.state === "queued") && (
                      <Button size="sm" onClick={() => void pauseImport()}>
                        <Pause className="h-3.5 w-3.5" />
                        {cT("pause", "Pause")}
                      </Button>
                    )}
                    {job.state === "paused" && (
                      <Button size="sm" onClick={() => void resumeImport()}>
                        <Play className="h-3.5 w-3.5" />
                        {cT("resume", "Resume")}
                      </Button>
                    )}
                    {(job.state === "failed" || job.state === "partial") && (
                      <Button size="sm" onClick={() => void resumeImport()}>
                        <RefreshCw className="h-3.5 w-3.5" />
                        {cT("retry", "Retry")}
                      </Button>
                    )}
                    {(job.state === "running" || job.state === "queued" || job.state === "paused") && (
                      <Button size="sm" variant="destructive" onClick={() => void cancelImport()}>
                        <Trash2 className="h-3.5 w-3.5" />
                        {cT("cancel", "Cancel")}
                      </Button>
                    )}
                    {(status === "done" || status === "error" || status === "partial" || status === "idle") && (
                      <Button size="sm" variant="outline" onClick={reset}>
                        <AlertCircle className="h-3.5 w-3.5" />
                        {cT("newImport", "New import")}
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
