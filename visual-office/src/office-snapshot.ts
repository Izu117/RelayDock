import { isWatchProject, watchProjectsOf } from "./presence.ts";
import { cleanModel } from "./model-name.mjs";
import { watchKeys } from "./office-rooms.ts";
import { localWorkspace, safeWorkspace } from "./workspace-path.mjs";
export { safeWorkspace } from "./workspace-path.mjs";
import { parseIsoTimestamp } from "./telemetry-time.mjs";

/** The source names a watch payload may mark as failed; anything else is treated as every source failing. */
const SOURCES: readonly unknown[] = ["agents", "transcripts"];

/** "partial": a source could not be read and nothing positive was seen, so quiet is not verified. */
export type DeskState = "quiet" | "recent" | "running" | "partial";
const IDE_NAMES = { antigravity: "Antigravity", cursor: "Cursor", vscode: "VS Code" } as const;
type IdeId = keyof typeof IDE_NAMES;
export type IdePresence = { id: IdeId; name: typeof IDE_NAMES[IdeId]; label: "IDE open" };
export type Desk = {
  state: DeskState;
  recent: boolean;
  /** Epoch ms of the newest observed Claude transcript write, straight from the source; absent when none or unparsable. */
  lastActivityAt?: number;
  /** null = unknown (no agent data, or the agent source failed and saw nothing). */
  workers: number | null;
  /** null = the transcript source failed and saw nothing, so zero is not verified. */
  delegations: number | null;
  /** Present only when a source failed. */
  partial?: { agents: boolean; transcripts: boolean; cursor?: true };
  /** Present only when a positive count came from a healthy source while another contributing source failed: the count is a lower bound. */
  atLeast?: { workers: boolean; delegations: boolean };
  /** The project's newest delegation, as supplied by the watcher (merged `lastDelegation` contract); absent when none or malformed. */
  lastDelegation?: Handoff;
  /** Read-only Shared Brain note for this project (Packet 2); absent when none or malformed. */
  sharedBrain?: BrainNote;
  brainHygiene?: BrainHygiene;
  /** Per-agent role summary for the flow map; absent when the watcher sent none or it was malformed. */
  roles?: Roles;
  /** Canonical per-project lanes. Absent on older watcher payloads. */
  lanes?: Lane[];
  /** Open workspaces are display metadata independent of agent activity. */
  ide?: { open: true; ides: IdePresence[] };
};
/**
 * Times are epoch ms. `dispatch` is Neon's latest Claude/Codex launch seen in its own transcript. `partial`: the
 * Antigravity home exists but could not be fully read, so a quiet Neon is unverified.
 */
