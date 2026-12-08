import { roomsFor, type RoomConfig } from "./office-rooms.ts";
import { boardRooms } from "./board-model.ts";
import { AGENTS, flowMapModel, isProjectLink, projectLinkId, type FlowMap } from "./flow-map-model.ts";
import { deskRoles, unverifiedLanes, type CompletedRun, type Connection, type OfficeSnapshot } from "./office-snapshot.ts";

/**
 * Recent state changes seen by this page, in memory only (newest first, at most FEED_MAX). It diffs consecutive connected
 * snapshots: a stale or unavailable read never adds an event. The first connected snapshot is the baseline; it only seeds
 * up to SEED_MAX of its newest fully read running or recent activities, flagged `seed`, so the panel is not empty on load.
 * The preview scenario has its own fixed list, flagged `demo`, that never touches the real one. The watcher's buffered
 * `run_completed` events add the short runs no diff could see, once each. No DOM, no storage, no writes.
 */
export const FEED_MAX = 8;
export const SEED_MAX = 4;
/** Buffered run ids remembered, comfortably above the watcher's own buffer. */
const RUNS_MAX = 400;
/** `seed`: already true when the page connected (not a transition this page saw happen). */
export type FeedEvent = { key: string; at: number; projectId: string; text: string; demo: boolean; seed?: true };

/** A running agent → project link, with what its event line needs once the link (or its lane) has gone. */
type Running = { from: string; to: string; short: string; name: string };
type Seen = { running: Map<string, Running>; delegations: Map<string, string>; dispatches: Map<string, string> };
/** Per source, what a partial read could not verify this poll: running link ids, and project ids for delegations/dispatches. */
type Held = { links: Set<string>; workers: Set<string>; delegations: Set<string>; dispatches: Set<string> };
const SETTLED: Record<string, string> = { completed: "dispatch completed", failed: "dispatch failed", killed: "dispatch stopped" };

function seen(snapshot: OfficeSnapshot, list: readonly RoomConfig[]): { next: Seen; held: Held; map: FlowMap } {
  // The feed tracks the watcher's own lanes: a Claude run that only moved lanes on the map is not a start or finish.
  const map = flowMapModel("connected", snapshot, snapshot.at, { splitClaude: false }, list);
  const agents = new Map(map.agents.map((agent) => [agent.id, agent]));
  const names = new Map(map.projects.map((project) => [project.id, project.name]));
  // Agent → project links only; the Neon → agent hubs are reported through their dispatch.
  const running = new Map<string, Running>(map.links.filter((link) => link.state === "running" && isProjectLink(link) && AGENTS.some((agent) => agent.id === link.from))
    .map((link) => [link.id, { from: link.from, to: link.to, short: agents.get(link.from)?.short ?? link.from, name: names.get(link.to) ?? link.to }]));
  const delegations = new Map<string, string>();
  const dispatches = new Map<string, string>();
  const held: Held = { links: new Set(), workers: new Set(), delegations: new Set(), dispatches: new Set() };
  for (const room of boardRooms(list)) {
    const desk = snapshot.desks[room.watchKey!];
    const last = desk?.lastDelegation;
    if (last) delegations.set(room.id, `${last.cli}|${last.launchedAt}|${last.live ? "live" : last.outcome}`);
    const roles = deskRoles(desk);
    const dispatch = roles?.neon.dispatch;
    const extras = roles?.extras ?? [];
    for (const extra of extras) if (extra.active) {
      running.set(projectLinkId(extra.id, room.id), { from: extra.id, to: room.id, short: extra.short, name: room.name });
    }
    const recipient = dispatch && (agents.get(dispatch.target) ?? extras.find((extra) => extra.id === dispatch.target));
    if (dispatch?.live && recipient) dispatches.set(room.id, `${dispatch.target}|${dispatch.launchedAt ?? ""}|${recipient.short}`);
    if (desk?.partial?.agents || desk?.partial?.transcripts) {
      held.workers.add(room.id);
    }
    if (desk?.partial?.transcripts) held.delegations.add(room.id);
    if (!roles || roles.neon.partial) {
      held.links.add(projectLinkId("neon", room.id));
      held.dispatches.add(room.id);
    }
    // A lane that lost its evidence keeps its last observed state: losing sight of a run is not its finish.
    for (const id of unverifiedLanes(desk)) {
      held.links.add(projectLinkId(id, room.id));
      if (id === "neon") held.dispatches.add(room.id);
    }
  }
  return { next: { running, delegations, dispatches }, held, map };
}

/**
 * The baseline's seed: agent → project links running now or active within RECENT_MS (the map's own states), newest first
 * by their role's last activity. A desk or source read as partial seeds nothing, so a seed is never a guess.
 */
