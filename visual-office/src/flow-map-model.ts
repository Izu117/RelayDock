import { rooms, roomsFor, watchKeys, type RoomConfig } from "./office-rooms.ts";
import { boardRooms, ideLabelOf, openIdes } from "./board-model.ts";
import { deskRoles, unverifiedLanes, type Connection, type Desk, type ExtraRole, type OfficeSnapshot, type Roles } from "./office-snapshot.ts";

/**
 * Pure projection of the watcher snapshot for the signal flow map (/?view=map): the three core agent hubs plus any running or
 * recent dynamic lanes (non-sol Codex models, office-agents.json CLIs), the watched projects (the six rooms plus any the
 * watcher discovered) and the directed links between them. No DOM. Only a connected snapshot can mark anything "running";
 * the preview scenario is generated here, flagged `isDemo`, and never mixes with real data.
 */
export type CoreAgentId = "neon" | "claude" | "codex";
/** A core id or a dynamic lane id from the watcher (validated by office-snapshot.ts). */
export type AgentId = string;
export type FlowTone = "running" | "recent" | "quiet" | "unknown";
export type LinkState = "running" | "recent" | "quiet";
/** "active" is live ongoing work; "ok" is a healthy steady state that should not compete with it. */
export type StageState = "active" | "ok" | "warn" | "idle" | "unknown";
export type FlowStageId = "source" | "coord" | "exec" | "gates";
export type FlowStage = { id: FlowStageId; index: string; label: string; value: string; state: StageState };
export type GateState = "watchdog" | "pending" | "running" | "clear" | "quiet" | "unknown";
/**
 * A running link's (or agent's) timer: `elapsedMs` since its run began (clamped >= 0) and `watchdog` once that reaches
 * WATCHDOG_MS. Both are present only when the start time is known.
 */
export type Timer = { elapsedMs?: number; watchdog?: boolean };
/** One agent column entry. `slot` (0..MAX_EXTRA_LANES-1) is set on dynamic lanes only and picks their hue. */
export type AgentSpec = { id: AgentId; name: string; short: string; role: string; slot?: number; model?: string };
/**
 * `focus` (live or preview, running only): what the agent is doing, taken from its longest-running labelled link
 * (project links first, then hub links). Always a fixed watcher label, never free text.
 */
export type FlowAgent = AgentSpec & { tone: FlowTone; count: number; statusText: string; focus?: string; workers?: number } & Timer;
/** `ideLabel` (current data only): an open workspace. Display only; it never changes tone, agents, links or the summary. */
export type FlowProject = { id: string; name: string; tone: FlowTone; activeAgents: AgentId[]; gateCount: number; shortStatus: string; ideLabel?: string };
/** `workers` (running project links only): parallel runs of that agent on that project, present only when above 1. */
export type FlowLink = { id: string; from: AgentId; to: string; state: LinkState; label?: string; workers?: number } & Timer;
export type FlowMap = {
  isDemo: boolean;
  connection: Connection;
  /** One line for the toolbar pill. */
  summary: string;
  agents: FlowAgent[];
  projects: FlowProject[];
  /** The links of linkIds(projects, agents), in that order, so a renderer can build them once per topology. */
  links: FlowLink[];
  /** Live 4-stage pipeline summary derived strictly from current snapshot/preview evidence. */
  stages: FlowStage[];
  /** Running or recent dynamic lanes beyond MAX_EXTRA_LANES; absent when every one is drawn. */
  overflowLanes?: FlowOverflow;
  /** True when connection === "connected" without a snapshot yet (cannot claim live or quiet). */
  waitingData?: boolean;
  /** True when any desk or agent source is partial/unverified on current data. */
  unverified?: boolean;
  /** Project ids whose desk or Neon evidence is partial/unverified; absent when all desks are complete. */
  partialProjects?: string[];
  /** Count of overdue (5m+) running lanes beyond MAX_EXTRA_LANES; absent when 0. */
  overflowWatchdogs?: number;
  /** Project ids with an overdue (5m+) running overflow lane; absent when empty. */
  overflowWatchdogProjects?: string[];
};
/** `running` is 0 whenever the data cannot support a live claim. `summary` is the one-line tooltip. */
export type FlowOverflow = { count: number; running: number; names: string[]; summary: string; workers?: number };
/** Lane id → drawn slot, owned by one renderer so a lane keeps its place and hue while it stays drawn. */
export type SlotMap = Map<string, number>;

