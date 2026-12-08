import * as fs from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, sep, win32 } from "node:path";
import { ACTIVITY_LABELS } from "./codex-activity.mjs";
import { parseIsoTimestamp } from "./src/telemetry-time.mjs";

export const MAX_FILES = 8;
export const TAIL_BYTES = 64 * 1024;
export const MAX_LINE = 16_384;
export const MAX_WORKSPACES = 32;
export const IDE_OPEN_WINDOW_MS = 60_000;
const MAX_PROJECT_DIRS = 128;
const MAX_TRANSCRIPT_ENTRIES = 256;
const ENTRIES_PER_PROJECT = 64;
const MAX_OPEN_PROJECTS = 8;
const INDEX_TTL_MS = 2000;
const WORKSPACE_TTL_MS = 5000;
const WINDOWS_PATH = /^[a-z]:[\\/][^<>:"|?*\x00-\x1f]*$/i;
const missing = (error) => ["ENOENT", "ENOTDIR", "ELOOP"].includes(error?.code);
const stampOf = ({ size, mtimeMs, ctimeMs, ino }) => `${size}:${mtimeMs}:${ctimeMs}:${ino}`;
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const fresh = (time, now, window) => time > 0 && now >= time && now - time <= window;

export function fileUriPath(value) {
  if (typeof value !== "string" || !/^file:\/\//i.test(value) || /%2f|%5c/i.test(value)) return null;
  try {
    const uri = new URL(value);
    if (uri.host || uri.search || uri.hash) return null;
    const path = decodeURIComponent(uri.pathname);
    return /^\/[a-z]:\//i.test(path) ? path.slice(1) : path;
  } catch { return null; }
}

function pathKey(value, caseInsensitive) {
  if (typeof value !== "string" || /[\x00-\x1f]/.test(value)) return null;
  if (WINDOWS_PATH.test(value)) {
    const path = win32.normalize(value.normalize("NFC")).replace(/\\+$/, "");
    return /[. ](?:\\|$)/.test(path) ? null : path.toLowerCase().normalize("NFC");
  }
  if (!posix.isAbsolute(value) || value.startsWith("//")) return null;
  const path = posix.normalize(value.normalize("NFC")).replace(/\/+$/, "") || "/";
  return caseInsensitive ? path.toLowerCase() : path;
}

/** Most specific watched checkout wins. Slugs are only hints for locating transcript directories. */
export function createWorkspaceMatcher(roots, caseInsensitive = process.platform === "win32") {
  const entries = [...roots].flatMap(([id, paths]) => [paths].flat().flatMap((value) => {
    const path = pathKey(value, caseInsensitive);
    return path ? [{ id, path, separator: WINDOWS_PATH.test(value) ? "\\" : "/", value }] : [];
  })).sort((a, b) => b.path.length - a.path.length);
  const slugs = new Map();
  const slugKey = (name) => process.platform === "win32" ? name.toLowerCase() : name;
  const remember = (name) => { if (name && name !== "." && name !== ".." && !slugs.has(slugKey(name))) slugs.set(slugKey(name), name); };
  for (const { path, separator, value } of entries) {
    const original = separator === "\\" ? win32.normalize(value).replace(/\\+$/, "") : posix.normalize(value).replace(/\/+$/, "");
    for (const root of [original.normalize("NFC"), original.normalize("NFD"), path]) {
      const slug = root.replace(/[\\/:\s]/gu, "-");
      remember(slug);
      const short = separator === "\\" ? slug.replace(/^([a-z])--/i, "$1-") : slug.slice(1);
      remember(short);
      if (separator === "\\" && process.platform !== "win32") {
        remember(slug[0].toLowerCase() + slug.slice(1));
        remember(short[0].toLowerCase() + short.slice(1));
      }
    }
  }
  return {
    key: JSON.stringify([caseInsensitive, entries]),
    slugs,
    isPriority(name) { return slugs.has(slugKey(name)); },
    isPath(value) { return pathKey(value, caseInsensitive) !== null; },
    match(value) {
      const path = pathKey(value, caseInsensitive);
      const entry = path && entries.find((root) => path === root.path || path.startsWith(root.path === "/" ? "/" : root.path + root.separator));
      return entry ? { id: entry.id, exact: entry.path === path } : null;
    },
  };
}

const OPEN_TURNS = new Set(["turn_start", "turn_started", "task_start", "task_started", "user", "user_message"]);
const CLOSED_TURNS = new Set(["turn_complete", "turn_completed", "task_complete", "task_completed", "turn_aborted", "turn_ended", "completed", "result"]);
const TOOLS = new Map(Object.entries({
  read: "read", read_file: "read", readfile: "read", readtoolcall: "read", grep: "read", greptoolcall: "read", search: "read", codebase_search: "read",
  glob: "read", globtoolcall: "read", list_dir: "read", ls: "read", lstoolcall: "read", semantic_search: "read",
  write: "edit", write_file: "edit", writefile: "edit", writetoolcall: "edit", edit: "edit", edit_file: "edit", edittoolcall: "edit",
  apply_patch: "edit", applypatch: "edit", str_replace: "edit", strreplace: "edit", delete_file: "edit",
  shell: "run", shelltoolcall: "run", run_command: "run", run_terminal_cmd: "run", run_terminal_command: "run", bash: "run", exec_command: "run",
  task: "agent", tasktoolcall: "agent", spawn_agent: "agent", invoke_agent: "agent", subagent: "agent",
  audit: "audit", review: "audit", code_review: "audit",
}));

const token = (value) => typeof value === "string" && /^[a-z][a-z0-9_-]{0,63}$/i.test(value) ? value.toLowerCase().replace(/-/g, "_") : "";
const toolLabel = (name) => ACTIVITY_LABELS[TOOLS.get(token(name)) ?? "other"];
function toolName(event) {
  const tool = event.tool_call ?? event.toolCall;
  return event.toolName ?? event.tool_name ?? event.name ?? event.function?.name ?? (typeof event.tool === "string" ? event.tool : event.tool?.name) ??
    tool?.name ?? tool?.function?.name ?? (tool && Object.keys(tool).find((key) => TOOLS.has(token(key))));
}

function recordTime(record, fallback) {
  const value = record.timestamp ?? record.timestamp_ms ?? record.at ?? record.time;
  if (typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 8.64e15) return value;
  return parseIsoTimestamp(value) || fallback;
}

function* records(buffer, offset = 0, completeOnly = false) {
  // Only event metadata is inspected. Message bodies, thinking, tool arguments and output are never consulted.
  let start = offset ? buffer.indexOf(10) + 1 : 0;
  if (offset && !start) return;
  while (start < buffer.length) {
    const newline = buffer.indexOf(10, start);
    if (newline < 0 && completeOnly) break;
    const end = newline < 0 ? buffer.length : newline;
    const lineOffset = offset + start;
    const line = end - start <= MAX_LINE ? buffer.toString("utf8", start, end) : "";
    start = end + 1;
    if (!line) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (record && typeof record === "object" && !Array.isArray(record)) yield { record, lineOffset };
  }
}

function recordProject(record, matcher, previous) {
  const path = record.cwd ?? record.workspacePath;
  return typeof path === "string" ? matcher.match(fileUriPath(path) ?? path)?.id : previous;
}

function parseTail(buffer, offset, mtimeMs, matcher, headId) {
  let id = headId;
  let phase = "unknown", startedMs = 0, lastMs = 0, startOffset = -1, activity;
  for (const { record, lineOffset } of records(buffer, offset)) {
    id = recordProject(record, matcher, id);
    const type = token(record.type ?? record.event ?? record.role);
    const role = token(record.role ?? record.message?.role);
    const at = recordTime(record, mtimeMs);
    if (CLOSED_TURNS.has(type)) {
      phase = "closed";
      lastMs = Math.max(lastMs, at);
      continue;
    }
    const isTool = ["tool_call", "tool_call_start", "tool_call_started", "tool_use", "tool_start", "toolstart"].includes(type);
    const toolEnd = isTool && [record.subtype, record.status].some((value) => ["completed", "failed", "error", "cancelled"].includes(token(value)));
    const toolStart = isTool && !toolEnd && (type !== "tool_call" ||
      [record.subtype, record.status].some((value) => ["start", "started"].includes(token(value))));
    const agentWrite = type === "assistant" || role === "assistant" || type === "assistant_message";
    const message = agentWrite ? record.message : null;
    const block = Array.isArray(message?.content) ? message.content.find((item) => ["tool_use", "tool_call"].includes(token(item?.type))) : null;
    const call = Array.isArray(message?.tool_calls) ? message.tool_calls[0] : null;
    const newTurn = !toolEnd && (OPEN_TURNS.has(type) || role === "user");
    if (phase === "closed" && !newTurn && !toolStart && !toolEnd) continue;
    if (!newTurn && !isTool && !agentWrite) continue;
    if (newTurn || (phase !== "open" && toolStart)) {
      phase = "open";
      startedMs = at;
      startOffset = lineOffset;
      activity = ACTIVITY_LABELS.other;
    }
    lastMs = Math.max(lastMs, at);
    if (isTool || block || call) activity = toolLabel(toolName(block ?? call ?? record));
  }
  return id != null && lastMs > 0 ? { id, open: phase === "open", startedMs, startOffset, lastMs, activity } : null;
}

// The configured base itself may be redirected. Its descendants must resolve inside that real base.
const escapes = (path) => path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path);

export function containedCursorPath(base, path, io = fs, root = base) {
  const subpath = relative(root, path);
  if (escapes(subpath)) return null;
  let target = base;
  for (const part of subpath ? subpath.split(sep) : []) {
    target = io.realpathSync(join(target, part));
    if (escapes(relative(base, target))) return null;
  }
  return target;
}

function cursorBase(io, path, state) {
  if (!path) return null;
  try {
    const entry = io.lstatSync(path);
    return entry.isDirectory() || entry.isSymbolicLink() ? io.realpathSync(path) : null;
  }
  catch (error) { state.partial ||= !missing(error); return null; }
}

function closePage(page, state) {
  const handle = page.handle;
  page.handle = undefined;
  try { handle?.closeSync(); }
  catch (error) { if (state) state.partial ||= !missing(error); }
}

function closeScan(scan, state) {
  if (!scan) return;
  closePage(scan.parent, state);
  for (const project of scan.openProjects) closePage(project, state);
}

const newScan = () => ({ parent: {}, pending: [], more: true, deferred: [], openProjects: [] });

function list(fs, base, directory, limit, state, resume) {
  const page = resume ?? {};
  const entries = [];
  let more = false;
  try {
    const target = containedCursorPath(base, directory, fs);
    if (!target || !fs.lstatSync(target).isDirectory()) { closePage(page, state); return { entries, more }; }
    if (page.target !== target) closePage(page, state);
    if (!page.handle) {
      page.target = target;
      page.handle = fs.opendirSync(target);
      state.stats.listed++;
    }
    for (let i = 0; i < limit; i++) {
      const entry = page.handle.readSync();
      if (!entry) break;
      entries.push(entry);
    }
    more = entries.length === limit;
  } catch (error) { state.partial ||= !missing(error); }
  if (!more || !resume) closePage(page, state);
  return { entries, more };
}

function sourceFile(fs, base, file) {
  const parent = containedCursorPath(base, dirname(file), fs);
  if (!parent) return null;
  const target = join(parent, basename(file));
  const stats = fs.lstatSync(target);
  return stats.isFile() ? { file, target, stats } : null;
}

function fileStat(fs, base, file, state) {
  try { return sourceFile(fs, base, file); }
  catch (error) { state.partial ||= !missing(error); return null; }
}

function readBytes(fs, file, offset, length) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  try {
    if (!fs.fstatSync(fd).isFile()) return Buffer.alloc(0);
    const bytes = Buffer.alloc(length);
    let total = 0;
    while (total < length) {
      const count = fs.readSync(fd, bytes, total, length - total, offset + total);
      if (!count) break;
      total += count;
    }
    return bytes.subarray(0, total);
  } finally { fs.closeSync(fd); }
}

