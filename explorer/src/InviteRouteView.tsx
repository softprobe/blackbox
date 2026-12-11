import { useEffect, useState } from "react";
import { getSession, signOut } from "./auth/supabaseBrowser";
import { acceptWorkspaceInvite } from "./auth/workspaces";
import type { WorkspaceView } from "./auth/workspaceView";
import { SignupView } from "./SignupView";

type InviteRouteViewProps = {
  token: string;
  onReady: (workspace: WorkspaceView) => void;
};

export function InviteRouteView({ token, onReady }: InviteRouteViewProps) {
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
        window.history.replaceState({}, "", "/");
        onReady(workspace);
      } catch (err) {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "Unable to accept this invitation");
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
    <div className="signup-view" aria-label="Workspace invitation">
      <main className="signup-shell">
        <section className="signup-card">
          <div className="signup-kicker">Workspace invitation</div>
          <h1>{state === "checking" ? "Joining workspace…" : "Unable to join workspace"}</h1>
          <p className="signup-lead">
            {state === "checking" ? "Checking your sign-in and invitation." : error}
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
                  Sign in with another account
                </button>
              ) : null}
              <button type="button" className="btn ghost signup-secondary" onClick={() => { window.location.href = "/"; }}>
                Back to Softprobe
              </button>
            </div>
          ) : null}
        </section>
      </main>
    </div>
  );
}
