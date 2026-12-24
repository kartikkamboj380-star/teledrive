import { useState, useMemo } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  ArrowLeft,
  Layers,
  RefreshCw,
  Play,
  Pause,
  FileText,
  ChevronRight,
  ChevronDown,
  CloudUpload,
  AlertCircle,
  Key,
  Eye,
  EyeOff,
  Monitor,
  Clock,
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
import { Switch } from "@/components/ui/switch";
import { useHuggingFaceStore } from "@/stores/huggingfaceStore";

function bytesToHuman(bytes: number): string {
  if (!bytes && bytes !== 0) return "—";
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

function nestTree(
  tree: { path: string; name: string; type: "file" | "tree"; size: number }[]
): TreeNode[] {
  const roots: TreeNode[] = [];
  const byPath = new Map<string, TreeNode>();
  for (const node of tree) {
    const parts = node.path.split("/");
    let parent: TreeNode | null = null;
    for (let i = 0; i < parts.length - 1; i++) {
      const prefix = parts.slice(0, i + 1).join("/");
      if (!byPath.has(prefix)) {
        const folder: TreeNode = {
          path: prefix,
          name: parts[i],
          type: "tree",
          size: 0,
          children: [],
        };
        byPath.set(prefix, folder);
        if (i === 0) roots.push(folder);
        else parent!.children!.push(folder);
      }
      parent = byPath.get(prefix)!;
    }
    const leaf: TreeNode = { ...node, children: undefined };
    if (parent) parent.children!.push(leaf);
    else roots.push(leaf);
  }
  return roots;
}

export default function HuggingFaceZonePage() {
  const { t } = useTranslation("settings");
  const navigate = useNavigate();
  const {
    status,
    error,
    ref,
    card,
    tree,
    token,
    hasToken,
    setUrl,
    setToken,
    clearToken,
    detectRepository,
    startImport,
    pauseImport,
    cancelImport,
    reset,
    manifest,
    importJob,
    tick,
    remoteJob,
    remoteImportMode,
    setRemoteImportMode,
    startRemoteImport,
    stopRemotePolling,
    cancelRemoteImport: cancelRemoteImportAction,
  } = useHuggingFaceStore();

  const [inputUrl, setInputUrl] = useState("");
  const [inputToken, setInputToken] = useState(token ?? "");
  const [showToken, setShowToken] = useState(false);
  const [expanded, setExpanded] = useState<Set<string>>(new Set([""]));
  const [hfTokenIndex, setHfTokenIndex] = useState(0);

  const cT = (key: string, fallback: string) =>
    (t(`huggingFace.${key}` as any) as string) || fallback;

  const handleDetect = async () => {
    setUrl(inputUrl.trim());
    setToken(inputToken.trim() || null);
    await detectRepository();
  };

  const handleStartImport = async () => {
    if (remoteImportMode) {
      await startRemoteImport(hfTokenIndex);
    } else {
      await startImport();
    }
  };

  const typedTree = tree as { path: string; name: string; type: "file" | "tree"; size: number }[];
  const roots = useMemo(() => nestTree(typedTree), [typedTree]);

  const labelForType = (type: string) => {
    if (type === "model") return cT("model", "Model");
    if (type === "dataset") return cT("dataset", "Dataset");
    if (type === "space") return cT("space", "Space");
    return cT("unknown", "Unknown");
  };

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
              <span className="text-xs text-[#666] dark:text-[#9ca3af]">{node.name}/</span>
            ) : (
              <div className="flex items-center gap-1 text-xs text-[#444746] dark:text-[#c4c7c5]">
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
        <p className="text-xs text-[#666] dark:text-[#9ca3af] mt-1">
          {cT(
            "description",
            "Browse Hugging Face repositories and import them into your Telegram-backed TeleDrive."
          )}
        </p>
      </div>

      <div className="flex-1 overflow-y-auto p-6">
        <div className="max-w-3xl mx-auto space-y-6">
          {/* Import mode toggle */}
          <Card className="border border-slate-200/50 dark:border-white/[0.04]">
            <CardHeader>
              <CardTitle className="text-sm font-semibold">
                {cT("importMode.title", "Import mode")}
              </CardTitle>
              <CardDescription className="text-xs text-[#666] dark:text-[#9ca3af]">
                {cT(
                  "importMode.description",
                  "Local: downloads via your phone. Remote: GitHub Actions worker, no model bytes on device."
                )}
              </CardDescription>
            </CardHeader>
            <CardContent className="pt-0">
              <div className="flex items-center gap-3 px-4 py-3">
                <Switch
                  checked={remoteImportMode}
                  onCheckedChange={setRemoteImportMode}
                  className="peer"
                />
                <div className="flex-1">
                  <div className="text-sm font-medium text-[#1f1f1f] dark:text-[#e3e3e3]">
                    {cT(
                      "importMode.remote",
                      "Remote (GitHub Actions worker)"
                    )}
                  </div>
                  <div className="text-xs text-[#666] dark:text-[#9ca3af]">
                    {cT(
                      "importMode.remoteDesc",
                      "HF → GitHub Actions → Telegram. Zero model payload on your phone."
                    )}
                  </div>
                </div>
                <div className="text-xs text-[#666] dark:text-[#9ca3af]">
                  {remoteImportMode ? cT("importMode.remoteActive", "Remote active") : cT("importMode.localActive", "Local")}
                </div>
              </div>
            </CardContent>
          </Card>

          {/* Import form */}
          <Card className="border border-slate-200/50 dark:border-white/[0.04]">
            <CardHeader>
              <CardTitle className="text-sm font-semibold">
                {cT("pasteUrl", "Import a repository")}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <div className="space-y-2">
                <Label className="text-sm font-medium text-[#444746] dark:text-[#c4c7c5]">
                  {cT("pasteUrl", "Repository URL")}
                </Label>
                <Input
                  value={inputUrl}
                  onChange={(e) => setInputUrl(e.target.value)}
                  placeholder={cT("urlPlaceholder", "https://huggingface.co/owner/model-name")}
                  className="text-sm"
                />
              </div>

              {remoteImportMode ? (
                <>
                  <div className="space-y-2">
                    <Label className="text-sm font-medium text-[#444746] dark:text-[#c4c7c5]">
                      {cT("tokenIndex.title", "HF token index")}
                    </Label>
                    <Input
                      type="number"
                      value={hfTokenIndex}
                      onChange={(e) => setHfTokenIndex(parseInt(e.target.value) || 0)}
                      placeholder="0"
                      className="w-20 text-sm"
                    />
                    <p className="text-xs text-[#666] dark:text-[#9ca3af]">
                      {cT(
                        "tokenIndex.desc",
                        "0-based index into the HF_TOKENS secret on GitHub Actions."
                      )}
                    </p>
                  </div>
                  <div className="space-y-2">
                    <Label className="text-sm font-medium text-[#444746] dark:text-[#c4c7c5] flex items-center gap-2">
                      <Monitor className="h-4 w-4" />
                      {cT("tokenIndex.storageNote", "Remote storage")}
                    </Label>
                    <p className="text-xs text-[#666] dark:text-[#9ca3af]">
                      {cT(
                        "tokenIndex.storageDesc",
                        "HF_TOKENS secret lives only in GitHub Actions. Never in the APK, frontend bundle, or logs."
                      )}
                    </p>
                  </div>
                </>
              ) : (
                <div className="space-y-2">
                  <Label className="text-sm font-medium text-[#444746] dark:text-[#c4c7c5] flex items-center gap-2">
                    <Key className="h-4 w-4" />
                    {cT("token.title", "Hugging Face access token")}
                  </Label>
                  <div className="flex items-center gap-2">
                    <Input
                      type={showToken ? "text" : "password"}
                      value={inputToken}
                      onChange={(e) => setInputToken(e.target.value)}
                      placeholder="hf_..."
                      className="flex-1 text-sm"
                    />
                    <Button
                      size="sm"
                      variant="outline"
                      onClick={() => setShowToken(!showToken)}
                    >
                      {showToken ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                    </Button>
                    {hasToken && (
                      <Button size="sm" variant="outline" onClick={clearToken}>
                        {cT("token.clear", "Clear")}
                      </Button>
                    )}
                  </div>
                  <p className="text-xs text-[#666] dark:text-[#9ca3af]">
                    {cT(
                      "token.neverLog",
                      "Kept in secure platform storage; never logged or sent to any AI provider."
                    )}
                  </p>
                </div>
              )}

              <Button
                onClick={handleDetect}
                disabled={status === "detecting"}
                className="w-full"
              >
                {status === "detecting" ? (
                  <>
                    <RefreshCw className="h-4 w-4 animate-spin" />
                    {cT("detecting", "Detecting…")}
                  </>
                ) : (
                  <>
                    <CloudUpload className="h-4 w-4" />
                    {cT("importButton", "Detect repository")}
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
          {card && ref && status !== "detecting" && (
            <Card className="border border-slate-200/50 dark:border-white/[0.04]">
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardTitle className="text-sm font-semibold">{card.name}</CardTitle>
                <CardDescription className="text-xs text-[#666] dark:text-[#9ca3af]">
                  {card.fullName}
                </CardDescription>
              </CardHeader>
              <CardContent className="pt-0 space-y-3">
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
                  <div>
                    <div className="text-[#666] dark:text-[#9ca3af]">{cT("type", "Type")}</div>
                    <div className="text-[#1f1f1f] dark:text-[#e3e3e3] font-medium">
                      {labelForType(card.type)}
                    </div>
                  </div>
                  <div>
                    <div className="text-[#666] dark:text-[#9ca3af]">{cT("revision", "Revision")}</div>
                    <div className="text-[#1f1f1f] dark:text-[#e3e3e3] font-medium">{card.revision}</div>
                  </div>
                  <div>
                    <div className="text-[#666] dark:text-[#9ca3af]">{cT("commitSha", "Commit SHA")}</div>
                    <div className="text-[#1f1f1f] dark:text-[#e3e3e3] font-medium truncate">
                      {card.sha}
                    </div>
                  </div>
                  <div>
                    <div className="text-[#666] dark:text-[#9ca3af]">{cT("accessState", "Access")}</div>
                    <div className="text-[#1f1f1f] dark:text-[#e3e3e3] font-medium">
                      {card.accessState === "public" ? cT("public", "Public") : cT("gated", "Gated / private")}
                    </div>
                  </div>
                </div>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs mt-2 border-t border-slate-200/50 dark:border-white/[0.04] pt-2">
                  <div>
                    <div className="text-[#666] dark:text-[#9ca3af]">{cT("files", "Files")}</div>
                    <div className="text-[#1f1f1f] dark:text-[#e3e3e3] font-medium">{card.fileCount}</div>
                  </div>
                  <div>
                    <div className="text-[#666] dark:text-[#9ca3af]">{cT("totalBytes", "Total size")}</div>
                    <div className="text-[#1f1f1f] dark:text-[#e3e3e3] font-medium">{bytesToHuman(card.totalBytes)}</div>
                  </div>
                  <div>
                    <div className="text-[#666] dark:text-[#9ca3af]">Description</div>
                    <div className="text-[#1f1f1f] dark:text-[#e3e3e3] font-medium truncate" title={card.description ?? ""}>
                      {card.description ?? "—"}
                    </div>
                  </div>
                  <div>
                    <div className="text-[#666] dark:text-[#9ca3af]">Tags</div>
                    <div className="text-[#1f1f1f] dark:text-[#e3e3e3] font-medium">
                      {(card.tags ?? []).slice(0, 3).join(", ") || "—"}
                    </div>
                  </div>
                </div>
                {card.description && (
                  <p className="text-sm text-[#444746] dark:text-[#c4c7c5] mt-2">{card.description}</p>
                )}
              </CardContent>
            </Card>
          )}

          {/* File tree */}
          {card && tree.length > 0 && (
            <Card className="border border-slate-200/50 dark:border-white/[0.04]">
              <CardHeader className="flex items-center justify-between space-y-0 pb-2">
                <CardTitle className="text-sm font-semibold">File tree</CardTitle>
                <CardDescription className="text-xs text-[#666] dark:text-[#9ca3af]">
                  {tree.length} entries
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
          {card && ref && (status === "summary" || status === "importing" || status === "done" || status === "error") && (
            <Card className="border border-slate-200/50 dark:border-white/[0.04]">
              <CardHeader>
                <CardTitle className="text-sm font-semibold">
                  {cT("preImportSummary", "Pre-import summary")}
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <p className="text-sm text-[#444746] dark:text-[#c4c7c5]">
                  {cT("summaryNote", "All repository files will be imported into:")}
                </p>
                <div className="bg-background border rounded p-2 text-xs font-mono text-[#444746] dark:text-[#c4c7c5]">
                  /Hugging Face/{card.owner}--{card.name}
                </div>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-[#444746] dark:text-[#c4c7c5]">{cT("fileCount", "Files")}</span>
                  <span className="text-[#1f1f1f] dark:text-[#e3e3e3] font-medium">{card.fileCount}</span>
                </div>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-[#444746] dark:text-[#c4c7c5]">{cT("totalBytes", "Total size")}</span>
                  <span className="text-[#1f1f1f] dark:text-[#e3e3e3] font-medium">{bytesToHuman(card.totalBytes)}</span>
                </div>

                <div className="flex items-center gap-3">
                  {status === "summary" && (
                    <Button onClick={handleStartImport} className="w-full">
                      {remoteImportMode ? (
                        <>
                          <Monitor className="h-4 w-4" />
                          {cT("startRemoteImport", "Submit to remote worker")}
                        </>
                      ) : (
                        <>
                          <CloudUpload className="h-4 w-4" />
                          {cT("startImport", "Start import")}
                        </>
                      )}
                    </Button>
                  )}
                  {status === "importing" && remoteImportMode && remoteJob && (
                    <>
                      <Button size="sm" onClick={stopRemotePolling}>
                        <Clock className="h-3.5 w-3.5" />
                      </Button>
                      <Button size="sm" variant="destructive" onClick={cancelRemoteImportAction}>
                        <Trash2 className="h-3.5 w-3.5" />
                        {cT("cancel", "Cancel")}
                      </Button>
                    </>
                  )}
                  {status === "importing" && !remoteImportMode && (
                    <>
                      <Button size="sm" onClick={pauseImport}>
                        {importJob?.isPaused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
                      </Button>
                      <Button size="sm" variant="destructive" onClick={cancelImport}>
                        {cT("cancel", "Cancel")}
                      </Button>
                    </>
                  )}
                  {(status === "done" || status === "error") && (
                    <Button size="sm" variant="outline" onClick={reset}>
                      <AlertCircle className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>
              </CardContent>
            </Card>
          )}

          {/* Remote job status */}
          {remoteImportMode && remoteJob && (
            <Card className="border border-slate-200/50 dark:border-white/[0.04]">
              <CardHeader>
                <CardTitle className="text-sm font-semibold">
                  {cT("remoteJobStatus", "Remote job status")}
                </CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="flex items-center justify-between text-sm">
                  <span className="text-[#444746] dark:text-[#c4c7c5]">{cT("jobId", "Job ID")}</span>
                  <span className="text-[#1f1f1f] dark:text-[#e3e3e3] font-medium truncate max-w-xs">
                    {remoteJob.jobId}
                  </span>
                </div>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-[#444746] dark:text-[#c4c7c5]">{cT("runId", "GitHub Actions run")}</span>
                  <span className="text-[#1f1f1f] dark:text-[#e3e3e3] font-medium">{remoteJob.runId}</span>
                </div>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-[#444746] dark:text-[#c4c7c5]">{cT("jobStatus", "Status")}</span>
                  <span className={`font-medium ${remoteJob.status === "completed" ? "text-[#16a34a]" : remoteJob.status === "failed" || remoteJob.status === "cancelled" ? "text-[#dc2626]" : "text-[#2563eb]"}`}>
                    {remoteJob.status}
                  </span>
                </div>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-[#444746] dark:text-[#c4c7c5]">{cT("completedFiles", "Completed")}</span>
                  <span className="text-[#1f1f1f] dark:text-[#e3e3e3] font-medium">{remoteJob.completedFiles} / {remoteJob.totalFiles}</span>
                </div>
                <div className="flex items-center justify-between text-sm">
                  <span className="text-[#444746] dark:text-[#c4c7c5]">{cT("failedFiles", "Failed")}</span>
                  <span className="text-[#1f1f1f] dark:text-[#e3e3e3] font-medium">{remoteJob.failedFiles}</span>
                </div>
                {remoteJob.error && (
                  <div className="p-3 rounded border border-[#f4edee]/50 bg-[#f4edee]/40 text-[#7a1f2d] text-sm">
                    {remoteJob.error}
                  </div>
                )}
                <div className="flex items-center gap-2 text-xs text-[#666] dark:text-[#9ca3af]">
                  <span>{cT("updatedAt", "Last updated")}</span>
                  <span>{new Date(remoteJob.updatedAt).toLocaleTimeString()}</span>
                </div>
              </CardContent>
            </Card>
          )}

          {/* Progress (local import) */}
          {status === "importing" && manifest && !remoteImportMode && (
            <Card className="border border-slate-200/50 dark:border-white/[0.04]">
              <CardHeader>
                <CardTitle className="text-sm font-semibold">{cT("progress", "Progress")}</CardTitle>
              </CardHeader>
              <CardContent className="space-y-3">
                <div className="flex items-center justify-between text-sm mb-1">
                  <span className="text-[#444746] dark:text-[#c4c7c5]">
                    {manifest.completedFiles} / {manifest.totalFiles} {cT("completed", "completed")}
                  </span>
                  <span className="text-[#444746] dark:text-[#c4c7c5]">{manifest.failedFiles} {cT("failed", "failed")}</span>
                </div>
                <div className="w-full bg-[#e0e2ec] dark:bg-[#161719] rounded-full h-2">
                  <div
                    className="h-full bg-[#0b57d0] dark:bg-[#a8c7fa] rounded-full transition-all"
                    style={{
                      width: `${Math.min(
                        100,
                        (manifest.completedFiles / Math.max(manifest.totalFiles, 1)) * 100
                      )}%`,
                    }}
                  />
                </div>
                <div className="flex gap-4 text-xs text-[#666] dark:text-[#9ca3af]">
                  <span>{cT("speed", "Speed")}: —</span>
                  <span>Tick: {tick}</span>
                </div>
              </CardContent>
            </Card>
          )}
        </div>
      </div>
    </div>
  );
}