/** `target` is "claude", "codex" or a dynamic lane id (EXTRA_ID); a dynamic label is "Dispatch <lane name>". */
export type NeonRole = { active: boolean; workers?: number; lastActivityAt?: number; startedAt?: number; focus?: string; dispatch?: { target: string; label: string; live: boolean; launchedAt?: number }; partial?: true };
/** `activity` is one of WORKER_ACTIVITIES; `startedAt` (epoch ms) is when the current run began; `model` an allowlisted model name. All optional. */
export type WorkerRole = { active: boolean; workers?: number; claudeWorkers?: number; effort?: string; lastActivityAt?: number; activity?: string; startedAt?: number; model?: string };
/** A dynamic agent lane on one project. */
export type ExtraRole = { id: string; name: string; short: string; role: string; active: boolean; provider?: Lane["provider"]; workers?: number; effort?: string; model?: string; activity?: string; startedAt?: number; lastActivityAt?: number };
type CoreWorkerRole = WorkerRole & { workers: number };
export type Roles = { neon: NeonRole; claude: CoreWorkerRole; codex: CoreWorkerRole; extras?: ExtraRole[] };
export type Lane = {
  id: string;
  kind: "core" | "parallel" | "model" | "external" | "ide";
  provider: "antigravity" | "claude" | "codex" | "external" | "cursor";
  name: string;
  short: string;
  role: string;
  status: "running" | "recent" | "quiet" | "unknown";
  active: boolean;
  workers?: number;
  claudeWorkers?: number;
  effort?: string;
  model?: string;
  activity?: string;
  startedAt?: number;
  lastActivityAt?: number;
  partial?: true;
  dispatch?: NeonRole["dispatch"];
};
const MAX_ROLE_WORKERS = 999;
/** Every display string is compared and rendered in NFC, so a decomposed (NFD) source reads and deduplicates the same. */
const nfc = (value: unknown) => typeof value === "string" ? value.normalize("NFC") : undefined;
/** The only activity texts accepted for Claude and Codex (the watcher's fixed enum); anything else is dropped. */
export const WORKER_ACTIVITIES: readonly string[] = ["Reading code", "Editing code", "Running command", "Calling subagent", "Auditing", "Working"];
const NEON_FOCUS: readonly unknown[] = ["Coordinating", "Verifying", "Exploring", "Editing", "Working"];
const DISPATCH_LABELS: Record<string, string> = { claude: "Dispatch Claude", codex: "Dispatch Codex" };
export const CORE_AGENT_IDS: readonly string[] = ["neon", "claude", "codex"];
/** Dynamic lane ids: lower-case words joined by "-" (model-gpt-6-2-astra, fable). */
export const EXTRA_ID = /^[a-z0-9][a-z0-9-]{1,39}$/;
const PROTOTYPE_KEYS = new Set(["constructor", "__proto__", "prototype", "toString", "valueOf", "hasOwnProperty"]);
// Lane names and roles: letters, digits, spaces and a few marks; never a path, markup or command syntax.
const LANE_TEXT = /^[\p{L}\p{N}][\p{L}\p{N} ._·+()-]*$/u;
const MAX_EXTRAS = 12;
/** Credential-shaped text never becomes a label: key ids, secret prefixes, UUIDs and long hex tokens. */
const SECRET_SHAPES: readonly RegExp[] = [
  /^(?:AKIA|ASIA|AIDA|AROA)[A-Z0-9]{12,}$/i,
  /^(?:sk|pk|rk|gh[pousr]|xox[abprs]|akia)[-_]/i,
  /^(?:github_pat_|glpat-|npm_)/i,
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  /^[0-9a-f]{32,}$/i,
];
/** Checked on the whole string and on each token (split at spaces and the marks that can wrap one, edge dots trimmed). */
const secretShaped = (text: string) => [text, ...text.split(/[\s()·+]+/u).map((token) => token.replace(/^\.+|\.+$/g, ""))]
  .some((token) => SECRET_SHAPES.some((shape) => shape.test(token)));
const laneText = (value: unknown, max: number): string | null => {
  const text = nfc(value);
  return text !== undefined && text.length <= max && LANE_TEXT.test(text) && !secretShaped(text) ? text : null;
};
const isExtraId = (value: unknown): value is string => typeof value === "string" && EXTRA_ID.test(value) &&
  !CORE_AGENT_IDS.includes(value) && !PROTOTYPE_KEYS.has(value);
const dispatchLabel = (target: string, raw: unknown, maxName = 30): string | null => {
  const label = nfc(raw);
  if (Object.hasOwn(DISPATCH_LABELS, target)) return label === DISPATCH_LABELS[target] ? label : null;
  return isExtraId(target) && label !== undefined && label.startsWith("Dispatch ") && laneText(label.slice(9), maxName) ? label : null;
};
const optionalModel = (value: unknown): { model?: string } => {
  const model = cleanModel(value);
  return model ? { model } : {};
};
const optionalEffort = (value: unknown): { effort?: string } => {
  const effort = typeof value === "string" ? value.toLowerCase() : "";
  return /^(?:xlow|low|medium|high|xhigh|max)$/u.test(effort) && effort.trim() === effort ? { effort } : {};
};
const validWorkers = (value: unknown, min = 1): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= MAX_ROLE_WORKERS;
const optionalWorkers = (workers: unknown, min = 1): { workers?: number } => validWorkers(workers, min) ? { workers } : {};
const optionalClaudeWorkers = (value: unknown): { claudeWorkers?: number } =>
  validWorkers(value, 0) ? { claudeWorkers: value } : {};

/** Optional fields added later: a malformed value is dropped on its own and never invalidates its role. */
const optionalTime = (value: unknown): { startedAt?: number } => {
  const ms = roleTime(value);
  return typeof ms === "number" ? { startedAt: ms } : {};
};
const optionalActivity = (value: unknown): { activity?: string } => {
  const text = nfc(value);
  return text !== undefined && WORKER_ACTIVITIES.includes(text) ? { activity: text } : {};
};

