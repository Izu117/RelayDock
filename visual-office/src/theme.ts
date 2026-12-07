/**
 * Light / dark theme for the office page. `?theme=dark|light` wins (bookmarks and deterministic QA), then the saved
 * preference, then light. Only the theme choice is stored; nothing else about the page is persisted.
 */
export type Theme = "light" | "dark";
export const THEME_KEY = "izu-office-theme";

const asTheme = (value: string | null | undefined): Theme | null => (value === "dark" || value === "light" ? value : null);

export function resolveTheme(search: string, saved: string | null | undefined): Theme {
  return asTheme(new URLSearchParams(search).get("theme")) ?? asTheme(saved) ?? "light";
}

/** The search string with `theme` rewritten only when the URL already pins one, so a toggle never leaves a stale override. */
export function searchForTheme(search: string, theme: Theme): string {
  const query = new URLSearchParams(search);
  if (!query.has("theme")) return search;
  query.set("theme", theme);
  return "?" + query.toString();
}

type Storage = Pick<globalThis.Storage, "getItem" | "setItem">;
const storage = (): Storage | null => {
  try { return globalThis.localStorage ?? null; } catch { return null; }
};

export function savedTheme(): string | null {
  try { return storage()?.getItem(THEME_KEY) ?? null; } catch { return null; }
}

export function saveTheme(theme: Theme): void {
  try { storage()?.setItem(THEME_KEY, theme); } catch { /* private mode: the choice lasts for this page only */ }
}

export function applyTheme(theme: Theme, root: HTMLElement = document.documentElement): void {
  root.dataset.theme = theme;
}
