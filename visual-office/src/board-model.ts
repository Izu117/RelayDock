import { rooms, type RoomConfig } from "./office-rooms.ts";
import { activityTime } from "./claude-activity.ts";
import { deskRoles, unverifiedLanes, type BrainHygiene, type Connection, type Desk, type OfficeSnapshot } from "./office-snapshot.ts";
import { activeRoles, connectionText, deskFacts, handoffStatus, roomState, stateLine, syncText, type RoomState } from "./studio-live.ts";
// A cycle with flow-map-model.ts (it imports the room helpers below): safe because neither module uses the other while loading.
import { RECENT_MS, WATCHDOG_MS, effortName, formatElapsed, projectLinkId } from "./flow-map-model.ts";
import type { FeedEvent } from "./event-feed.ts";

/**
 * Pure projection of the watcher snapshot for the work board (/?scene=board). No DOM or data collection.
 * The global lists never depend on which project is selected.
 */
export type Tone = "running" | "recent" | "quiet" | "unknown";
/** `ideLabel`: an open workspace on current data. Display only; it never counts as activity. */
export type BoardProject = { id: string; name: string; label: string; tone: Tone; ideLabel?: string; gateCount?: number; dirtyCount?: number };
/** Sidebar quick filter: every project, running ones, ones with a pending Shared Brain gate, ones with uncommitted files. */
export type ProjectFilter = "all" | "running" | "gates" | "dirty";
export type BoardActive = { id: string; name: string; label: string };
export type HandoffTone = "running" | "completed" | "failed" | "unknown";
export type BoardHandoff = { id: string; name: string; route: string; launched: string; status: string; tone: HandoffTone };
export type BoardView = {
  connection: Connection;
  connectionLabel: string;
  sync: string;
  /** One line when the data is not current or not complete; null when connected and complete. */
  notice: string | null;
  projects: BoardProject[];
  /** Only a connected snapshot can list an active project. */
  active: BoardActive[];
  activeSummary: string;
  activeEmpty: string | null;
  handoffs: BoardHandoff[];
  handoffEmpty: string | null;
};

const toneOf = (state: RoomState): Tone => (state === "running" ? "running" : state === "recent" ? "recent" : state === "quiet" ? "quiet" : "unknown");

/** The rooms that are projects. The unassigned workshop has no project and never appears on the board. */
export const boardRooms = (list: readonly RoomConfig[] = rooms): RoomConfig[] => list.filter((room) => room.watchKey);

/** Names of the IDEs holding this project open; empty unless the data is current. */
export const openIdes = (connection: Connection, desk: Desk | undefined): string[] =>
  connection === "connected" && desk?.ide?.open === true ? desk.ide.ides.map((item) => item.name) : [];
export const ideLabelOf = (names: readonly string[]): { ideLabel?: string } => (names.length ? { ideLabel: "IDE open · " + names.join(", ") } : {});

function projectHandoff(room: RoomConfig, desk: Desk | undefined, connection: Connection, now: number): BoardHandoff | null {
  const last = desk?.lastDelegation;
  const roles = deskRoles(desk);
  const dispatch = roles?.neon.dispatch;
  if (dispatch && (!last || (dispatch.live && !last.live) || (dispatch.launchedAt !== undefined && dispatch.launchedAt > last.launchedAt))) {
    const target = roles?.extras?.find((extra) => extra.id === dispatch.target)?.name ?? dispatch.label.replace(/^Dispatch /, "");
    return {
      id: room.id, name: room.name, route: `Neon → ${target}`,
      launched: dispatch.launchedAt === undefined ? "—" : activityTime(dispatch.launchedAt, now),
      status: dispatch.live ? (connection === "connected" ? "Running" : "Current status unknown") : "Dispatched",
      tone: dispatch.live ? (connection === "connected" ? "running" : "unknown") : "completed",
    };
  }
  if (!last) return null;
  const tone: HandoffTone = last.live ? (connection === "connected" ? "running" : "unknown")
    : last.outcome === "completed" ? "completed" : last.outcome === "failed" || last.outcome === "killed" ? "failed" : "unknown";
  return { id: room.id, name: room.name, route: `Claude → ${last.cli}`, launched: activityTime(last.launchedAt, now), status: handoffStatus(last, connection), tone };
}