export const AGENTS: readonly (AgentSpec & { id: CoreAgentId })[] = [
  { id: "neon", name: "Antigravity · Neon", short: "Neon", role: "Coordinator" },
  { id: "claude", name: "Claude · Sonnet", short: "Sonnet", role: "Lead Coder" },
  { id: "codex", name: "Codex", short: "Codex", role: "Backend & Audit" },
];
/** At most this many dynamic lanes are drawn (8 agents in all), sorted by id. */
export const MAX_EXTRA_LANES = 5;
/** Activity older than this is quiet rather than recent. */
export const RECENT_MS = 15 * 60 * 1000;
export const DEMO_BANNER = "Preview mode (simulated data — not live telemetry)";
/** A run this long (5 minutes) gets the amber watchdog accent. */
export const WATCHDOG_MS = 5 * 60 * 1000;

/** Compact elapsed time: "MM:SS" under an hour, "60m+" from an hour on. */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds >= 3600) return "60m+";
  return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`;
}
/** One pill or focus line: the label, then the elapsed time when known ("Editing code · 01:24"). */
export const timedText = (label: string, elapsedMs?: number): string => (elapsedMs === undefined ? label : `${label} · ${formatElapsed(elapsedMs)}`);

type Run = { label?: string; startedAt?: number; workers?: number };
/** A single run is never counted aloud: no "×1". */
const parallel = (workers: number | undefined): { workers?: number } => (workers !== undefined && workers > 1 ? { workers } : {});
/** A running link's label and timer; nothing when there is no label to show. */
function annotate(run: Run | undefined, now: number): { label?: string } & Timer {
  if (!run?.label) return {};
  if (run.startedAt === undefined) return { label: run.label };
  const elapsedMs = Math.max(0, now - run.startedAt);
  return { label: run.label, elapsedMs, watchdog: elapsedMs >= WATCHDOG_MS };
}

const RANK: Record<FlowTone, number> = { unknown: -1, quiet: 0, recent: 1, running: 2 };
const strongest = (states: LinkState[]): LinkState => states.reduce<LinkState>((best, s) => (RANK[s] > RANK[best] ? s : best), "quiet");
const linkId = (from: AgentId, to: string) => `${from}-${to}`;
export const projectLinkId = (from: AgentId, to: string) =>
  AGENTS.some((agent) => agent.id === from) && watchKeys.includes(to) ? linkId(from, to) : `${from}:${to}`;
export const isProjectLink = ({ id, from, to }: Pick<FlowLink, "id" | "from" | "to">) => id === projectLinkId(from, to);

/** Hub links first (Neon → each other agent), then every agent → each project in board order. */
export function linkIds(list: readonly RoomConfig[] = rooms, agents: readonly { id: AgentId }[] = AGENTS): { id: string; from: AgentId; to: string }[] {
  const hubs = agents.filter((agent) => agent.id !== "neon").map((agent) => ({ id: linkId("neon", agent.id), from: "neon", to: agent.id }));
  return [...hubs, ...boardRooms(list).flatMap((room) => agents.map((agent) => ({ id: projectLinkId(agent.id, room.id), from: agent.id, to: room.id })))];
}

const fresh = (lastAt: number | undefined, now: number) => lastAt !== undefined && now - lastAt >= 0 && now - lastAt <= RECENT_MS;
const byRecency = (active: boolean, lastAt: number | undefined, now: number): LinkState => (active ? "running" : fresh(lastAt, now) ? "recent" : "quiet");

/** "1 lane", "2 lanes". */
const plural = (count: number, word: string) => (count === 1 ? word : word + "s");
const titleCase = (word: string) => word[0].toUpperCase() + word.slice(1).toLowerCase();

/** "claude-opus-5-5" → "Opus 5.5", CLI alias "opus" → "Opus"; any other allowlisted model is shown as is. */
const claudeModelName = (model: string) => {
  const match = /^claude-([a-z]+)-(\d+)-(\d+)(?:$|-)/i.exec(model);
  if (match) return `${titleCase(match[1])} ${match[2]}.${match[3]}`;
  return /^(opus|sonnet|haiku)$/i.test(model) ? titleCase(model) : model;
};

/** The short label: the model family when it is one Claude ships, else a bounded fallback that never echoes unknown text. */
const claudeModelShort = (model: string) => {
  const family = /^(?:claude-)?(opus|sonnet|haiku)(?:$|-)/i.exec(model);
  return family ? titleCase(family[1]) : "Claude";
};

/** "high" → "High", "xhigh" → "XHigh". */
export const effortName = (effort: string) => (/^x(?:low|high)$/.test(effort) ? "X" + titleCase(effort.slice(1)) : titleCase(effort));

/** The (family, effort) a Claude run is told apart by, as the watcher's lane id; none when the model is not a known family. */
function claudeVariant(model: string | undefined, effort: string | undefined): { id: string; family: string } | undefined {
  const family = /^(?:claude-)?(opus|sonnet|haiku)(?:$|-)/i.exec(model ?? "")?.[1].toLowerCase() ?? (!model && effort ? "sonnet" : undefined);
  return family ? { id: `model-claude-${family}${effort ? `-${effort}` : ""}`, family } : undefined;
}

const claudeRunning = ({ claude }: Roles) => claude.active || claude.workers > 0;

/**
 * One core Claude hub can name only one variant. When projects run different ones, the primary (the longest-running, so it
 * does not flip between polls) stays on the hub and every other project's run moves to that variant's own lane, together
 * with a Claude dispatch aimed at it. A lane the watcher already made for the primary variant folds back onto the hub.
 */
function splitClaudeVariants(views: Map<string, Roles | undefined>): void {
  const runs = [...views.values()].flatMap((roles) => {
    const variant = roles && claudeRunning(roles) ? claudeVariant(roles.claude.model, roles.claude.effort) : undefined;
    return variant ? [{ id: variant.id, startedAt: roles!.claude.startedAt ?? Infinity }] : [];
  });
  const primary = runs.sort((a, b) => a.startedAt - b.startedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))[0]?.id;
  if (!primary) return;
  const retarget = (neon: Roles["neon"], from: string, to: string): Roles["neon"] =>
    neon.dispatch?.target === from ? { ...neon, dispatch: { ...neon.dispatch, target: to } } : neon;
  for (const [key, roles] of views) {
    if (!roles) continue;
    let { neon, claude } = roles;
    let extras = roles.extras ?? [];
    const variant = claudeRunning(roles) ? claudeVariant(claude.model, claude.effort) : undefined;
    if (variant && variant.id !== primary) {
      const { workers, claudeWorkers: _, active: __, ...run } = claude;
      const family = titleCase(variant.family);
      const lane: ExtraRole = { ...run, ...parallel(workers), id: variant.id, name: `Claude · ${family}${claude.effort ? ` (${effortName(claude.effort)})` : ""}`,
        short: family, role: "Dynamic model", provider: "claude", active: true };
      extras = [...extras.filter((extra) => extra.id !== variant.id), lane];
      neon = retarget(neon, "claude", variant.id);
      claude = { active: false, workers: 0 };
    }
    const own = claudeRunning({ ...roles, claude }) ? undefined : extras.find((extra) => extra.id === primary);
    if (own) {
      const { id: _, name: __, short: ___, role: ____, provider: _____, workers, ...run } = own;
      claude = { ...run, workers: workers ?? 0 };
      extras = extras.filter((extra) => extra !== own);
      neon = retarget(neon, primary, "claude");
    }
    views.set(key, { ...roles, neon, claude, extras });
  }
}

/** Each listed desk's roles as the map draws them. `splitClaude` is off for readers that track the watcher's own lanes. */
function mapRoles(snapshot: OfficeSnapshot | null, list: readonly RoomConfig[], splitClaude: boolean): Map<string, Roles | undefined> {
  const views = new Map(boardRooms(list).map((room) => [room.watchKey!, deskRoles(snapshot?.desks[room.watchKey!])]));
  if (splitClaude) splitClaudeVariants(views);
  return views;
}

/**
 * Places lanes in slots. Without `slotMap` the slots follow the given order. With it, a drawn lane keeps its slot, a lane
 * no longer drawn frees it, a newcomer takes the lowest free one, and the result is in slot order.
 */
function placeLanes(shown: AgentSpec[], slotMap?: SlotMap): AgentSpec[] {
  if (!slotMap) return shown.map((spec, slot) => ({ ...spec, slot }));
  const ids = new Set(shown.map((spec) => spec.id));
  for (const id of [...slotMap.keys()]) if (!ids.has(id)) slotMap.delete(id);
  const used = new Set(slotMap.values());
  let free = 0;
  for (const { id } of shown) {
    if (slotMap.has(id)) continue;
    while (used.has(free)) free++;
    slotMap.set(id, free);
    used.add(free);
  }
  return shown.map((spec) => ({ ...spec, slot: slotMap.get(spec.id)! })).sort((a, b) => a.slot - b.slot);
}

/**
 * The agent column (the three core agents, Claude and Codex named after the newest model the watcher observed, then up to
 * MAX_EXTRA_LANES dynamic lanes running or active within RECENT_MS on any listed project) and the lanes left over.
 * Running lanes are drawn first; among equals a lane that already holds a slot stays.
 */
function roster(views: ReadonlyMap<string, Roles | undefined>, now: number, slotMap?: SlotMap): { specs: AgentSpec[]; overflow: AgentSpec[]; running: Set<string> } {
  const desks = [...views.values()].filter((roles): roles is Roles => Boolean(roles));
  /** Running roles win, then recently active ones; an old idle room never names the agent, and an undated model is the last resort. */
  const newestModel = (role: "claude" | "codex") => {
    const items = desks.map((roles) => roles[role]);
    const isActive = (item: (typeof items)[number]) => item.active || (role === "claude" && item.workers > 0);
    const newest = (list: typeof items) => list.filter((item) => item.model || (role === "claude" && item.effort)).sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))[0];
    const active = items.filter(isActive);
    return newest(active) ?? newest(items.filter((item) => !isActive(item) && fresh(item.lastActivityAt, now)))
      ?? (active.length ? undefined : newest(items.filter((item) => item.lastActivityAt === undefined)));
  };
  const claude = newestModel("claude");
  const codex = newestModel("codex")?.model;
  const claudeSpec = (agent: AgentSpec): AgentSpec => {
    const { model, effort } = claude!;
    const name = "Claude · " + (model ? claudeModelName(model) : "Sonnet") + (effort ? ` (${effortName(effort)})` : "");
    return { ...agent, name, short: model ? claudeModelShort(model) : "Sonnet", ...(model ? { model } : {}) };
  };
  const core = AGENTS.map((agent): AgentSpec => agent.id === "claude" && claude ? claudeSpec(agent)
    : agent.id === "codex" && codex ? { ...agent, name: "Codex · " + codex, model: codex } : { ...agent });
  const extras = new Map<string, AgentSpec>();
  const running = new Set<string>();
  for (const desk of desks) {
    for (const extra of desk.extras ?? []) {
      if (extra.active) running.add(extra.id);
      if (extras.has(extra.id) || !(extra.active || fresh(extra.lastActivityAt, now))) continue;
      extras.set(extra.id, { id: extra.id, name: extra.name, short: extra.short, role: extra.role, ...(extra.model ? { model: extra.model } : {}) });
    }
  }
  const ranked = [...extras.values()].sort((a, b) => Number(running.has(b.id)) - Number(running.has(a.id)) ||
    Number(slotMap?.has(b.id) ?? false) - Number(slotMap?.has(a.id) ?? false) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { specs: [...core, ...placeLanes(ranked.slice(0, MAX_EXTRA_LANES), slotMap)], overflow: ranked.slice(MAX_EXTRA_LANES), running };
}

/** The agent column only; see roster(). */
export function flowAgents(snapshot: OfficeSnapshot | null, now: number, list: readonly RoomConfig[] = roomsFor(snapshot), slotMap?: SlotMap): AgentSpec[] {
  return roster(mapRoles(snapshot, list, true), now, slotMap).specs;
}

function overflowOf(lanes: readonly AgentSpec[], running: ReadonlySet<string>, live: boolean): FlowOverflow | undefined {
  if (!lanes.length) return undefined;
  const names = lanes.map((lane) => lane.name);
  const active = live ? lanes.filter((lane) => running.has(lane.id)).length : 0;
  return { count: lanes.length, running: active, names, summary: `+${lanes.length} more ${plural(lanes.length, "lane")} off the map${active ? ` (${active} running)` : ""}: ${names.join(", ")}` };
}

/** Each agent's state on one project. Without a role summary (older watcher) only Claude is known, from the desk itself. */
function deskStates(desk: Desk, roles: Roles | undefined, agents: readonly AgentSpec[], now: number): Record<AgentId, LinkState> {
  const out: Record<AgentId, LinkState> = {};
  for (const { id } of agents) {
    if (!roles) out[id] = id === "claude" ? byRecency(desk.recent, desk.lastActivityAt, now) : "quiet";
    else if (id === "neon") out[id] = byRecency(roles.neon.active, roles.neon.lastActivityAt, now);
    else if (id === "claude") out[id] = byRecency(roles.claude.active || roles.claude.workers > 0, roles.claude.lastActivityAt, now);
    else if (id === "codex") out[id] = byRecency(roles.codex.active, roles.codex.lastActivityAt, now);
    else {
      const extra = roles.extras?.find((item) => item.id === id);
      out[id] = extra ? byRecency(extra.active, extra.lastActivityAt, now) : "quiet";
    }
  }
  return out;
}

/** Each agent's activity label and run start on one project (validated watcher fields only). */
function deskRuns(roles: Roles | undefined): Record<AgentId, Run> {
  if (!roles) return {};
  const dispatch = roles.neon.dispatch;
  const out: Record<AgentId, Run> = {
    neon: { label: roles.neon.focus, startedAt: roles.neon.startedAt ?? (dispatch?.live ? dispatch.launchedAt : undefined), workers: roles.neon.workers },
    claude: { label: roles.claude.activity, startedAt: roles.claude.startedAt, workers: roles.claude.workers },
    codex: { label: roles.codex.activity, startedAt: roles.codex.startedAt },
  };
  for (const extra of roles.extras ?? []) out[extra.id] = { label: extra.activity, startedAt: extra.startedAt, workers: extra.workers };
  return out;
}

const projectStatus = (tone: FlowTone, active: AgentId[], partial: boolean, agents: readonly AgentSpec[]): string =>
  tone === "running" ? (active.length >= 3 ? `${active.length} agents running` : `${active.map((id) => agents.find((agent) => agent.id === id)?.short ?? id).join(" · ")} running`)
    : tone === "recent" ? "Recent activity" : tone === "quiet" ? "Quiet"
    : partial ? "Incomplete data" : "Unverified";
const agentStatus = (tone: FlowTone, count: number): string =>
  tone === "running" ? (count ? `Running · ${count} ${plural(count, "project")}` : "Running") : tone === "recent" ? "Recent activity" : tone === "quiet" ? "Quiet" : "Unverified";

/** The agent's focus: its longest-running labelled link, project links before hub links. */
function agentFocus(id: AgentId, links: FlowLink[]): { focus?: string } & Timer {
  const labelled = links.filter((link) => link.from === id && link.state === "running" && link.label);
  const projects = labelled.filter(isProjectLink);
  const pool = projects.length ? projects : labelled;
  const best = pool.reduce<FlowLink | null>((top, link) => (!top || (link.elapsedMs ?? -1) > (top.elapsedMs ?? -1) ? link : top), null);
  if (!best) return {};
  return { focus: best.label, ...(best.elapsedMs !== undefined ? { elapsedMs: best.elapsedMs, watchdog: Boolean(best.watchdog) } : {}) };
}

/**
 * One project's Diamond Gate state, driven strictly by verified real or preview evidence. Never claims live, watchdog or
 * clear on stale/unavailable/null-snapshot data, and never claims clear on partial/unverified desk evidence.
 */
export function projectGateState(
  project: FlowProject,
  links: readonly FlowLink[],
  currentOrConnection: boolean | Connection,
  options?: boolean | { isDemo?: boolean; partial?: boolean; overflowWatchdog?: boolean },
): GateState {
  const isDemo = typeof options === "boolean" ? options : Boolean(options?.isDemo);
  const partial = typeof options === "object" && options !== null ? Boolean(options.partial) : false;
  const overflowWatchdog = typeof options === "object" && options !== null ? Boolean(options.overflowWatchdog) : false;
  const live = typeof currentOrConnection === "boolean" ? currentOrConnection : isDemo || currentOrConnection === "connected";
  if (!live) return "unknown";
  const hasWatchdog = overflowWatchdog || links.some((link) => isProjectLink(link) && link.to === project.id && link.state === "running" && link.watchdog === true);
  if (hasWatchdog) return "watchdog";
  if (project.gateCount > 0) return "pending";
  if (project.tone === "running") return "running";
  if (partial || project.tone === "unknown") return "unknown";
  if (project.tone === "recent") return "clear";
  return "quiet";
}

/** 4-stage horizontal signal summary: source, coordinator, parallel execution lanes, and verification gates. */
export function flowStages(map: Pick<FlowMap, "isDemo" | "connection" | "agents" | "projects" | "links" | "overflowLanes" | "waitingData" | "unverified" | "overflowWatchdogs">): FlowStage[] {
  const waiting = Boolean(map.waitingData) && !map.isDemo;
  const live = map.isDemo || (map.connection === "connected" && !waiting);
  const source: FlowStage = map.isDemo
    ? { id: "source", index: "01", label: "Source & Brain", value: "Preview", state: "warn" }
    : waiting
      ? { id: "source", index: "01", label: "Source & Brain", value: "Waiting for data", state: "unknown" }
      : map.connection === "connected"
        ? { id: "source", index: "01", label: "Source & Brain", value: "Live", state: "ok" }
        : map.connection === "stale"
          ? { id: "source", index: "01", label: "Source & Brain", value: "Stale data", state: "warn" }
          : map.connection === "unavailable"
            ? { id: "source", index: "01", label: "Source & Brain", value: "Source lost", state: "warn" }
            : { id: "source", index: "01", label: "Source & Brain", value: "Connecting", state: "unknown" };

  const neon = map.agents.find((agent) => agent.id === "neon");
  const hubRunning = live && map.links.some((link) => link.from === "neon" && !isProjectLink(link) && link.state === "running");
  const coord: FlowStage = !live || !neon || neon.tone === "unknown"
    ? { id: "coord", index: "02", label: "Coordinator", value: "Unverified", state: "unknown" }
    : hubRunning
      ? { id: "coord", index: "02", label: "Coordinator", value: "Dispatching", state: "active" }
      : neon.tone === "running"
        ? { id: "coord", index: "02", label: "Coordinator", value: neon.focus ?? "Coordinating", state: "active" }
        : { id: "coord", index: "02", label: "Coordinator", value: "Ready", state: "idle" };

  const workers = map.agents.filter((agent) => agent.id !== "neon");
  const runningAgents = workers.filter((agent) => agent.tone === "running");
  const runningWorkers = live ? runningAgents.length + (map.overflowLanes?.running ?? 0) : 0;
  const runs = live ? runningAgents.reduce((sum, agent) => sum + (agent.workers ?? 1), 0) + (map.overflowLanes?.workers ?? map.overflowLanes?.running ?? 0) : 0;
  const unverifiedAny = Boolean(map.unverified) || map.agents.some((agent) => agent.tone === "unknown") || map.projects.some((project) => project.tone === "unknown");
  const exec: FlowStage = !live
    ? { id: "exec", index: "03", label: "Parallel Execution", value: "Unverified", state: "unknown" }
    : runningWorkers > 0
      ? { id: "exec", index: "03", label: "Parallel Execution", value: runs > runningWorkers ? `${runningWorkers} ${plural(runningWorkers, "lane")} · ${runs} running` : `${runningWorkers} ${plural(runningWorkers, "lane")} running`, state: "active" }
      : unverifiedAny
        ? { id: "exec", index: "03", label: "Parallel Execution", value: "Unverified", state: "unknown" }
        : { id: "exec", index: "03", label: "Parallel Execution", value: "Quiet", state: "idle" };

  const totalGates = map.projects.reduce((sum, project) => sum + project.gateCount, 0);
  const watchdogCount = live
    ? map.links.filter((link) => isProjectLink(link) && link.state === "running" && link.watchdog === true).length + (map.overflowWatchdogs ?? 0)
    : 0;
  const gates: FlowStage = !live
    ? { id: "gates", index: "04", label: "Verification Gates", value: "Unverified", state: "unknown" }
    : totalGates > 0 && watchdogCount > 0
      ? { id: "gates", index: "04", label: "Verification Gates", value: `${totalGates} pending ${plural(totalGates, "gate")} · ${watchdogCount} 5m+ ${plural(watchdogCount, "alert")}`, state: "warn" }
      : watchdogCount > 0
        ? { id: "gates", index: "04", label: "Verification Gates", value: `${watchdogCount} 5m+ ${plural(watchdogCount, "alert")}`, state: "warn" }
        : totalGates > 0
          ? { id: "gates", index: "04", label: "Verification Gates", value: `${totalGates} pending ${plural(totalGates, "gate")}`, state: "warn" }
          : unverifiedAny
            ? { id: "gates", index: "04", label: "Verification Gates", value: "Unverified", state: "unknown" }
            : { id: "gates", index: "04", label: "Verification Gates", value: "Clear", state: "ok" };

  return [source, coord, exec, gates];
}

type AssembleMeta = {
  live: boolean;
  overflowLanes?: FlowOverflow;
  waitingData?: boolean;
  unverified?: boolean;
  partialProjects?: string[];
  overflowWatchdogs?: number;
  overflowWatchdogProjects?: string[];
};

function assemble(isDemo: boolean, connection: Connection, summary: string, specs: readonly AgentSpec[], projects: FlowProject[], links: FlowLink[], unverified: ReadonlySet<AgentId> = new Set(), meta: AssembleMeta = { live: isDemo || connection === "connected" }): FlowMap {
  const agents = specs.map((spec): FlowAgent => {
    const { id } = spec;
    const own = links.filter((link) => link.from === id || (!isProjectLink(link) && link.to === id));
    const count = projects.filter((project) => project.activeAgents.includes(id)).length;
    const best = strongest(own.map((link) => link.state));
    // An unreadable source (a partial Neon, or any unverified lane of this agent) or missing snapshot cannot confirm quiet.
    const tone: FlowTone = !meta.live ? "unknown" : unverified.has(id) && best === "quiet" ? "unknown" : best;
    // Counted only once some project has parallel runs: one run on each of several projects stays a project count.
    const mine = links.filter((link) => link.from === id && link.state === "running" && isProjectLink(link));
    const workers = mine.some((link) => link.workers) ? mine.reduce((sum, link) => sum + (link.workers ?? 1), 0) : undefined;
    return { ...spec, tone, count, statusText: agentStatus(tone, count), ...parallel(workers), ...(tone === "running" ? agentFocus(id, links) : {}) };
  });
  const base = {
    isDemo, connection, summary, agents, projects, links,
    ...(meta.overflowLanes ? { overflowLanes: meta.overflowLanes } : {}),
    ...(meta.waitingData ? { waitingData: true } : {}),
    ...(meta.unverified ? { unverified: true } : {}),
    ...(meta.partialProjects?.length ? { partialProjects: meta.partialProjects } : {}),
    ...(meta.overflowWatchdogs ? { overflowWatchdogs: meta.overflowWatchdogs } : {}),
    ...(meta.overflowWatchdogProjects?.length ? { overflowWatchdogProjects: meta.overflowWatchdogProjects } : {}),
  };
  return { ...base, stages: flowStages(base) };
}

/** The preview's dynamic lane: a second Codex model next to Sol. */
export const DEMO_LANE: AgentSpec = { id: "model-gpt-6-2-astra", name: "Astra 6.2", short: "Astra", role: "Dynamic model", model: "gpt-6.2-astra", slot: 0 };

/**
 * The preview scenario: fixed, deterministic, and never derived from the snapshot. Opus edits Alpha for 01:45 (normal),
 * Codex audits RelayDock for 06:12 (past the 5-minute watchdog) and the dynamic Astra 6.2 lane reads Epsilon for 00:48.
 */
function demoMap(connection: Connection, list: readonly RoomConfig[]): FlowMap {
  const EDIT = 105_000, AUDIT = 372_000, READ = 48_000;
  const specs: AgentSpec[] = [...AGENTS.map((agent) => ({ ...agent })), DEMO_LANE];
  const astra = DEMO_LANE.id;
  const timer = (label: string, elapsedMs: number) => ({ label, elapsedMs, watchdog: elapsedMs >= WATCHDOG_MS });
  const scenario: Record<string, { states: Record<AgentId, LinkState>; runs?: Record<AgentId, ReturnType<typeof timer>>; gates?: number }> = {
    alpha: { states: { claude: "running", neon: "recent" }, runs: { claude: timer("Editing code", EDIT) } },
    relay: { states: { codex: "running", neon: "recent" }, runs: { codex: timer("Auditing", AUDIT) } },
    epsilon: { states: { [astra]: "running", neon: "recent" }, runs: { [astra]: timer("Reading code", READ) } },
    beta: { states: { claude: "recent" } },
    gamma: { states: { neon: "recent" }, gates: 2 },
  };
  const hubs: FlowLink[] = [
    { id: linkId("neon", "claude"), from: "neon", to: "claude", state: "running", ...timer("Dispatch Claude", EDIT) },
    { id: linkId("neon", "codex"), from: "neon", to: "codex", state: "running", ...timer("Dispatch Codex", AUDIT) },
    { id: linkId("neon", astra), from: "neon", to: astra, state: "running", ...timer("Dispatch Astra 6.2", READ) },
  ];
  const links: FlowLink[] = [...hubs];
  const projects = boardRooms(list).map((room) => {
    const plan = scenario[room.id] ?? { states: {} };
    const states = specs.map((agent) => plan.states[agent.id] ?? "quiet");
    specs.forEach((agent, i) => links.push({ id: projectLinkId(agent.id, room.id), from: agent.id, to: room.id, state: states[i], ...(plan.runs?.[agent.id] ?? {}) }));
    const active = specs.filter((_, i) => states[i] === "running").map((agent) => agent.id);
    const tone = strongest(states);
    return { id: room.id, name: room.name, tone, activeAgents: active, gateCount: plan.gates ?? 0, shortStatus: projectStatus(tone, active, false, specs) };
  });
  const running = projects.filter((project) => project.tone === "running").length;
  return assemble(true, connection, `Preview · ${running} ${plural(running, "project")} with running flows`, specs, projects, links);
}

/** `list` defaults to the six rooms plus the snapshot's discovered projects; the preview always uses the fixed rooms. */
export function flowMapModel(connection: Connection, snapshot: OfficeSnapshot | null, now: number, { demo = false, slotMap, splitClaude = true }: { demo?: boolean; slotMap?: SlotMap; splitClaude?: boolean } = {}, list?: readonly RoomConfig[]): FlowMap {
  if (demo) return demoMap(connection, list ?? rooms);
  const roomList = list ?? roomsFor(snapshot);
  const live = connection === "connected" && snapshot !== null;
  const views = mapRoles(snapshot, roomList, splitClaude);
  const { specs, overflow, running: runningLanes } = roster(views, now, slotMap);
  const overflowRuns = new Map<AgentId, { total: number; parallel: boolean }>();
  const overflowIds = new Set(overflow.map((lane) => lane.id));
  const ids = new Set(specs.map((agent) => agent.id));
  const dispatches = new Map<AgentId, LinkState[]>();
  const labels = new Map<AgentId, { live: boolean; label: string; startedAt?: number }>();
  const links: FlowLink[] = [];
  const unverified = new Set<AgentId>();
  const partialProjects: string[] = [];
  let overflowWatchdogs = 0;
  const overflowWatchdogProjects: string[] = [];
  const projects = boardRooms(roomList).map((room): FlowProject => {
    const desk = snapshot?.desks[room.watchKey!];
    const gateCount = desk?.sharedBrain?.gates?.length ?? 0;
    // Last observed states; a stale read keeps only "it was active", never "it is running".
    const roles = views.get(room.watchKey!);
    const seen = desk ? deskStates(desk, roles, specs, now) : {};
    const states = specs.map((agent) => (!live && seen[agent.id] === "running" ? "recent" : seen[agent.id] ?? "quiet"));
    const runs = deskRuns(roles);
    // Only a running link carries a label and timer, so stale data never shows a live claim.
    specs.forEach((agent, i) => links.push({ id: projectLinkId(agent.id, room.id), from: agent.id, to: room.id, state: states[i],
      ...(states[i] === "running" ? { ...annotate(runs[agent.id], now), ...parallel(runs[agent.id]?.workers) } : {}) }));
    const dispatch = roles?.neon.dispatch;
    if (dispatch && dispatch.target !== "neon" && ids.has(dispatch.target)) {
      dispatches.set(dispatch.target, [...(dispatches.get(dispatch.target) ?? []), dispatch.live && live ? "running" : "recent"]);
      const known = labels.get(dispatch.target);
      if (!known || (dispatch.live && !known.live)) labels.set(dispatch.target, { live: dispatch.live, label: dispatch.label, startedAt: dispatch.launchedAt });
    }
    const active = live ? specs.filter((_, i) => states[i] === "running").map((agent) => agent.id) : [];
    const lost = unverifiedLanes(desk);
    if (live) for (const id of lost) unverified.add(id);
    const partial = Boolean(desk?.partial) || lost.length > 0;
    if (live && (partial || Boolean(roles?.neon.partial))) partialProjects.push(room.id);
    const best = strongest(states);
    // A running lane that did not fit the column still keeps its project from reading as quiet, and counts toward watchdogs.
    const undrawnActive = live ? (roles?.extras ?? []).filter((extra) => extra.active && overflowIds.has(extra.id)) : [];
    const undrawn = undrawnActive.length;
    let projectOverflowWatchdog = false;
    for (const extra of undrawnActive) {
      const known = overflowRuns.get(extra.id);
      overflowRuns.set(extra.id, { total: (known?.total ?? 0) + (extra.workers ?? 1), parallel: Boolean(known?.parallel || extra.workers) });
      if (extra.startedAt !== undefined && Math.max(0, now - extra.startedAt) >= WATCHDOG_MS) {
        overflowWatchdogs++;
        projectOverflowWatchdog = true;
      }
    }
    if (projectOverflowWatchdog) overflowWatchdogProjects.push(room.id);
    const tone: FlowTone = !live || !desk ? "unknown" : undrawn ? "running" : best === "quiet" && partial ? "unknown" : best;
    const status = projectStatus(tone, active, partial, specs);
    const shortStatus = !undrawn ? status : active.length ? `${status} · +${undrawn} other ${plural(undrawn, "lane")}` : `+${undrawn} other ${plural(undrawn, "lane")} running`;
    return { id: room.id, name: room.name, tone, activeAgents: active, gateCount, shortStatus, ...ideLabelOf(openIdes(live ? connection : "connecting", desk)) };
  });
  const hubs: FlowLink[] = specs.filter((agent) => agent.id !== "neon").map(({ id: target }) => {
    const state = strongest(dispatches.get(target) ?? []);
    return { id: linkId("neon", target), from: "neon", to: target, state, ...(state === "running" ? annotate(labels.get(target), now) : {}) };
  });
  if (live && boardRooms(roomList).some((room) => deskRoles(snapshot?.desks[room.watchKey!])?.neon.partial)) unverified.add("neon");
  const running = projects.filter((project) => project.tone === "running").length;
  const summary = connection === "stale" ? "Stale data · no running flow is confirmed"
    : connection === "unavailable" ? "Data unavailable"
    : !live ? "Waiting for data"
    : running ? `${running} ${plural(running, "project")} with running flows` : "No running flows";
  const lanesOff = overflowOf(overflow, runningLanes, live);
  const offRuns = [...overflowRuns.values()].reduce((sum, lane) => sum + (lane.parallel ? lane.total : 1), 0);
  const hidden = lanesOff && offRuns > lanesOff.running ? { ...lanesOff, workers: offRuns } : lanesOff;
  const waitingData = connection === "connected" && snapshot === null;
  const hasUnverified = live && (partialProjects.length > 0 || unverified.size > 0);
  return assemble(false, connection, summary, specs, projects, [...hubs, ...links], unverified, {
    live,
    overflowLanes: hidden,
    waitingData,
    unverified: hasUnverified,
    partialProjects,
    overflowWatchdogs,
    overflowWatchdogProjects,
  });
}
