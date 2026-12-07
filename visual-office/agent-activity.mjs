// Read-only subagent and prompt activity for spec 006a (Claude Code only).
// State is built from incremental reads of the parent transcript plus the per-child
// `<session>/subagents/agent-<id>.{meta.json,jsonl}` files. Nothing is written. Prompts,
// task descriptions, reports, commands and filesystem paths are never stored or returned:
// only ids, enum states and timestamps leave this module.
import { randomBytes } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parseIsoTimestamp } from "./src/telemetry-time.mjs";

export const STALE_MS = 120000; // no child activity and no end signal -> outcome "unknown"
export const OUTCOME_LABELS = { completed: "Completed", failed: "Failed", killed: "Killed", unknown: "Unknown", pending: "Pending" };
export const KNOWN_AGENT_TYPES = new Set(["general-purpose", "Explore", "Plan", "web-fetch", "claude-code-guide", "statusline-setup"]);
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const isId = (value) => typeof value === "string" && ID.test(value);
const agentTypeOf = (value) => (typeof value === "string" && KNOWN_AGENT_TYPES.has(value) ? value : "agent");

const INITIAL_BYTES = 256 * 1024; // first read of a parent: only its tail
const STEP_BYTES = 1024 * 1024; // max new bytes consumed per poll; a larger jump is re-based silently
const CARRY_MAX = 4 * 1024 * 1024; // an unterminated line beyond this is dropped
const CHILD_TAIL_BYTES = 128 * 1024;
const META_MAX_BYTES = 16 * 1024;
const NOTE_HEAD_CHARS = 4096;
const FRESH_MS = 60000; // a session file that appears mid-run only announces prompts from the last minute // ids and status sit at the head of a task-notification
const RETAIN_MS = 600000; // ended or stale children stay visible this long
const FILE_TTL_MS = 3600000;
const MAX_CHILDREN = 200;
const MAX_PROMPTS = 200;
const MAX_EVENTS = 200;
const MAX_AGENTS = 20;
const MAX_NEW_CHILDREN = 30; // children discovered per session directory scan
const AGENT_TOOLS = new Set(["Agent", "Task"]);
const OUTCOMES = new Set(["completed", "failed", "killed"]);

// A read error that can hide activity. A path that is simply absent is a normal, empty state; an error that is
// not a filesystem error (bad JSON) is a content problem, not an unread source.
const BENIGN = new Set(["ENOENT", "ENOTDIR"]);
const unread = (error) => Boolean(error) && typeof error.code === "string" && !BENIGN.has(error.code);

const parseMs = (value) => parseIsoTimestamp(value) || 0;
const isoOrNull = (ms) => (ms > 0 ? new Date(ms).toISOString() : null);
const outcomeOf = (status) => (OUTCOMES.has(status) ? status : "unknown");

function readRange(file, start, length) {
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(length);
    const count = readSync(fd, buffer, 0, length, start);
    return buffer.subarray(0, count);
  } finally {
    closeSync(fd);
  }
}

// `<task-notification>` head: only ids and the status word are read, never the summary/result.
export function parseNotification(content) {
  if (typeof content !== "string" || !content.includes("<task-notification>")) return null;
  const head = content.slice(0, NOTE_HEAD_CHARS);
  const tag = (name) => (head.match(new RegExp(`<${name}>([A-Za-z0-9_-]{1,64})</${name}>`)) || [])[1] || null;
  return { taskId: tag("task-id"), toolUseId: tag("tool-use-id"), status: tag("status") };
}

function textOf(record) {
  const content = record.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    for (const part of content) if (part && part.type === "text" && typeof part.text === "string") return part.text;
  }
  return "";
}

function newFileState(sessionId) {
  return {
    sessionId, offset: 0, carry: Buffer.alloc(0), baselined: false, lastSeen: 0,
    prompts: new Set(), lastPrompt: null,
    byTool: new Map(), byAgent: new Map(), children: [],
    subDirMtime: -1, freshSince: 0,
  };
}

function newChild() {
  return {
    toolUseId: null, agentId: null, agentType: null, mode: "unknown", startedMs: 0,
    result: null, // parent tool_result outcome: { outcome, ms }
    notif: null, // parent task-notification enqueue: { status, ms }
    deliveredMs: 0, // matching parent receipt (or foreground tool_result)
    meta: { finished: false },
    file: { size: -1, mtime: -1, activityMs: 0, endTurn: false },
    emitted: { started: false, outcome: null, delivered: false },
  };
}