/** null = absent; undefined = malformed. */
const roleTime = (value: unknown): number | null | undefined => {
  if (value === undefined) return null;
  const ms = parseIsoTimestamp(value);
  return Number.isFinite(ms) ? ms : undefined;
};
function workerRole(value: unknown, claude = false): CoreWorkerRole | null {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || typeof v.active !== "boolean") return null;
  if (v.workers !== undefined && !validWorkers(v.workers, 0)) return null;
  const last = roleTime(v.lastActivity);
  if (last === undefined) return null;
  return { active: v.active, workers: v.workers ?? 0,
    ...(last !== null ? { lastActivityAt: last } : {}), ...optionalActivity(v.activity), ...optionalTime(v.startedAt),
    ...optionalModel(v.model), ...optionalEffort(v.effort), ...(claude ? optionalClaudeWorkers(v.claudeWorkers) : {}) };
}
/** One dynamic lane; null when any required field is malformed. Optional fields are dropped on their own. */
function extraRole(value: unknown): ExtraRole | null {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || Array.isArray(v) || !isExtraId(v.id) || typeof v.active !== "boolean") return null;
  const name = laneText(v.name, 48), short = laneText(v.short, 16), role = laneText(v.role, 24);
  if (!name || !short || !role) return null;
  const cursor = v.id === "cursor";
  if (cursor && (name !== "Cursor · Agent" || short !== "Cursor" || role !== "IDE Agent")) return null;
  const last = roleTime(v.lastActivity);
  const provider = v.provider as Lane["provider"];
  return { id: v.id, name, short, role, active: v.active, ...(!cursor ? optionalModel(v.model) : {}), ...optionalActivity(v.activity),
    ...(role === "Dynamic model" && v.id.startsWith("model-") && MODEL_PROVIDERS.has(provider) ? { provider } : {}),
    ...optionalWorkers(v.workers), ...optionalEffort(v.effort),
    ...(!cursor || v.active ? optionalTime(v.startedAt) : {}),
    ...(typeof last === "number" ? { lastActivityAt: last } : {}) };
}
function extraRoles(value: unknown): ExtraRole[] {
  if (!Array.isArray(value)) return [];
  const out: ExtraRole[] = [];
  for (const item of value.slice(0, MAX_EXTRAS)) {
    const extra = extraRole(item);
    if (extra && !out.some((known) => known.id === extra.id)) out.push(extra);
  }
  return out;
}
function neonRole(value: unknown): NeonRole | null {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || typeof v.active !== "boolean") return null;
  const last = roleTime(v.lastActivity);
  if (last === undefined) return null;
  const text = nfc(v.focus);
  const focus = text !== undefined && NEON_FOCUS.includes(text) ? text : undefined;
  let dispatch: NeonRole["dispatch"];
  const d = v.dispatch as Record<string, unknown> | null | undefined;
  const label = d && typeof d === "object" && typeof d.target === "string" ? dispatchLabel(d.target, d.label) : null;
  if (d && label && typeof d.live === "boolean") {
    const launchedAt = roleTime(d.launchedAt);
    if (launchedAt !== undefined) dispatch = { target: d.target as string, label, live: d.live, ...(launchedAt !== null ? { launchedAt } : {}) };
  }
  return { active: v.active, ...optionalWorkers(v.workers), ...(last !== null ? { lastActivityAt: last } : {}), ...optionalTime(v.startedAt), ...(focus ? { focus } : {}), ...(dispatch ? { dispatch } : {}),
    ...(v.partial === true ? { partial: true as const } : {}) };
}
/** Only what the flow map shows. Malformed roles are dropped on their own and never invalidate the snapshot. */
function roles(value: unknown): Roles | null {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const neon = neonRole(v.neon), claude = workerRole(v.claude, true), codex = workerRole(v.codex);
  if (!neon || !claude || !codex) return null;
  const extras = extraRoles(v.extras);
  return { neon, claude, codex, ...(extras.length ? { extras } : {}) };
}

const CORE_LANES = {
  neon: { provider: "antigravity", role: "Coordinator" },
  claude: { provider: "claude", role: "Lead Coder" },
  codex: { provider: "codex", role: "Backend & Audit" },
} as const;
const DYNAMIC_LANES = {
  parallel: { provider: "codex", role: "Parallel lane" },
  model: { provider: "codex", role: "Dynamic model" },
  external: { provider: "external", role: "External agent" },
  ide: { provider: "cursor", role: "IDE Agent" },
} as const;
const MODEL_PROVIDERS = new Set<Lane["provider"]>(["codex", "antigravity", "claude", "cursor"]);
const LANE_STATUSES: readonly Lane["status"][] = ["running", "recent", "quiet", "unknown"];

function laneRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const proto = Object.getPrototypeOf(value);
  return (proto === Object.prototype || proto === null) && !Object.keys(value).some((key) => PROTOTYPE_KEYS.has(key))
    ? value as Record<string, unknown> : null;
}

