import { FormEvent, useState, useEffect } from "react";
import { stashPendingAuthEvent, trackWorkspaceCreated } from "./analytics";
import {
  authCallbackUrl,
  continueWithEmailPassword,
  signInWithGoogle,
  type UtmParams,
} from "./auth/supabaseBrowser";
import {
  createWorkspace,
  persistSelectedWorkspaceId,
} from "./auth/workspaces";
import type { WorkspaceView } from "./auth/workspaceView";
import { SoftprobeWordmark } from "./brand/SoftprobeWordmark";
import { AccountDeletionPanel } from "./AccountDeletionPanel";

type Stage =
  | "access"
  | "noWorkspace"
  | "create"
  | "ready"
  | "invitation"
  | "request"
  | "requested";

type SignupViewProps = {
  onReady: (workspace: WorkspaceView) => void;
  initialStage?: Stage;
  inviteToken?: string;
  onDeleteAccount?: () => Promise<void>;
};

function GoogleIcon() {
  return (
    <svg viewBox="0 0 48 48" aria-hidden="true">
      <path fill="#FFC107" d="M43.6 20H24v8h11.3A12 12 0 1 1 32 15l5.7-5.6A20 20 0 1 0 44 24c0-1.3-.1-2.7-.4-4Z" />
      <path fill="#FF3D00" d="m6.3 14.7 6.6 4.8A12 12 0 0 1 32 15l5.7-5.6A20 20 0 0 0 6.3 14.7Z" />
      <path fill="#4CAF50" d="M24 44c5.2 0 9.9-2 13.4-5.2l-6.2-5.2A12 12 0 0 1 12.7 28l-6.5 5.1A20 20 0 0 0 24 44Z" />
      <path fill="#1976D2" d="M43.6 20H24v8h11.3a12 12 0 0 1-4.1 5.6l6.2 5.2C41.4 35.1 44 30 44 24c0-1.3-.1-2.7-.4-4Z" />
    </svg>
  );
}

function getUtmParams(): UtmParams {
  const params = new URLSearchParams(window.location.search);
  return {
    utm_source: params.get("utm_source") || undefined,
    utm_medium: params.get("utm_medium") || undefined,
    utm_campaign: params.get("utm_campaign") || undefined,
  };
}