export class AgentActivity {
  constructor() {
    this.epoch = randomBytes(6).toString("hex");
    this.seq = 0;
    this.events = [];
    this.dropped = 0; // highest seq already trimmed from the buffer
    this.files = new Map();
    this.seenProjects = new Set();
    this.partial = false; // set when a swallowed read error may have hidden activity during the current observe()
  }

  miss(error) {
    if (unread(error)) this.partial = true;
  }

  cursor() {
    return this.seq;
  }

  // Replay only for the current epoch and a cursor the buffer still fully covers.
  eventsSince(since, epoch) {
    if (epoch !== this.epoch) return [];
    if (!Number.isInteger(since) || since < this.dropped || since > this.seq) return [];
    return this.events.filter((event) => event.seq > since);
  }

  push(type, project, fields) {
    this.events.push({ seq: ++this.seq, type, project, ...fields });
    if (this.events.length > MAX_EVENTS) {
      const gone = this.events.splice(0, this.events.length - MAX_EVENTS);
      this.dropped = gone[gone.length - 1].seq;
    }
  }

  // Observe the given parent transcripts of one project and return its current state.
  observe(project, parentFiles, now) {
    this.partial = false;
    const paths = new Set(parentFiles);
    // A child can outlive its parent's last write: keep watching parents with open children.
    for (const [path, state] of this.files) {
      if (state.project === project && !paths.has(path) && state.children.some((child) => this.awaiting(child, now))) paths.add(path);
    }
    const agents = [];
    let lastPrompt = null;
    for (const path of paths) {
      let st;
      try { st = statSync(path); } catch (error) { this.miss(error); this.files.delete(path); continue; }
      let state = this.files.get(path);
      if (!state) {
        const sessionId = basename(path, ".jsonl");
        if (!isId(sessionId)) continue;
        state = newFileState(sessionId);
        state.project = project;
        // A small session file that first appears after this project's first poll is new activity: read it from
        // the start with events (prompts only if recent), instead of as a silent baseline.
        if (this.seenProjects.has(project) && st.size <= INITIAL_BYTES) {
          state.baselined = true;
          state.freshSince = now - FRESH_MS;
        }
        this.files.set(path, state);
      }
      state.lastSeen = now;
      try { this.refresh(path, state, st, project, now); } catch { this.partial = true; /* a bad file never breaks the poll, but its children may be hidden */ }
      state.baselined = true;
      for (const child of state.children) {
        const snap = this.snapshot(state, child, now);
        if (snap) agents.push(snap);
      }
      if (state.lastPrompt && (!lastPrompt || state.lastPrompt.ms > lastPrompt.ms)) lastPrompt = state.lastPrompt;
    }
    for (const [path, state] of this.files) {
      if (now - state.lastSeen > FILE_TTL_MS) this.files.delete(path);
    }
    this.seenProjects.add(project);
    agents.sort((a, b) => parseMs(b.startedAt) - parseMs(a.startedAt));
    return {
      agents: agents.slice(0, MAX_AGENTS),
      lastPrompt: lastPrompt
        ? { sessionId: lastPrompt.sessionId, promptId: lastPrompt.promptId, at: isoOrNull(lastPrompt.ms) }
        : null,
      ...(this.partial ? { partial: true } : {}),
    };
  }

  refresh(path, state, st, project, now) {
    const emit = state.baselined;
    this.discoverChildren(path, state, now);
    const read = this.readParent(path, state, st, project, emit);
    if (read.reset) this.discoverChildren(path, state, now);
    for (const child of state.children) this.updateChildFile(path, state, child);
    if (emit && !read.silent) this.emitChanges(state, project, now);
    else for (const child of state.children) this.markEmitted(state, child, now);
  }

