// Read-only Codex Desktop activity source (spec 006a, Codex side). Metadata only: event names, timestamps,
// thread ids and outcomes. Prompts, reports and tool output are never kept or sent.
//
// Evidence (rollout files under <codex home>/sessions/YYYY/MM/DD/rollout-*.jsonl), checked on three real child
// threads of Codex Desktop parents:
//   human prompt   parent event_msg task_started whose turn_attribution has turn_trigger composer|remote_ios|user and
//                  no parent_turn_id / initiating_agent_path. A new chat (session_meta alone) proves nothing.
//                  Kept only as `lastPrompt` metadata: no prompt_received event is emitted, so Codex never drives the
//                  Claude visitor (handoff) choreography.
//   child start    child rollout first record session_meta: thread_source "subagent", source.subagent.thread_spawn
//                  { parent_thread_id, agent_path }; written within ~0.1 s of the parent's spawn_agent call.
//   child finish   child event_msg task_complete (no `error` key = completed turn; `error` present = failed turn);
//                  a later task_started re-opens the child. A turn_aborted is not proven for children: unknown.
//   delivery       NOT provable. A parent response_item agent_message { author: <child agent_path>, recipient: <parent> }
//                  recorded after the child's task_complete only shows that a message arrived: it carries no turn id,
//                  so it cannot be tied to this child's final report (interim send_message notes look the same; the
//                  extra encrypted_content item is a content-shape hint, not a documented marker). Codex delivery is
//                  therefore always "unknown" and the Codex report-back cue is never produced. The observed child
//                  state (running / finished-pending / failed / unknown) is still shown. Claude's verified cue
//                  (agent-activity.mjs) is untouched.
// Codex ids are prefixed "codex-" so they never collide with Claude ids. Subagents, prompts and report-back cues come
// from Codex Desktop threads only.
//
// Sessions: every Codex Desktop parent and every `codex exec` rollout (originator codex_exec, source exec, launched from
// Antigravity, a terminal or a Claude shell) is also read as one "session" for the flow map: its sanitized model name
// (turn_context.model), its open turn (task_started without a later task_complete / turn_aborted) and the name of its
// latest tool call. An open turn stays running for up to EXEC_LIVE_MS after the last write (deep-reasoning turns can be
// silent for minutes); a turn end makes it recent at once. Without a visible task_started (a truncated tail) only plain
// mtime recency within the caller's activeMs counts, and no start time is claimed. The watcher can record short completions.

import { closeSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { OUTCOME_LABELS, STALE_MS } from "./agent-activity.mjs";
import { cleanModel } from "./src/model-name.mjs";
import { cleanEffort, effortName } from "./provider-adapters.mjs";
import { parseIsoTimestamp } from "./src/telemetry-time.mjs";

const THREAD_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const FILE_ID = /([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.jsonl$/i;
const TURN_ID = /^[A-Za-z0-9_-]{1,64}$/;
const DESKTOP = new Set(["Codex Desktop", "codex_work_desktop"]);
const EXEC_ORIGINS = new Set(["codex_exec"]);
const HUMAN_TRIGGERS = new Set(["composer", "remote_ios", "user"]);
const INITIAL_BYTES = 256 * 1024;
const STEP_BYTES = 1024 * 1024;
const CARRY_MAX = 4 * 1024 * 1024;
const META_BYTES = 512 * 1024;
const RETAIN_MS = 600000;
const FILE_TTL_MS = 3600000;
const SCAN_DAYS = 14;
const SCAN_CACHE_MS = 1500;
const FULL_RESCAN_MS = 60000; // re-list and re-stat every day folder at most this often
const MAX_PARENTS = 5;
const MAX_AGENTS = 20;
const MAX_PROMPTS = 200;
// Tool-call records looked at for the activity label (their `name` only; arguments and output are never kept).
const TOOL_TOKENS = ['"function_call"', '"custom_tool_call"', '"local_shell_call"', '"exec_command_begin"', '"patch_apply_begin"'];
const SESSION_TOKENS = ['"task_started"', '"task_complete"', '"turn_aborted"', '"turn_context"', ...TOOL_TOKENS];
/** An open deep-reasoning turn stays running this long after its last write: the 10-minute watchdog ceiling. */
export const EXEC_LIVE_MS = 600000;
/** A finished or quiet session is still reported as recent for this long (the flow map's RECENT_MS). */
export const SESSION_RECENT_MS = 15 * 60 * 1000;
const DEFAULT_ACTIVE_MS = 120000;
const MAX_SESSIONS = 24; // bounded per project, with room for parallel runs across the 12 dynamic lanes
export const SHORT_RUN_MS = 3000;
export const MAX_SHORT_RUNS = 200;

export { cleanModel, MODEL_PATTERN } from "./src/model-name.mjs";
/** Rolls out to the generic Codex lane when the provider has no model metadata. */
export const isCoreCodexModel = (model) => !model;
/**
 * A dynamic flow-map lane for a distinct model: a deterministic id ("model-gpt-6-2-astra"), a display name ("Astra 6.2"
 * for gpt-<version>-<word>, else "Codex · <model>"), a short name and the fixed dispatch label. null for an invalid model.
 */
export function modelLane(value, effort = null) {
  const model = cleanModel(value);
  if (!model) return null;
  const tier = cleanEffort(effort);
  const suffix = tier ? `-${tier}` : "";
  const slug = model.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, tier ? 34 - suffix.length : 33).replace(/-+$/, "");
  const named = /^gpt-(\d+(?:\.\d+)*)-([a-z]+)$/i.exec(model);
  const word = named ? named[2][0].toUpperCase() + named[2].slice(1).toLowerCase() : null;
  const base = word ? `${word} ${named[1]}` : `Codex · ${model}`;
  const detail = tier ? ` (${effortName(tier)})` : "";
  const name = tier ? base.slice(0, 48 - detail.length).trimEnd() + detail : base;
  const short = (word ?? model).slice(0, 16);
  return { id: "model-" + slug + suffix, name, short, role: "Dynamic model", model,
    ...(tier ? { effort: tier } : {}), label: `Dispatch ${tier || word ? name : short}` };
}

/**
 * The only activity texts the watcher may send for Claude and Codex: fixed Vietnamese strings chosen from tool or event
 * names alone. No prompt, command, argument, path or model text ever reaches a label.
 */
export const ACTIVITY_LABELS = Object.freeze({
  read: "Reading code", edit: "Editing code", run: "Running command", agent: "Calling subagent", audit: "Auditing", other: "Working",
});

/** A fixed activity label from a Codex tool or event name alone. */
export function codexActivity(name) {
  const tool = String(name ?? "").toLowerCase();
  if (/review|audit/.test(tool)) return ACTIVITY_LABELS.audit;
  if (/patch|edit|write/.test(tool)) return ACTIVITY_LABELS.edit;
  if (/shell|exec|command|run/.test(tool)) return ACTIVITY_LABELS.run;
  if (/read|search|grep|list|find|view|inspect|open/.test(tool)) return ACTIVITY_LABELS.read;
  return ACTIVITY_LABELS.other;
}

/** The tool or event name of one rollout record, or null when it is not a tool call. */
function toolName(record) {
  const p = record.payload ?? {};
  if (record.type === "response_item") {
    if (p.type === "local_shell_call") return "shell";
    if ((p.type === "function_call" || p.type === "custom_tool_call") && typeof p.name === "string") return p.name.slice(0, 64);
  } else if (record.type === "event_msg") {
    if (p.type === "exec_command_begin") return "exec";
    if (p.type === "patch_apply_begin") return "patch";
  }
  return null;
}

const ms = (value) => parseIsoTimestamp(value) || 0;
const iso = (value) => (value > 0 ? new Date(value).toISOString() : null);
const openTurn = (state) => state.turnMs > Math.max(state.completeMs, state.abortMs);
const dirname = (path) => path.slice(0, Math.max(0, path.lastIndexOf("/")));
const pad = (n) => String(n).padStart(2, "0");
// Preserve POSIX case. Windows drive paths compare case-insensitively even in cross-platform fixtures.
const folder = (path) => {
  const value = String(path).normalize("NFC");
  const windows = /^[a-z]:[\\/]/i.test(value);
  const key = (windows ? value.replace(/\\/g, "/") : value).replace(/\/+/g, "/").replace(/\/+$/, "");
  return windows ? key.toLowerCase() : key;
};

// An absent path is a normal, empty state; any other filesystem error means a rollout could not be looked at.
const unread = (error) => typeof error?.code === "string" && error.code !== "ENOENT" && error.code !== "ENOTDIR";

function readRange(path, start, length) {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.alloc(length);
    const got = readSync(fd, buffer, 0, length, start);
    return buffer.subarray(0, got);
  } finally {
    closeSync(fd);
  }
}

// First line of a rollout: the session_meta record. Returns undefined while the line is still incomplete.
function readMeta(path, size) {
  const data = readRange(path, 0, Math.min(size, META_BYTES));
  const cut = data.indexOf(0x0a);
  if (cut < 0) return size > META_BYTES ? null : undefined;
  let record;
  try { record = JSON.parse(data.subarray(0, cut).toString("utf8")); } catch { return null; }
  const meta = record?.type === "session_meta" ? record.payload : null;
  if (!meta || typeof meta !== "object" || !THREAD_ID.test(String(meta.id ?? ""))) return null;
  const exec = EXEC_ORIGINS.has(meta.originator) || (meta.source === "exec" && !DESKTOP.has(meta.originator));
  const desktop = DESKTOP.has(meta.originator);
  const cli = !desktop && (meta.originator === "codex_cli_rs" || meta.source === "cli");
  if (!desktop && !exec && !cli) return null;
  const base = { id: meta.id, cwd: typeof meta.cwd === "string" ? meta.cwd : "", at: ms(record.timestamp) };
  const spawn = meta.source?.subagent?.thread_spawn;
  if (meta.thread_source === "subagent" && spawn && THREAD_ID.test(String(spawn.parent_thread_id ?? "")) && typeof spawn.agent_path === "string" && spawn.agent_path.startsWith("/")) {
    return { ...base, kind: "child", parentId: spawn.parent_thread_id, agentPath: spawn.agent_path.slice(0, 200) };
  }
  if (meta.thread_source === "subagent" || meta.source?.subagent) return null;
  if (exec) return { ...base, kind: "exec" };
  if (cli) return { ...base, kind: "cli" };
  if (meta.source === "vscode" && (meta.thread_source === "user" || meta.thread_source === "agent_created_thread")) return { ...base, kind: "parent" };
  return null;
}

function newState(file) {
  return { ...file, offset: 0, carry: Buffer.alloc(0), baselined: false, lastSeen: 0 };
}

// Incremental line reader: bounded first read (tail), partial lines carried over, big jumps re-based silently.
function readLines(path, state, size, wanted, initialBytes = INITIAL_BYTES) {
  let silent = !state.baselined;
  let start;
  let dropFirst = false;
  if (!state.baselined || size < state.offset) {
    start = Math.max(0, size - initialBytes);
    dropFirst = start > 0;
    silent = true;
    state.carry = Buffer.alloc(0);
  } else if (size - state.offset > STEP_BYTES) {
    start = size - initialBytes;
    dropFirst = true;
    silent = true;
    state.carry = Buffer.alloc(0);
  } else {
    start = state.offset;
  }
  if (size <= start) { state.offset = size; return { records: [], silent, dropFirst }; }
  let data = readRange(path, start, size - start);
  state.offset = start + data.length;
  if (dropFirst) {
    const cut = data.indexOf(0x0a);
    data = cut < 0 ? Buffer.alloc(0) : data.subarray(cut + 1);
  } else if (state.carry.length) {
    data = Buffer.concat([state.carry, data]);
  }
  const last = data.lastIndexOf(0x0a);
  const complete = last < 0 ? Buffer.alloc(0) : data.subarray(0, last);
  const rest = last < 0 ? data : data.subarray(last + 1);
  state.carry = rest.length > CARRY_MAX ? Buffer.alloc(0) : Buffer.from(rest);
  const records = [];
  for (const text of complete.toString("utf8").split("\n")) {
    if (!text || !wanted.some((token) => text.includes(token))) continue; // cheap pre-filter: skip large unrelated lines
    try { const record = JSON.parse(text); if (record && typeof record === "object") records.push(record); } catch { /* skipped */ }
  }
  return { records, silent, dropFirst };
}

export class CodexActivity {
  /** @param sink the AgentActivity that owns the shared event buffer (epoch, cursor, events). */
  constructor(sink, { home = process.env.CODEX_HOME || join(homedir(), ".codex"), initialBytes = INITIAL_BYTES } = {}) {
    this.sink = sink;
    this.initialBytes = initialBytes; // first-read window of a thread already in progress (tests widen it)
    this.home = home;
    this.index = new Map(); // path -> { path, id, size, mtime, meta }
    this.scanAt = -Infinity;
    this.fullAt = -Infinity;
    this.dirs = new Map(); // day folder -> mtime when last listed
    this.stats = { listed: 0, statted: 0 }; // counters for the regression tests
    this.parents = new Map(); // thread id -> state
    this.children = new Map(); // thread id -> state
    this.sessions = new Map(); // Desktop or CLI thread id -> session state (model, open turn, tool)
    this.seenProjects = new Set();
    this.bad = new Map(); // unreadable path -> day folder it was listed from (null for a day folder itself)
  }

  // Record the outcome of looking at one path. A rollout carries no project until read, so a failure is not attributable.
  note(path, error, owner = null) {
    if (unread(error)) this.bad.set(path, owner); else this.bad.delete(path);
  }

  // Forget the recorded failures of the rollouts listed from `dir`; the caller re-records what still fails.
  forget(dir) {
    for (const [path, owner] of [...this.bad]) if (owner === dir) this.bad.delete(path);
  }

  invalidate() { this.scanAt = -Infinity; }

  // Day folders: today and yesterday are listed every poll (new rollouts land there); older folders are only
  // re-listed when their mtime changes or on the periodic full pass. Tracked threads are always re-statted.
  scan(now) {
    if (now - this.scanAt < SCAN_CACHE_MS && now >= this.scanAt) return;
    this.scanAt = now;
    const full = now - this.fullAt >= FULL_RESCAN_MS || now < this.fullAt;
    if (full) this.fullAt = now;
    const day = new Date(now);
    for (let back = 0; back < SCAN_DAYS; back++) {
      const d = new Date(day.getFullYear(), day.getMonth(), day.getDate() - back);
      const dir = join(this.home, "sessions", String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
      if (back < 2 || full) { this.listDir(dir); continue; }
      let mtime;
      try { mtime = statSync(dir).mtimeMs; this.stats.statted++; this.bad.delete(dir); } catch (error) { this.note(dir, error); continue; }
      if (this.dirs.get(dir) !== mtime) this.listDir(dir);
      else this.restatTracked(dir);
    }
  }

  restatTracked(dir) {
    for (const entry of this.index.values()) {
      if (entry.dir !== dir || !(this.parents.has(entry.id) || this.children.has(entry.id) || this.sessions.has(entry.id))) continue;
      try { const st = statSync(entry.path); this.stats.statted++; entry.size = st.size; entry.mtime = st.mtimeMs; this.bad.delete(entry.path); } catch (error) { this.index.delete(entry.path); this.note(entry.path, error, dir); }
    }
  }

  listDir(dir) {
    let names;
    try { names = readdirSync(dir); this.stats.listed++; this.bad.delete(dir); } catch (error) {
      this.note(dir, error);
      if (unread(error)) return; // an unreadable folder is not proof its rollouts are gone: keep index and failures
      this.dirs.delete(dir);
      for (const e of [...this.index.values()]) if (e.dir === dir) this.index.delete(e.path);
      this.forget(dir);
      return;
    }
    // A successful listing is the full truth for this folder: failures of absent files (indexed or not) clear,
    // and every rollout that still fails below is recorded again for this scan.
    this.forget(dir);
    try { this.dirs.set(dir, statSync(dir).mtimeMs); } catch { /* listed anyway */ }
    const alive = new Set();
    for (const name of names) {
      if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) continue;
      const id = FILE_ID.exec(name)?.[1];
      if (!id) continue;
      const path = join(dir, name);
      let st;
      try { st = statSync(path); this.stats.statted++; } catch (error) { this.note(path, error, dir); continue; }
      alive.add(path);
      let entry = this.index.get(path);
      if (!entry) { entry = { path, dir, id, size: 0, mtime: 0, meta: undefined }; this.index.set(path, entry); }
      entry.size = st.size;
      entry.mtime = st.mtimeMs;
      if (entry.meta === undefined) { try { entry.meta = readMeta(path, st.size); } catch (error) { entry.meta = undefined; this.note(path, error, dir); } }
    }
    for (const entry of [...this.index.values()]) if (entry.dir === dir && !alive.has(entry.path)) this.index.delete(entry.path);
  }

  // Observe Codex sessions whose working folder is inside `roots`.
  observe(project, roots, now, activeMs = DEFAULT_ACTIVE_MS, liveCli = [], shortRunsAfterMs = Infinity, { exactRoots = false } = {}) {
    this.scan(now);
    const keys = roots.map(folder).filter(Boolean);
    const within = (cwd) => {
      const normal = folder(cwd);
      return keys.some((root) => normal === root || (!exactRoots && normal.startsWith(root + "/")));
    };
    const entries = [...this.index.values()].filter((entry) => entry.meta);
    const parents = entries.filter((entry) => entry.meta.kind === "parent" && within(entry.meta.cwd))
      .sort((a, b) => b.mtime - a.mtime);
    const chosen = new Map(parents.slice(0, MAX_PARENTS).map((entry) => [entry.id, entry]));
    // Open parent turns and unfinished children stay observed outside the newest few.
    for (const entry of parents) {
      if (chosen.has(entry.id)) continue;
      const open = [...this.children.values()].some((child) => child.parentId === entry.id && this.awaiting(child, now))
        || entries.some((item) => item.meta.kind === "child" && item.meta.parentId === entry.id && now - item.mtime <= RETAIN_MS);
      const parent = this.sessions.get(entry.id);
      if (open || (parent && openTurn(parent) && now - entry.mtime <= EXEC_LIVE_MS)) chosen.set(entry.id, entry);
    }
    const agents = [];
    let lastPrompt = null;
    let busy = null; // the running child with the newest current turn: its fixed activity label and turn start
    const runningChildren = new Map();
    for (const entry of chosen.values()) {
      const state = this.parentState(entry, project, now);
      this.readParent(state, entry);
      if (state.lastPrompt && (!lastPrompt || state.lastPrompt.ms > lastPrompt.ms)) lastPrompt = state.lastPrompt;
      const kids = entries.filter((item) => item.meta.kind === "child" && item.meta.parentId === entry.id);
      for (const child of kids) {
        const cs = this.childState(child, entry.id, project, now);
        this.readChild(cs, child);
        this.emitChanges(cs, project, now);
        const snap = this.snapshot(cs, now);
        if (snap) agents.push(snap);
        const order = Math.max(cs.turnMs, cs.startMs);
        if (snap?.state === "running") runningChildren.set(entry.id, Math.max(runningChildren.get(entry.id) ?? 0, child.meta.at));
        if (snap?.state === "running" && (!busy || order > busy.order)) {
          const turn = cs.tailTruncated ? cs.turnMs : order;
          busy = { order, turn, tool: cs.toolMs >= turn ? cs.toolName : null };
        }
      }
    }
    // Keep an idle CLI rollout available for process matching while its prompt is still open.
    const possiblyLive = (entry) => entry.meta.kind === "cli" && liveCli.some((proc) => proc.mode === "cli" && proc.startedAtMs <= entry.mtime);
    const sessions = [];
    const shortRuns = [];
    const recentSessions = entries.filter((entry) => entry.meta.kind !== "child" && within(entry.meta.cwd) &&
      (now - entry.mtime <= SESSION_RECENT_MS || possiblyLive(entry))).sort((a, b) => b.mtime - a.mtime);
    const candidates = recentSessions.filter((entry, index) => {
      if (index < MAX_SESSIONS) return true;
      const parent = chosen.has(entry.id) && this.sessions.get(entry.id);
      return parent && openTurn(parent) && now - entry.mtime <= EXEC_LIVE_MS;
    });
    for (const entry of candidates) {
      // Discovery is cached across rooms. Re-stat known CLI rollouts so a rapid start or end
      // is visible on the current poll even when the session directory was just scanned.
      if (entry.meta.kind !== "parent" && this.scanAt !== now) {
        try {
          const stat = statSync(entry.path);
          entry.size = stat.size;
          entry.mtime = stat.mtimeMs;
          this.stats.statted++;
          this.bad.delete(entry.path);
        } catch (error) { this.note(entry.path, error, entry.dir); continue; }
      }
      const state = this.sessionState(entry, now);
      this.readSession(state, entry);
      const view = this.sessionView(state, now, activeMs, entry.meta.at, runningChildren.get(entry.id), possiblyLive(entry));
      if (view) sessions.push(view);
      for (const run of state.shortRuns) {
        if (run.endedMs > shortRunsAfterMs && run.endedMs <= now) shortRuns.push({ ...run, session: entry.id });
      }
    }
    for (const [id, state] of this.sessions) if (now - state.lastSeen > FILE_TTL_MS) this.sessions.delete(id);
    for (const [id, state] of this.parents) if (now - state.lastSeen > FILE_TTL_MS) this.parents.delete(id);
    for (const [id, state] of this.children) if (now - state.lastSeen > FILE_TTL_MS) this.children.delete(id);
    this.seenProjects.add(project);
    agents.sort((a, b) => ms(b.startedAt) - ms(a.startedAt));
    return {
      agents: agents.slice(0, MAX_AGENTS),
      lastPrompt: lastPrompt ? { sessionId: "codex-" + lastPrompt.sessionId, promptId: "codex-" + lastPrompt.promptId, at: iso(lastPrompt.ms) } : null,
      // Present only while a child runs: a fixed label (never the tool name itself) and its current turn's start.
      ...(busy ? { activity: { label: codexActivity(busy.tool), ...(busy.turn > 0 ? { startedAt: iso(busy.turn) } : {}) } } : {}),
      // Internal only (session-watch turns it into roles), including completion evidence for dispatch reconciliation.
      sessions,
      shortRuns,
      ...(this.bad.size ? { partial: true } : {}),
    };
  }

  sessionState(entry, now) {
    let state = this.sessions.get(entry.id);
    if (!state) {
      state = { ...newState(entry), kind: entry.meta.kind, model: null, modelMs: 0, effort: null, effortMs: 0, turnMs: 0, completeMs: 0, abortMs: 0,
        toolName: null, toolMs: 0, activityMs: 0, shortStart: null, shortRuns: [] };
      this.sessions.set(entry.id, state);
    }
    state.lastSeen = now;
    return state;
  }

  readSession(state, entry) {
    if (state.baselined && entry.size < state.offset) {
      Object.assign(state, { model: null, modelMs: 0, effort: null, effortMs: 0, turnMs: 0, completeMs: 0, abortMs: 0, activityMs: 0, toolMs: 0,
        toolName: null, offset: 0, baselined: false, shortStart: null, shortRuns: [] });
    }
    const { records, dropFirst } = readLines(entry.path, state, entry.size, SESSION_TOKENS, this.initialBytes);
    // A skipped region can hide a turn boundary. Keep verified closure until a newer start is observed.
    if (state.baselined && dropFirst) state.turnMs = 0;
    if (!state.baselined || dropFirst) state.tailTruncated = dropFirst;
    if (dropFirst) state.shortStart = null;
    state.baselined = true;
    state.activityMs = Math.max(state.activityMs, entry.mtime);
    for (const record of records) {
      const p = record.payload ?? {};
      const at = ms(record.timestamp);
      if (at <= 0) continue;
      if (record.type === "turn_context") {
        const model = cleanModel(p.model);
        if (model && at >= state.modelMs) { state.model = model; state.modelMs = at; }
        if (at >= state.effortMs) { state.effort = cleanEffort(p.effort); state.effortMs = at; }
        continue;
      }
      const tool = toolName(record);
      if (tool !== null) { if (at >= state.toolMs) { state.toolMs = at; state.toolName = tool; } continue; }
      if (record.type !== "event_msg") continue;
      if (p.type === "task_started") {
        state.turnMs = Math.max(state.turnMs, at);
        state.shortStart = { at, id: typeof p.turn_id === "string" && TURN_ID.test(p.turn_id) ? p.turn_id : null };
      } else if (p.type === "task_complete" || p.type === "turn_aborted") {
        const start = state.shortStart;
        if (start && (!start.id || !p.turn_id || start.id === p.turn_id) && at >= start.at) {
          if (p.type === "task_complete" && at - start.at < SHORT_RUN_MS) {
            state.shortRuns.push({ startedMs: start.at, endedMs: at, model: state.model, ...(state.effort ? { effort: state.effort } : {}) });
            if (state.shortRuns.length > MAX_SHORT_RUNS) state.shortRuns.shift();
          }
          state.shortStart = null;
        }
        if (p.type === "task_complete") state.completeMs = Math.max(state.completeMs, at);
        else state.abortMs = Math.max(state.abortMs, at);
      }
    }
  }

  // running: an open turn written to within EXEC_LIVE_MS, or (no turn start in view) a write within activeMs with no turn
  // end seen. Recent activity uses SESSION_RECENT_MS; an idle interactive CLI can stay open longer.
  sessionView(state, now, activeMs, createdMs, spawnedMs = 0, keepForProcess = false) {
    const short = state.shortRuns.at(-1);
    const last = short && short.endedMs === state.completeMs && short.startedMs === state.turnMs && state.abortMs < state.completeMs &&
      state.toolMs <= short.endedMs ? short.endedMs : Math.max(state.activityMs, state.turnMs, state.toolMs, state.completeMs, state.abortMs);
    if (last <= 0 || (!keepForProcess && now - last > SESSION_RECENT_MS)) return null;
    const open = openTurn(state);
    const covered = spawnedMs > 0 && (state.turnMs === 0 || spawnedMs >= state.turnMs);
    const idleCli = state.kind === "cli" && !state.tailTruncated && !state.turnMs && !state.toolMs;
    const running = covered ? false : state.turnMs > 0 ? open && now - last <= EXEC_LIVE_MS
      : !idleCli && state.completeMs === 0 && state.abortMs === 0 && now - last <= activeMs;
    return {
      kind: state.kind,
      model: state.model,
      ...(state.effort ? { effort: state.effort } : {}),
      running,
      createdMs,
      label: running ? codexActivity(state.toolMs >= state.turnMs ? state.toolName : null) : null,
      startedMs: running && open ? state.turnMs : 0,
      turnMs: state.turnMs,
      hasEnd: Math.max(state.completeMs, state.abortMs) > 0 && !open,
      lastMs: last,
      completeMs: state.completeMs,
    };
  }

  parentState(entry, project, now) {
    let state = this.parents.get(entry.id);
    if (!state) {
      state = { ...newState(entry), threadId: entry.id, project, prompts: new Set(), lastPrompt: null };
      this.parents.set(entry.id, state);
    }
    state.lastSeen = now;
    return state;
  }

  readParent(state, entry) {
    const first = !state.baselined || entry.size < state.offset;
    if (first && state.baselined) { state.offset = 0; state.prompts.clear(); state.lastPrompt = null; }
    const { records } = readLines(entry.path, state, entry.size, ['"task_started"'], this.initialBytes);
    state.baselined = true;
    for (const record of records) {
      const p = record.payload ?? {};
      const at = ms(record.timestamp);
      if (at <= 0) continue;
      if (record.type === "event_msg" && p.type === "task_started") {
        const a = p.turn_attribution;
        if (!a || !HUMAN_TRIGGERS.has(a.turn_trigger) || a.parent_turn_id || a.initiating_agent_path) continue; // not a human prompt
        const turn = String(p.turn_id ?? "");
        if (!THREAD_ID.test(turn) || state.prompts.has(turn)) continue;
        state.prompts.add(turn);
        if (state.prompts.size > MAX_PROMPTS) state.prompts.delete(state.prompts.values().next().value);
        if (!state.lastPrompt || at > state.lastPrompt.ms) state.lastPrompt = { sessionId: state.threadId, promptId: turn, ms: at };
      }
    }
  }

  childState(entry, parentId, project, now) {
    let state = this.children.get(entry.id);
    if (!state) {
      state = { ...newState(entry), threadId: entry.id, parentId, project, agentPath: entry.meta.agentPath, startMs: entry.meta.at,
        turnMs: 0, tailTruncated: false, completeMs: 0, completeError: false, abortMs: 0, activityMs: 0, toolName: null, toolMs: 0, emitted: { started: false, outcome: undefined } };
      // A child file that first appears after this project's first poll is announced; one already there is a baseline.
      state.announce = this.seenProjects.has(project);
      if (state.announce && entry.size <= INITIAL_BYTES) state.baselined = true;
      this.children.set(entry.id, state);
    }
    state.lastSeen = now;
    return state;
  }

  readChild(state, entry) {
    if (state.baselined && entry.size < state.offset) { state.turnMs = state.completeMs = state.abortMs = state.toolMs = 0; state.toolName = null; state.activeTurn = undefined; state.offset = 0; state.baselined = false; }
    const { records, dropFirst } = readLines(entry.path, state, entry.size, ['"task_started"', '"task_complete"', '"turn_aborted"', ...TOOL_TOKENS], this.initialBytes);
    // A skipped region can contain a turn boundary, invalidating the cached start and outcome.
    if (state.baselined && dropFirst) {
      state.turnMs = 0;
      state.activeTurn = undefined;
      state.completeMs = 0;
      state.completeError = false;
      state.abortMs = 0;
    }
    // Session creation cannot anchor a turn whose start could have fallen outside the read window.
    if (!state.baselined || dropFirst) state.tailTruncated = dropFirst;
    state.baselined = true;
    state.activityMs = Math.max(state.activityMs, entry.mtime);
    for (const record of records) {
      const p = record.payload ?? {};
      const at = ms(record.timestamp);
      if (at <= 0) continue;
      const tool = toolName(record);
      if (tool !== null) { if (at >= state.toolMs) { state.toolMs = at; state.toolName = tool; } continue; }
      if (record.type !== "event_msg") continue;
      if (p.type === "task_started") {
        if (at >= state.turnMs) { state.turnMs = at; state.activeTurn = { id: typeof p.turn_id === "string" ? p.turn_id : "" }; }
      } else if (p.type === "task_complete" || p.type === "turn_aborted") {
        if (!this.endsActiveTurn(state, p)) continue; // an earlier or unidentified turn's end is not this turn's end
        if (p.type === "task_complete") { if (at >= state.completeMs) { state.completeMs = at; state.completeError = Boolean(p.error); } }
        else state.abortMs = Math.max(state.abortMs, at);
      }
    }
  }

  // A completion or abort counts only when this reader observed the child's active (latest started) turn with a
  // nonempty turn_id and the end event carries that same nonempty id. If the bounded tail omitted the start, or either
  // id is missing or different (e.g. turn A finishing after turn B started), the end is ignored: the worker stays
  // visible and no outcome is claimed from it.
  endsActiveTurn(child, payload) {
    const active = child.activeTurn?.id;
    const id = typeof payload.turn_id === "string" ? payload.turn_id : "";
    return Boolean(active) && id === active;
  }

  // Completion of the child's CURRENT turn: a later task_started (a resumed child) supersedes the old completion.
  doneMs(child) {
    return child.completeMs > 0 && child.completeMs >= Math.max(child.turnMs, child.startMs) ? child.completeMs : 0;
  }

  outcome(child, now) {
    const turn = Math.max(child.turnMs, child.startMs);
    const quiet = Math.max(child.activityMs, turn);
    if (child.abortMs > child.completeMs && child.abortMs >= turn) return "unknown"; // not proven for children: never success
    const done = this.doneMs(child);
    if (done > 0) {
      if (child.completeError) return "failed";
      return now - done > STALE_MS ? "unknown" : "pending"; // finished but never verified as delivered: never "completed"
    }
    return now - quiet > STALE_MS ? "unknown" : null;
  }

  awaiting(child, now) {
    return now - Math.max(child.activityMs, child.completeMs, child.startMs) <= RETAIN_MS;
  }

  snapshot(child, now) {
    const outcome = this.outcome(child, now);
    const ended = outcome === null ? 0 : this.doneMs(child) || child.abortMs;
    const activity = Math.max(child.activityMs, child.startMs, ended);
    if (outcome !== null && now - activity > RETAIN_MS) return null;
    return {
      agentId: "codex-" + child.threadId,
      parentSessionId: "codex-" + child.parentId,
      agentType: "codex",
      mode: "thread",
      state: outcome === null ? "running" : outcome === "pending" ? "stopped" : "ended",
      outcome,
      label: outcome ? OUTCOME_LABELS[outcome] : null,
      startedAt: iso(child.startMs),
      lastActivityAt: iso(activity),
      endedAt: iso(ended),
      delivery: "unknown", // see the header: a parent agent_message never proves delivery for Codex
      deliveredAt: null,
    };
  }

  emitChanges(child, project, now) {
    const outcome = this.outcome(child, now);
    const common = { sessionId: "codex-" + child.parentId, agentId: "codex-" + child.threadId };
    const silent = child.emitted.started === false && !child.announce;
    if (silent) { child.emitted = { started: true, outcome }; return; }
    if (!child.emitted.started) {
      child.emitted.started = true;
      this.sink.push("child_started", project, { ...common, agentType: "codex", mode: "thread", at: iso(child.startMs) });
    }
    if (outcome !== child.emitted.outcome) {
      child.emitted.outcome = outcome;
      if (outcome === "pending") this.sink.push("child_stopped", project, { ...common, at: iso(this.doneMs(child)) });
      else if (outcome !== null) this.sink.push("child_finished", project, { ...common, outcome, at: iso(this.doneMs(child) || child.abortMs) });
    }
  }
}
