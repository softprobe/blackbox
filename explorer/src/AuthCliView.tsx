/**
 * CLI / coding-agent login bridge.
 * login.py opens /auth/cli?port=N; this page completes Explorer sign-in and
 * redirects tokens to http://127.0.0.1:N/callback (loopback only).
 */
import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  exchangeAuthCode,
  getSession,
  signInWithEmailPassword,
  signInWithGoogle,
} from "./auth/supabaseBrowser";

function parseCliPort(): number | null {
  const raw = new URLSearchParams(window.location.search).get("port");
  if (!raw) return null;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 65535) return null;
  return n;
}

function cliRedirectUrl(port: number): string {
  return `${window.location.origin}/auth/cli?port=${port}`;
}

function loopbackCallbackUrl(port: number, params: Record<string, string>): string {
  const qs = new URLSearchParams(params);
  return `http://127.0.0.1:${port}/callback?${qs.toString()}`;
}

export function AuthCliView() {
  const port = useMemo(() => parseCliPort(), []);
  const [error, setError] = useState("");
  const [status, setStatus] = useState<"working" | "need-login" | "done">("working");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");

  useEffect(() => {
    if (port == null) {
      setError("Missing or invalid ?port= for CLI login.");
      setStatus("need-login");
      return;
    }

    let cancelled = false;
    (async () => {
      try {
        // Magic-link / OAuth may land here with tokens in the URL.
        let session = await exchangeAuthCode(window.location.href);
        if (!session?.access_token) {
          session = await getSession();
        }
        if (cancelled) return;
        if (!session?.access_token) {
          setStatus("need-login");
          return;
        }
        const expiresAt =
          typeof session.expires_at === "number" ? String(session.expires_at) : "";
        const target = loopbackCallbackUrl(port, {
          access_token: session.access_token,
          refresh_token: session.refresh_token || "",
          email: session.user?.email || "",
          ...(expiresAt ? { expires_at: expiresAt } : {}),
        });
        setStatus("done");
        window.location.replace(target);
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
          setStatus("need-login");
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [port]);

  async function onGoogle() {
    if (port == null) return;
    setError("");
    try {
      await signInWithGoogle(cliRedirectUrl(port));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function onEmail(e: FormEvent) {
    e.preventDefault();
    if (port == null) return;
    setError("");
    try {
      await signInWithEmailPassword(email.trim(), password);
      const session = await getSession();
      if (!session?.access_token) throw new Error("Sign-in did not produce a session.");
      const expiresAt = typeof session.expires_at === "number" ? String(session.expires_at) : "";
      const target = loopbackCallbackUrl(port, {
        access_token: session.access_token,
        refresh_token: session.refresh_token || "",
        email: session.user?.email || "",
        ...(expiresAt ? { expires_at: expiresAt } : {}),
      });
      setStatus("done");
      window.location.replace(target);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="signup-view" aria-label="CLI sign-in">
      <main className="signup-shell">
        <section className="signup-card">
          <div className="signup-kicker">Coding agent login</div>
          <h1>
            {status === "done"
              ? "Returning to your terminal…"
              : status === "need-login"
                  ? "Sign in to Softprobe"
                  : "Preparing CLI login…"}
          </h1>
          <p className="signup-lead">
            {status === "need-login"
                ? "Sign in so your coding agent can read Blackbox Sessions in Explorer."
                : "Completing Blackbox login for your local skill."}
          </p>
          {error ? <p className="signup-lead" role="alert">{error}</p> : null}
          {status === "need-login" && port != null ? (
            <>
              <button type="button" className="btn primary signup-primary" onClick={() => void onGoogle()}>
                Continue with Google
              </button>
              <form className="signup-form" onSubmit={(ev) => void onEmail(ev)}>
                <label>
                  Email
                  <input
                    type="email"
                    autoComplete="email"
                    value={email}
                    onChange={(ev) => setEmail(ev.target.value)}
                    required
                  />
                </label>
                <label>
                  Password
                  <input
                    type="password"
                    autoComplete="current-password"
                    value={password}
                    onChange={(ev) => setPassword(ev.target.value)}
                    required
                  />
                </label>
                <button type="submit" className="btn signup-primary">Log in</button>
              </form>
            </>
          ) : null}
        </section>
      </main>
    </div>
  );
}
