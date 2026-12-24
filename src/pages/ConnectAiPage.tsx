import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import {
  ArrowLeft,
  Bot,
  Copy,
  Lock,
  LogOut,
  Plus,
  RefreshCw,
  Trash2,
  Activity,
  ShieldAlert,
  Terminal,
  Globe,
  Power,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { useConnectAiStore } from "@/stores/connectAiStore";
import {
  AiScope,
  AiToken,
  ALL_SCOPES,
  SCOPE_SPECS,
  isExpired,
} from "@/lib/ai/tokens";
import {
  startRestServerBridge as startRestServer,
  stopRestServerBridge as stopRestServer,
  startMcpServerBridge as startMcpServer,
  stopMcpServerBridge as stopMcpServer,
} from "@/lib/ai/serverBridge";
import { cn } from "@/lib/utils";

const SCOPE_LABELS: Record<AiScope, string> = {
  READ: "Read",
  DOWNLOAD: "Download",
  UPLOAD: "Upload",
  MANAGE: "Manage",
  DELETE: "Delete",
  SHARE: "Share",
};

export default function ConnectAiPage() {
  const { t } = useTranslation("settings");
  const navigate = useNavigate();
  const {
    tokens,
    scopes,
    creating,
    createdRawToken,
    activity,
    toggleScope,
    createIntegrationToken,
    revokeToken,
    revokeAllTokens,
    restServerRunning,
    restServerUrl,
    mcpServerRunning,
  } = useConnectAiStore();

  const [showScopes, setShowScopes] = useState(false);
  const [showRaw, setShowRaw] = useState(false);
  const [startingRest, setStartingRest] = useState(false);
  const [startingMcp, setStartingMcp] = useState(false);
  const [tokenName, setTokenName] = useState("");
  const [expiresInDays, setExpiresInDays] = useState("");

  const handleCreate = async () => {
    const days = expiresInDays.trim() ? Number(expiresInDays) : undefined;
    const raw = await createIntegrationToken(tokenName.trim(), days);
    if (raw) {
      setShowRaw(true);
      toast.success(t("connectAi.created", { defaultValue: "Token created" }));
    } else {
      toast.error(t("connectAi.errors.saveFailed", { defaultValue: "Could not save the token." }));
    }
  };

  const handleStartRest = async () => {
    setStartingRest(true);
    try {
      await startRestServer();
    } catch (err: any) {
      toast.error(`Failed to start REST server: ${err?.message ?? String(err)}`);
    } finally {
      setStartingRest(false);
    }
  };

  const handleStopRest = async () => {
    await stopRestServer();
  };

  const handleStartMcp = () => {
    setStartingMcp(true);
    try {
      startMcpServer();
    } catch (err: any) {
      toast.error(`Failed to start MCP server: ${err?.message ?? String(err)}`);
    } finally {
      setStartingMcp(false);
    }
  };

  const handleStopMcp = () => {
    stopMcpServer();
  };

  const handleRevokeAll = async () => {
    if (!window.confirm(t("connectAi.list.revokeAllConfirm", { defaultValue: "Revoke all AI integration tokens?" }))) {
      return;
    }
    try {
      await revokeAllTokens();
      toast.success(t("connectAi.list.revokedAll", { defaultValue: "All tokens revoked" }));
    } catch {
      toast.error(t("connectAi.errors.revokeFailed", { defaultValue: "Could not revoke tokens." }));
    }
  };

  const statusBadge = (token: AiToken) => {
    if (token.revoked) return t("connectAi.list.revoked", { defaultValue: "Revoked" });
    if (isExpired(token)) return t("connectAi.list.expired", { defaultValue: "Expired" });
    return t("connectAi.list.active", { defaultValue: "Active" });
  };

  const badgeClass = (token: AiToken) => {
    if (token.revoked || isExpired(token)) return "bg-[#f4edee] text-[#7a1f2d] border border-[#f4edee]";
    return "bg-[#e7f3ea] text-[#1f6b33] border border-[#e7f3ea]";
  };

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
          <Bot className="h-5 w-5 text-[#0b57d0] dark:text-[#a8c7fa]" />
          <h1 className="text-sm font-semibold text-[#1f1f1f] dark:text-[#e3e3e3]">
            {t("connectAi.title", { defaultValue: "Connect AI" })}
          </h1>
        </div>
        <p className="text-xs text-[#666] dark:text-[#9ca3af] mt-1">
          {t("connectAi.description", { defaultValue: "Connect AI clients and agents to TeleDrive using scoped, revocable access tokens." })}
        </p>
      </div>

      <div className="flex-1 overflow-y-auto p-6">
        <div className="max-w-4xl mx-auto space-y-6">
          {/* Intro */}
          <Card className="border border-slate-200/50 dark:border-white/[0.04]">
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="text-sm font-semibold">{t("connectAi.subtitle", { defaultValue: "AI integrations" })}</CardTitle>
              <CardDescription className="text-xs text-[#666] dark:text-[#9ca3af]">
                {t("connectAi.leastPrivilege", { defaultValue: "Least privilege: start with no scopes and add only what the integration needs." })}
              </CardDescription>
            </CardHeader>
            <CardContent className="pt-0">
              <p className="text-sm text-[#444746] dark:text-[#c4c7c5] leading-relaxed">
                {t("connectAi.intro", { defaultValue: "Create an access token for each AI client or agent you want to connect to TeleDrive." })}
              </p>
              <p className="text-sm text-[#444746] dark:text-[#c4c7c5] mt-2 leading-relaxed">
                {t("connectAi.neverSend", { defaultValue: "Never share your Telegram phone code, session string, API hash, or encryption passphrase." })}
              </p>
            </CardContent>
          </Card>

          {/* Create token */}
          <Card className="border border-slate-200/50 dark:border-white/[0.04]">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-sm font-semibold">
                <Plus className="h-4 w-4" /> {t("connectAi.create.title", { defaultValue: "Create integration token" })}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="ai-name" className="text-sm font-medium text-[#444746] dark:text-[#c4c7c5]">
                    {t("connectAi.create.nameLabel", { defaultValue: "Integration name" })}
                  </Label>
                  <Input
                    id="ai-name"
                    placeholder={t("connectAi.create.namePlaceholder", { defaultValue: "e.g. My coding assistant" })}
                    value={tokenName}
                    onChange={(e) => setTokenName(e.target.value)}
                    className="text-sm"
                  />
                  <p className="text-xs text-[#666] dark:text-[#9ca3af]">
                    {t("connectAi.create.nameHint", { defaultValue: "A name to help you identify this integration later." })}
                  </p>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="ai-expiry" className="text-sm font-medium text-[#444746] dark:text-[#c4c7c5]">
                    {t("connectAi.create.expiryLabel", { defaultValue: "Expires after (days)" })}
                  </Label>
                  <Input
                    id="ai-expiry"
                    type="number"
                    min={1}
                    placeholder={t("connectAi.create.expiryPlaceholder", { defaultValue: "e.g. 30" })}
                    value={expiresInDays}
                    onChange={(e) => setExpiresInDays(e.target.value)}
                    className="text-sm"
                  />
                  <p className="text-xs text-[#666] dark:text-[#9ca3af]">
                    {t("connectAi.create.expiryHint", { defaultValue: "Leave blank for no expiry." })}
                  </p>
                </div>
              </div>
              <div className="space-y-2">
                <Label className="text-sm font-medium text-[#444746] dark:text-[#c4c7c5] flex items-center gap-2 cursor-pointer select-none" onClick={() => setShowScopes(!showScopes)}>
                  <ShieldAlert className={`h-4 w-4 ${showScopes ? "text-[#0b57d0]" : "text-[#666]"}`} />
                  {t("connectAi.create.scopesLabel", { defaultValue: "Permission scopes" })}
                  <span className="ml-auto text-xs font-semibold">{scopes.length} selected</span>
                </Label>
                {showScopes && (
                  <div className="grid grid-cols-3 gap-2 p-3 border rounded-lg border-slate-200/50 dark:border-white/[0.04] bg-[#f8fafc]/40 dark:bg-white/[0.02]">
                    {ALL_SCOPES.map((scope) => (
                      <label key={scope} className="flex items-center gap-2 cursor-pointer select-none text-sm group">
                        <input
                          type="checkbox"
                          checked={scopes.includes(scope)}
                          onChange={() => toggleScope(scope)}
                          className="rounded border-slate-300 dark:border-white/[0.2] text-[#0b57d0] focus:ring-0"
                        />
                        <span className="text-[#444746] dark:text-[#c4c7c5]">
                          {SCOPE_SPECS[scope].label}
                          {SCOPE_SPECS[scope].destructive && " "}
                          {SCOPE_SPECS[scope].destructive && (
                            <span className="text-[#9b1c1c] font-bold text-xs">(destructive)</span>
                          )}
                        </span>
                      </label>
                    ))}
                  </div>
                )}
                <p className="text-xs text-[#666] dark:text-[#9ca3af]">
                  {t("connectAi.create.scopesHint", { defaultValue: "Choose what this integration may do. Least privilege by default." })}
                </p>
              </div>
              <div className="flex items-center gap-3 pt-2">
                <Button
                  disabled={creating}
                  onClick={handleCreate}
                  className="w-full md:w-auto"
                >
                  {creating ? (
                    <>
                      <RefreshCw className="h-4 w-4 animate-spin" /> {t("connectAi.create.creating", { defaultValue: "Creating…" })}
                    </>
                  ) : (
                    <>
                      <Lock className="h-4 w-4" /> {t("connectAi.create.createButton", { defaultValue: "Create token" })}
                    </>
                  )}
                </Button>
              </div>
            </CardContent>
          </Card>

          {/* Raw token reveal (only after creation) */}
          {showRaw && createdRawToken && (
            <Card className="border border-[#0b57d0]/30 dark:border-[#a8c7fa]/30 bg-[#eff6ff]/50 dark:bg-[#0b2440]/40">
              <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
                <CardTitle className="text-sm font-semibold text-[#0b57d0] dark:text-[#a8c7fa]">
                  {t("connectAi.create.copy", { defaultValue: "Copy token" })}
                </CardTitle>
                <CardDescription className="text-xs text-[#666] dark:text-[#9ca3af]">
                  {t("connectAi.oneTime", { defaultValue: "The raw token is shown only once." })}
                </CardDescription>
              </CardHeader>
              <CardContent className="pt-0">
                <div className="flex items-center gap-2 mb-3">
                  <input
                    readOnly
                    value={createdRawToken}
                    className="flex-1 bg-background border rounded px-3 py-2 text-xs font-mono text-[#444746] dark:text-[#c4c7c5] select-text"
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => {
                      navigator.clipboard.writeText(createdRawToken);
                      toast.success(t("connectAi.create.copied", { defaultValue: "Copied!" }));
                    }}
                  >
                    <Copy className="h-4 w-4" /> {t("connectAi.create.copy", { defaultValue: "Copy" })}
                  </Button>
                </div>
                <Button variant="outline" size="sm" onClick={() => setShowRaw(false)}>
                  <LogOut className="h-4 w-4" /> {t("connectAi.create.done", { defaultValue: "Done" })}
                </Button>
              </CardContent>
            </Card>
          )}

          <Separator />

          {/* Token list */}
          <Card className="border border-slate-200/50 dark:border-white/[0.04]">
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="text-sm font-semibold">
                {tokens.length === 0 ? t("connectAi.list.empty", { defaultValue: "No AI integrations yet." }) : t("connectAi.list.list", { defaultValue: "Integrations" })}
              </CardTitle>
              {tokens.length > 0 && (
                <Button size="sm" variant="outline" onClick={handleRevokeAll} disabled={creating}>
                  <Trash2 className="h-4 w-4" /> {t("connectAi.list.revokeAll", { defaultValue: "Revoke all" })}
                </Button>
              )}
            </CardHeader>
            <CardContent>
              {tokens.length === 0 ? (
                <div className="p-8 text-center">
                  <Lock className="h-10 w-10 mx-auto text-[#c4c7c5] dark:text-[#6b7280]" />
                  <p className="text-sm text-[#444746] dark:text-[#c4c7c5] mt-3">
                    {t("connectAi.list.emptyDescription", { defaultValue: "Create your first integration token to connect an AI client or agent." })}
                  </p>
                </div>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr className="border-b border-slate-200/50 dark:border-white/[0.04]">
                        <th className="text-left pb-2 text-xs font-semibold text-[#666] dark:text-[#9ca3af]">
                          {t("connectAi.list.name", { defaultValue: "Name" })}
                        </th>
                        <th className="text-left pb-2 text-xs font-semibold text-[#666] dark:text-[#9ca3af]">
                          {t("connectAi.list.scopes", { defaultValue: "Scopes" })}
                        </th>
                        <th className="text-left pb-2 text-xs font-semibold text-[#666] dark:text-[#9ca3af]">
                          {t("connectAi.list.status", { defaultValue: "Status" })}
                        </th>
                        <th className="text-right pb-2 text-xs font-semibold text-[#666] dark:text-[#9ca3af]">
                          {t("connectAi.list.created", { defaultValue: "Created" })}
                        </th>
                        <th className="text-right pb-2 text-xs font-semibold text-[#666] dark:text-[#9ca3af]">
                          {t("connectAi.list.lastUsed", { defaultValue: "Last used" })}
                        </th>
                        <th className="text-right pb-2 w-24 text-xs font-semibold text-[#666] dark:text-[#9ca3af]"></th>
                      </tr>
                    </thead>
                    <tbody>
                      {tokens.map((token) => (
                        <tr key={token.id} className="border-b border-slate-200/50 dark:border-white/[0.04] hover:bg-[#f8fafc]/40 dark:hover:bg-white/[0.02]">
                          <td className="py-3">
                            <div className="text-[#1f1f1f] dark:text-[#e3e3e3] font-medium">{token.name}</div>
                            <div className="text-xs text-[#666] dark:text-[#9ca3af]">{token.id}</div>
                          </td>
                          <td className="py-3">
                            {token.scopes.length === 0 ? (
                              <span className="text-[#9ca3af] text-xs italic">{t("connectAi.list.noScopes", { defaultValue: "No scopes" })}</span>
                            ) : (
                              <div className="flex flex-wrap gap-1">
                                {token.scopes.map((s) => (
                                  <span key={s} className="px-2 py-0.5 rounded text-[10px] font-semibold border border-slate-200/50 dark:border-white/[0.1] bg-[#f1f5f9]/50 dark:bg-white/[0.03] text-[#444746] dark:text-[#c4c7c5]">
                                    {SCOPE_LABELS[s]}
                                  </span>
                                ))}
                              </div>
                            )}
                          </td>
                          <td className="py-3">
                            <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${badgeClass(token)}`}>
                              {statusBadge(token)}
                            </span>
                          </td>
                          <td className="py-3 text-right text-[#444746] dark:text-[#c4c7c5]">
                            {new Date(token.createdAt).toLocaleDateString()}
                          </td>
                          <td className="py-3 text-right text-[#444746] dark:text-[#c4c7c5]">
                            {token.lastUsedAt ? new Date(token.lastUsedAt).toLocaleDateString() : "—"}
                          </td>
                          <td className="py-3 text-right">
                            <Button
                              size="sm"
                              variant="destructive"
                              onClick={() => {
                                if (!window.confirm(`Revoke "${token.name}"?`)) return;
                                revokeToken(token.id);
                              }}
                            >
                              <Trash2 className="h-3.5 w-3.5" /> {t("connectAi.list.revoke", { defaultValue: "Revoke" })}
                            </Button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </CardContent>
          </Card>

          {/* Activity log */}
          <Card className="border border-slate-200/50 dark:border-white/[0.04]">
            <CardHeader>
              <CardTitle className="flex items-center gap-2 text-sm font-semibold">
                <Activity className="h-4 w-4" /> {t("connectAi.activity.title", { defaultValue: "Activity log" })}
              </CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              {activity.length === 0 ? (
                <p className="text-sm text-[#666] dark:text-[#9ca3af]">
                  {t("connectAi.activity.empty", { defaultValue: "No activity yet." })}
                </p>
              ) : (
                activity.slice(0, 50).map((entry) => (
                  <div key={entry.id} className="flex items-start gap-3 p-2 border rounded-md border-slate-200/50 dark:border-white/[0.04]">
                    <div className="text-xs text-[#666] dark:text-[#9ca3af] mt-0.5">
                      {new Date(entry.at).toLocaleString()}
                    </div>
                    <div className="flex-1">
                      <div className="text-sm text-[#1f1f1f] dark:text-[#e3e3e3]">{entry.tokenName} — {entry.operation}</div>
                      <div className="text-xs text-[#666] dark:text-[#9ca3af] mt-0.5">
                        {entry.scope} • {entry.path ?? t("connectAi.activity.empty", { defaultValue: "" })}
                        {" "}
                        <span className={cn("ml-1 text-[10px] font-bold rounded", entry.success ? "text-[#1f6b33] bg-[#e7f3ea]/50" : "text-[#9b1c1c] bg-[#f4edee]/50")}>
                          {entry.success ? t("connectAi.activity.success", { defaultValue: "Success" }) : t("connectAi.activity.failure", { defaultValue: "Failed" })}
                        </span>
                      </div>
                    </div>
                  </div>
                ))
              )}
            </CardContent>
          </Card>
        </div>
      </div>

      {/* Server status: MCP + REST */}
      <div className="flex-shrink-0 border-t border-slate-200/50 dark:border-white/[0.04] bg-background/50 p-6">
        <div className="max-w-4xl mx-auto grid grid-cols-1 md:grid-cols-2 gap-6">
          {/* MCP server card */}
          <Card className="border border-slate-200/50 dark:border-white/[0.04]">
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="flex items-center gap-2 text-sm font-semibold">
                <Terminal className="h-4 w-4" /> {t("connectAi.mcp.title", { defaultValue: "Model Context Protocol (MCP)" })}
              </CardTitle>
              <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${mcpServerRunning ? "bg-[#e7f3ea] text-[#1f6b33] border-[#e7f3ea]" : "bg-[#f4edee] text-[#7a1f2d] border-[#f4edee]"}`}>
                {mcpServerRunning ? t("connectAi.list.active", { defaultValue: "Active" }) : t("connectAi.list.revoked", { defaultValue: "Stopped" })}
              </span>
            </CardHeader>
            <CardContent className="pt-0 space-y-3">
              <p className="text-sm text-[#444746] dark:text-[#c4c7c5]">
                {t("connectAi.mcp.description", { defaultValue: "Connect compatible AI clients to TeleDrive over a local stdio bridge." })}
              </p>
              <p className="text-sm text-[#444746] dark:text-[#c4c7c5]">
                {t("connectAi.mcp.localOnly", { defaultValue: "Local-only bridge. TeleDrive must be running on this device." })}
              </p>
              <div className="bg-background border rounded p-3 text-xs font-mono text-[#444746] dark:text-[#c4c7c5] overflow-x-auto">
                {`{
  "mcpServers": {
    "teledrive": {
      "command": "tele-drive-mcp",
      "args": []
    }
  }
}`}
              </div>
              <p className="text-xs text-[#666] dark:text-[#9ca3af]">{t("connectAi.mcp.configExample", { defaultValue: "Example MCP client configuration" })}</p>
              <div className="flex items-center gap-2">
                {mcpServerRunning ? (
                  <Button size="sm" variant="outline" onClick={handleStopMcp} disabled={startingMcp}>
                    {startingMcp ? <Power className="h-3.5 w-3.5 animate-spin" /> : <Power className="h-3.5 w-3.5" />} {t("connectAi.mcp.stop", { defaultValue: "Stop MCP server" })}
                  </Button>
                ) : (
                  <Button size="sm" onClick={handleStartMcp} disabled={startingMcp}>
                    {startingMcp ? <Power className="h-3.5 w-3.5 animate-spin" /> : <Power className="h-3.5 w-3.5" />} {t("connectAi.mcp.start", { defaultValue: "Start MCP server" })}
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>

          {/* REST API card */}
          <Card className="border border-slate-200/50 dark:border-white/[0.04]">
            <CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
              <CardTitle className="flex items-center gap-2 text-sm font-semibold">
                <Globe className="h-4 w-4" /> {t("connectAi.rest.title", { defaultValue: "REST API" })}
              </CardTitle>
              <span className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${restServerRunning ? "bg-[#e7f3ea] text-[#1f6b33] border-[#e7f3ea]" : "bg-[#f4edee] text-[#7a1f2d] border-[#f4edee]"}`}>
                {restServerRunning ? t("connectAi.list.active", { defaultValue: "Active" }) : t("connectAi.list.revoked", { defaultValue: "Stopped" })}
              </span>
            </CardHeader>
            <CardContent className="pt-0 space-y-3">
              <p className="text-sm text-[#444746] dark:text-[#c4c7c5]">
                {t("connectAi.rest.description", { defaultValue: "Authenticated HTTP API for agents and custom integrations." })}
              </p>
              {restServerUrl && (
                <div className="bg-background border rounded p-3 text-xs font-mono text-[#444746] dark:text-[#c4c7c5] overflow-x-auto">
                  {restServerUrl}
                </div>
              )}
              <p className="text-xs text-[#666] dark:text-[#9ca3af]">
                {t("connectAi.rest.authHeader", { defaultValue: "Authorization header" })}: Bearer &lt;access token&gt;
              </p>
              <p className="text-xs text-[#666] dark:text-[#9ca3af]">{t("connectAi.rest.rateLimit", { defaultValue: "Requests are rate-limited per token." })}</p>
              <div className="flex items-center gap-2">
                {restServerRunning ? (
                  <Button size="sm" variant="outline" onClick={handleStopRest} disabled={startingRest}>
                    {startingRest ? <Power className="h-3.5 w-3.5 animate-spin" /> : <Power className="h-3.5 w-3.5" />} {t("connectAi.rest.stop", { defaultValue: "Stop REST server" })}
                  </Button>
                ) : (
                  <Button size="sm" onClick={handleStartRest} disabled={startingRest}>
                    {startingRest ? <Power className="h-3.5 w-3.5 animate-spin" /> : <Power className="h-3.5 w-3.5" />} {t("connectAi.rest.start", { defaultValue: "Start REST server" })}
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