function seedEvents(snapshot: OfficeSnapshot, map: FlowMap, held: Held, list: readonly RoomConfig[]): FeedEvent[] {
  const rooms = new Map(boardRooms(list).map((room) => [room.id, room]));
  const short = (id: string) => map.agents.find((agent) => agent.id === id)?.short ?? id;
  const seeds: FeedEvent[] = [];
  for (const link of map.links) {
    const room = rooms.get(link.to);
    if (!room || !isProjectLink(link) || link.state === "quiet" || held.links.has(link.id)) continue;
    const desk = snapshot.desks[room.watchKey!];
    const roles = deskRoles(desk);
    if (!desk || desk.partial || roles?.neon.partial) continue;
    const from = link.from;
    const role = from === "neon" || from === "claude" || from === "codex" ? roles?.[from] : roles?.extras?.find((extra) => extra.id === from);
    const at = role?.lastActivityAt ?? (link.from === "claude" ? desk.lastActivityAt : undefined) ?? (link.state === "running" ? snapshot.at : undefined);
    if (at === undefined) continue;
    const text = `${short(link.from)} · ${room.name} · ${link.state === "running" ? "running" : "recent activity"}`;
    seeds.push({ key: `seed|${link.id}`, at, projectId: room.id, text, demo: false, seed: true });
  }
  return seeds.sort((a, b) => b.at - a.at).slice(0, SEED_MAX);
}

/** A source read as partial keeps its last observed state, so an unreadable poll is never a start or finish. */
function carry(prev: Seen, next: Seen, held: Held): void {
  for (const id of held.links) { const value = prev.running.get(id); if (value) next.running.set(id, value); else next.running.delete(id); }
  for (const [id, link] of next.running) if (link.from !== "neon" && held.workers.has(link.to) && !prev.running.has(id)) next.running.delete(id);
  for (const [id, link] of prev.running) if (link.from !== "neon" && held.workers.has(link.to)) next.running.set(id, link);
  const keep = (before: Map<string, string>, after: Map<string, string>, ids: Set<string>) => {
    for (const id of ids) { const value = before.get(id); if (value === undefined) after.delete(id); else after.set(id, value); }
  };
  keep(prev.delegations, next.delegations, held.delegations);
  keep(prev.dispatches, next.dispatches, held.dispatches);
}

export type EventFeed = {
  /** Feed one poll result. Only a connected snapshot is diffed. */
  observe(connection: Connection, snapshot: OfficeSnapshot | null): void;
  /** Real events, newest first. */
  events(): FeedEvent[];
};

/** `list` pins the rooms (tests); by default each snapshot's own rooms are used, discovered projects included. */
export function createEventFeed(list?: readonly RoomConfig[]): EventFeed {
  const names = new Map<string, string>();
  let prev: Seen | null = null;
  let unverified: Held | null = null;
  let events: FeedEvent[] = [];
  const seenRuns = new Set<string>();

  /** Marks a buffered run as handled; true the first time. */
  const firstSight = (id: string) => {
    if (seenRuns.has(id)) return false;
    seenRuns.add(id);
    if (seenRuns.size > RUNS_MAX) seenRuns.delete(seenRuns.values().next().value!);
    return true;
  };

  /** Diffed finishes already matched to a buffered run. */
  const consumed = new WeakSet<FeedEvent>();

  /**
   * A finish the diff already listed (stamped after the run began) is the same transition, so that run is not repeated.
   * One listed finish stands for one run only; the latest-ended runs claim the newest finishes first.
   */
  function alreadyListed(runs: readonly CompletedRun[]): Set<CompletedRun> {
    const listed = new Set<CompletedRun>();
    for (const run of [...runs].sort((a, b) => b.endedAt - a.endedAt)) {
      const key = projectLinkId(run.lane, run.project) + "|stop";
      const stop = events.find((event) => event.key === key && event.at >= run.startedAt && !consumed.has(event));
      if (!stop) continue;
      consumed.add(stop);
      listed.add(run);
    }
    return listed;
  }

  function completed(epoch: string, snapshot: OfficeSnapshot, map: FlowMap, run: CompletedRun): void {
    const link = projectLinkId(run.lane, run.project);
    const name = names.get(run.project);
    if (!name) return;
    const short = map.agents.find((agent) => agent.id === run.lane)?.short
      ?? deskRoles(snapshot.desks[run.project])?.extras?.find((extra) => extra.id === run.lane)?.short ?? "Other lane";
    const event: FeedEvent = { key: `${link}|run|${epoch}|${run.seq}`, at: run.endedAt, projectId: run.project, text: `${short} · ${name} · just finished`, demo: false };
    const older = events.findIndex((known) => known.at <= event.at);
    const index = older < 0 ? events.length : older;
    events = [...events.slice(0, index), event, ...events.slice(index)].slice(0, FEED_MAX);
  }

  const push = (at: number, projectId: string, key: string, text: string) => {
    // A flapping source never repeats the newest line for the same project and change.
    if (events[0]?.key === key) return;
    events = [{ key, at, projectId, text, demo: false }, ...events].slice(0, FEED_MAX);
  };

  return {
    observe(connection, snapshot) {
      if (connection !== "connected" || !snapshot) return;
      const current = list ?? roomsFor(snapshot);
      for (const room of boardRooms(current)) names.set(room.id, room.name);
      const { next, held, map } = seen(snapshot, current);
      if (!prev) {
        events = seedEvents(snapshot, map, held, current);
        unverified = held;
      } else {
        // The first complete reading establishes the baseline for each initially missing or partial source.
        if (unverified) {
          carry(next, prev, unverified);
          for (const source of ["links", "workers", "delegations", "dispatches"] as const) {
            for (const id of unverified[source]) if (!held[source].has(id)) unverified[source].delete(id);
          }
        }
        carry(prev, next, held);
        const at = snapshot.at;
        for (const [id, { to, short, name }] of next.running) if (!prev.running.has(id)) {
          push(at, to, id + "|start", `${short} · ${names.get(to) ?? name} · running`);
        }
        for (const [id, { to, short, name }] of prev.running) if (!next.running.has(id)) {
          push(at, to, id + "|stop", `${short} · ${names.get(to) ?? name} · just finished`);
        }
        for (const [projectId, value] of next.delegations) {
          const before = prev.delegations.get(projectId);
          if (before === value) continue;
          const [cli, launchedAt, state] = value.split("|");
          const isNew = !before || before.split("|")[1] !== launchedAt;
          const text = state === "live" ? (isNew ? "new dispatch" : null) : SETTLED[state] ?? null;
          if (text) push(at, projectId, `${projectId}|delegation|${launchedAt}|${state}`, `Claude → ${cli} · ${names.get(projectId)} · ${text}`);
        }
        for (const [projectId, value] of next.dispatches) {
          if (prev.dispatches.get(projectId) === value) continue;
          const [target, launchedAt, short] = value.split("|");
          const key = `${projectId}|dispatch|${target}|${launchedAt}`;
          if (launchedAt && events.some((event) => event.key === key)) continue;
          push(at, projectId, key, `Neon → ${short} · ${names.get(projectId)} · new dispatch`);
        }
      }
      // The first reading is a baseline: whatever it carries is only remembered.
      const baseline = !prev;
      const activity = snapshot.activity;
      const unseen = (activity?.events ?? []).filter((run) => firstSight(`${activity!.epoch}|${run.seq}`));
      if (!baseline) {
        const listed = alreadyListed(unseen);
        for (const run of unseen) if (!listed.has(run)) completed(activity!.epoch, snapshot, map, run);
      }
      prev = next;
    },
    events: () => events.slice(),
  };
}