function transcriptFiles(fs, base, matcher, state, scan, previous) {
  if (!base) return [];
  const parent = join(base, "projects");
  // Keep directory streams across polls so resuming never walks an unbounded prefix.
  // Priority slugs are probed first in each sweep, even if they are late in filesystem order.
  let paginated = Boolean(scan.phase);
  if (!scan.phase) {
    Object.assign(scan, { phase: "priority", priorities: matcher.slugs.values() });
  }
  // A paginated sweep defers candidates that miss the read budget. Drain part of that queue each
  // refresh and pause enumeration at its high-water mark so busy files cannot starve older siblings.
  const deferred = scan.deferred.splice(0, MAX_FILES / 2);
  let listed = false;
  let budget = scan.deferred.length < MAX_TRANSCRIPT_ENTRIES ? MAX_TRANSCRIPT_ENTRIES : 0;
  const files = new Map();
  let resumable = scan.openProjects.length;
  const resume = () => { resumable--; return scan.openProjects.shift(); };
  for (let i = 0; i < MAX_PROJECT_DIRS && budget; i++) {
    let project;
    if (resumable && (i === 0 || scan.openProjects.length >= MAX_OPEN_PROJECTS || scan.phase === "drain")) {
      project = resume();
    } else if (scan.openProjects.length < MAX_OPEN_PROJECTS) {
      let name;
      if (scan.phase === "priority") {
        name = scan.priorities.next().value;
        if (!name) scan.phase = "projects";
      }
      if (scan.phase === "projects" && !name) {
        if (!scan.pending.length && scan.more && !listed) {
          const batch = list(fs, base, parent, MAX_PROJECT_DIRS, state, scan.parent);
          scan.pending = batch.entries.filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) &&
            !matcher.isPriority(entry.name));
          scan.more = batch.more;
          paginated ||= batch.more;
          listed = true;
        }
        name = scan.pending.shift()?.name;
        if (!name && !scan.more) scan.phase = "drain";
      }
      if (name) project = { directory: join(parent, name, "agent-transcripts") };
    }
    if (!project && resumable) project = resume();
    if (!project) {
      if (scan.phase === "drain" && !scan.openProjects.length) { scan.phase = undefined; scan.more = true; }
      break;
    }
    const dir = project.directory;
    const { entries, more } = list(fs, base, dir, Math.min(budget, ENTRIES_PER_PROJECT), state, project);
    budget -= entries.length;
    for (const entry of entries) {
      // Cursor also stores a top-level conversation as <id>/<id>.jsonl. Stay out of its subagent tree.
      const file = entry.isDirectory() ? join(dir, entry.name, `${entry.name}.jsonl`)
        : entry.isFile() && entry.name.endsWith(".jsonl") ? join(dir, entry.name) : null;
      const item = file && fileStat(fs, base, file, state);
      if (item?.stats.size) files.set(item.target, item);
    }
    if (more) { paginated = true; scan.openProjects.push(project); }
  }
  const newest = (items) => [...items].sort((a, b) => b.stats.mtimeMs - a.stats.mtimeMs || compare(a.file, b.file));
  const queued = deferred.map((file) => fileStat(fs, base, file, state)).filter((item) => item?.stats.size);
  const taken = new Set(queued.map(({ target }) => target));
  const fresh = newest(files.values()).filter(({ target }) => !taken.has(target));
  const limit = MAX_FILES - queued.length;
  if (paginated || scan.phase) {
    const pending = new Set(scan.deferred);
    for (const { file } of fresh.slice(limit)) if (!pending.has(file)) {
      pending.add(file);
      scan.deferred.push(file);
    }
  }
  const retained = new Map();
  for (const { file } of previous) {
    const item = fileStat(fs, base, file, state);
    if (item?.stats.size && !files.has(item.target) && !taken.has(item.target)) retained.set(item.target, item);
  }
  return [...fresh.slice(0, limit), ...queued, ...newest(retained.values())].slice(0, MAX_FILES);
}

