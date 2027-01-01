const runId = /^[0-9a-f]{32}$/;
const bookmark = "blackbox.twright.destination";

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

export function currentTwrightUrl(): string | null {
  const p = new URLSearchParams(window.location.search);
  return p.get("twright") === "runs" ? twrightUrl(p.get("run"), window.location.hash) : null;
}

// OAuth uses the fragment for its own credentials. Keep the run selection in this tab.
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
  if (!path?.startsWith("/explorer?twright=runs")) return null;
  const url = new URL(path, window.location.origin);
  return twrightUrl(url.searchParams.get("run"), url.hash);
}
