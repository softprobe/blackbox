const runId = /^[0-9a-f]{32}$/;
const bookmark = "blackbox.twright.destination";

export const twrightPages = {
  pulls: "Pull requests", flows: "Test flows", runs: "Runs",
  repositories: "Repositories", connections: "Connections",
};
export type TwrightPage = keyof typeof twrightPages;
export type Selection = Partial<Record<"repo" | "ref" | "sha" | "path" | "result" | "pr" | "changes" | "launch", string>>;
export function twrightPage(params = new URLSearchParams(location.search)): TwrightPage | null {
  const tab = params.get("twright");
  return tab && Object.hasOwn(twrightPages, tab) ? tab as TwrightPage : null;
}

export function twrightUrl(id?: string | null, hash = ""): string {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const selection = new URLSearchParams();
  for (const key of ["case", "attempt", "tab", "file", "live"]) {
    const value = params.get(key);
    if (value && /^[a-z0-9 -]{1,40}$/.test(value)) selection.set(key, value);
  }
  return "/explorer?twright=runs" + (id && runId.test(id) ? "&run=" + id : "")
    + (selection.size ? "#" + selection : "");
}

export function qaUrl(page: TwrightPage, values: Selection = {}) {
  const params = new URLSearchParams({ twright: page });
  for (const [key, value] of Object.entries(values)) if (value) params.set(key, value);
  return "/explorer?" + params;
}

export function openQa(page: TwrightPage, values: Selection = {}, replace = false) {
  const next = qaUrl(page, values);
  if (location.pathname + location.search + location.hash === next) return;
  history[replace ? "replaceState" : "pushState"](null, "", next);
  window.dispatchEvent(new PopStateEvent("popstate"));
}

function destination(url: URL): string | null {
  const p = url.searchParams;
  const page = twrightPage(p);
  if (!page) return null;
  if (page === "runs" && (p.has("run") || url.hash)) return twrightUrl(p.get("run"), url.hash);
  const values: Selection = {};
  for (const key of ["repo", "ref", "sha", "path", "result", "pr", "changes", "launch"] as const) {
    const value = p.get(key);
    if (value && value.length <= 1024 && !/[\u0000-\u001f]/.test(value)) values[key] = value;
  }
  return qaUrl(page, values);
}

export function currentTwrightUrl(): string | null {
  return destination(new URL(window.location.href));
}

// OAuth uses the fragment for its own credentials. Keep the selection in this tab.
export function rememberTwrightRun(): void {
  const path = currentTwrightUrl();
  try {
    if (path) sessionStorage.setItem(bookmark, path);
    else sessionStorage.removeItem(bookmark);
  } catch { /* Storage may be disabled. Allow Blackbox login to continue. */ }
}

export function takeTwrightRun(): string | null {
  let path;
  try {
    path = sessionStorage.getItem(bookmark);
    sessionStorage.removeItem(bookmark);
  } catch { return null; }
  if (!path?.startsWith("/explorer?twright=")) return null;
  return destination(new URL(path, window.location.origin));
}

export function openLive(id:string) {
  history.pushState(null, "", twrightUrl(null, "#live="+id));
  window.dispatchEvent(new PopStateEvent("popstate"));
}
