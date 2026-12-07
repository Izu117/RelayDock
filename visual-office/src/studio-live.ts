import { deskRoles, type Connection, type Desk, type DeskState, type Handoff, type OfficeSnapshot, type Roles } from "./office-snapshot.ts";
import type { RoomConfig } from "./office-rooms.ts";
import { claudeActivityText } from "./claude-activity.ts";

/** Shared wording of the watcher snapshot for the work board (the filename is kept to avoid churn). No DOM, no selection: a room's state depends only on its own desk. */
export type RoomState = DeskState | "unknown" | "unassigned";

export const connectionText: Record<Connection, string> = {
  connecting: "Connecting",
  connected: "Connected",
  stale: "Stale data",
  unavailable: "Data unavailable",
};
const stateText: Record<Exclude<DeskState, "running">, string> = {
  quiet: "Quiet",
  recent: "Recent activity",
  partial: "Incomplete data",
};

/** Active roles in display order, using the same model families and activity labels as the flow map. */
export function activeRoles(roles: Roles | undefined): { short: string; activity?: string }[] {
  if (!roles) return [];
  const { neon, claude, codex, extras } = roles;
  const active: { short: string; activity?: string }[] = [];
  if (neon.active) active.push({ short: "Neon", activity: neon.focus });
  if (claude.active || claude.workers > 0) {
    const family = /^(?:claude-)?(opus|sonnet|haiku)(?:$|-)/i.exec(claude.model ?? "")?.[1];
    const short = family ? family[0].toUpperCase() + family.slice(1).toLowerCase() : "Claude";
    active.push({ short, activity: claude.activity });
  }
  if (codex.active) active.push({ short: "Codex", activity: codex.activity });
  for (const { active: running, short, activity } of extras ?? []) {
    if (running) active.push({ short, activity });
  }
  return active;
}

/** An unassigned room never reads the watcher; only a connected snapshot can show activity. */
export function roomState(room: RoomConfig, connection: Connection, snapshot: OfficeSnapshot | null): RoomState {
  if (!room.watchKey) return "unassigned";
  const desk = snapshot?.desks[room.watchKey];
  if (connection !== "connected" || !desk) return "unknown";
  return desk.state === "running" || activeRoles(deskRoles(desk)).length ? "running" : desk.state;
}

const count = (value: number, atLeast: boolean | undefined) => (atLeast ? "At least " : "") + value;

/** "N subagents running", "N delegations running" or both. A delegation-only run never says agent. */
function runningLine(desk: Desk): string {
  const parts: string[] = [];
  if (desk.workers) parts.push(`${count(desk.workers, desk.atLeast?.workers)} ${desk.workers === 1 ? "subagent" : "subagents"}`);
  if (desk.delegations) parts.push(`${count(desk.delegations, desk.atLeast?.delegations)} ${desk.delegations === 1 ? "delegation" : "delegations"}`);
  return parts.length ? parts.join(" · ") + " running" : "Running task";
}

export function stateLine(room: RoomConfig, connection: Connection, snapshot: OfficeSnapshot | null): string {
  const state = roomState(room, connection, snapshot);
  if (state === "unassigned") return "No project selected";
  if (state === "unknown") return connection === "stale" ? "Stale data" : connection === "connecting" ? "Waiting for data" : "Data unavailable";
  if (state !== "running") return stateText[state];
  const desk = snapshot!.desks[room.watchKey!];
  if (desk.state === "running") return runningLine(desk);
  const roles = activeRoles(deskRoles(desk));
  return (roles.length >= 3 ? `${roles.length} agents` : roles.map(({ short }) => short).join(" · ")) + " running";
}

const formatTime = new Intl.DateTimeFormat("en-GB", { hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" });

export type DeskFacts = { claude: string; workers: string; delegations: string; sync: string };

/** "Synced at HH:mm:ss" (browser local time) for a snapshot, or the empty wording. */
export function syncText(snapshot: OfficeSnapshot | null): string {
  return snapshot ? `Synced at ${formatTime.format(snapshot.at)}` : "No data yet.";
}

/** The selected project's facts; null for a room without a project. */
export function deskFacts(room: RoomConfig, snapshot: OfficeSnapshot | null, now: number, connection: Connection = "connected"): DeskFacts | null {
  if (!room.watchKey) return null;
  const desk = snapshot?.desks[room.watchKey];
  return {
    claude: claudeActivityText(desk, now),
    workers: desk ? (desk.workers === null ? (desk.partial?.agents ? "Unreadable" : "—") : count(desk.workers, desk.atLeast?.workers)) : "—",
    delegations: desk ? delegationCount(desk, connection) : "—",
    sync: syncText(snapshot),
  };
}

function delegationCount(desk: Desk, connection: Connection): string {
  const neon = deskRoles(desk)?.neon.dispatch?.live ? 1 : 0;
  const value = desk.delegations === null
    ? (neon ? "At least 1" : "Unreadable")
    : count(desk.delegations + neon, desk.atLeast?.delegations);
  return neon && connection !== "connected" ? `Unknown (last seen: ${value})` : value;
}

/** The one wording of a handoff's status. "Running" needs a connected snapshot with live:true; stale data never claims live. */
export function handoffStatus(last: Handoff, connection: Connection): string {
  const background = last.mode === "background";
  return last.live ? (connection === "connected" ? "Running" : "Current status unknown")
    : last.outcome === "completed" ? (background ? "Reported completed" : "Completed")
    : last.outcome === "failed" ? (background ? "Reported failed" : "Failed")
    : last.outcome === "killed" ? (background ? "Reported stopped" : "Stopped")
    : "Outcome unknown";
}
