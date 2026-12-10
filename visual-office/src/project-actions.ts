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

/** A rough size for prompt text, at about four characters per token. No model is called. */
export function estimateTokens(text: string): number {
  return text.trim() ? Math.max(1, Math.ceil(text.trim().length / 4)) : 0;
}

/** One line of free text: no line breaks and no em-dashes, so a note cannot reshape the pack. */
const oneLine = (text: string): string => text.replace(/\u{2014}/gu, "-").replace(/\s+/g, " ").trim();
const cap = (text: string, max = 240): string => (text.length > max ? `${text.slice(0, max - 3).trimEnd()}...` : text);

/**
 * A compact handoff pack for a fresh chat, built only from the current snapshot, with or without a Shared Brain.
 * Null until a snapshot has arrived.
 */
export function resumePackPrompt(room: Pick<RoomConfig, "id" | "name" | "watchKey">, snapshot: OfficeSnapshot | null): string | null {
  if (!snapshot || !room?.id) return null;
  const desk = snapshot.desks[room.watchKey ?? room.id];
  const lines = [`# Resume: ${oneLine(room.name)} (fresh session; do not re-scan the whole repo)`];

  const workspace = localWorkspace(workspacePath(room.id, snapshot.catalog));
  if (workspace) lines.push(`Workspace: ${workspace}`);

  const { headSha, dirtyCount, aheadCount } = desk?.brainHygiene ?? {};
  const git = [
    headSha ? `HEAD ${headSha}` : "",
    dirtyCount === 0 ? "clean" : dirtyCount ? `${dirtyCount} uncommitted` : "",
    aheadCount ? `ahead ${aheadCount}` : "",
  ].filter(Boolean);
  if (git.length) lines.push(`Git: ${git.join(", ")}`);

  const lanes = (desk?.lanes ?? []).filter((lane) => lane.status === "running" || lane.status === "recent").slice(0, 5).map((lane) => {
    const workers = lane.workers && lane.workers > 1 ? ` x${lane.workers}` : "";
    const note = lane.activity ? ` (${oneLine(lane.activity)})` : lane.status === "recent" ? " (recent)" : "";
    return `${oneLine(lane.name)}${workers}${note}`;
  });
  if (lanes.length) lines.push(`Lanes: ${lanes.join(", ")}`);

  const brain = desk?.sharedBrain;
  if (brain?.status) lines.push(`Status: ${cap(oneLine(brain.status))}`);
  if (brain?.gates?.length) lines.push("Pending gates:", ...brain.gates.slice(0, 3).map((gate) => `- ${cap(oneLine(gate))}`));
  if (brain?.nextSteps?.length) lines.push("Next steps:", ...brain.nextSteps.slice(0, 3).map((step, i) => `${i + 1}. ${cap(oneLine(step))}`));

  const name = brainName(room.id, snapshot.catalog);
  const root = localWorkspace(snapshot.brainRoot);
  if (name && root) lines.push(`Handoff: ${[root, "handoffs", `${name}.md`].join(windowsWorkspace(root) ? "\\" : "/")}`);

  lines.push("Start directly on the next step or my instruction below. Read only the files you need to edit.");
  return lines.join("\n");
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