/** The preview's fixed events, matching the flow map's preview scenario, timed back from when the preview was opened. */
export function demoEvents(since: number): FeedEvent[] {
  const minute = 60_000;
  const rows: [number, string, string][] = [
    [0, "relay", "Codex · RelayDock · running"],
    [1, "relay", "Neon → Codex · RelayDock · new dispatch"],
    [1, "epsilon", "Astra · Epsilon · running"],
    [2, "alpha", "Sonnet · Alpha · running"],
    [3, "alpha", "Neon → Sonnet · Alpha · new dispatch"],
    [6, "beta", "Sonnet · Beta · just finished"],
  ];
  return rows.map(([ago, projectId, text], i) => ({ key: "demo|" + i, at: since - ago * minute, projectId, text, demo: true }));
}

/** The list the panel shows: the preview's fixed events only on the map with the preview on; the real session otherwise. */
export function visibleEvents(view: "board" | "map", demo: boolean, real: FeedEvent[], demoSince: number): FeedEvent[] {
  return view === "map" && demo ? demoEvents(demoSince) : real;
}

/** A dispatch with a known launch time already has a unique key. Other changes can recur at different poll times. */
export const eventId = (event: FeedEvent) => /\|dispatch\|[a-z0-9-]+\|-?\d+$/.test(event.key) ? event.key : `${event.key}@${event.at}`;

export const SEEN_MAX = 32;

/**
 * Which listed events this page has never shown before, for a one-shot highlight. Seed (baseline) and preview events
 * never count. `seen` comes back bounded: every id now listed, then the most recent earlier ids, at most SEEN_MAX.
 */
export function freshEventIds(seen: ReadonlySet<string>, events: readonly FeedEvent[]): { fresh: Set<string>; seen: Set<string> } {
  const ids = events.map(eventId);
  const fresh = new Set(ids.filter((id, i) => !events[i].seed && !events[i].demo && !seen.has(id)));
  const next = new Set([...ids, ...seen]);
  return { fresh, seen: new Set([...next].slice(0, Math.max(SEEN_MAX, ids.length))) };
}

/**
 * Where focus goes after the list is rebuilt: the same event if it is still listed, else the row now at the focused
 * row's old position (or the last row). -1 when the list is empty.
 */
export function focusIndex(nextIds: readonly string[], focusedId: string, focusedIndex: number): number {
  const same = nextIds.indexOf(focusedId);
  if (same >= 0) return same;
  return nextIds.length ? Math.min(Math.max(focusedIndex, 0), nextIds.length - 1) : -1;
}
