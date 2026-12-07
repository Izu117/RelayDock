import { rooms, type RoomConfig } from "./office-rooms.ts";
import { boardRooms } from "./board-model.ts";
import type { Connection, OfficeSnapshot } from "./office-snapshot.ts";
import { localWorkspace, windowsWorkspace } from "./workspace-path.mjs";

/**
 * Pure helpers behind the detail panel's copy buttons and the pending-gate pill. No DOM, no clipboard, no writes: the
 * page copies what these return. The catalog supplies all project metadata.
 */
type Catalog = readonly NonNullable<OfficeSnapshot["catalog"]>[number][];
const projectIn = (projectId: string, catalog?: Catalog) => catalog?.find((entry) => entry.id === projectId);
export const workspacePath = (projectId: string, catalog?: Catalog): string | null => projectIn(projectId, catalog)?.root ?? null;
export const brainName = (projectId: string, catalog?: Catalog): string | null => {
  const name = projectIn(projectId, catalog)?.brain;
  return name && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name) ? name : null;
};

/** The three-line session opening from HANDOVER_PROTOCOL.md, for this project's Shared Brain records. */
export function sessionStartPrompt(projectId: string, catalog?: Catalog, brainRoot?: string): string | null {
  const name = brainName(projectId, catalog);
  const root = localWorkspace(brainRoot);
  if (!root || !name) return null;
  const separator = windowsWorkspace(root) ? "\\" : "/";
  return [
    `Read ${root}${separator}BRAIN_INDEX.md, then GLOBAL_RULES.md if needed.`,
    `Open only handoffs/${name}.md and projects/${name}.md for the current workspace.`,
    "Keep the Owner gates and update the project snapshot per HANDOVER_PROTOCOL.md.",
  ].join("\n");
}

/** A project-scoped prompt for the Owner to paste into their session. */
export function compactPrompt(projectId: string, catalog?: Catalog, brainRoot?: string): string | null {
  const name = brainName(projectId, catalog);
  const root = localWorkspace(brainRoot);
  if (!root || !name) return null;
  const skill = [root, "skills", "compact-all", "SKILL.md"].join(windowsWorkspace(root) ? "\\" : "/");
  return [
    `Read ${skill}.`,
    `Apply /compact-all to the ${name} project only, and its snapshot handoffs/${name}.md.`,
    "Keep the Owner gates and the project handoff process.",
  ].join("\n");
}

/** Board-order ids of the projects whose Shared Brain note lists at least one pending gate. */
export function pendingGateProjects(list: readonly RoomConfig[], snapshot: OfficeSnapshot | null): string[] {
  return boardRooms(list).filter((room) => (snapshot?.desks[room.watchKey!]?.sharedBrain?.gates?.length ?? 0) > 0).map((room) => room.id);
}

/** The pill navigates only on connected data: a stale, unavailable or not-yet-read snapshot never drives gate navigation. */
export const gatePillEnabled = (connection: Connection, pendingCount: number): boolean => connection === "connected" && pendingCount > 0;

/** The next project with pending gates after `currentId`, wrapping around; null when none has any. */
export function nextPendingGateProject(list: readonly RoomConfig[] = rooms, snapshot: OfficeSnapshot | null, currentId: string): string | null {
  const pending = new Set(pendingGateProjects(list, snapshot));
  if (!pending.size) return null;
  const order = boardRooms(list).map((room) => room.id);
  const start = order.indexOf(currentId);
  for (let step = 1; step <= order.length; step++) {
    const id = order[(start + step + order.length) % order.length];
    if (pending.has(id)) return id;
  }
  return null;
}