function idePresence(value: unknown): Desk["ide"] {
  const v = laneRecord(value);
  if (!v || v.open !== true || !Array.isArray(v.ides)) return undefined;
  const ides = new Map<IdeId, IdePresence>();
  for (const item of v.ides) {
    const record = laneRecord(item);
    const id = nfc(record?.id) as IdeId | undefined;
    if (!id || !Object.hasOwn(IDE_NAMES, id) || ides.has(id)) continue;
    const name = IDE_NAMES[id];
    if (nfc(record?.name) === name && nfc(record?.label) === "IDE open") {
      ides.set(id, { id, name, label: "IDE open" });
    }
    if (ides.size === Object.keys(IDE_NAMES).length) break;
  }
  return ides.size ? { open: true, ides: [...ides.values()].sort((a, b) => a.id < b.id ? -1 : 1) } : undefined;
}

function canonicalDispatch(value: unknown): Lane["dispatch"] {
  const d = laneRecord(value);
  if (!d || typeof d.target !== "string" || typeof d.live !== "boolean") return undefined;
  const label = dispatchLabel(d.target, d.label, 48);
  if (!label) return undefined;
  const launchedAt = roleTime(d.launchedAt);
  return { target: d.target, label, live: d.live, ...(typeof launchedAt === "number" ? { launchedAt } : {}) };
}

function canonicalLane(value: unknown): Lane | null {
  const v = laneRecord(value);
  if (!v || typeof v.id !== "string" || typeof v.kind !== "string" || typeof v.active !== "boolean") return null;
  const { id, active } = v;
  const kind = v.kind as Lane["kind"], status = v.status as Lane["status"];
  const expected = kind === "core" && Object.hasOwn(CORE_LANES, id) ? CORE_LANES[id as keyof typeof CORE_LANES]
    : isExtraId(id) && Object.hasOwn(DYNAMIC_LANES, kind) ? DYNAMIC_LANES[kind as keyof typeof DYNAMIC_LANES] : null;
  const providerValid = expected && (kind === "model"
    ? typeof v.provider === "string" && MODEL_PROVIDERS.has(v.provider as Lane["provider"])
    : v.provider === expected.provider);
  if (!expected || !providerValid || nfc(v.role) !== expected.role || !LANE_STATUSES.includes(status) || (status === "running") !== active) return null;
  if ((kind === "model") !== id.startsWith("model-") || (kind === "parallel" && !id.startsWith("codex-slot-"))) return null;
  if (kind === "model" && v.provider === "claude" && !id.startsWith("model-claude-")) return null;
  const name = laneText(nfc(v.name), 48), short = laneText(nfc(v.short), 16);
  if (!name || !short) return null;
  if ((kind === "ide") !== (id === "cursor") || (kind === "ide" &&
      (name !== "Cursor · Agent" || short !== "Cursor" ||
        (status !== "running" && status !== "recent" && !(status === "unknown" && v.partial === true))))) return null;
  const activity = nfc(v.activity);
  const last = roleTime(v.lastActivity);
  const workers = v.workers;
  const dispatch = id === "neon" ? canonicalDispatch(v.dispatch) : undefined;
  const provider = (kind === "model" ? v.provider : expected.provider) as Lane["provider"];
  return { id, kind, provider, name, short, role: expected.role, status, active,
    ...optionalWorkers(workers, id === "claude" || id === "codex" ? 0 : 1),
    ...(id === "claude" ? optionalClaudeWorkers(v.claudeWorkers) : {}), ...optionalEffort(v.effort),
    ...(kind !== "ide" ? optionalModel(v.model) : {}),
    ...(activity && (WORKER_ACTIVITIES.includes(activity) || (kind !== "ide" && NEON_FOCUS.includes(activity))) ? { activity } : {}),
    ...(active ? optionalTime(v.startedAt) : {}), ...(typeof last === "number" ? { lastActivityAt: last } : {}),
    ...(v.partial === true ? { partial: true as const } : {}), ...(dispatch ? { dispatch } : {}) };
}

function canonicalLanes(value: unknown): Lane[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: Lane[] = [];
  const ids = new Set<string>();
  let extras = 0;
  for (const item of value) {
    const lane = canonicalLane(item);
    if (!lane || ids.has(lane.id)) continue;
    const takesSlot = lane.kind !== "core" && !(lane.kind === "ide" && lane.status === "unknown");
    if (takesSlot && extras >= MAX_EXTRAS) continue;
    if (takesSlot) extras++;
    ids.add(lane.id);
    out.push(lane);
  }
  return out;
}

/** Ids of the desk's canonical lanes that could not be fully read: their not-running state is not verified. */
export const unverifiedLanes = (desk: Desk | undefined): string[] =>
  (desk?.lanes ?? []).filter((lane) => lane.status === "unknown" || lane.partial).map((lane) => lane.id);

