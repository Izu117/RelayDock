/** Scenes whose dedicated views were retired. They still open the work board, and only they get the one-time notice. */
export const legacyScenes: readonly string[] = ["2d", "v1", "v2", "studio"];

/** The two layouts of the office page: the work board (default) and the signal flow map (`?view=map`). */
export type OfficeView = "board" | "map";
export type Route = { page: "runner" | "board"; legacy: string | null; view: OfficeView };

/**
 * The page for a URL search string. The runner flags win over any scene; everything else is the office page, including
 * `/`, `?scene=board` and unknown values. The first scene value decides, as before. `?view=map` opens the flow map
 * layout of the same page; any other view value is the board. The URL is never rewritten here.
 */
export function routeFor(search: string): Route {
  const query = new URLSearchParams(search);
  if (query.has("phase4a-runner") || query.has("phase4a-smoke")) return { page: "runner", legacy: null, view: "board" };
  const scene = query.get("scene") ?? "";
  return { page: "board", legacy: legacyScenes.includes(scene) ? scene : null, view: query.get("view") === "map" ? "map" : "board" };
}

/** The search string for `view`, keeping every other parameter as it is. */
export function searchForView(search: string, view: OfficeView): string {
  const query = new URLSearchParams(search);
  if (view === "map") query.set("view", "map");
  else query.delete("view");
  const text = query.toString();
  return text ? "?" + text : "";
}
