import { GitHubNetworkError } from "./connection";
import { RemoteJobError } from "@/lib/hf/remoteImport";

type T = (key: string, fallback: string) => string;

/** Maps errors to a clear, user-facing sentence (no stack traces, no secrets). */
export function describeGitHubError(err: unknown, t: T): string {
  if (err instanceof GitHubNetworkError) {
    return t("errors.network", "Could not reach GitHub. Check your internet connection and try again.");
  }
  if (err instanceof RemoteJobError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}