/**
 * The role summary every view reads: the canonical lanes when the watcher sent any, else the legacy `roles`. A core or
 * dynamic lane that was dropped as malformed falls back to its legacy role; a registry CLI keeps its own legacy role label.
 */
export function deskRoles(desk: Desk | undefined): Roles | undefined {
  const lanes = desk?.lanes;
  if (!lanes?.length) return desk?.roles;
  const legacy = desk!.roles;
  const timing = ({ startedAt, lastActivityAt }: Lane) => ({
    ...(startedAt !== undefined ? { startedAt } : {}), ...(lastActivityAt !== undefined ? { lastActivityAt } : {}),
  });
  const labelled = ({ activity, model, effort }: Lane) => ({
    ...(activity && WORKER_ACTIVITIES.includes(activity) ? { activity } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}),
  });
  const worker = (id: "claude" | "codex"): CoreWorkerRole => {
    const lane = lanes.find((item) => item.id === id);
    return lane ? { active: lane.active, workers: lane.workers ?? 0, ...timing(lane), ...labelled(lane),
      ...optionalClaudeWorkers(lane.claudeWorkers) } : legacy?.[id] ?? { active: false, workers: 0 };
  };
  const lane = lanes.find((item) => item.id === "neon");
  const neon: NeonRole = lane ? { active: lane.active, ...optionalWorkers(lane.workers), ...timing(lane), ...(lane.activity && NEON_FOCUS.includes(lane.activity) ? { focus: lane.activity } : {}),
    ...(lane.dispatch ? { dispatch: lane.dispatch } : {}), ...(lane.partial ? { partial: true as const } : {}) }
    : legacy?.neon ?? { active: false, partial: true };
  const canonical = lanes.filter((item) => item.kind !== "core").map((item): ExtraRole => ({
    id: item.id, name: item.name, short: item.short, role: legacy?.extras?.find((extra) => extra.id === item.id)?.role ?? item.role,
    active: item.active, ...optionalWorkers(item.workers), ...timing(item), ...labelled(item),
    ...(item.kind === "model" ? { provider: item.provider } : {}),
  }));
  const fallback = (legacy?.extras ?? []).filter((extra) => !canonical.some((item) => item.id === extra.id));
  const extras = [...canonical, ...fallback].slice(0, MAX_EXTRAS);
  return { neon, claude: worker("claude"), codex: worker("codex"), ...(extras.length ? { extras } : {}) };
}

/** A run the watcher saw start and finish between two of its reads (the only buffered event the viewer surfaces). */
export type CompletedRun = { seq: number; project: string; lane: string; startedAt: number; endedAt: number };
/** `cursor` and `epoch` resume the watcher's event buffer after a reconnect. */
export type SnapshotActivity = { epoch: string; cursor: number; events: CompletedRun[] };
const ACTIVITY_EPOCH = /^[0-9a-f]{12}$/;
const MAX_CURSOR = 999_999_999;
const MAX_EVENTS = 200;
const isSeq = (value: unknown, max: number): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= max;

/** Absent or malformed: no cursor. A malformed or unrelated event is dropped on its own. */
function snapshotActivity(value: unknown, desks: Record<string, Desk>): SnapshotActivity | null {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || typeof v.epoch !== "string" || !ACTIVITY_EPOCH.test(v.epoch) || !isSeq(v.cursor, MAX_CURSOR) || !Array.isArray(v.events)) return null;
  const events: CompletedRun[] = [];
  for (const item of v.events.slice(-MAX_EVENTS)) {
    const e = item as Record<string, unknown> | null;
    if (!e || typeof e !== "object" || e.type !== "run_completed" || !isSeq(e.seq, v.cursor)) continue;
    if (typeof e.project !== "string" || !Object.hasOwn(desks, e.project)) continue;
    if (typeof e.lane !== "string" || !(e.lane === "claude" || e.lane === "codex" || isExtraId(e.lane))) continue;
    const startedAt = roleTime(e.startedAt), endedAt = roleTime(e.endedAt);
    if (typeof startedAt !== "number" || typeof endedAt !== "number" || endedAt < startedAt) continue;
    events.push({ seq: e.seq, project: e.project, lane: e.lane, startedAt, endedAt });
  }
  return { epoch: v.epoch, cursor: v.cursor, events };
}

/**
 * `updatedAt` is a date (YYYY-MM-DD, from the handoff header) or a full ISO time (file mtime). `gates` and `nextSteps` are
 * null when no handoff was recognized (unknown), and [] only when a recognized handoff lists none.
 */
