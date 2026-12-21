import { currentExplorerPath } from "./blackboxAgentSetup";
import { useEffect, useRef, useState } from "react";
import { getSession, signOut } from "./auth/supabaseBrowser";
import { acceptWorkspaceInvite } from "./auth/workspaces";
import type { WorkspaceView } from "./auth/workspaceView";
import { useT } from "./i18n";
import { SignupView } from "./SignupView";

type InviteRouteViewProps = {
  token: string;
  onReady: (workspace: WorkspaceView) => void;
};

export function InviteRouteView({ token, onReady }: InviteRouteViewProps) {
  const t = useT();
  const tRef = useRef(t);
  tRef.current = t;
  const [state, setState] = useState<"checking" | "signin" | "error">("checking");
  const [error, setError] = useState("");
  const [switchAccount, setSwitchAccount] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const session = await getSession();
      if (cancelled) return;
      if (!session?.access_token) {
        setState("signin");
        return;
      }
      try {
        const workspace = await acceptWorkspaceInvite(token, session.access_token);
        if (cancelled) return;
        window.history.replaceState({}, "", currentExplorerPath());
        onReady(workspace);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : tRef.current("auth.invErr"));
        setSwitchAccount(/different email|invited account/i.test(err instanceof Error ? err.message : ""));
        setState("error");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [token, onReady]);

  if (state === "signin") {
    return <SignupView initialStage="invitation" inviteToken={token} onReady={onReady} />;
  }

  return (
    <div className="signup-view" aria-label={t("auth.kickerInvite")}>
      <main className="signup-shell">
        <section className="signup-card">
          <div className="signup-kicker">{t("auth.kickerInvite")}</div>
          <h1>{state === "checking" ? t("auth.invJoining") : t("auth.invFailed")}</h1>
          <p className="signup-lead">
            {state === "checking" ? t("auth.invChecking") : error}
          </p>
          {state === "error" ? (
            <div className="signup-provider-list">
              {switchAccount ? (
                <button
                  type="button"
                  className="btn primary signup-primary"
                  onClick={() => {
                    void signOut().then(() => {
                      setError("");
                      setState("signin");
                    });
                  }}
                >
                  {t("auth.switchAccount")}
                </button>
              ) : null}
              <button type="button" className="btn ghost signup-secondary" onClick={() => { window.location.href = currentExplorerPath(); }}>
                {t("auth.backSoftprobe")}
              </button>
            </div>
          ) : null}
        </section>
      </main>
    </div>
  );
}