export function boardView(connection: Connection, snapshot: OfficeSnapshot | null, now: number, list: readonly RoomConfig[] = rooms): BoardView {
  const watched = boardRooms(list);
  const states = watched.map((room) => roomState(room, connection, snapshot));
  // Counts only (never gate text) and only above zero, so a project without gates or dirty files keeps its exact shape.
  const projects = watched.map((room, i): BoardProject => {
    const desk = snapshot?.desks[room.watchKey!];
    // Like the IDE label: counts are claims about the present, so only a connected snapshot carries them.
    const current = connection === "connected";
    const gateCount = current ? desk?.sharedBrain?.gates?.length ?? 0 : 0;
    const dirtyCount = current ? desk?.brainHygiene?.dirtyCount ?? 0 : 0;
    return { id: room.id, name: room.name, label: stateLine(room, connection, snapshot), tone: toneOf(states[i]),
      ...ideLabelOf(openIdes(connection, desk)), ...(gateCount > 0 ? { gateCount } : {}), ...(dirtyCount > 0 ? { dirtyCount } : {}) };
  });
  const active = watched.flatMap((room, i) => (states[i] === "running" ? [{ id: room.id, name: room.name, label: stateLine(room, connection, snapshot) }] : []));
  // Incomplete sources come from the desks' own partial flags, whatever the desk state: a recent or running desk can still have a failed source.
  const flags = watched.map((room) => snapshot?.desks[room.watchKey!]?.partial);
  const partial = connection === "connected" && flags.some(Boolean);
  const transcriptsIncomplete = flags.some((flag) => flag?.transcripts === true);

  const notice = connection === "stale" ? "Stale data: showing the last reading; no project is confirmed running."
    : connection === "unavailable" ? "Data unavailable."
    : connection === "connecting" ? "Waiting for data."
    : partial ? "Some sources are incomplete: activity may be missing."
    : null;

  const live = connection === "connected" && snapshot !== null;
  // With an incomplete source, an empty list means "not seen", never zero.
  const activeSummary = !live ? "Unverified" : active.length ? `${active.length} running` : partial ? "No running projects seen" : "No running projects";
  const activeEmpty = active.length ? null
    : !live ? (connection === "connecting" ? "Waiting for data" : connection === "stale" ? "Stale data; no project is confirmed running" : "Data unavailable")
    : partial ? "No running projects seen; some sources are incomplete"
    : "No projects are running";

  const handoffs = watched.map((room) => projectHandoff(room, snapshot?.desks[room.watchKey!], connection, now))
    .filter((handoff) => handoff !== null);
  const handoffEmpty = handoffs.length ? null : !snapshot ? "No data yet" : transcriptsIncomplete ? "No dispatches recorded" : "No dispatches yet";

  return { connection, connectionLabel: connectionText[connection], sync: syncText(snapshot), notice, projects, active, activeSummary, activeEmpty, handoffs, handoffEmpty };
}

/**
 * The Shared Brain block of the detail panel; null when the watcher sent neither a note nor hygiene for this project. `gates` and
 * `nextSteps` are null when no handoff was recognized (shown as no data), [] when the handoff lists none.
 */
export type BrainDetail = {
  status: string | null; updated: string | null; gates: string[] | null; nextSteps: string[] | null;
  hygiene?: BrainHygiene; hygieneStale?: boolean;
};
export type ProjectDetail = { id: string; name: string; label: string; tone: Tone; handoff: BoardHandoff | null; rows: [string, string][]; brain: BrainDetail | null };

/** A handoff header date stays as written (YYYY-MM-DD); a file time uses the board's local-time activity format. */
function brainUpdated(value: string | null, now: number): string | null {
  if (!value) return null;
  const date = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  return date ? value : activityTime(Date.parse(value), now);
}

