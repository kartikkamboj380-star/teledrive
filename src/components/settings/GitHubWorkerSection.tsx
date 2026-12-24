import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { CheckCircle2, AlertCircle, Info, Loader2, Eye, EyeOff } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  DEFAULT_GITHUB_OWNER,
  DEFAULT_GITHUB_REF,
  DEFAULT_GITHUB_REPO,
  disconnectGitHub,
  loadGitHubConnection,
  loadSettingsView,
  saveGitHubSettings,
  verifyGitHubConnection,
  type ConnectionReport,
  type GitHubSettingsView,
} from "@/lib/github/connection";
import { describeGitHubError } from "@/lib/github/errors";

const CARD = "p-5 sm:p-6 border border-slate-200/90 dark:border-white/[0.06] rounded-2xl bg-white dark:bg-[#0c0d0f] shadow-xs";
const MUTED = "text-[#444746] dark:text-[#C4C7C5]";

export default function GitHubWorkerSection() {
  const { t } = useTranslation("github");
  const [view, setView] = useState<GitHubSettingsView | null>(null);
  const [owner, setOwner] = useState("");
  const [repo, setRepo] = useState("");
  const [ref, setRef] = useState("");
  const [token, setToken] = useState("");
  const [showToken, setShowToken] = useState(false);
  const [busy, setBusy] = useState<null | "save" | "disconnect">(null);
  const [report, setReport] = useState<ConnectionReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const load = async () => {
    const v = await loadSettingsView();
    setView(v);
    setOwner(v.owner);
    setRepo(v.repo);
    setRef(v.ref);
  };

  useEffect(() => {
    void load();
  }, []);

  const saveAndVerify = async () => {
    setError(null);
    setNotice(null);
    setReport(null);
    setBusy("save");
    try {
      await saveGitHubSettings({ owner, repo, ref, token: token || undefined });
      setToken("");
      await load();
      const conn = await loadGitHubConnection();
      if (!conn) {
        setError(t("errors.tokenMissing", "Paste a GitHub token first."));
        return;
      }
      const result = await verifyGitHubConnection(conn);
      setReport(result);
      setNotice(result.ok ? t("savedOk", "Connected. The worker can start jobs on this repository.") : null);
    } catch (err) {
      setError(describeGitHubError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const verifyOnly = async () => {
    setError(null);
    setNotice(null);
    setBusy("save");
    try {
      const conn = await loadGitHubConnection();
      if (!conn) {
        setError(t("errors.tokenMissing", "Paste a GitHub token first."));
        return;
      }
      setReport(await verifyGitHubConnection(conn));
    } catch (err) {
      setError(describeGitHubError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const disconnect = async () => {
    setBusy("disconnect");
    try {
      await disconnectGitHub();
      setReport(null);
      setNotice(t("disconnected", "GitHub token removed from this device."));
      await load();
    } catch (err) {
      setError(describeGitHubError(err, t));
    } finally {
      setBusy(null);
    }
  };

  const statusLabel = (s: "ok" | "fail" | "info") =>
    s === "ok" ? t("check.ok", "OK") : s === "fail" ? t("check.fail", "Problem") : t("check.info", "Info");

  return (
    <div className="space-y-6 select-none">
      <div className="space-y-1">
        <h2 className="text-xl font-semibold tracking-tight text-[#1F1F1F] dark:text-[#E3E3E3]">
          {t("title", "GitHub Worker")}
        </h2>
        <p className={`text-sm ${MUTED}`}>
          {t(
            "description",
            "Hugging Face imports run on GitHub Actions. Connect your repository here. Repository secrets (HF_TOKENS, Telegram) stay on GitHub and are never sent to this device."
          )}
        </p>
      </div>

      <div className={`${CARD} space-y-4`}>
        <div className="flex items-center justify-between gap-3">
          <span className="text-sm font-medium text-[#1F1F1F] dark:text-[#E3E3E3]">{t("statusTitle", "Connection")}</span>
          <span
            className={`text-xs font-medium px-2 py-1 rounded-full ${
              view?.hasToken ? "bg-[#e6f4ea] text-[#137333]" : "bg-[#fef7e0] text-[#b45309]"
            }`}
          >
            {view?.hasToken ? t("tokenSaved", "Token saved") : t("tokenNotSaved", "Not connected")}
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <div className="space-y-1.5 min-w-0">
            <Label htmlFor="gh-owner">{t("owner", "Owner")}</Label>
            <Input
              id="gh-owner"
              value={owner}
              onChange={(e) => setOwner(e.target.value)}
              placeholder={DEFAULT_GITHUB_OWNER}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className="font-mono text-sm"
            />
          </div>
          <div className="space-y-1.5 min-w-0">
            <Label htmlFor="gh-repo">{t("repo", "Repository")}</Label>
            <Input
              id="gh-repo"
              value={repo}
              onChange={(e) => setRepo(e.target.value)}
              placeholder={DEFAULT_GITHUB_REPO}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className="font-mono text-sm"
            />
          </div>
          <div className="space-y-1.5 min-w-0 sm:col-span-2">
            <Label htmlFor="gh-ref">{t("branch", "Branch with the workflow")}</Label>
            <Input
              id="gh-ref"
              value={ref}
              onChange={(e) => setRef(e.target.value)}
              placeholder={DEFAULT_GITHUB_REF}
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              className="font-mono text-sm"
            />
            <p className={`text-xs ${MUTED}`}>
              {t("branchHint", "The branch must contain .github/workflows/hf-import.yml. Use main once it is merged.")}
            </p>
          </div>
          <div className="space-y-1.5 min-w-0 sm:col-span-2">
            <Label htmlFor="gh-token">{t("token", "GitHub token")}</Label>
            <div className="flex items-center gap-2">
              <Input
                id="gh-token"
                type={showToken ? "text" : "password"}
                value={token}
                onChange={(e) => setToken(e.target.value)}
                placeholder={view?.hasToken ? t("tokenKeep", "Saved on this device. Paste a new token to replace it.") : "github_pat_…"}
                autoComplete="off"
                spellCheck={false}
                className="flex-1 font-mono text-sm"
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => setShowToken((v) => !v)}
                aria-label={showToken ? t("hideToken", "Hide token") : t("showToken", "Show token")}
              >
                {showToken ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
              </Button>
            </div>
            <p className={`text-xs ${MUTED}`}>
              {t(
                "tokenHelp",
                "Create a fine-grained token at GitHub → Settings → Developer settings → Personal access tokens. Limit it to this repository with Actions: Read and write, Contents: Read and write, Metadata: Read."
              )}
            </p>
          </div>
        </div>

        <div className="flex flex-wrap gap-2">
          <Button onClick={() => void saveAndVerify()} disabled={busy !== null || !owner.trim() || !repo.trim()}>
            {busy === "save" ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
            {t("saveVerify", "Save & verify")}
          </Button>
          <Button variant="outline" onClick={() => void verifyOnly()} disabled={busy !== null || !view?.hasToken}>
            {t("verify", "Verify connection")}
          </Button>
          <Button variant="outline" onClick={() => void disconnect()} disabled={busy !== null || !view?.hasToken}>
            {t("disconnect", "Remove token")}
          </Button>
        </div>

        {error && (
          <div className="flex items-start gap-2 p-3 rounded border border-[#f4edee]/50 bg-[#f4edee]/40 text-[#7a1f2d] text-sm break-words">
            <AlertCircle className="h-4 w-4 shrink-0 mt-0.5" />
            <span>{error}</span>
          </div>
        )}
        {notice && !error && (
          <div className="flex items-start gap-2 p-3 rounded border border-[#e6f4ea] bg-[#e6f4ea]/60 text-[#137333] text-sm break-words">
            <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
            <span>{notice}</span>
          </div>
        )}
        {report && (
          <ul className="space-y-2" aria-label={t("checksTitle", "Connection checks")}>
            {report.checks.map((c) => (
              <li key={c.id} className="flex items-start gap-2 text-sm">
                <span
                  className={`mt-0.5 shrink-0 text-xs font-semibold px-1.5 py-0.5 rounded ${
                    c.status === "ok"
                      ? "bg-[#e6f4ea] text-[#137333]"
                      : c.status === "fail"
                        ? "bg-[#fce8e6] text-[#b3261e]"
                        : "bg-[#e8eaed] text-[#5f6368]"
                  }`}
                >
                  {statusLabel(c.status)}
                </span>
                <span className="text-[#1F1F1F] dark:text-[#E3E3E3] break-words min-w-0">{c.message}</span>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="p-4 rounded-2xl border border-slate-200/60 dark:border-white/[0.06] bg-[#F0F4F9] dark:bg-[#060709] text-xs text-[#444746] dark:text-[#C4C7C5] leading-relaxed flex items-start gap-3">
        <Info className="h-4 w-4 text-[#0B57D0] dark:text-[#8ab4f8] shrink-0 mt-0.5" />
        <p>
          {t(
            "secretsNote",
            "This device stores only the GitHub token you paste, in the app's secure vault. HF_TOKENS, TELEGRAM_SESSION_STRING, TELEGRAM_API_ID and TELEGRAM_API_HASH are GitHub repository secrets and are never shown or sent to this device."
          )}
        </p>
      </div>
    </div>
  );
}