export type BrainNote = { status: string | null; updatedAt: string | null; summary: string[]; gates: string[] | null; nextSteps: string[] | null };
const MAX_BRAIN_TEXT = 240;
const MAX_BRAIN_ITEMS = 3;
const BRAIN_DATE = /^(\d{4}-\d{2}-\d{2})(?:T(\d{2}:\d{2})(?:(:\d{2})(\.\d+)?)?(Z|[+-]\d{2}:\d{2}))?$/;

const brainText = (value: unknown): string | null | undefined => {
  if (value === null || value === undefined) return null;
  const text = nfc(value);
  return text !== undefined && text.trim() && text.length <= MAX_BRAIN_TEXT ? text.trim() : undefined;
};
/** undefined = malformed; null = unknown (absent or null), kept apart from a verified empty list. */
const brainList = (value: unknown): string[] | null | undefined => {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.length > MAX_BRAIN_ITEMS) return undefined;
  const list = value.map(brainText);
  return list.every((item): item is string => typeof item === "string") ? list : undefined;
};

/** Only what the detail panel shows. A malformed note is dropped on its own and never invalidates the snapshot. */
function brainNote(value: unknown): BrainNote | null {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const status = brainText(v.status);
  const updatedAt = brainText(v.updatedAt);
  const listed = brainList(v.summary);
  const gates = brainList(v.gates);
  const nextSteps = brainList(v.nextSteps);
  if (status === undefined || updatedAt === undefined || listed === undefined || gates === undefined || nextSteps === undefined) return null;
  const summary = listed ?? [];
  if (updatedAt !== null) {
    const parts = BRAIN_DATE.exec(updatedAt);
    if (!parts) return null;
    const [, date, clock = "00:00", seconds = ":00", fraction = "", zone = "Z"] = parts;
    const timestamp = `${date}T${clock}${seconds}${fraction.slice(0, 4)}${zone}`;
    if (!Number.isFinite(parseIsoTimestamp(timestamp))) return null;
  }
  if (!status && !updatedAt && !summary.length && !gates?.length && !nextSteps?.length) return null;
  return { status, updatedAt, summary, gates, nextSteps };
}

const HYGIENE_LABELS = {
  fresh: "Synced", stale: "Commit drift", dirty: "Uncommitted",
  oversized: "Over 60 lines", missing: "Missing handoff", unknown: "Unchecked",
} as const;
const HYGIENE_ISSUES = ["missing", "oversized", "stale", "dirty", "unpushed"] as const;
type HygieneStatus = keyof typeof HYGIENE_LABELS;
type HygieneIssue = typeof HYGIENE_ISSUES[number];
export type BrainHygiene = {
  status: HygieneStatus;
  label: typeof HYGIENE_LABELS[HygieneStatus];
  issues: HygieneIssue[];
  handoffLines: number | null;
  headSha: string | null;
  dirtyCount: number | null;
  aheadCount: number | null;
};
const HYGIENE_FIELDS = ["status", "label", "issues", "handoffLines", "headSha", "dirtyCount", "aheadCount"] as const;
const hygieneCount = (value: unknown): value is number | null =>
  value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= 0);
const hygieneIssue = (value: unknown): value is HygieneIssue => HYGIENE_ISSUES.some((issue) => issue === value);

function brainHygiene(value: unknown): BrainHygiene | null {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || Array.isArray(v) ||
      Object.keys(v).length !== HYGIENE_FIELDS.length || !HYGIENE_FIELDS.every((field) => Object.hasOwn(v, field))) return null;
  if (typeof v.status !== "string" || !Object.hasOwn(HYGIENE_LABELS, v.status)) return null;
  const status = v.status as HygieneStatus;
  const label = HYGIENE_LABELS[status];
  const { issues, handoffLines, headSha, dirtyCount, aheadCount } = v;
  if (nfc(v.label) !== label ||!Array.isArray(issues) || issues.length > HYGIENE_ISSUES.length ||
      ![...issues].every(hygieneIssue) || new Set(issues).size !== issues.length) return null;
  if (!hygieneCount(handoffLines) || !hygieneCount(dirtyCount) || !hygieneCount(aheadCount) ||
      (headSha !== null && (typeof headSha !== "string" || !/^[0-9a-f]{7,12}$/.test(headSha)))) return null;
  if (status === "unknown" || handoffLines === 0) {
    if (headSha !== null || dirtyCount !== null || aheadCount !== null) return null;
    if (status === "unknown") {
      if (handoffLines !== null || issues.length !== 0) return null;
    } else if (status !== "missing" || issues.length !== 1 || issues[0] !== "missing") return null;
  } else {
    if (headSha === null || dirtyCount === null ||
        issues.includes("missing") !== (handoffLines === null) ||
        issues.includes("oversized") !== (handoffLines !== null && handoffLines > 60) ||
        (issues.includes("stale") && handoffLines === null) ||
        issues.includes("dirty") !== (dirtyCount > 0) ||
        issues.includes("unpushed") !== (aheadCount !== null && aheadCount > 0)) return null;
    const primary = HYGIENE_ISSUES.find((issue) => issue !== "unpushed" && issues.includes(issue)) ?? "fresh";
    if (status !== primary) return null;
  }
  return { status, label, issues: [...issues], handoffLines, headSha, dirtyCount, aheadCount };
}