/** The selected project's own desk only. Another project's data never reaches this function. */
export function projectDetail(room: RoomConfig, connection: Connection, snapshot: OfficeSnapshot | null, now: number): ProjectDetail | null {
  const facts = deskFacts(room, snapshot, now, connection);
  if (!facts) return null;
  const desk = snapshot?.desks[room.watchKey!];
  const handoff = projectHandoff(room, desk, connection, now);
  const rows: [string, string][] = [
    ...(handoff ? ([["Dispatch route", handoff.route], ["Launched", handoff.launched], ["Dispatch status", handoff.status]] as [string, string][]) : [["Latest dispatch", "None"] as [string, string]]),
    ["Subagents running", facts.workers],
    ["Dispatches running", facts.delegations],
    ["Latest Claude activity", facts.claude],
    ["Data", facts.sync],
  ];
  if (connection === "connected") {
    const summary = activeRoles(deskRoles(desk)).map(({ short, activity }) => activity ? `${short} (${activity})` : short).join(" · ");
    if (summary) rows.unshift(["Active agents", summary]);
  }
  const ides = openIdes(connection, desk);
  if (ides.length) rows.push(["Open IDEs", ides.join(" · ")]);
  const note = desk?.sharedBrain;
  const hygiene = desk?.brainHygiene;
  const brain = note || hygiene ? {
    status: note ? note.status ?? note.summary[0] ?? "No status recorded" : null,
    updated: brainUpdated(note?.updatedAt ?? null, now),
    gates: note?.gates ?? null,
    nextSteps: note?.nextSteps ?? null,
    ...(hygiene ? { hygiene, hygieneStale: connection === "stale" || connection === "unavailable" } : {}),
  } : null;
  return { id: room.id, name: room.name, label: stateLine(room, connection, snapshot), tone: toneOf(roomState(room, connection, snapshot)), handoff, rows, brain };
}

/* Mission-control telemetry: additive projections beside boardView() and projectDetail(). Deterministic, no DOM. */
export type LaneHueKey = "neon" | "claude" | "codex" | "extra";
/** `detail`: the effort and, above one, the parallel run count ("High ×5"). */
export type ActiveLaneChip = { id: string; short: string; hueKey: LaneHueKey; detail?: string; model?: string; activity?: string; elapsedMs?: number; elapsedText?: string; watchdog: boolean };
/** `watchdogPct`: the longest timed run as a share of the watchdog threshold, capped at 100. */
export type ActiveCard = { id: string; name: string; label: string; context?: string; maxElapsedMs?: number; watchdog: boolean; watchdogPct: number; lanes: ActiveLaneChip[] };
export type BoardKpis = {
  runningProjects: number; totalProjects: number; runningLanes: number; watchdogCount: number; overdueProjectId: string | null;
  sessionCompleted: number; providerBreakdown: { hueKey: LaneHueKey; short: string; count: number }[];
};
export type LaneStatus = "running" | "recent" | "quiet" | "unknown";
export type StatLane = { id: string; name: string; short: string; hueKey: LaneHueKey; status: LaneStatus; model?: string; activity?: string; elapsedText?: string; watchdog: boolean };
export type ProjectStats = { live: boolean; lanes: StatLane[]; sparkBuckets: number[]; sparkMax: number; sessionRuns: number; runningCount: number; recentCount: number };

export const SPARK_MINUTES = 15;
/** Events remembered by the page for the sparkline (the visible feed itself keeps only its newest few). */
export const SESSION_EVENTS_MAX = 500;
const FINISH_HISTORY_MAX = 1000;
const MINUTE_MS = 60_000;
const FUTURE_SKEW_MS = MINUTE_MS;
const HUES: readonly LaneHueKey[] = ["neon", "claude", "codex", "extra"];
const withinClockSkew = (at: number, now: number) => at - now <= FUTURE_SKEW_MS;
const eventKey = (event: FeedEvent) => `${event.key}@${event.at}`;

/** Merges the feed's current list into the page's session history, once per event, newest first. Preview entries never enter. */
export function rememberEvents(history: readonly FeedEvent[], latest: readonly FeedEvent[], max: number = SESSION_EVENTS_MAX): FeedEvent[] {
  const known = new Set(history.map(eventKey));
  const added = latest.filter((event) => {
    const key = eventKey(event);
    if (event.demo || known.has(key)) return false;
    known.add(key);
    return true;
  });
  return [...added, ...history].sort((a, b) => b.at - a.at).slice(0, max);
}