function windowState(fs, base, matcher, state) {
  const open = new Set();
  try {
    const item = sourceFile(fs, base, join(base, "User", "globalStorage", "storage.json"));
    if (item && item.stats.size <= TAIL_BYTES) {
      const bytes = readBytes(fs, item.target, 0, TAIL_BYTES + 1);
      if (bytes.length <= TAIL_BYTES) {
        const windows = JSON.parse(bytes.toString("utf8"))?.windowsState;
        const opened = Array.isArray(windows?.openedWindows) ? windows.openedWindows.slice(0, MAX_WORKSPACES) : [];
        for (const window of [...opened, windows?.lastActiveWindow]) {
          const match = matcher.match(fileUriPath(window?.folder));
          if (match) open.add(match.id);
        }
      }
    }
  } catch (error) {
    if (error?.code === "ENOENT") return { open, absent: true };
    if (!(error instanceof SyntaxError)) state.partial ||= !missing(error);
  }
  return { open, absent: false };
}

function workspaceTimes(fs, base, matcher, state) {
  const times = new Map();
  const storage = join(base, "User", "workspaceStorage");
  for (const entry of list(fs, base, storage, MAX_WORKSPACES, state).entries) {
    if (!entry.isDirectory()) continue;
    const dir = join(storage, entry.name);
    const item = fileStat(fs, base, join(dir, "workspace.json"), state);
    if (!item?.stats.size || item.stats.size > MAX_LINE) continue;
    try {
      state.stats.workspaceReads++;
      const bytes = readBytes(fs, item.target, 0, MAX_LINE + 1);
      if (bytes.length > MAX_LINE) continue;
      const folder = fileUriPath(JSON.parse(bytes.toString("utf8"))?.folder);
      const match = matcher.match(folder);
      if (!match) continue;
      // Cursor's database is used only as an mtime hint. This adapter never opens it.
      const db = fileStat(fs, base, join(dir, "state.vscdb"), state);
      if (db) times.set(match.id, Math.max(times.get(match.id) ?? 0, db.stats.mtimeMs));
    } catch (error) { if (!(error instanceof SyntaxError)) state.partial ||= !missing(error); }
  }
  return times;
}