export type HandoffOutcome = "pending" | "completed" | "failed" | "killed" | "unknown";
export type Handoff = { cli: string; mode: "foreground" | "background"; launchedAt: number; live: boolean; outcome: HandoffOutcome };
const HANDOFF_OUTCOMES: readonly unknown[] = ["pending", "completed", "failed", "killed", "unknown"];
const CLI_LABELS: readonly unknown[] = ["Codex CLI", "OpenCode CLI", "Antigravity CLI"];

/** Only what the strip shows. A malformed summary is dropped on its own and never invalidates the snapshot. */
function handoff(value: unknown): Handoff | null {
  const v = value as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || v.caller !== "claude") return null;
  const cli = v.cli;
  const launchedAt = roleTime(v.launchedAt);
  if (typeof cli !== "string" || !CLI_LABELS.includes(cli) || typeof launchedAt !== "number") return null;
  if (v.mode !== "foreground" && v.mode !== "background") return null;
  if (!HANDOFF_OUTCOMES.includes(v.outcome)) return null;
  // Live means a pending task the watcher still has evidence for; any settled outcome is not live.
  return { cli, mode: v.mode, launchedAt, outcome: v.outcome as HandoffOutcome, live: v.live === true && v.outcome === "pending" };
}
/**
 * A project discovered from the Shared Brain index (watch-only). `root` is present only when the watcher judged the workspace
 * path safe to show in the local browser.
 */
export type CatalogEntry = { id: string; name: string; brain?: string; root?: string };
/**
 * `catalog` lists discovered projects that also have a valid desk; absent from older watchers. `replaceCatalog: true`
 * means the live catalog supplies the rooms. `brainRoot` is present only when explicitly configured.
 */
export type OfficeSnapshot = { at: number; desks: Record<string, Desk>; catalog?: CatalogEntry[]; replaceCatalog?: true; brainRoot?: string; activity?: SnapshotActivity };
export type Connection = "connecting" | "connected" | "stale" | "unavailable";
const CATALOG_ID = /^[a-z0-9][a-z0-9-]{1,31}$/;
const CATALOG_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,47}$/u;
const CATALOG_BRAIN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_CATALOG = 12;
function catalogEntries(value: unknown, reserved: readonly string[]): CatalogEntry[] {
  if (!Array.isArray(value)) return [];
  const out: CatalogEntry[] = [];
  for (const item of value.slice(0, MAX_CATALOG)) {
    const v = item as Record<string, unknown> | null;
    if (!v || typeof v !== "object" || typeof v.id !== "string" || !CATALOG_ID.test(v.id) ||
      PROTOTYPE_KEYS.has(v.id) || reserved.includes(v.id) || out.some((known) => known.id === v.id)) continue;
    const name = nfc(v.name);
    if (name === undefined || !CATALOG_NAME.test(name) || secretShaped(name)) continue;
    if (v.brain !== undefined && (typeof v.brain !== "string" || !CATALOG_BRAIN.test(v.brain) || secretShaped(v.brain))) continue;
    out.push({ id: v.id, name, ...(v.brain !== undefined ? { brain: v.brain } : {}), ...(safeWorkspace(v.root) ? { root: v.root } : {}) });
  }
  return out;
}

