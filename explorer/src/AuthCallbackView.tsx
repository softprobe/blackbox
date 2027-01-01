import { currentExplorerPath } from "./blackboxAgentSetup";
import { useEffect, useRef, useState } from "react";
import { trackAuthCompletion } from "./analytics";
import { applyPendingUtmMetadata, exchangeAuthCode, signOut } from "./auth/supabaseBrowser";
import { acceptWorkspaceInvite, listWorkspaces, loadSelectedWorkspaceId, persistSelectedWorkspaceId } from "./auth/workspaces";
import type { WorkspaceView } from "./auth/workspaceView";
import { takeTwrightRun } from "./twrightRoute";
import { useT } from "./i18n";

type AuthCallbackViewProps = {
  onReady: (workspace: WorkspaceView | null) => void;
};

export function AuthCallbackView({ onReady }: AuthCallbackViewProps) {
  const t = useT();
  const tRef = useRef(t);
  tRef.current = t;
  const [error, setError] = useState("");
  const [inviteToken, setInviteToken] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const invite = new URL(window.location.href).searchParams.get("invite");
        if (invite) setInviteToken(invite);
        const session = await exchangeAuthCode(window.location.href);
        if (cancelled) return;
        if (!session?.access_token) {
          throw new Error(tRef.current("auth.cbNoSession"));
        }
        trackAuthCompletion(session, { invite: Boolean(invite) });
        // Best-effort: Google OAuth cannot set user_metadata at sign-in time.
        await applyPendingUtmMetadata().catch(() => undefined);
        if (cancelled) return;
        if (!invite && new URLSearchParams(window.location.search).get("twright") === "link") {
          window.location.replace("/explorer?twright=link");
          return;
        }
        const run = takeTwrightRun();
        if (!invite && run) {
          window.location.replace(run);
          return;
        }
        if (invite) {
          const workspace = await acceptWorkspaceInvite(invite, session.access_token);
          if (cancelled) return;
          window.history.replaceState({}, "", currentExplorerPath());
          onReady(workspace);
          return;
        }
        // Pass the fresh token — do not fall back to the logged-out smoke bearer.
        const workspaces = await listWorkspaces(session.access_token);
        if (workspaces.length === 0) {
          window.history.replaceState({}, "", currentExplorerPath());
          onReady(null);
          return;
        }
        const selectedId = await loadSelectedWorkspaceId();
        const selected =
          (selectedId ? workspaces.find((w) => w.id === selectedId) : undefined) ??
          (workspaces.length === 1 ? workspaces[0] : undefined);
        if (selected) {
          if (selectedId !== selected.id) await persistSelectedWorkspaceId(selected.id);
          window.history.replaceState({}, "", currentExplorerPath());
          onReady(selected);
          return;
        }
        // Multiple memberships, no valid SoT — picker via signup/access shell
        window.history.replaceState({}, "", currentExplorerPath());
        onReady(null);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [onReady]);

  return (
    <div className="signup-view" aria-label={t("auth.cbAria")}>
      <main className="signup-shell">
        <section className="signup-card">
          <div className="signup-kicker">{t("auth.cbKicker")}</div>
          <h1>{error ? t("auth.cbFailed") : t("auth.cbFinishing")}</h1>
          <p className="signup-lead">
            {error || t("auth.cbLead")}
          </p>
          {error ? (
            inviteToken && /different email|invited account/i.test(error) ? (
              <button
                type="button"
                className="btn primary signup-primary"
                onClick={() => {
                  void signOut().finally(() => {
                    window.location.href = `/invite/${encodeURIComponent(inviteToken)}`;
                  });
                }}
              >
                {t("auth.switchAccount")}
              </button>
            ) : (
              <button type="button" className="btn primary signup-primary" onClick={() => { window.location.href = currentExplorerPath(); }}>
                {t("auth.backToSignup")}
              </button>
            )
          ) : null}
        </section>
      </main>
    </div>
  );
}