export function createCursorActivity({
  root = join(homedir(), ".cursor"), cursorHome = root,
  cursorAppData = process.env.APPDATA ? join(process.env.APPDATA, "Cursor") : null,
  fs: io = fs, indexTtlMs = INDEX_TTL_MS, workspaceTtlMs = WORKSPACE_TTL_MS,
} = {}) {
  // Explicit inputs are absolute so an unset APPDATA or fixture option never probes the working directory.
  root = typeof cursorHome === "string" && isAbsolute(cursorHome) ? cursorHome : null;
  const appData = typeof cursorAppData === "string" && isAbsolute(cursorAppData) ? cursorAppData : null;
  const stats = { listed: 0, tailReads: 0, workspaceReads: 0 };
  let scope, index, workspace, scan, indexDirty;
  const tails = new Map();
  const close = () => {
    closeScan(scan);
    scan = index = workspace = undefined;
    tails.clear();
  };
  const read = ({ roots = new Map(), now = Date.now(), activeMs = 120_000, caseInsensitive, ideHosts, ideByProject,
    cursorHasExplicitWorkspace = false } = {}) => {
    const matcher = createWorkspaceMatcher(roots, caseInsensitive);
    if (scope !== matcher.key) { close(); scope = matcher.key; }
    scan ??= newScan();
    const state = { partial: false, stats };
    const base = cursorBase(io, root, state);
    if (indexDirty || !index || index.base !== base || now < index.at || now - index.at >= indexTtlMs) {
      if (index && index.base !== base) {
        closeScan(scan, state);
        scan = newScan();
      }
      const files = transcriptFiles(io, base, matcher, state, scan, index?.base === base ? index.files : []);
      index = { at: now, base, files, partial: state.partial };
      indexDirty = false;
      const live = new Set(index.files.map(({ target }) => target));
      for (const file of tails.keys()) if (!live.has(file)) tails.delete(file);
    }
    state.partial ||= index.partial;
    const projects = {};
    const byId = new Map();
    const activeById = new Map();
    for (const { file, target } of index.files) {
      const current = fileStat(io, base, file, state);
      if (!current?.stats.size || current.target !== target) continue;
      const { stats: fileStats } = current;
      const stamp = stampOf(fileStats);
      let cached = tails.get(target);
      if (cached?.stamp !== stamp) {
        const offset = Math.max(0, fileStats.size - TAIL_BYTES);
        try {
          stats.tailReads++;
          const data = readBytes(io, target, offset, fileStats.size - offset);
          let headId;
          if (offset) {
            const head = readBytes(io, target, 0, Math.min(offset + MAX_LINE, TAIL_BYTES));
            for (const { record } of records(head, 0, true)) headId = recordProject(record, matcher, headId);
          }
          const parsed = parseTail(data, offset, fileStats.mtimeMs, matcher, headId);
          if (parsed?.open && cached?.parsed?.open && cached.ino === fileStats.ino && cached.parsed.startOffset === parsed.startOffset) {
            parsed.startedMs = Math.min(parsed.startedMs, cached.parsed.startedMs);
          }
          cached = { stamp, ino: fileStats.ino, parsed };
          tails.set(target, cached);
        } catch (error) { state.partial ||= !missing(error); tails.delete(target); continue; }
      }
      const item = cached.parsed;
      if (!item || item.lastMs > now) continue;
      const active = item.open && fresh(item.lastMs, now, activeMs);
      if (active) {
        const transcripts = activeById.get(item.id) ?? new Map();
        transcripts.set(target, { startedMs: item.startedMs, lastMs: item.lastMs });
        activeById.set(item.id, transcripts);
      }
      const previous = byId.get(item.id);
      if (!previous || (active && !previous.active) || (active === previous.active && item.lastMs > previous.lastMs)) {
        byId.set(item.id, { ...item, active });
      }
    }
    if (ideHosts?.has("cursor")) {
      const explicit = cursorHasExplicitWorkspace || [...(ideByProject?.values() ?? [])].some((ides) => ides.has("cursor"));
      if (!workspace || workspace.explicit !== explicit || now < workspace.at || now - workspace.at >= workspaceTtlMs) {
        const workspaceState = { partial: false, stats };
        const realAppData = cursorBase(io, appData, workspaceState);
        const windows = realAppData && windowState(io, realAppData, matcher, workspaceState);
        const times = windows?.absent && !explicit ? workspaceTimes(io, realAppData, matcher, workspaceState) : undefined;
        workspace = { at: now, explicit, open: windows?.open, times, partial: workspaceState.partial };
      }
      state.partial ||= workspace.partial;
    } else workspace = undefined;
    for (const id of roots.keys()) {
      const item = byId.get(id);
      const ideOpen = ideByProject?.get(id)?.has("cursor") || workspace?.open?.has(id) || fresh(workspace?.times?.get(id), now, IDE_OPEN_WINDOW_MS);
      if (!item && !ideOpen) continue;
      const activeTranscripts = [...(activeById.get(id)?.values() ?? [])];
      const observed = {
        ...(item ? { active: item.active, activity: item.activity ?? ACTIVITY_LABELS.other, lastActivity: new Date(item.lastMs).toISOString(),
          ...(item.active ? { startedAt: new Date(item.startedMs).toISOString() } : {}) } : {}),
        ...(activeTranscripts.length > 1 ? { workers: activeTranscripts.length } : {}),
        ...(ideOpen ? { ideOpen: true } : {}),
      };
      // Process reconciliation needs each start, while the observation only publishes the aggregate.
      if (activeTranscripts.length) Object.defineProperty(observed, "activeTranscripts", { value: activeTranscripts });
      Object.defineProperty(projects, id, { enumerable: true, value: observed });
    }
    return { projects, ...(state.partial ? { partial: true } : {}) };
  };
  return Object.assign(read, { root, close, invalidate() { indexDirty = true; workspace = undefined; },
    watchDirectories: () => [...new Set(index?.files.map(({ file }) => join(root, relative(index.base, dirname(file)))))], stats: () => ({ ...stats }) });
}

/** One-shot reader. Fixtures opt in to their own paths, never the host's homes. */
export function readCursorActivity({ root = null, cursorHome = root, cursorAppData = null, fs, ...options } = {}) {
  const read = createCursorActivity({ cursorHome, cursorAppData, fs });
  try { return read(options); } finally { read.close(); }
}