/** One desk per watch key; rooms without a project have no key and never appear here. Discovered projects are additive. */
export function officeSnapshot(value: unknown, receivedAt: number, keys: readonly string[] = watchKeys): OfficeSnapshot | null {
  const projects = watchProjectsOf(value);
  if (!projects) return null;
  const desks: Record<string, Desk> = {};
  const brainRoot = localWorkspace((value as { brainRoot?: unknown }).brainRoot);
  const brain = brainRoot ? { brainRoot } : {};

  if ((value as { replaceCatalog?: unknown }).replaceCatalog === true) {
    // The catalog replaces the default rooms: only entries with a valid desk count, and none valid fails closed.
    const catalog = catalogEntries((value as { catalog?: unknown }).catalog, ["unassigned"]).filter((entry) => {
      const desk = Object.hasOwn(projects, entry.id) ? deskOf(projects[entry.id]) : null;
      if (desk) desks[entry.id] = desk;
      return Boolean(desk);
    });
    if (!catalog.length) return null;
    const at = parseIsoTimestamp((value as { observedAt?: unknown }).observedAt);
    const activity = snapshotActivity((value as { activity?: unknown }).activity, desks);
    return { at: Number.isFinite(at) ? at : receivedAt, desks, catalog, replaceCatalog: true, ...brain, ...(activity ? { activity } : {}) };
  }

  for (const id of keys) {
    const desk = !PROTOTYPE_KEYS.has(id) && Object.hasOwn(projects, id) ? deskOf(projects[id]) : null;
    // Every required key must be present and well formed.
    if (!desk) return null;
    desks[id] = desk;
  }
  // A discovered project without a valid desk is left out on its own; it never invalidates the snapshot.
  const catalog = catalogEntries((value as { catalog?: unknown }).catalog, [...keys, "unassigned"]).filter((entry) => {
    const desk = Object.hasOwn(projects, entry.id) ? deskOf(projects[entry.id]) : null;
    if (desk) desks[entry.id] = desk;
    return Boolean(desk);
  });
  const at = parseIsoTimestamp((value as { observedAt?: unknown }).observedAt);
  const activity = snapshotActivity((value as { activity?: unknown }).activity, desks);
  return { at: Number.isFinite(at) ? at : receivedAt, desks, ...(catalog.length ? { catalog } : {}), ...brain, ...(activity ? { activity } : {}) };
}

function deskOf(project: unknown): Desk | null {
  if (!isWatchProject(project)) return null;
  const { claude, agents, delegations, partial } = project;
  // A malformed marker is treated as every source failing, never as healthy.
  const failed: readonly unknown[] = partial === undefined ? []
    : Array.isArray(partial) && partial.every((source) => SOURCES.includes(source)) ? partial : SOURCES;
  const agentsFailed = failed.includes("agents");
  const transcriptsFailed = failed.includes("transcripts");
  if (agents !== undefined && (!Array.isArray(agents) ||
    agents.some((agent) => !["running", "ended", "stopped"].includes(agent?.state)))) return null;
  if (delegations.some((delegation) => !["running", "ended"].includes(delegation?.state))) return null;
  const seenWorkers = agents?.filter((agent) => agent.state === "running").length ?? null;
  const seenDelegations = delegations.filter((delegation) => delegation.state === "running").length;
  // Positive activity from a healthy source always shows; only an unverified zero becomes unknown.
  const workers = seenWorkers === 0 && agentsFailed ? null : seenWorkers;
  const runningDelegations = seenDelegations === 0 && transcriptsFailed ? null : seenDelegations;
  const lanes = canonicalLanes((project as { lanes?: unknown }).lanes);
  const cursorFailed = lanes?.some((lane) => lane.kind === "ide" && lane.partial === true);
  const partialDesk = agentsFailed || transcriptsFailed || cursorFailed;
  const atLeast = { workers: Boolean(seenWorkers) && agentsFailed, delegations: seenDelegations > 0 && transcriptsFailed };
  const state: DeskState = seenWorkers || seenDelegations ? "running" : claude.active ? "recent" : partialDesk ? "partial" : "quiet";
  const lastActivity = parseIsoTimestamp(claude.lastActivity);
  const last = handoff((project as { lastDelegation?: unknown }).lastDelegation);
  const brain = brainNote((project as { sharedBrain?: unknown }).sharedBrain);
  const hygiene = brainHygiene((project as { brainHygiene?: unknown }).brainHygiene);
  const role = roles((project as { roles?: unknown }).roles);
  const ide = idePresence((project as { ide?: unknown }).ide);
  return { state, recent: claude.active, ...(Number.isFinite(lastActivity) ? { lastActivityAt: lastActivity } : {}), workers, delegations: runningDelegations,
    ...(last ? { lastDelegation: last } : {}),
    ...(brain ? { sharedBrain: brain } : {}),
    ...(hygiene ? { brainHygiene: hygiene } : {}),
    ...(role ? { roles: role } : {}),
    ...(lanes ? { lanes } : {}),
    ...(ide ? { ide } : {}),
    ...(partialDesk ? { partial: { agents: agentsFailed, transcripts: transcriptsFailed, ...(cursorFailed ? { cursor: true as const } : {}) } } : {}),
    ...(atLeast.workers || atLeast.delegations ? { atLeast } : {}) };
}