export function SignupView({ onReady, initialStage = "access", inviteToken, onDeleteAccount }: SignupViewProps) {
  const [stage, setStage] = useState<Stage>(initialStage);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [workspaceName, setWorkspaceName] = useState("");
  const [workspace, setWorkspace] = useState<WorkspaceView | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [utmParams, setUtmParams] = useState<UtmParams>({});
  const inviteRedirect = inviteToken
    ? (() => {
        const url = new URL(authCallbackUrl());
        url.searchParams.set("invite", inviteToken);
        return url.toString();
      })()
    : undefined;

  useEffect(() => {
    setUtmParams(getUtmParams());
  }, []);

  async function onGoogle(): Promise<void> {
    setError("");
    setBusy(true);
    try {
      await signInWithGoogle(inviteRedirect, utmParams);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  async function onEmailPassword(e: FormEvent): Promise<void> {
    e.preventDefault();
    setError("");
    if (!email.trim() || !email.includes("@")) {
      setError("Enter a valid work email.");
      return;
    }
    if (!password) {
      setError("Enter your password.");
      return;
    }
    if (password.length < 8) {
      setError("Use a password with at least 8 characters.");
      return;
    }
    setBusy(true);
    try {
      const outcome = await continueWithEmailPassword(email.trim(), password, utmParams);
      stashPendingAuthEvent(outcome, "email");
      window.location.assign(inviteRedirect || authCallbackUrl());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setBusy(false);
    }
  }

  async function onCreate(e: FormEvent): Promise<void> {
    e.preventDefault();
    setError("");
    if (!workspaceName.trim()) {
      setError("Enter a workspace name.");
      return;
    }
    setBusy(true);
    try {
      const created = await createWorkspace(workspaceName.trim());
      trackWorkspaceCreated();
      setWorkspace(created);
      await persistSelectedWorkspaceId(created.id);
      setStage("ready");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div id="signupView" className="signup-view" aria-label="Softprobe signup">
      <main className="signup-shell">
        <div className="signup-brand">
          <SoftprobeWordmark />
        </div>

        <section className="signup-card" data-stage={stage}>
          {stage === "access" || stage === "invitation" ? (
            <div className="signup-stage">
              <div className="signup-kicker">
                {stage === "invitation" ? "Workspace invitation" : "Get started"}
              </div>
              <h1>
                {stage === "invitation"
                  ? "You’re invited to join a workspace"
                  : "Continue to Softprobe"}
              </h1>
              <p className="signup-lead">
                {stage === "invitation"
                  ? "Use the invited email address and a password. We’ll add you to the workspace automatically."
                  : "Enter your work email and password to sign in or create an account."}
              </p>
              <div className="signup-provider-list">
                <button type="button" className="signup-provider" disabled={busy} onClick={() => void onGoogle()}>
                  <GoogleIcon />
                  <span>Continue with Google</span>
                </button>
              </div>
              <div className="signup-divider">or</div>
              <form noValidate onSubmit={(e) => void onEmailPassword(e)}>
                <label className="signup-label" htmlFor="signupEmail">Work email</label>
                <input
                  id="signupEmail"
                  type="email"
                  className="signup-input"
                  autoComplete="email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  aria-describedby="signupAccessError"
                />
                <label className="signup-label" htmlFor="signupPassword">Password</label>
                <input
                  id="signupPassword"
                  type="password"
                  className="signup-input"
                  autoComplete="current-password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  aria-describedby="signupAccessError"
                />
                <div id="signupAccessError" className="signup-error" role="alert" aria-live="polite">
                  {error}
                </div>
                <button className="btn primary signup-primary" type="submit" disabled={busy}>
                  {busy ? "Please wait…" : "Continue"}
                </button>
              </form>
              {stage !== "invitation" ? (
                <>
                  <div className="signup-foot">
                    By continuing, you agree to the{" "}
                    <a href="https://softprobe.ai/terms" onClick={(e) => e.preventDefault()}>Terms</a>
                    {" "}and{" "}
                    <a href="https://softprobe.ai/privacy" onClick={(e) => e.preventDefault()}>Privacy Policy</a>.
                  </div>
                </>
              ) : null}
            </div>
          ) : null}

          {stage === "noWorkspace" ? (
            <div className="signup-stage">
              <button type="button" className="signup-back" onClick={() => setStage("access")}>
                ← Use another account
              </button>
              <div className="signup-kicker">No workspace found</div>
              <h1>Create a new workspace?</h1>
              <p className="signup-lead">
                We couldn’t find a Softprobe workspace for this account. You can create one instead.
              </p>
              <div className="signup-error" role="alert">{error}</div>
              <button
                type="button"
                className="btn primary signup-primary"
                disabled={busy}
                onClick={() => {
                  setStage("create");
                  setError("");
                }}
              >
                Create workspace
              </button>
            </div>
          ) : null}

          {stage === "create" ? (
            <div className="signup-stage">
              <button type="button" className="signup-back" onClick={() => setStage("access")}>
                ← Sign in another way
              </button>
              <div className="signup-kicker">Create workspace</div>
              <h1>Name your workspace</h1>
              <p className="signup-lead">This is where your team will review Agent activity and Findings.</p>
              <form noValidate onSubmit={(e) => void onCreate(e)}>
                <label className="signup-label" htmlFor="signupWorkspaceName">Workspace name</label>
                <input
                  id="signupWorkspaceName"
                  className="signup-input"
                  autoComplete="organization"
                  value={workspaceName}
                  onChange={(e) => setWorkspaceName(e.target.value)}
                  aria-describedby="signupCreateError"
                />
                <div id="signupCreateError" className="signup-error" role="alert" aria-live="polite">
                  {error}
                </div>
                <button className="btn primary signup-primary" type="submit" disabled={busy}>
                  {busy ? "Creating workspace…" : "Create workspace"}
                </button>
              </form>
              {initialStage === "create" && onDeleteAccount ? (
                <AccountDeletionPanel onDelete={onDeleteAccount} />
              ) : null}
            </div>
          ) : null}

          {stage === "request" || stage === "requested" ? (
            <div className="signup-stage">
              {stage === "requested" ? <div className="signup-ready-mark" aria-hidden="true">✓</div> : null}
              <div className="signup-kicker">{stage === "requested" ? "Request sent" : "Existing workspace"}</div>
              <h1>{stage === "requested" ? "Access requested" : "Request access to Acme Financial"}</h1>
              <p className="signup-lead">
                Request-access is not wired yet. Create your own workspace to continue.
              </p>
              <button type="button" className="btn primary signup-primary" onClick={() => setStage("create")}>
                Create workspace
              </button>
            </div>
          ) : null}

          {stage === "ready" && workspace ? (
            <div className="signup-stage">
              <div className="signup-ready-mark" aria-hidden="true">✓</div>
              <div className="signup-kicker">Workspace joined</div>
              <h1>{workspace.name} is ready</h1>
              <p className="signup-lead">Your workspace access is ready.</p>
              <button type="button" className="btn primary signup-primary" onClick={() => onReady(workspace)}>
                Open Softprobe
              </button>
            </div>
          ) : null}
        </section>
      </main>
    </div>
  );
}