  // Parent transcript: incremental offsets, bounded first read, partial lines carried over.
  readParent(path, state, st, project, emit) {
    const size = st.size;
    let silent = !emit;
    let start;
    let dropFirstLine = false;
    let reset = false;
    if (!state.baselined || size < state.offset) {
      if (state.baselined) { this.resetFile(state); reset = true; } // truncated or replaced
      start = Math.max(0, size - INITIAL_BYTES);
      dropFirstLine = start > 0;
      silent = true;
    } else if (size - state.offset > STEP_BYTES) {
      start = size - INITIAL_BYTES; // too far behind: re-base on the tail without events
      dropFirstLine = true;
      silent = true;
      state.carry = Buffer.alloc(0);
    } else {
      start = state.offset;
    }
    if (size <= start) { state.offset = size; return { silent, reset }; }
    let data = readRange(path, start, size - start);
    state.offset = start + data.length;
    if (dropFirstLine) {
      const cut = data.indexOf(0x0a);
      data = cut < 0 ? Buffer.alloc(0) : data.subarray(cut + 1);
    } else if (state.carry.length) {
      data = Buffer.concat([state.carry, data]);
    }
    const last = data.lastIndexOf(0x0a);
    const complete = last < 0 ? Buffer.alloc(0) : data.subarray(0, last);
    const rest = last < 0 ? data : data.subarray(last + 1);
    state.carry = rest.length > CARRY_MAX ? Buffer.alloc(0) : Buffer.from(rest);
    for (const line of complete.toString("utf8").split("\n")) {
      if (!line.trim()) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (record && typeof record === "object") this.applyRecord(state, record, project, !silent);
    }
    return { silent, reset };
  }

  resetFile(state) {
    state.offset = 0;
    state.carry = Buffer.alloc(0);
    state.prompts.clear();
    state.lastPrompt = null;
    state.byTool.clear();
    state.byAgent.clear();
    state.children = [];
    state.subDirMtime = -1;
  }

  ensureChild(state, { toolUseId = null, agentId = null }) {
    let child = (toolUseId && state.byTool.get(toolUseId)) || (agentId && state.byAgent.get(agentId)) || null;
    if (!child) {
      if (state.children.length >= MAX_CHILDREN) return null;
      child = newChild();
      state.children.push(child);
    }
    if (toolUseId && !child.toolUseId) { child.toolUseId = toolUseId; state.byTool.set(toolUseId, child); }
    if (agentId && !child.agentId) { child.agentId = agentId; state.byAgent.set(agentId, child); }
    return child;
  }

  applyRecord(state, record, project, emit) {
    if (record.isSidechain === true) return;
    const ms = parseMs(record.timestamp);
    if (record.type === "assistant") {
      const parts = Array.isArray(record.message?.content) ? record.message.content : [];
      for (const part of parts) {
        if (!part || part.type !== "tool_use" || !AGENT_TOOLS.has(part.name) || !isId(part.id)) continue;
        const child = this.ensureChild(state, { toolUseId: part.id });
        if (!child) continue;
        if (!child.startedMs) child.startedMs = ms;
        if (part.input && part.input.run_in_background === true) child.mode = "background";
      }
    } else if (record.type === "queue-operation") {
      if (record.operation !== "enqueue") return;
      const note = parseNotification(record.content);
      // Only notifications for a known Agent launch count; Bash background tasks are ignored.
      // The enqueue may establish the outcome only, and only with both ids matching a known child.
      const child = this.matchNotification(state, note);
      if (!child) return;
      if (!child.notif) child.notif = { status: note.status, ms };
    } else if (record.type === "user") {
      const parts = Array.isArray(record.message?.content) ? record.message.content : [];
      const results = parts.filter((part) => part && part.type === "tool_result");
      if (results.length) {
        for (const part of results) this.applyToolResult(state, part, record, ms);
        return;
      }
      const origin = record.origin;
      if (origin && origin.kind === "task-notification") {
        const note = parseNotification(textOf(record));
        // Delivery needs a verified receipt: tool-use-id and agentId must both match the known child.
        const child = this.matchNotification(state, note);
        if (!child) return;
        if (!child.notif && note.status) child.notif = { status: note.status, ms };
        if (!child.deliveredMs) child.deliveredMs = ms;
        return;
      }
      if (origin && origin.kind === "human" && isId(record.promptId) && !state.prompts.has(record.promptId)
        && ms >= state.freshSince) {
        state.prompts.add(record.promptId);
        if (state.prompts.size > MAX_PROMPTS) state.prompts.delete(state.prompts.values().next().value);
        state.lastPrompt = { sessionId: state.sessionId, promptId: record.promptId, ms };
        if (emit) this.push("prompt_received", project, { sessionId: state.sessionId, promptId: record.promptId, at: isoOrNull(ms) });
      }
    }
  }

  matchNotification(state, note) {
    if (!note || !note.toolUseId || !note.taskId) return null; // missing ids: reject
    const child = state.byTool.get(note.toolUseId);
    return child && child.agentId === note.taskId ? child : null; // unknown or conflicting: reject
  }