/** Keeps page-load totals with a bounded recent history for deduplication and pairing. */
function finishCounter() {
  const seen = new Set<string>();
  const unmatched = new Map<string, number>();
  const projects = new Map<string, number>();
  let total = 0;
  return {
    observe(events: readonly FeedEvent[]): void {
      for (const event of events) {
        if (event.demo || event.seed) continue;
        const lane = /^([^|]+)\|(stop|run\|.+)$/.exec(event.key);
        const delegation = event.key.includes("|delegation|") && event.key.endsWith("|completed");
        if (!lane && !delegation) continue;
        // The feed keeps the delegation target in its label and the launch time in its key.
        const target = delegation ? /^Claude → ([^·]+) · /.exec(event.text)?.[1] : undefined;
        const key = lane?.[2] === "stop" ? eventKey(event) : JSON.stringify([event.key, target]);
        if (seen.has(key)) continue;
        seen.add(key);
        if (seen.size > FINISH_HISTORY_MAX) seen.delete(seen.values().next().value!);

        // Pair one lane and one delegation only when project, target and finish time agree.
        // The feed already matches a diffed stop to its buffered run.
        const targetLane = target === "Codex CLI" ? "codex" : target === "Antigravity CLI" ? "gemini" : undefined;
        const link = lane?.[1] ?? (targetLane && projectLinkId(targetLane, event.projectId));
        if (link) {
          const group = JSON.stringify([event.projectId, link, event.at]);
          const balance = unmatched.get(group) ?? 0;
          const delta = lane ? 1 : -1;
          if (balance + delta === 0) unmatched.delete(group);
          else {
            unmatched.set(group, balance + delta);
            if (unmatched.size > FINISH_HISTORY_MAX) unmatched.delete(unmatched.keys().next().value!);
          }
          if (balance * delta < 0) continue;
        }
        total++;
        projects.set(event.projectId, (projects.get(event.projectId) ?? 0) + 1);
      }
    },
    completed(projectId?: string): number {
      return projectId === undefined ? total : projects.get(projectId) ?? 0;
    },
  };
}

export function createSessionTelemetry() {
  const finishes = finishCounter();
  let events: FeedEvent[] = [];
  return {
    get events(): readonly FeedEvent[] { return events; },
    observe(latest: readonly FeedEvent[]): void {
      finishes.observe(latest);
      events = rememberEvents(events, latest);
    },
    completed: finishes.completed,
  };
}

type TelemetryHistory = readonly FeedEvent[] | ReturnType<typeof createSessionTelemetry>;

function completedIn(history: TelemetryHistory, projectId?: string): number {
  if ("completed" in history) return history.completed(projectId);
  const finishes = finishCounter();
  finishes.observe(history);
  return finishes.completed(projectId);
}

type LaneRead = { id: string; name: string; short: string; hueKey: LaneHueKey; running: boolean; effort?: string; workers?: number; model?: string; activity?: string; startedAt?: number; lastActivityAt?: number };

/** Every lane of one desk through deskRoles() (canonical lanes first, legacy roles as fallback), as the flow map reads them. */
function deskLanes(desk: Desk | undefined): LaneRead[] {
  const roles = deskRoles(desk);
  if (!roles) return [];
  const { neon, claude, codex, extras } = roles;
  const family = /^(?:claude-)?(opus|sonnet|haiku)(?:$|-)/i.exec(claude.model ?? "")?.[1];
  const claudeShort = family ? family[0].toUpperCase() + family.slice(1).toLowerCase() : "Claude";
  const neonModel = desk?.lanes?.find((lane) => lane.id === "neon")?.model;
  return [
    { id: "neon", name: "Antigravity · Neon", short: "Neon", hueKey: "neon", running: neon.active, model: neonModel, activity: neon.focus, workers: neon.workers,
      startedAt: neon.startedAt ?? (neon.dispatch?.live ? neon.dispatch.launchedAt : undefined), lastActivityAt: neon.lastActivityAt },
    { id: "claude", name: "Claude", short: claudeShort, hueKey: "claude", running: claude.active || claude.workers > 0, model: claude.model, activity: claude.activity, effort: claude.effort, workers: claude.workers,
      startedAt: claude.startedAt, lastActivityAt: claude.lastActivityAt },
    { id: "codex", name: "Codex", short: "Codex", hueKey: "codex", running: codex.active, model: codex.model, activity: codex.activity, effort: codex.effort,
      startedAt: codex.startedAt, lastActivityAt: codex.lastActivityAt },
    ...(extras ?? []).map((extra): LaneRead => ({ id: extra.id, name: extra.name, short: extra.short, hueKey: "extra", running: extra.active, model: extra.model,
      activity: extra.activity, effort: extra.effort, workers: extra.workers, startedAt: extra.startedAt, lastActivityAt: extra.lastActivityAt })),
  ];
}

