export type ExplorerTheme = "light" | "dark" | null;

export const THEME_STORAGE_KEY = "softprobe.explorer.theme.v1";

export function loadStoredTheme(): ExplorerTheme {
  try {
    const v = localStorage.getItem(THEME_STORAGE_KEY);
    return v === "light" || v === "dark" ? v : null;
  } catch {
    return null;
  }
}

export function saveStoredTheme(theme: ExplorerTheme): void {
  try {
    if (theme) localStorage.setItem(THEME_STORAGE_KEY, theme);
    else localStorage.removeItem(THEME_STORAGE_KEY);
  } catch {
    /* ignore quota / private mode */
  }
}

/**
 * Apply `data-theme` to both `<html>` (`document.documentElement`) and `.spd` (`<body>`).
 *
 * - `<html>` drives root `color-scheme` (scrollbars/native controls) and `html[data-theme=...]` selectors.
 * - `.spd` declares `color-scheme: light dark` and resolves `light-dark()` tokens, so it must also carry
 *   `data-theme` to override inherited OS dark/light preference in both directions.
 */
export function applyThemeAttribute(theme: ExplorerTheme, doc: Document = document): void {
  const targets = new Set<Element>();
  if (doc.documentElement) targets.add(doc.documentElement);
  const spd = doc.querySelector(".spd") ?? doc.body;
  if (spd) targets.add(spd);
  for (const el of targets) {
    if (theme) el.setAttribute("data-theme", theme);
    else el.removeAttribute("data-theme");
  }
}