  applyToolResult(state, part, record, ms) {
    const child = isId(part.tool_use_id) ? state.byTool.get(part.tool_use_id) : null;
    if (!child) return;
    const tur = record.toolUseResult && typeof record.toolUseResult === "object" ? record.toolUseResult : {};
    if (tur.agentId !== undefined) {
      // A malformed agentId, or one that conflicts with the known child, rejects the whole result.
      if (!isId(tur.agentId) || (child.agentId && child.agentId !== tur.agentId)) return;
      if (!child.agentId) { child.agentId = tur.agentId; state.byAgent.set(tur.agentId, child); }
    }
    if (!child.agentType && typeof tur.agentType === "string") child.agentType = agentTypeOf(tur.agentType);
    if (tur.status === "async_launched") { child.mode = "background"; return; } // launch ack only
    if (part.is_error === true) child.result = { outcome: "failed", ms };
    else if (tur.status === "completed") child.result = { outcome: "completed", ms };
    else if (typeof tur.status === "string") child.result = { outcome: outcomeOf(tur.status), ms };
    else return;
    if (child.mode === "unknown") child.mode = "foreground";
    if (!child.deliveredMs) child.deliveredMs = ms; // a foreground tool_result is itself the delivery
  }

  // Child identity from `<session>/subagents/agent-<id>.meta.json`; independent of parent writes.
  discoverChildren(path, state, now) {
    const dir = join(dirname(path), state.sessionId, "subagents");
    let st;
    try { st = statSync(dir); } catch (error) { this.miss(error); return; }
    if (st.mtimeMs === state.subDirMtime) return;
    state.subDirMtime = st.mtimeMs;
    let names;
    try { names = readdirSync(dir).filter((name) => /^agent-[A-Za-z0-9]{1,64}\.meta\.json$/.test(name)); } catch (error) { this.miss(error); return; }
    const known = new Set(state.children.map((child) => child.agentId));
    const fresh = [];
    for (const name of names) {
      const agentId = name.slice(6, -10);
      if (known.has(agentId)) continue;
      try {
        const file = join(dir, `agent-${agentId}.jsonl`);
        const mtime = statSync(file).mtimeMs;
        if (now - mtime <= RETAIN_MS) fresh.push({ agentId, mtime });
      } catch (error) { this.miss(error); /* meta without a transcript yet: next scan */ }
    }
    fresh.sort((a, b) => b.mtime - a.mtime);
    for (const { agentId } of fresh.slice(0, MAX_NEW_CHILDREN)) {
      const meta = this.readMeta(join(dir, `agent-${agentId}.meta.json`));
      if (!meta) continue;
      const child = this.ensureChild(state, { toolUseId: isId(meta.toolUseId) ? meta.toolUseId : null, agentId });
      if (!child) continue;
      this.applyMeta(child, meta);
    }
  }

  readMeta(file) {
    try {
      const st = statSync(file);
      if (st.size > META_MAX_BYTES) return null;
      const json = JSON.parse(readRange(file, 0, st.size).toString("utf8"));
      if (!json || typeof json !== "object") return null;
      return {
        toolUseId: typeof json.toolUseId === "string" ? json.toolUseId : null,
        agentType: agentTypeOf(json.agentType),
        mode: json.requestShape === "background" || json.requestShape === "foreground" ? json.requestShape : null,
        finished: json.finished === true,
      };
    } catch (error) {
      this.miss(error);
      return null;
    }
  }

  applyMeta(child, meta) {
    if (!child.agentType) child.agentType = meta.agentType;
    if (meta.mode && child.mode === "unknown") child.mode = meta.mode;
    child.meta.finished = meta.finished;
  }

