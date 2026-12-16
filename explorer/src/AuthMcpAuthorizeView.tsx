/**
 * MCP OAuth authorize UI at /oauth/authorize.
 * User signs in with Supabase, then approves; Worker mints the auth code.
 */
import { useEffect, useMemo, useState, type FormEvent } from "react";
import {
  exchangeAuthCode,
  getSession,
  signInWithEmailPassword,
  signInWithGoogle,
} from "./auth/supabaseBrowser";
import { useT } from "./i18n";

type AuthorizeQuery = {
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  code_challenge_method: string;
  state: string;
  resource: string;
  client_name: string;
};

function parseQuery(): AuthorizeQuery | { error: string } {
  const q = new URLSearchParams(window.location.search);
  const client_id = q.get("client_id")?.trim() || "";
  const redirect_uri = q.get("redirect_uri")?.trim() || "";
  const code_challenge = q.get("code_challenge")?.trim() || "";
  const code_challenge_method = (q.get("code_challenge_method") || "S256").trim();
  const state = q.get("state")?.trim() || "";
  const resource = q.get("resource")?.trim() || `${window.location.origin}/mcp`;
  const response_type = q.get("response_type")?.trim() || "code";
  if (response_type !== "code") return { error: "Only response_type=code is supported." };
  if (!client_id) return { error: "Missing client_id." };
  if (!redirect_uri) return { error: "Missing redirect_uri." };
  if (!code_challenge) return { error: "Missing code_challenge (PKCE required)." };
  return {
    client_id,
    redirect_uri,
    code_challenge,
    code_challenge_method,
    state,
    resource,
    client_name: q.get("client_name")?.trim() || "",
  };
}

export function AuthMcpAuthorizeView() {
  const t = useT();
  const parsed = useMemo(() => parseQuery(), []);
  const [error, setError] = useState("");
  const [status, setStatus] = useState<"working" | "need-login" | "ready" | "redirecting">(
    "working",
  );
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [accessToken, setAccessToken] = useState("");

  const queryOk = !("error" in parsed);

  useEffect(() => {
    if (!queryOk) {
      setError(parsed.error);
      setStatus("need-login");
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        let session = await exchangeAuthCode(window.location.href);
        if (!session?.access_token) session = await getSession();
        if (cancelled) return;
        if (!session?.access_token) {
          setStatus("need-login");
          return;
        }
        setAccessToken(session.access_token);
        setStatus("ready");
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
  }, [queryOk, parsed]);

  const redirectBack = `${window.location.origin}/oauth/authorize${window.location.search}`;

  async function onGoogle() {
    setError("");
    try {
      await signInWithGoogle(redirectBack);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function onEmail(e: FormEvent) {
    e.preventDefault();
    setError("");
    try {
      await signInWithEmailPassword(email.trim(), password);
      const session = await getSession();
      if (!session?.access_token) throw new Error("Sign-in did not produce a session.");
      setAccessToken(session.access_token);
      setStatus("ready");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function onApprove() {
    if (!queryOk || !accessToken) return;
    setError("");
    setStatus("redirecting");
    try {
      const res = await fetch("/oauth/complete", {
        method: "POST",
        headers: {
          authorization: `Bearer ${accessToken}`,
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          client_id: parsed.client_id,
          redirect_uri: parsed.redirect_uri,
          code_challenge: parsed.code_challenge,
          code_challenge_method: parsed.code_challenge_method,
          state: parsed.state || undefined,
          resource: parsed.resource,
        }),
      });
      const body = (await res.json()) as { redirect_url?: string; error_description?: string; error?: string };
      if (!res.ok || !body.redirect_url) {
        throw new Error(body.error_description || body.error || `Authorize failed (${res.status})`);
      }
      window.location.replace(body.redirect_url);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      setStatus("ready");
    }
  }

  async function onDeny() {
    if (!queryOk) return;
    setError("");
    try {
      const res = await fetch("/oauth/deny", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          client_id: parsed.client_id,
          redirect_uri: parsed.redirect_uri,
          state: parsed.state || undefined,
        }),
      });
      const body = (await res.json()) as {
        redirect_url?: string;
        error_description?: string;
        error?: string;
      };
      if (!res.ok || !body.redirect_url) {
        throw new Error(body.error_description || body.error || `Deny failed (${res.status})`);
      }
      window.location.replace(body.redirect_url);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const clientLabel = queryOk ? parsed.client_name || t("auth.codingAgent") : t("auth.codingAgent");

  return (
    <div className="signup-view" aria-label={t("auth.mcpAria")}>
      <main className="signup-shell">
        <section className="signup-card">
          <div className="signup-kicker">{t("nav.blackboxMcp")}</div>
          <h1>
            {status === "redirecting"
              ? t("auth.mcpRedirecting")
              : status === "ready"
                  ? t("auth.mcpAllowTitle")
                  : status === "need-login"
                    ? t("auth.cliNeedLogin")
                    : t("auth.mcpPreparing")}
          </h1>
          <p className="signup-lead">
            {status === "ready"
              ? t("auth.mcpAllowLead", { client: clientLabel })
              : status === "need-login"
                  ? t("auth.mcpLoginLead")
                  : t("auth.mcpConnecting")}
          </p>
          {error ? <p className="signup-error">{error}</p> : null}
          {status === "need-login" && queryOk ? (
            <>
              <button type="button" className="signup-primary" onClick={() => void onGoogle()}>
                {t("auth.google")}
              </button>
              <form className="signup-form" onSubmit={(e) => void onEmail(e)}>
                <label>
                  {t("auth.email")}
                  <input
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    required
                    autoComplete="email"
                  />
                </label>
                <label>
                  {t("auth.password")}
                  <input
                    type="password"
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    required
                    autoComplete="current-password"
                  />
                </label>
                <button type="submit" className="signup-secondary">{t("auth.loginBtn")}</button>
              </form>
            </>
          ) : null}
          {status === "ready" && queryOk ? (
            <div className="signup-actions" style={{ display: "flex", gap: "0.75rem", flexWrap: "wrap" }}>
              <button type="button" className="signup-primary" onClick={() => void onApprove()}>
                {t("auth.allow")}
              </button>
              <button type="button" className="signup-secondary" onClick={onDeny}>
                {t("auth.deny")}
              </button>
            </div>
          ) : null}
        </section>
      </main>
    </div>
  );
}
