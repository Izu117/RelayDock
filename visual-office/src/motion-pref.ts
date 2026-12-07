/**
 * The flow map's explicit "Turn beams on" opt-in, for machines whose system asks for reduced motion. `?motion=on|off`
 * wins (bookmarks and deterministic QA), then the saved choice, then off (the system preference decides). Only an opt-in
 * is stored; turning it off removes the key, so the page returns to the system default.
 */
export const MOTION_KEY = "izu-office-motion";

const asOverride = (value: string | null): boolean | null => (value === "on" ? true : value === "off" ? false : null);

export function resolveMotionOverride(search: string, saved: string | null | undefined): boolean {
  return asOverride(new URLSearchParams(search).get("motion")) ?? saved === "on";
}

/** The search string with `motion` rewritten only when the URL already pins one, so a toggle never leaves a stale override. */
export function searchForMotion(search: string, on: boolean): string {
  const query = new URLSearchParams(search);
  if (!query.has("motion")) return search;
  query.set("motion", on ? "on" : "off");
  return "?" + query.toString();
}

type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;
const storage = (): Storage | null => {
  try { return globalThis.localStorage ?? null; } catch { return null; }
};

export function savedMotionOverride(): string | null {
  try { return storage()?.getItem(MOTION_KEY) ?? null; } catch { return null; }
}

export function saveMotionOverride(on: boolean): void {
  try {
    if (on) storage()?.setItem(MOTION_KEY, "on");
    else storage()?.removeItem(MOTION_KEY);
  } catch { /* private mode: the choice lasts for this page only */ }
}

/** Mirrors the opt-in on the root so page-wide micro-motions (motion-craft.css) also run when the system asks for reduced motion. */
export function applyMotionOverride(on: boolean, root: HTMLElement = document.documentElement): void {
  if (on) root.dataset.motionOverride = "true";
  else delete root.dataset.motionOverride;
}
