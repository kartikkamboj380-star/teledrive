import { useEffect, useState } from "react";
import { loadSettingsView } from "./connection";

/**
 * true when a GitHub token is saved, false when not, null while loading.
 * Re-checks when the window regains focus, so returning from Settings updates it.
 */
export function useGitHubConnected(): boolean | null {
  const [connected, setConnected] = useState<boolean | null>(null);
  useEffect(() => {
    let alive = true;
    const check = () =>
      loadSettingsView()
        .then((v) => alive && setConnected(v.hasToken))
        .catch(() => alive && setConnected(false));
    void check();
    window.addEventListener("focus", check);
    return () => {
      alive = false;
      window.removeEventListener("focus", check);
    };
  }, []);
  return connected;
}
