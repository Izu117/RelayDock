// Spec 005 step 3: turn the read-only /__izu/watch payload into character states and feed rows.
// Pure helpers (no DOM, no imports) so they can be tested directly; main.ts does the polling and rendering.
export type WatchDelegation = {
  id: string; target: "sol" | "deepseek" | "gemini"; label: string;
  state: "running" | "ended"; ok?: boolean; startedAt: string | null; endedAt?: string | null;
};
export type WatchPayload = {
  projects: Record<string, { claude: { active: boolean; lastActivity?: string | null }; delegations: WatchDelegation[]; agents?: WatchAgent[]; partial?: string[] }>;
  observedAt?: string;
};
export type Desired = Record<string, "working" | "idle">;
export type FeedRow = {
  id: string; project: string; target: WatchDelegation["target"]; label: string;
  outcome: "running" | "ended" | "failed"; at: string | null;
};

const running = (payload: WatchPayload, project: string, target: string) =>
  (payload.projects[project]?.delegations ?? []).some((item) => item.target === target && item.state === "running");

/** Which characters should be at their desk. Everyone else goes to the lounge through the idle scheduler. */
export function desiredStates(payload: WatchPayload, rooms: readonly { id: string; sol: string }[],
  workerIds: readonly string[]): Desired {
  const all = Object.values(payload.projects);
  const desired: Desired = { claude: all.some((project) => project.claude.active) ? "working" : "idle" };
  for (const room of rooms) desired[room.sol] = running(payload, room.id, "sol") ? "working" : "idle";
  desired.gemini = rooms.some((room) => running(payload, room.id, "gemini")) ? "working" : "idle";
  const busy = all.flatMap((project) => project.delegations).filter((item) => item.target === "deepseek" && item.state === "running").length;
  workerIds.forEach((id, index) => { desired[id] = index < busy ? "working" : "idle"; });
  return desired;
}

/** One Claude per project room, shown only while a Claude Code session for that project is active. */
export function claudePresence(payload: WatchPayload, rooms: readonly { id: string }[]): Record<string, boolean> {
  return Object.fromEntries(rooms.map((room) => ["claude-" + room.id, payload.projects[room.id]?.claude.active === true]));
}

const time = (value: string | null) => (value && Number.isFinite(Date.parse(value)) ? Date.parse(value) : 0);

/** Recent delegations across all projects, newest first. Never carries more than the 80-char label. */
export function feedRows(payload: WatchPayload, limit = 12): FeedRow[] {
  return Object.entries(payload.projects)
    .flatMap(([project, data]) => data.delegations.map((item): FeedRow => ({
      id: item.id, project, target: item.target, label: item.label,
      outcome: item.state === "running" ? "running" : item.ok === false ? "failed" : "ended",
      at: item.state === "ended" && item.endedAt ? item.endedAt : item.startedAt,
    })))
    .sort((a, b) => time(b.at) - time(a.at))
    .slice(0, limit);
}

export function watchProjectsOf(value: unknown): Record<string, unknown> | null {
  const projects = (value as { projects?: unknown } | null)?.projects;
  return projects && typeof projects === "object" && !Array.isArray(projects) ? projects as Record<string, unknown> : null;
}

export function isWatchProject(value: unknown): value is WatchPayload["projects"][string] {
  const project = value as WatchPayload["projects"][string] | null;
  return Boolean(project && typeof project === "object" && !Array.isArray(project) &&
    typeof project.claude?.active === "boolean" && Array.isArray(project.delegations));
}

export function isWatchPayload(value: unknown): value is WatchPayload {
  const projects = watchProjectsOf(value);
  return projects !== null && Object.values(projects).every(isWatchProject);
}

// Spec 006a: subagent status board and one-shot cues from the additive `agents` / `activity` fields.
export type AgentOutcome = "completed" | "failed" | "killed" | "unknown" | "pending";
export type WatchAgent = {
  agentId: string; parentSessionId: string; agentType: string; mode: string;
  state: "running" | "stopped" | "ended"; outcome: AgentOutcome | null; label: string | null;
  startedAt: string | null; lastActivityAt: string | null; endedAt: string | null;
  delivery: "delivered" | "unknown"; deliveredAt: string | null;
};
export type WatchEvent = {
  seq: number; type: string; project: string; sessionId?: string; agentId?: string; promptId?: string; at?: string | null;
};
export type ActivityBlock = { epoch: string; cursor: number; events: WatchEvent[] };