/** A running lane's timer applies the Board's clock-skew tolerance and the shared watchdog threshold. */
function laneTimer(startedAt: number | undefined, now: number): { elapsedMs?: number; elapsedText?: string; watchdog: boolean } {
  if (startedAt === undefined || !withinClockSkew(startedAt, now)) return { watchdog: false };
  const elapsedMs = Math.max(0, now - startedAt);
  return { elapsedMs, elapsedText: formatElapsed(elapsedMs), watchdog: elapsedMs >= WATCHDOG_MS };
}

/** One line from the project's own desk: pending gates, else the next step, else uncommitted files. Undefined when there is none. */
function cardContext(desk: Desk | undefined): string | undefined {
  const gates = desk?.sharedBrain?.gates ?? [];
  const step = desk?.sharedBrain?.nextSteps?.[0];
  const dirty = desk?.brainHygiene?.dirtyCount ?? 0;
  // Exactly one signal, the highest priority; a lower one is never appended.
  return gates.length ? `${gates.length} pending gate${gates.length === 1 ? "" : "s"} · ${gates[0]}` : step ? `Next: ${step}` : dirty > 0 ? `+${dirty} uncommitted` : undefined;
}

export function boardTelemetry(connection: Connection, snapshot: OfficeSnapshot | null, now: number, list: readonly RoomConfig[] = rooms,
  history: TelemetryHistory = []): { kpis: BoardKpis; activeCards: ActiveCard[] } {
  const watched = boardRooms(list);
  const live = connection === "connected" && snapshot !== null;
  // One card per project boardView() lists as active, so the two never disagree; a card may have no named lane.
  const running = live ? watched.filter((room) => roomState(room, connection, snapshot) === "running") : [];
  const activeCards = running.map((room): ActiveCard => {
    const lanes = deskLanes(snapshot!.desks[room.watchKey!]).filter((lane) => lane.running)
      .map(({ id, short, hueKey, model, activity, effort, workers, startedAt }): ActiveLaneChip => {
        const detail = [effort ? effortName(effort) : "", workers !== undefined && workers > 1 ? `×${workers}` : ""].filter(Boolean).join(" ");
        return { id, short, hueKey, ...(detail ? { detail } : {}), ...(model ? { model } : {}), ...(activity ? { activity } : {}), ...laneTimer(startedAt, now) };
      });
    const timed = lanes.flatMap((lane) => (lane.elapsedMs === undefined ? [] : [lane.elapsedMs]));
    const maxElapsedMs = timed.length ? Math.max(...timed) : undefined;
    const context = cardContext(snapshot!.desks[room.watchKey!]);
    return { id: room.id, name: room.name, label: stateLine(room, connection, snapshot), ...(context ? { context } : {}), ...(maxElapsedMs !== undefined ? { maxElapsedMs } : {}),
      watchdog: lanes.some((lane) => lane.watchdog), watchdogPct: Math.min(100, Math.round(((maxElapsedMs ?? 0) / WATCHDOG_MS) * 100)), lanes };
  });
  // Overdue first, then the longest run; the sort is stable, so ties keep the project order.
  activeCards.sort((a, b) => Number(b.watchdog) - Number(a.watchdog) || (b.maxElapsedMs ?? -1) - (a.maxElapsedMs ?? -1));
  const chips = activeCards.flatMap((card) => card.lanes);
  const breakdown = new Map<string, BoardKpis["providerBreakdown"][number]>();
  for (const { hueKey, short } of chips) {
    const key = hueKey + "|" + short;
    breakdown.set(key, { hueKey, short, count: (breakdown.get(key)?.count ?? 0) + 1 });
  }
  return {
    kpis: {
      runningProjects: activeCards.length, totalProjects: watched.length, runningLanes: chips.length,
      watchdogCount: chips.filter((chip) => chip.watchdog).length,
      overdueProjectId: activeCards.find((card) => card.watchdog)?.id ?? null,
      sessionCompleted: completedIn(history),
      providerBreakdown: [...breakdown.values()].sort((a, b) => HUES.indexOf(a.hueKey) - HUES.indexOf(b.hueKey)),
    },
    activeCards,
  };
}

