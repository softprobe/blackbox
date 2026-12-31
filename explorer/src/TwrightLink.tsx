import { useEffect, useState } from "react";
import { getSession } from "./auth/supabaseBrowser";
import { SignupView } from "./SignupView";

type Link = { login:string; id:number; account:string };

export function TwrightLink() {
  const [incoming, setIncoming] = useState<Link>();
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);
  const [signIn, setSignIn] = useState(false);

  async function connect(consent?: Link, signal?: AbortSignal) {
    try {
      setBusy(true);
      const session = await getSession();
      if (signal?.aborted) return;
      if (!session) {
        setSignIn(true);
        return;
      }
      const response = await fetch("/qa/auth/link", {
        method: "POST",
        redirect: "error",
        headers: {
          Authorization: "Bearer " + session.access_token,
          ...(consent ? { "X-Twright-Link": String(consent.id) } : {}),
        },
        signal,
      });
      if (response.status === 409 && !consent) {
        const { id, login } = await response.json();
        setIncoming({ id, login, account: session.user.email || session.user.id });
        return;
      }
      if (!response.ok) throw Error();
      const { location } = await response.json();
      if (!location.startsWith("/qa/") || new URL(location, window.location.origin).origin !== window.location.origin) throw Error();
      window.location.replace(location);
    } catch {
      if (!signal?.aborted) setError(true);
    } finally {
      if (!signal?.aborted) setBusy(false);
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    void connect(undefined, controller.signal);
    return () => controller.abort();
  }, []);

  if (signIn) return <SignupView twright onReady={() => window.location.replace("/explorer?twright=link")} />;
  return (
    <div className="signup-view">
      <main className="signup-shell">
        <section className="signup-card">
          <div className="signup-kicker">Twright by Blackbox</div>
          {error ? <>
            <h1>Unable to connect this account</h1>
            <p>Sign in to the linked Blackbox account or start again from the original GitHub link.</p>
            <a href="/qa/connect">Start again</a>
          </> : incoming ? <>
            <h1>Connect your GitHub account</h1>
            <p>Link GitHub <strong>@{incoming.login}</strong> with Blackbox <strong>{incoming.account}</strong> to open your authorized PR reviews.</p>
            <button type="button" className="btn primary signup-primary" disabled={busy} onClick={() => void connect(incoming)}>Connect my GitHub account</button>
            <a href="/explorer">Cancel</a>
          </> : <h1>Checking access…</h1>}
        </section>
      </main>
    </div>
  );
}