export type WorkerStatus = "running" | "pending" | "completed" | "failed" | "killed" | "unknown";
export type WorkerRow = {
  agentId: string; sessionId: string; agentType: string; status: WorkerStatus; text: string; delivered: boolean;
};
export type RoomBoard = { room: string; workers: WorkerRow[]; overflow: number };

/** "Pending" (stopped, no authoritative result) is its own status and is never shown as success. */
export const WORKER_TEXT: Record<WorkerStatus, string> = {
  running: "Running", pending: "Pending", completed: "Completed", failed: "Failed", killed: "Killed", unknown: "Unknown",
};
export const MAX_WORKERS_PER_ROOM = 3;

const statusOf = (agent: WatchAgent): WorkerStatus =>
  agent.state === "running" ? "running" : agent.outcome === null || agent.outcome === "pending" ? "pending" : agent.outcome;

/** Per room: up to `max` workers (active ones first), grouped by parent session, with +N overflow. */
export function agentBoard(payload: WatchPayload, rooms: readonly { id: string }[], max = MAX_WORKERS_PER_ROOM): RoomBoard[] {
  return rooms.map((room) => {
    const agents = (payload.projects[room.id]?.agents ?? []).filter((agent) => typeof agent?.agentId === "string");
    const active = (agent: WatchAgent) => (agent.state === "ended" ? 1 : 0);
    const ranked = [...agents].sort((a, b) => active(a) - active(b) || time(b.startedAt) - time(a.startedAt));
    const shown = ranked.slice(0, max).sort((a, b) =>
      a.parentSessionId.localeCompare(b.parentSessionId) || time(a.startedAt) - time(b.startedAt));
    return {
      room: room.id,
      overflow: Math.max(0, agents.length - shown.length),
      workers: shown.map((agent): WorkerRow => {
        const status = statusOf(agent);
        return { agentId: agent.agentId, sessionId: agent.parentSessionId, agentType: agent.agentType, status,
          text: WORKER_TEXT[status], delivered: agent.delivery === "delivered" };
      }),
    };
  });
}

export type Cue = { kind: "handoff" | "report"; room: string; seq: number; agentId?: string; sessionId?: string; promptId?: string };
const CUE_MAX_AGE_MS = 20000;

/**
 * Turns the server's one-shot events into cues. The first payload (page load) and any payload from a new
 * server epoch only set the baseline: current state is shown, nothing is replayed. A report-back cue also
 * needs the matching child to be present in the same payload with a verified delivery.
 */
export class ActivityCues {
  private epoch: string | null = null;
  private cursor = 0;
  query(): string {
    return this.epoch === null ? "" : `?since=${this.cursor}&epoch=${this.epoch}`;
  }
  accept(payload: WatchPayload, roomIds: readonly string[]): Cue[] {
    const block = (payload as { activity?: ActivityBlock }).activity;
    if (!block || typeof block.epoch !== "string" || !Number.isInteger(block.cursor) || !Array.isArray(block.events)) return [];
    if (this.epoch !== block.epoch) {
      this.epoch = block.epoch;
      this.cursor = block.cursor;
      return [];
    }
    const observed = time((payload as { observedAt?: string }).observedAt ?? null);
    const cues: Cue[] = [];
    for (const event of [...block.events].sort((a, b) => a.seq - b.seq)) {
      if (!Number.isInteger(event.seq) || event.seq <= this.cursor) continue;
      if (!roomIds.includes(event.project)) continue;
      const at = time(event.at ?? null);
      if (observed && at && observed - at > CUE_MAX_AGE_MS) continue; // stale: never replay old cues
      if (event.type === "prompt_received") cues.push({ kind: "handoff", room: event.project, seq: event.seq, sessionId: event.sessionId, promptId: event.promptId });
      else if (event.type === "child_delivered" && event.agentId && event.sessionId) {
        const child = payload.projects[event.project]?.agents?.find((agent) =>
          agent.agentId === event.agentId && agent.parentSessionId === event.sessionId);
        if (child && child.delivery === "delivered") cues.push({ kind: "report", room: event.project, seq: event.seq, agentId: event.agentId, sessionId: event.sessionId });
      }
    }
    this.cursor = Math.max(this.cursor, block.cursor);
    return cues;
  }
}