/** One project's lanes and its last 15 minutes. Only a connected snapshot can mark a lane running or add a live run. */
export function projectStats(room: RoomConfig, connection: Connection, snapshot: OfficeSnapshot | null, now: number,
  history: TelemetryHistory = []): ProjectStats | null {
  if (!room.watchKey) return null;
  const desk = snapshot?.desks[room.watchKey];
  const live = connection === "connected" && snapshot !== null;
  const unverified = new Set(unverifiedLanes(desk));
  if (deskRoles(desk)?.neon.partial) unverified.add("neon");
  const reads = deskLanes(desk);
  const lanes = reads.map((lane): StatLane => {
    const age = lane.lastActivityAt === undefined ? undefined : now - lane.lastActivityAt;
    const status: LaneStatus = !live ? "unknown" : lane.running ? "running"
      : age !== undefined && age >= 0 && age <= RECENT_MS ? "recent" : unverified.has(lane.id) ? "unknown" : "quiet";
    const timer = status === "running" ? laneTimer(lane.startedAt, now) : { watchdog: false, elapsedText: undefined };
    return { id: lane.id, name: lane.name, short: lane.short, hueKey: lane.hueKey, status, ...(lane.model ? { model: lane.model } : {}),
      ...(status === "running" && lane.activity ? { activity: lane.activity } : {}), ...(timer.elapsedText ? { elapsedText: timer.elapsedText } : {}), watchdog: timer.watchdog };
  });

  // Bucket 14 is the current minute, bucket 0 is 14 minutes ago. A read stamped slightly ahead of this clock counts as now.
  const bucketOf = (at: number) => SPARK_MINUTES - 1 - Math.floor(Math.max(0, now - at) / MINUTE_MS);
  const sparkBuckets: number[] = new Array(SPARK_MINUTES).fill(0);
  const events = "events" in history ? history.events : history;
  const own = events.filter((event) => !event.demo && event.projectId === room.id);
  for (const event of own) {
    const bucket = bucketOf(event.at);
    if (bucket >= 0 && withinClockSkew(event.at, now)) sparkBuckets[bucket] += 1;
  }
  if (live) for (const lane of reads) {
    if (!lane.running || (lane.startedAt !== undefined && !withinClockSkew(lane.startedAt, now))) continue;
    const from = lane.startedAt === undefined ? SPARK_MINUTES - 1 : Math.max(0, bucketOf(lane.startedAt));
    for (let bucket = from; bucket < SPARK_MINUTES; bucket++) sparkBuckets[bucket] += 1;
  }
  return {
    live, lanes, sparkBuckets, sparkMax: Math.max(1, ...sparkBuckets), sessionRuns: completedIn(history, room.id),
    runningCount: lanes.filter((lane) => lane.status === "running").length,
    recentCount: lanes.filter((lane) => lane.status === "recent").length,
  };
}

/** Case and diacritic insensitive: "cafe" finds an accented "cafe" variant. An empty query matches everything. */
export function matchesProject(name: string, query: string): boolean {
  const fold = (text: string) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\u0111/g, "d");
  return fold(name).includes(fold(query.trim()));
}

/** Sidebar quick filter, combined with matchesProject(). A missing or zero count never matches "gates" or "dirty". */
export function matchesProjectFilter(project: BoardProject, filter: ProjectFilter): boolean {
  return filter === "running" ? project.tone === "running"
    : filter === "gates" ? (project.gateCount ?? 0) > 0
    : filter === "dirty" ? (project.dirtyCount ?? 0) > 0
    : true;
}