  // Child transcript: only stat each poll; read its tail when size or mtime changed.
  updateChildFile(path, state, child) {
    if (!child.agentId || this.settled(child)) return;
    const base = join(dirname(path), state.sessionId, "subagents", `agent-${child.agentId}`);
    let st;
    try { st = statSync(`${base}.jsonl`); } catch (error) { this.miss(error); return; }
    if (st.size === child.file.size && st.mtimeMs === child.file.mtime) return;
    child.file.size = st.size;
    child.file.mtime = st.mtimeMs;
    child.file.activityMs = st.mtimeMs;
    const meta = this.readMeta(`${base}.meta.json`);
    if (meta) this.applyMeta(child, meta);
    try {
      const start = Math.max(0, st.size - CHILD_TAIL_BYTES);
      let data = readRange(`${base}.jsonl`, start, st.size - start);
      if (start > 0) { const cut = data.indexOf(0x0a); data = cut < 0 ? Buffer.alloc(0) : data.subarray(cut + 1); }
      const lines = data.toString("utf8").split("\n");
      let endTurn = false;
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].trim()) continue;
        let record;
        try { record = JSON.parse(lines[i]); } catch { continue; } // partial last line: look earlier
        if (record.type !== "assistant" && record.type !== "user") continue;
        endTurn = record.type === "assistant" && record.message?.stop_reason === "end_turn";
        break;
      }
      child.file.endTurn = endTurn;
    } catch (error) { this.miss(error); /* keep the previous end signal */ }
  }

  // A child whose result and delivery are both known never needs more reads.
  settled(child) {
    return Boolean((child.notif || child.result) && child.deliveredMs);
  }

  outcome(child, now) {
    if (child.notif) return outcomeOf(child.notif.status);
    if (child.result) return child.result.outcome;
    // An end_turn (or meta.finished) is a stop signal only, never proof of success.
    const activity = Math.max(child.file.activityMs, child.startedMs);
    const stale = activity > 0 && now - activity > STALE_MS;
    if (child.file.endTurn || child.meta.finished) return stale ? "unknown" : "pending";
    return stale ? "unknown" : null;
  }

  // A child that may still receive its result or parent receipt keeps its parent observed.
  awaiting(child, now) {
    if (!child.agentId || child.deliveredMs) return false;
    const last = Math.max(child.file.activityMs, child.startedMs, this.endedMs(child, this.outcome(child, now)));
    return now - last <= RETAIN_MS;
  }

  endedMs(child, outcome) {
    if (outcome === null) return 0;
    if (child.notif) return child.notif.ms;
    if (child.result) return child.result.ms;
    if (child.file.endTurn || child.meta.finished) return child.file.activityMs;
    return 0;
  }

  snapshot(state, child, now) {
    if (!child.agentId) return null; // identity not confirmed: not shown as active
    const outcome = this.outcome(child, now);
    const ended = this.endedMs(child, outcome);
    const activity = Math.max(child.file.activityMs, child.startedMs, ended);
    if (outcome !== null && now - Math.max(ended, activity) > RETAIN_MS) return null;
    return {
      agentId: child.agentId,
      parentSessionId: state.sessionId,
      agentType: child.agentType ?? "agent",
      mode: child.mode,
      state: outcome === null ? "running" : outcome === "pending" ? "stopped" : "ended",
      outcome,
      label: outcome ? OUTCOME_LABELS[outcome] : null,
      startedAt: isoOrNull(child.startedMs || child.file.activityMs),
      lastActivityAt: isoOrNull(activity),
      endedAt: isoOrNull(ended),
      delivery: child.deliveredMs ? "delivered" : "unknown",
      deliveredAt: isoOrNull(child.deliveredMs),
    };
  }

  markEmitted(state, child, now) {
    if (!child.agentId) return;
    child.emitted.started = true;
    child.emitted.outcome = this.outcome(child, now);
    child.emitted.delivered = Boolean(child.deliveredMs);
  }

  emitChanges(state, project, now) {
    for (const child of state.children) {
      if (!child.agentId) continue;
      const common = { sessionId: state.sessionId, agentId: child.agentId };
      if (!child.emitted.started) {
        child.emitted.started = true;
        this.push("child_started", project, { ...common, agentType: child.agentType ?? "agent", mode: child.mode, at: isoOrNull(child.startedMs || child.file.activityMs) });
      }
      const outcome = this.outcome(child, now);
      if (outcome !== child.emitted.outcome) {
        child.emitted.outcome = outcome;
        if (outcome === "pending") this.push("child_stopped", project, { ...common, at: isoOrNull(this.endedMs(child, outcome)) });
        else if (outcome !== null) this.push("child_finished", project, { ...common, outcome, at: isoOrNull(this.endedMs(child, outcome)) });
      }
      if (child.deliveredMs && !child.emitted.delivered) {
        child.emitted.delivered = true;
        this.push("child_delivered", project, { ...common, at: isoOrNull(child.deliveredMs) });
      }
    }
  }
}

export const defaultActivity = new AgentActivity();
