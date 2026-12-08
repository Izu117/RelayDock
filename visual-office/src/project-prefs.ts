import { roomsFor } from "./office-rooms.ts";
import type { OfficeSnapshot } from "./office-snapshot.ts";

/**
 * Which projects the owner has muted on this browser. Only project ids are stored. Muting is a view filter: the watcher
 * keeps reading every project and the snapshot passed in is never changed.
 */
export const MUTED_PROJECTS_KEY = "relaydock-muted-projects";
const MAX_MUTED = 64;
const PROJECT_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

const validIds = (ids: Iterable<unknown>): string[] =>
  [...new Set([...ids].filter((id): id is string => typeof id === "string" && PROJECT_ID.test(id)))].slice(0, MAX_MUTED);

type Storage = Pick<globalThis.Storage, "getItem" | "setItem" | "removeItem">;
const storage = (): Storage | null => {
  try { return globalThis.localStorage ?? null; } catch { return null; }
};

export function savedMutedProjects(): ReadonlySet<string> {
  try {
    const value: unknown = JSON.parse(storage()?.getItem(MUTED_PROJECTS_KEY) ?? "[]");
    return new Set(Array.isArray(value) ? validIds(value) : []);
  } catch { return new Set(); }
}

export function saveMutedProjects(ids: Iterable<string>): void {
  try {
    const list = validIds(ids);
    if (list.length) storage()?.setItem(MUTED_PROJECTS_KEY, JSON.stringify(list));
    else storage()?.removeItem(MUTED_PROJECTS_KEY);
  } catch { /* private mode: the choice lasts for this page only */ }
}

/** The muted ids that apply to `allIds`. At least one project always stays tracked: if all are muted, the first returns. */
export function effectiveMuted(allIds: readonly string[], muted: ReadonlySet<string>): ReadonlySet<string> {
  const hidden = new Set(allIds.filter((id) => muted.has(id)));
  if (allIds.length && allIds.every((id) => hidden.has(id))) hidden.delete(allIds[0]);
  return hidden;
}

/**
 * The snapshot without muted projects. The filtered copy always carries its own room list (`replaceCatalog`), because
 * otherwise roomsFor() would put a muted built-in room back.
 */
export function filterMutedSnapshot(snapshot: OfficeSnapshot | null, muted: ReadonlySet<string>): OfficeSnapshot | null {
  if (!snapshot || muted.size === 0) return snapshot;
  const rooms = roomsFor(snapshot).filter((room) => room.watchKey);
  const hidden = effectiveMuted(rooms.map((room) => room.id), muted);
  if (hidden.size === 0) return snapshot;
  const { activity } = snapshot;
  return {
    ...snapshot,
    desks: Object.fromEntries(Object.entries(snapshot.desks).filter(([id]) => !hidden.has(id))),
    catalog: rooms.filter((room) => !hidden.has(room.id))
      .map((room) => snapshot.catalog?.find((entry) => entry.id === room.id) ?? { id: room.id, name: room.name }),
    replaceCatalog: true,
    ...(activity ? { activity: { ...activity, events: activity.events.filter((event) => !hidden.has(event.project)) } } : {}),
  };
}
