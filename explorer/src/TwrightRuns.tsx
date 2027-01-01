import { useEffect, useRef, useState } from "react";
import type { WorkspaceView } from "./auth/workspaceView";
import { workerAuthBearer } from "./auth/workspaces";
import { currentTwrightUrl, openQa, twrightUrl } from "./twrightRoute";

const root = "/qa/workspace";

export function useTwrightAvailability(signedIn: boolean) {
  const [available, setAvailable] = useState<boolean | null>(null);
  useEffect(() => {
    if (!signedIn) return;
    const controller = new AbortController();
    fetch(root + "/available", { signal: controller.signal, redirect: "error" })
      .then((r) => setAvailable(r.status === 204 && r.headers.get("X-Twright") === "available"))
      .catch(() => { if (!controller.signal.aborted) setAvailable(false); });
    return () => controller.abort();
  }, [signedIn]);
  return signedIn && available;
}

export interface ReviewTarget {
  repository:string; ref:string; head:string; base:string; label:string; kind:"pr"; saved:boolean; draft:boolean;
}

// Watch brings its own document and styles. Explorer owns authentication and history.
type Dashboard = Window & {
  mountTwright: (host: {
    request: (path: string, init?: RequestInit) => Promise<Response>;
    launch: boolean;
    review?: ReviewTarget;
    cancelReview: () => void;
    href: typeof twrightUrl;
    location: () => URL;
    navigate: (url: string, replace: boolean) => void;
  }) => () => void;
};

export async function twrightRequest(workspaceId: string, path: string, init: RequestInit, signal: AbortSignal) {
  const write = init.method === "POST";
  const allowed = write
    ? /^\/api\/(?:qa\/(?:start|stop)|library)$/
    : /^\/(api\/(qa|runs(\/[a-f0-9]{32})?)|watch\/[a-f0-9]{64}\.webm)$/;
  if (!allowed.test(path) || (!write && init.method && init.method !== "GET")) throw Error("Invalid Twright request");
  const token = await workerAuthBearer();
  if (!token) return new Response(null, { status: 401 });
  return fetch(root + path, {
    headers: {
      Authorization: "Bearer " + token,
      "X-Workspace-Id": workspaceId,
      ...(write ? { "Content-Type": "application/json" } : {}),
    },
    method: write ? "POST" : "GET",
    body: write ? init.body : undefined,
    signal,
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
  });
}

export function TwrightRuns({ workspace, available, review }: { workspace: WorkspaceView; available: boolean | null; review?: ReviewTarget }) {
  const [error, setError] = useState<number>();
  const dispose = useRef<() => void>();
  useEffect(() => {
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) window.location.reload();
    };
    window.addEventListener("pageshow", restore);
    return () => {
      window.removeEventListener("pageshow", restore);
      dispose.current?.();
    };
  }, []);

  function attach(frame: HTMLIFrameElement) {
    dispose.current?.();
    const dashboard = frame.contentWindow as Dashboard;
    const controller = new AbortController();
    const { signal } = controller;
    dispose.current = () => controller.abort();
    async function request(path: string, init: RequestInit = {}) {
      const response = await twrightRequest(workspace.id, path, init, signal);
      const operatorOnly = path.startsWith("/api/qa") && workspace.role === "member";
      if (!signal.aborted && (response.status === 401 || (response.status === 403 && !operatorOnly))) {
        controller.abort();
        setError(response.status);
      }
      return response;
    }
    try {
      const restore = dashboard.mountTwright({
        request,
        review,
        cancelReview() {
          if (review && !signal.aborted) openQa("pulls", {repo:review.repository, pr:review.ref});
        },
        launch: new URLSearchParams(location.search).has("launch"),
        href: twrightUrl,
        location: () => new URL(currentTwrightUrl() ?? twrightUrl(), location.origin),
        navigate(url, replace) {
          if (signal.aborted || !currentTwrightUrl()) return;
          const path = new URL(url, location.origin);
          const next = twrightUrl(path.searchParams.get("run"), path.hash);
          history[replace ? "replaceState" : "pushState"](null, "", next);
        },
      });
      window.addEventListener("pagehide", () => {
        frame.hidden = true;
        controller.abort();
      }, { signal });
      window.addEventListener("popstate", () => { if (currentTwrightUrl()) restore(); }, { signal });
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) void request("/api/runs").catch(() => {});
      }, { signal });
    } catch {
      controller.abort();
      setError(503);
    }
  }

  if (available === null) return <div className="twright-status" role="status">Loading Twright…</div>;
  if (error === 403) return (
    <section className="twright-status" role="alert">
      <h2>Twright runs are unavailable in this workspace</h2>
      <p>Switch workspaces using the sidebar or ask the workspace owner for access.</p>
    </section>
  );
  if (!available || error) return (
    <section className="twright-status" role="alert">
      <h2>{error === 401 ? "Your Blackbox session has expired" : "Twright is unavailable"}</h2>
      <button type="button" className="btn" onClick={() => window.location.reload()}>Reload Blackbox</button>
    </section>
  );
  return (
    <iframe className="twright-runs" title="Twright test runs" src={root + "/runs"}
      referrerPolicy="no-referrer" onLoad={(event) => attach(event.currentTarget)} />
  );
}
