// Read-only watch module for spec 005: derive, per project room, whether a Claude
// Code session is active and which delegations (Sol/DeepSeek/Gemini) it is running.
// Data comes only from local transcript tails (plus sanitized Shared Brain notes, see
// shared-brain-reader.mjs); nothing is written and no command, prompt body, file content
// or stdout/stderr is ever returned.
import { execFile, execFileSync } from "node:child_process";
import { closeSync, fstatSync, openSync, readSync, readdirSync, realpathSync, statSync, watch } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { defaultActivity, parseNotification } from "./agent-activity.mjs";
import { antigravityModelLane, createAntigravityActivity, DISPATCH_LABELS, FOCUS_LABELS, isCoreAntigravityModel, segments, simpleCommandDispatch } from "./antigravity-activity.mjs";
import { ACTIVITY_LABELS, CodexActivity, MAX_SHORT_RUNS, SESSION_RECENT_MS, SHORT_RUN_MS, cleanModel, isCoreCodexModel, modelLane } from "./codex-activity.mjs";
import { containedCursorPath, createCursorActivity } from "./cursor-activity.mjs";
import { createProcessSensor } from "./process-sensor.mjs";
import { cleanEffort, effortName, IDE_NAMES, IDE_OPEN_LABEL, PROVIDER_ADAPTERS } from "./provider-adapters.mjs";
import { createBrainHygiene, readOnlyGitArgs, readOnlyGitOptions } from "./brain-hygiene.mjs";
import { createBrainDiscovery, createSharedBrainCache, sharedBrainRootFromEnv, sanitize } from "./shared-brain-reader.mjs";
import { localWorkspace, safeWorkspace, windowsWorkspace } from "./src/workspace-path.mjs";
import { discoverWorkspaces, existingWorkspace, readClaudeSessionCwd, workspaceKey } from "./src/workspace-discovery.mjs";
import { parseIsoTimestamp } from "./src/telemetry-time.mjs";

export { discoverWorkspaces } from "./src/workspace-discovery.mjs";

const DEFAULT_READ_BYTES = 256 * 1024;
const HEAD_READ_BYTES = 16 * 1024;
const DEFAULT_ACTIVE_MS = 120000;
const MAX_DELEGATIONS = 20;
const MAX_SESSIONS = 5;
const MAX_CLAUDE_CWD_CHECKS = 64;
const MAX_PARSED_TAILS = 128;
const MAX_SHORT_RUN_SESSIONS = 128;
const MAX_LABEL = 80;
const GIT_TIMEOUT_MS = 2000;
const WORKTREE_CACHE_MS = 30000;
const CLI_SPAWN_GRACE_MS = 2000;
const CODEX_SPAWN_WINDOW_MS = 60_000;
const DISPATCH_GRACE_MS = 3000;
const MAX_SSE_CLIENTS = 16;
const SSE_TICK_MS = 1000;
const SSE_HEARTBEAT_MS = 3000;
const WATCH_DEBOUNCE_MS = 35;
const POLL_ACTIVE_MS = 4500;
const GENERIC_LABEL = "working";
// Background CLI delegations: a launch acknowledgement is not a result. Terminal task notifications settle it.
const TERMINAL_STATUS = new Set(["completed", "failed", "killed"]);
const TASK_ID = /^[A-Za-z0-9_-]{1,64}$/;
const LEDGER_MAX = 64;
const LEDGER_TTL_MS = 24 * 60 * 60 * 1000;
const CLI_LABELS = { sol: "Codex CLI", deepseek: "OpenCode CLI", gemini: "Antigravity CLI" };
// Claude tool name -> fixed activity label key (ACTIVITY_LABELS). Any other tool is "other".
const CLAUDE_TOOLS = new Map([
  ...["Read", "Glob", "Grep", "LS", "WebFetch", "WebSearch"].map((name) => [name, "read"]),
  ...["Edit", "Write", "MultiEdit", "NotebookEdit"].map((name) => [name, "edit"]),
  ...["Bash", "PowerShell"].map((name) => [name, "run"]),
  ...["Agent", "Task"].map((name) => [name, "agent"]),
]);
// `codex exec` in a read-only sandbox (or a TASK line naming a review/audit) is shown as an audit; only this boolean is kept.
const READ_ONLY = /(?:^|\s)(?:-s|--sandbox)(?:\s+|=)["']?read-only\b/;
const AUDIT_TASK = /\b(?:audit|review)\b/i;

/** A fixed activity label from a Claude tool name alone; null/unknown names are "Working". */
export const claudeActivity = (name) => ACTIVITY_LABELS[CLAUDE_TOOLS.get(name) ?? "other"];

const timestampMs = (value) => parseIsoTimestamp(value) || 0;
const completionMs = (session) => session.completeMs ?? timestampMs(session.endedAt);
const isoOrNull = (value) => {
  const ms = parseIsoTimestamp(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
};

// Delegation detection. The command is split into simple commands; a heredoc body is
// data and is dropped. Shell/PowerShell variables assigned earlier in the same command
// (`OC="...opencode-cli.exe"` then `"$OC" run`) are expanded for the command word only.
const WRAPPERS = /^(?:(?:timeout|nohup|time|command|exec|start)\s+(?:\/\w+\s+)?(?:\d+[smh]?\s+)?)+/i;
const DELEGATIONS = [
  ["deepseek", /^"?(?:[^\s"']*[\\/])?opencode(?:-cli)?(?:\.exe)?"?\s+run(?:\s|$)/i],
  ["gemini", /^"?(?:[^\s"']*[\\/])?agy(?:\.exe|\.cmd)?"?(?:\s|$)/i],
];

/** The simple commands of a command line, each with its command word's variable expanded (heredoc bodies dropped). */
function simpleCommands(command) {
  const vars = new Map();
  const out = [];
  for (const segment of segments(String(command))) {
    let cmd = segment.trim().replace(/^export\s+/i, "");
    const assign = cmd.match(/^\$?([A-Za-z_]\w*)\s*=\s*(?:"([^"]*)"|'([^']*)'|(\S*))$/);
    if (assign) { vars.set(assign[1], assign[2] ?? assign[3] ?? assign[4] ?? ""); continue; }
    cmd = cmd.replace(/^(?:[A-Za-z_]\w*=\S+\s+)+/, "").replace(/^&\s*/, "").replace(WRAPPERS, "");
    out.push(cmd.replace(/^"?\$\{?(\w+)\}?"?/, (whole, name) => (vars.has(name) ? '"' + vars.get(name) + '"' : whole)));
  }
  return out;
}

/** Claude's legacy delegations plus the first dynamic model or registry CLI launch in the same tool call. */
function detectLaunches(command, agents) {
  let target = null;
  let external = null;
  for (const cmd of simpleCommands(command)) {
    const dispatch = simpleCommandDispatch(cmd);
    if (dispatch?.target === "codex" && !dispatch.unidentifiedModel) target ??= "sol";
    else if (dispatch?.agent?.model) external ??= { agent: dispatch.target, model: dispatch.agent.model,
      ...(dispatch.agent.provider ? { provider: dispatch.agent.provider } : {}), ...(dispatch.agent.effort ? { effort: dispatch.agent.effort } : {}) };
    else target ??= DELEGATIONS.find(([, pattern]) => pattern.test(cmd))?.[0] ?? null;
    const word = cmd.match(/^"([^"]*)"|^'([^']*)'|^(\S+)/);
    const head = (word?.[1] ?? word?.[2] ?? word?.[3] ?? "").split(/[\\/]/).pop().toLowerCase().replace(/\.(?:exe|cmd|ps1|bat)$/, "");
    const agent = head && agents.find((entry) => entry.commandMatch.includes(head));
    if (agent) external ??= { agent: agent.id };
  }
  return { target, external };
}

// ---------- office-agents.json: optional external agents (read-only registry) ----------
export const OFFICE_AGENTS_FILE = join(dirname(fileURLToPath(import.meta.url)), "office-agents.json");
const AGENTS_MAX_BYTES = 16 * 1024;
const AGENTS_MAX = 16;
const AGENTS_TTL_MS = 8000;
const AGENT_ID = /^[a-z0-9][a-z0-9-]{1,31}$/;
const AGENT_TEXT = /^[\p{L}\p{N}][\p{L}\p{N} ._·+()-]*$/u;
const AGENT_SECRETS = [
  /^(?:AKIA|ASIA|AIDA|AROA)[A-Z0-9]{12,}$/i,
  /^(?:sk|pk|rk|gh[pousr]|xox[abprs]|akia)[-_]/i,
  /^(?:github_pat_|glpat-|npm_)/i,
  /[0-9a-f]{8}-[0-9a-f]{4}-/i,
  /[0-9a-f]{32}/i,
];
const COMMAND_WORD = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const RESERVED_IDS = new Set(["neon", "claude", "codex", "constructor", "prototype"]);
// Words that already have a meaning (core CLIs) or that would match ordinary shell use.
const RESERVED_WORDS = new Set(["claude", "codex", "agy", "cursor", "cursor-agent", "code", "antigravity",
  "git", "node", "npm", "npx", "python", "py", "cmd", "powershell", "pwsh", "bash", "sh", "echo", "cd"]);
const LOG_DIR = /^[A-Za-z]:[\\/][^<>:"|?*\x00-\x1f]{0,240}$/;

function laneText(value, max) {
  const label = typeof value === "string" ? value.normalize("NFC") : "";
  return label.length <= max && AGENT_TEXT.test(label) &&
    !AGENT_SECRETS.some((pattern) => pattern.test(label.trimEnd())) ? label : null;
}

/**
 * Validated registry entries: { id, name, short, role, commandMatch, logDir }. Anything malformed is skipped; a malformed
 * file gives []. Never throws.
 */
export function parseOfficeAgents(text) {
  let data;
  try { data = JSON.parse(String(text)); } catch { return []; }
  const list = Array.isArray(data?.agents) ? data.agents : [];
  const out = [];
  const ids = new Set();
  const words = new Set();
  const label = (value, max) => laneText(typeof value === "string" ? value.trim() : value, max);
  for (const raw of list.slice(0, AGENTS_MAX)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const id = raw.id;
    if (typeof id !== "string" || !AGENT_ID.test(id) || RESERVED_IDS.has(id) || id === "cursor" || id.startsWith("model-") || ids.has(id)) continue;
    const name = label(raw.name, 32);
    const short = label(raw.short ?? raw.name, 16);
    const role = label(raw.role ?? "External agent", 24);
    if (!name || !short || !role) continue;
    const commandMatch = (Array.isArray(raw.commandMatch) ? raw.commandMatch : []).slice(0, 8)
      .filter((word) => typeof word === "string").map((word) => word.trim().toLowerCase())
      .filter((word) => COMMAND_WORD.test(word) && !RESERVED_WORDS.has(word) && !words.has(word));
    if (!commandMatch.length) continue; // without a command word the agent can never be attributed to a project
    const logDir = typeof raw.logDir === "string" && LOG_DIR.test(raw.logDir) && !/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(raw.logDir) ? raw.logDir : "";
    for (const word of commandMatch) words.add(word);
    ids.add(id);
    out.push({ id, name, short, role, commandMatch: [...new Set(commandMatch)], logDir });
  }
  return out;
}

/** The optional registry. Keep the array API and expose whether its contents could be read. */
export function createOfficeAgents({ file = OFFICE_AGENTS_FILE, ttlMs = AGENTS_TTL_MS } = {}) {
  let checkedAt = -Infinity;
  let stamp = "";
  let value = [];
  let partial = false;
  const read = (now = Date.now()) => {
    if (now >= checkedAt && now - checkedAt < ttlMs) return value;
    checkedAt = now;
    let fd;
    try {
      fd = openSync(file, "r");
      const { size, mtimeMs, ctimeMs, ino } = fstatSync(fd);
      const next = `${size}:${mtimeMs}:${ctimeMs}:${ino}`;
      if (next === stamp) return value;
      partial = true;
      value = [];
      if (size <= AGENTS_MAX_BYTES) {
        const buf = Buffer.alloc(AGENTS_MAX_BYTES + 1);
        const count = readSync(fd, buf, 0, buf.length, 0);
        if (count <= AGENTS_MAX_BYTES) {
          const text = buf.toString("utf8", 0, count);
          if (Array.isArray(JSON.parse(text)?.agents)) { value = parseOfficeAgents(text); partial = false; }
        }
      }
      stamp = next;
    } catch (error) {
      stamp = "";
      value = [];
      partial = error?.code !== "ENOENT";
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    return value;
  };
  read.file = file;
  read.invalidate = () => { checkedAt = -Infinity; stamp = ""; };
  Object.defineProperty(read, "partial", { get: () => partial });
  return read;
}

// ---------- office-projects.json: optional watch-only project catalog ----------
export const OFFICE_PROJECTS_FILE = join(dirname(OFFICE_AGENTS_FILE), "office-projects.json");
const PROJECTS_MAX_BYTES = 32 * 1024;
const PROJECTS_MAX = 12;
const PROJECT_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,31}$/u;
const PROJECT_BRAIN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PROJECT_RESERVED_IDS = new Set(["constructor", "prototype", "unassigned"]);
const emptyOfficeProjects = () => ({ projects: [], replaceDefaults: false });
// The same token boundaries used by the viewer's label validator.
const projectSecretShaped = (text) => [text, ...text.split(/[\s()·+]+/u).map((token) => token.replace(/^\.+|\.+$/g, ""))]
  .some((token) => AGENT_SECRETS.some((pattern) => pattern.test(token)));

function officeProjectsOf(text) {
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > PROJECTS_MAX_BYTES) return null;
  let data;
  try { data = JSON.parse(text.replace(/^\uFEFF/, "")); } catch { return null; }
  if (!Array.isArray(data?.projects) || data.projects.length > PROJECTS_MAX ||
      (Object.hasOwn(data, "replaceDefaults") && typeof data.replaceDefaults !== "boolean")) return null;
  const sharedBrainRoot = localWorkspace(data.sharedBrainRoot);
  if (Object.hasOwn(data, "sharedBrainRoot") && !sharedBrainRoot) return null;
  const projects = [];
  const ids = new Set();
  const roots = new Set();
  for (const raw of data.projects) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const { id, brain } = raw;
    if (typeof id !== "string" || !AGENT_ID.test(id) || PROJECT_RESERVED_IDS.has(id) || projectSecretShaped(id) || ids.has(id)) continue;
    const name = typeof raw.name === "string" ? raw.name.normalize("NFC") : "";
    if (!PROJECT_NAME.test(name) || projectSecretShaped(name)) continue;
    const root = localWorkspace(raw.root);
    const hygieneCheckout = localWorkspace(raw.hygieneCheckout);
    if (!root || (Object.hasOwn(raw, "hygieneCheckout") && !hygieneCheckout)) continue;
    const key = workspaceKey(root);
    if (roots.has(key)) continue;
    if (brain !== undefined && (typeof brain !== "string" || !PROJECT_BRAIN.test(brain) || projectSecretShaped(brain))) continue;
    ids.add(id);
    roots.add(key);
    projects.push({ id, name, root, ...(brain === undefined ? {} : { brain }), ...(hygieneCheckout ? { hygieneCheckout } : {}) });
  }
  return { projects, replaceDefaults: Boolean(data.replaceDefaults), ...(sharedBrainRoot ? { sharedBrainRoot } : {}) };
}

export function parseOfficeProjects(text) {
  return officeProjectsOf(text) ?? emptyOfficeProjects();
}

/** Optional read-only config. Validate size and read contents on the same open descriptor. */
export function createOfficeProjects({ file = OFFICE_PROJECTS_FILE, ttlMs = AGENTS_TTL_MS } = {}) {
  let checkedAt = -Infinity;
  let stamp = "";
  let value = emptyOfficeProjects();
  let partial = false;
  const read = (now = Date.now()) => {
    if (now >= checkedAt && now - checkedAt < ttlMs) return value;
    checkedAt = now;
    let fd;
    try {
      fd = openSync(file, "r");
      const stat = fstatSync(fd);
      const next = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
      if (next === stamp) return value;
      let parsed;
      if (stat.isFile() && stat.size <= PROJECTS_MAX_BYTES) {
        const buf = Buffer.alloc(PROJECTS_MAX_BYTES + 1);
        const count = readSync(fd, buf, 0, buf.length, 0);
        if (count <= PROJECTS_MAX_BYTES) parsed = officeProjectsOf(new TextDecoder("utf-8", { fatal: true }).decode(buf.subarray(0, count)));
      }
      stamp = next;
      value = parsed ?? emptyOfficeProjects();
      partial = !parsed;
    } catch (error) {
      stamp = "";
      value = emptyOfficeProjects();
      partial = error?.code !== "ENOENT";
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    return value;
  };
  read.file = file;
  read.invalidate = () => { checkedAt = -Infinity; stamp = ""; };
  Object.defineProperty(read, "partial", { get: () => partial });
  return read;
}

/** Newest mtime (ms) of a .jsonl/.log file directly in `dir` (bounded listing; contents are never read); 0 when none. */
const logCache = new Map();
function newestLog(dir, now) {
  const hit = logCache.get(dir);
  if (hit && now >= hit.at && now - hit.at < 3000) return hit.value;
  let value = 0;
  try {
    const names = readdirSync(dir).filter((name) => /\.(?:jsonl|log)$/i.test(name)).slice(0, 256);
    for (const name of names) { try { value = Math.max(value, statSync(join(dir, name)).mtimeMs); } catch { /* skipped */ } }
  } catch { value = 0; }
  logCache.set(dir, { at: now, value });
  if (logCache.size > 32) logCache.delete(logCache.keys().next().value);
  return value;
}

function capLabel(label) {
  return label.length > MAX_LABEL ? label.slice(0, MAX_LABEL - 1) + "…" : label;
}

// Label = the first TASK: line of the command, else a generic string. The command
// may carry a real newline or an escaped literal "\n".
function delegationLabel(command) {
  const raw = String(command);
  let match = raw.match(/^\s*TASK:\s*(.+)$/m);
  if (!match) match = raw.replace(/\\n/g, "\n").match(/^\s*TASK:\s*(.+)$/m);
  const label = match ? match[1].trim() : GENERIC_LABEL;
  return capLabel(sanitize(label).replaceAll("[private path]", "[redacted]"));
}

// Pure parser over the last 256 KiB of a transcript .jsonl. Only top-level
// `type` "assistant" (tool_use starts) and "user" (tool_result ends) matter.
// `lastTool` is the newest tool_use name (only its fixed label leaves the watcher). A run start is verified by the
// start of the file or a visible gap longer than `gapMs`.
// `model` is the newest assistant message model that passes the allowlist (MODEL_PATTERN). `externals` are Bash/PowerShell
// launches of an office-agents.json CLI (`agents`): agent id and times only, never the command.
export function parseTranscriptTail(text, { fromStart = false, gapMs = DEFAULT_ACTIVE_MS, agents = [] } = {}) {
  const lines = String(text).split("\n");
  const delegations = new Map();
  const externals = new Map(); // tool_use id -> { agent, startedAt, endedAt, background }
  let model = null;
  let modelMs = -Infinity;
  let effort = null;
  let effortMs = -Infinity;
  const byTask = new Map(); // backgroundTaskId -> delegation, within this one parent transcript
  const notifications = [];
  let lastTimestamp = null;
  let lastTimestampMs = -Infinity;
  let lastTool = null;
  let runStartedAt = null;
  let firstTimestampMs = 0;
  let runPrevMs = 0;
  let turnOpen = null;
  let turnEvidenceMs = 0;
  let promptMs = 0;
  const shortRuns = [];
  const markTurn = (open, ms) => { turnOpen = open; turnEvidenceMs = Number.isFinite(ms) ? ms : 0; };

  for (let i = fromStart ? 0 : 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    let record;
    try { record = JSON.parse(line); } catch { continue; }
    if (!record || typeof record !== "object") continue;
    const type = record.type;
    const ms = parseIsoTimestamp(record.timestamp);
    const seenEffort = cleanEffort(record.effort);
    const effortAt = Number.isFinite(ms) ? ms : 0;
    if (seenEffort && effortAt >= effortMs) { effort = seenEffort; effortMs = effortAt; }
    if (type !== "assistant" && type !== "user") continue;

    const stamp = Number.isFinite(ms) ? new Date(ms).toISOString() : null;
    if (stamp !== null) {
      if (ms > lastTimestampMs) {
        lastTimestampMs = ms;
        lastTimestamp = stamp;
      }
      if (ms > 0) {
        if (!firstTimestampMs) firstTimestampMs = ms;
        if ((fromStart && !runPrevMs) || (runPrevMs && ms - runPrevMs > gapMs)) {
          runStartedAt = stamp;
          lastTool = null;
        }
        runPrevMs = Math.max(runPrevMs, ms);
      }
    }

    const parts = Array.isArray(record.message?.content) ? record.message.content : [];
    if (type === "assistant") {
      const seenModel = cleanModel(record.message?.model);
      if (seenModel && (Number.isFinite(ms) ? ms : 0) >= modelMs) { model = seenModel; modelMs = Number.isFinite(ms) ? ms : 0; }
      const stop = record.message?.stop_reason;
      if (stop === "end_turn") {
        markTurn(false, ms);
        if (!record.isSidechain && ms >= promptMs && promptMs > 0) {
          if (ms - promptMs < SHORT_RUN_MS) {
            shortRuns.push({ startedMs: promptMs, endedMs: ms, model, effort });
            if (shortRuns.length > MAX_SHORT_RUNS) shortRuns.shift();
          }
          promptMs = 0;
        }
      }
      else if (parts.some((part) => part?.type === "tool_use") || stop === "tool_use") markTurn(true, ms);
      for (const part of parts) {
        if (!part || part.type !== "tool_use") continue;
        if (typeof part.name === "string") lastTool = part.name;
        if (part.name !== "Bash" && part.name !== "PowerShell") continue;
        if (typeof part.input?.command !== "string") continue;
        const { target, external } = detectLaunches(part.input.command, agents);
        if (external && typeof part.id === "string") externals.set(part.id, { ...external, startedAt: stamp, endedAt: null, background: part.input.run_in_background === true });
        if (!target || typeof part.id !== "string") continue;
        const entry = {
          id: part.id,
          target,
          label: delegationLabel(part.input.command),
          state: "running",
          startedAt: stamp,
        };
        if (target === "sol" && (READ_ONLY.test(part.input.command) || AUDIT_TASK.test(entry.label))) entry.audit = true;
        if (part.input.run_in_background === true) { entry.background = true; entry.outcome = "pending"; entry.evidenceMs = timestampMs(entry.startedAt); }
        delegations.set(part.id, entry);
      }
    } else {
      const interrupted = Boolean(record.toolUseResult?.interrupted);
      const notice = taskNotification(record, stamp);
      const toolResult = parts.some((part) => part?.type === "tool_result");
      const prompt = !toolResult && !notice && !record.isMeta && !record.isSidechain && record.origin?.kind !== "task-notification" &&
        ((typeof record.message?.content === "string" && record.message.content.trim()) || parts.some((part) => part?.type === "text" || part?.type === "image"));
      if (prompt || toolResult) markTurn(true, ms);
      if (prompt && ms > 0) promptMs = ms;
      if (interrupted) promptMs = 0;
      if (notice) {
        notifications.push(notice);
        const launch = byTask.get(notice.taskId);
        if (launch) observe(launch, notice);
      }
      for (const part of parts) {
        if (!part || part.type !== "tool_result") continue;
        const external = externals.get(part.tool_use_id);
        if (external && !external.background && !external.endedAt) external.endedAt = stamp ?? external.startedAt;
        const running = delegations.get(part.tool_use_id);
        if (!running || running.state !== "running") continue;
        if (running.background) {
          const taskId = record.toolUseResult?.backgroundTaskId;
          if (!(part.is_error || interrupted) && typeof taskId === "string" && TASK_ID.test(taskId)) {
            // Launch acknowledged: the child may still be running. Completion stays unconfirmed until a notification.
            running.taskId = taskId;
            running.acknowledgedAt = stamp;
            running.evidenceMs = Math.max(running.evidenceMs ?? 0, timestampMs(stamp));
            byTask.set(taskId, running);
            continue;
          }
          running.state = "ended";
          running.acknowledgedAt = stamp;
          if (part.is_error || interrupted) { running.ok = false; running.outcome = "failed"; running.endedAt = stamp; }
          else running.outcome = "unknown"; // no task id: it can never be matched, so it is never live
          continue;
        }
        running.state = "ended";
        running.ok = !(part.is_error || interrupted);
        running.endedAt = stamp;
      }
    }
  }

  return {
    delegations: [...delegations.values()]
      .sort((a, b) => timestampMs(b.startedAt) - timestampMs(a.startedAt))
      .slice(0, MAX_DELEGATIONS),
    lastTimestamp,
    notifications,
    lastTool,
    runStartedAt,
    firstTimestampMs,
    model,
    ...(effort ? { effort } : {}),
    turnOpen,
    turnEvidenceMs,
    shortRuns,
    externals: [...externals.values()],
  };
}

/** A `<task-notification>` of any status (ids and status word only; the summary and output file are never read). */
function taskNotification(record, at) {
  if (record.origin?.kind !== "task-notification") return null;
  const content = record.message?.content;
  const text = typeof content === "string" ? content : Array.isArray(content) ? (content.find((part) => typeof part?.text === "string")?.text ?? "") : "";
  const parsed = parseNotification(text);
  if (!parsed || !parsed.taskId || !parsed.status) return null;
  return { taskId: parsed.taskId, toolUseId: parsed.toolUseId, status: parsed.status, at };
}

/**
 * A notice matched to a launch (same parent transcript, same task id, and the same tool call when it names one).
 * Any matched notice is evidence about that task and extends its live window; only the first terminal notice for a
 * still-pending launch settles it. Unrelated writes to the parent are not evidence and never reach this function.
 */
function observe(launch, notice) {
  if (notice.toolUseId !== null && notice.toolUseId !== launch.id) return false;
  launch.evidenceMs = Math.max(launch.evidenceMs ?? 0, timestampMs(notice.at));
  if (launch.outcome !== "pending" || !TERMINAL_STATUS.has(notice.status)) return false;
  launch.state = "ended";
  launch.outcome = notice.status;
  launch.ok = notice.status === "completed";
  launch.notifiedAt = notice.at; // when the parent was told, not when the child exited; report delivery is not implied
  return true;
}

/**
 * Bounded in-memory memory of background launches, so a launch seen on an earlier poll can still be matched after it
 * leaves the transcript tail or the parent goes quiet. Nothing is persisted: a restarted watcher starts empty and can
 * only correlate what is still inside the tail. Entries are dropped by count and by age.
 */
export function createDelegationLedger({ max = LEDGER_MAX, ttlMs = LEDGER_TTL_MS } = {}) {
  const entries = new Map();
  const latestByProject = new Map();
  const keyOf = (project, file, taskId) => `${project}\0${pathIdentity(file)}\0${taskId}`;
  const prune = (now) => {
    for (const [key, entry] of entries) if (now - entry.firstSeenMs > ttlMs) entries.delete(key);
    while (entries.size > max) {
      let oldest = null;
      for (const [key, entry] of entries) if (!oldest || entry.startedMs < oldest.entry.startedMs) oldest = { key, entry };
      entries.delete(oldest.key);
    }
  };
  return {
    get size() { return entries.size; },
    /** Takes one session's parsed tail; returns its delegations plus background launches that have left the tail. */
    reconcile(project, file, parsed, now) {
      const inTail = new Set();
      const ascending = [...parsed.delegations].sort((a, b) => timestampMs(a.startedAt) - timestampMs(b.startedAt));
      for (const delegation of ascending) {
        inTail.add(delegation.id);
        if (!delegation.background || !delegation.taskId) continue;
        const key = keyOf(project, file, delegation.taskId);
        const known = entries.get(key);
        if (known && known.outcome !== "pending" && delegation.outcome === "pending") {
          Object.assign(delegation, { state: "ended", outcome: known.outcome, ok: known.ok, notifiedAt: known.notifiedAt });
        }
        entries.set(key, { project, file, id: delegation.id, target: delegation.target, label: delegation.label, startedAt: delegation.startedAt,
          acknowledgedAt: delegation.acknowledgedAt ?? null, taskId: delegation.taskId, outcome: delegation.outcome, ok: delegation.ok,
          notifiedAt: delegation.notifiedAt ?? null, startedMs: timestampMs(delegation.startedAt), firstSeenMs: known?.firstSeenMs ?? now,
          evidenceMs: Math.max(known?.evidenceMs ?? 0, delegation.evidenceMs ?? 0),
          ...(delegation.audit ? { audit: true } : {}) });
      }
      for (const notice of parsed.notifications ?? []) {
        const entry = entries.get(keyOf(project, file, notice.taskId));
        if (entry) observe(entry, notice); // entries carry the same fields observe() reads and writes
      }
      const withNotification = (delegation) => {
        const entry = delegation.taskId ? entries.get(keyOf(project, file, delegation.taskId)) : null;
        if (delegation.outcome === "pending" && entry && entry.outcome !== "pending") {
          return { ...delegation, state: "ended", outcome: entry.outcome, ok: entry.ok, notifiedAt: entry.notifiedAt };
        }
        return delegation;
      };
      const extra = [];
      for (const entry of entries.values()) {
        if (entry.project !== project || pathIdentity(entry.file) !== pathIdentity(file) || inTail.has(entry.id)) continue;
        extra.push({ id: entry.id, target: entry.target, label: entry.label, state: entry.outcome === "pending" ? "running" : "ended", startedAt: entry.startedAt,
          background: true, outcome: entry.outcome, acknowledgedAt: entry.acknowledgedAt, evidenceMs: entry.evidenceMs,
          ...(entry.audit ? { audit: true } : {}),
          ...(entry.outcome === "pending" ? {} : { ok: entry.ok, notifiedAt: entry.notifiedAt }) });
      }
      prune(now);
      return { ...parsed, delegations: [...parsed.delegations, ...extra].map(withNotification) };
    },
    /**
     * The newest observed delegation of a project, foreground included, kept in RAM so the summary survives its parent
     * leaving the newest MAX_SESSIONS or its launch leaving the readable tail. One snapshot per project, held for at most
     * ttlMs after its launch, and lost on restart. A launch without a valid timestamp (missing or malformed) is never a candidate: its age cannot be known, so it cannot form the summary (it still appears in project.delegations). `observed` is this
     * poll's {file, delegation, ...} list; a later launch replaces the snapshot, an older one never does, and the snapshot's
     * own entry (same file and tool call) refreshes it, so a matched terminal notice can still update its outcome.
     */
    latest(project, observed, now, activeMs) {
      let current = latestByProject.get(project);
      if (current && now - current.anchorMs > ttlMs) { latestByProject.delete(project); current = undefined; }
      const identity = (file, delegation) => `${pathIdentity(file)}\0${delegation.id}`;
      const snapshot = (item) => {
        const startedMs = timestampMs(item.delegation.startedAt);
        return { key: identity(item.file, item.delegation), delegation: item.delegation, startedMs, anchorMs: startedMs, seenMs: now };
      };
      // The same cutoff applies to what is observed: a launch without a valid timestamp, or older than ttlMs, is never (re)inserted, even while its transcript stays in view.
      const candidates = observed.filter((item) => { const started = timestampMs(item.delegation.startedAt); return started > 0 && now - started <= ttlMs; });
      if (current) {
        const same = candidates.find((item) => identity(item.file, item.delegation) === current.key);
        if (same) current = { ...current, delegation: same.delegation, seenMs: now };
      }
      let newest = null;
      for (const item of candidates) if (!newest || timestampMs(item.delegation.startedAt) > timestampMs(newest.delegation.startedAt)) newest = item;
      if (newest && (!current || timestampMs(newest.delegation.startedAt) > current.startedMs)) current = snapshot(newest);
      if (!current) return null;
      latestByProject.set(project, current);
      while (latestByProject.size > max) latestByProject.delete(latestByProject.keys().next().value);
      // Out of view, a snapshot is judged only by what it last proved: a background task by its own evidence, a foreground call by when its parent was last seen active.
      return settleLiveness(current.delegation, now, activeMs, now - current.seenMs <= activeMs);
    },
  };
}

/**
 * Liveness of one delegation at `now`. A foreground call is running while its parent session is active. A background
 * task is running only while evidence belonging to it (its launch, its acknowledgement, a matched notice) is inside the
 * window: unrelated parent writes neither extend it nor revive a task that has become unknown.
 */
function settleLiveness(delegation, now, activeMs, sessionActive) {
  if (delegation.state !== "running") return delegation;
  const fresh = delegation.background ? now - (delegation.evidenceMs ?? 0) <= activeMs : sessionActive;
  if (fresh) return delegation;
  const ended = { ...delegation, state: "ended" };
  delete ended.ok;
  if (ended.background) ended.outcome = "unknown"; // launched, outcome unknown; a later matched terminal notice can still settle it
  return ended;
}

function processEvidence(snapshot, id, registry, canConfirm) {
  if (!snapshot?.available || snapshot.stale) return null;
  const live = snapshot.byProject.get(id) ?? {};
  const exits = snapshot.seenExit?.get(id) ?? {};
  const extras = new Set(["gemini", ...registry.map((agent) => agent.id)]);
  const gone = (target, since, allowAbsence = true, activeThrough = 0) => {
    if (since <= 0 || typeof target !== "string") return false;
    const coreCodex = target === "codex" || target === "sol";
    const antigravityModel = target.startsWith("model-gemini-");
    const modelTarget = target.startsWith("model-") && !antigravityModel;
    const group = target === "claude" ? "claude" : coreCodex || modelTarget ? "codex" : "extras";
    if (group === "extras" && !extras.has(target) && !antigravityModel) return false;
    const matches = (item) => {
      if (item.startedAtMs && item.startedAtMs < since - CLI_SPAWN_GRACE_MS) return false;
      if (group !== "codex") return item.target === target;
      return coreCodex ? isCoreCodexModel(item.model) : modelLane(item.model, item.effort)?.id === target;
    };
    if (live[group]?.some(matches)) return false;
    return exits[group]?.some((item) => item.exitedAtMs >= since && item.exitedAtMs > activeThrough && matches(item)) ||
      (allowAbsence && canConfirm(group) && snapshot.checkedAt - since >= DISPATCH_GRACE_MS);
  };
  return { live, exits, gone, canConfirm, checkedAt: snapshot.checkedAt };
}

function settleProcessDelegation(delegation, processes) {
  if (delegation.state !== "running" || !processes?.gone(delegation.target, timestampMs(delegation.startedAt))) return delegation;
  return { ...delegation, state: "ended", outcome: "unknown" };
}

// An observation and a process can describe the same run. Claim closest pairs once per source.
function matchProcesses(sessions, procs, distanceOf) {
  const candidates = [];
  for (const proc of procs) {
    if (!proc.startedAtMs) continue;
    for (const session of sessions) {
      const distance = distanceOf(session, proc);
      if (Number.isFinite(distance)) candidates.push({ proc, session, distance });
    }
  }
  // Prefer the closest pair across both live processes and exits. A rollout and a process can each be claimed once.
  candidates.sort((a, b) => a.distance - b.distance);
  const matched = new Map();
  const claimed = new Set();
  for (const { proc, session } of candidates) {
    if (matched.has(session) || claimed.has(proc)) continue;
    matched.set(session, proc);
    claimed.add(proc);
  }
  return { matched, claimed };
}

function codexWithProcesses(sessions, processes) {
  if (!processes) return sessions;
  const live = processes.live.codex ?? [];
  const exits = processes.exits.codex ?? [];
  const activityStart = (session) => Math.max(session.createdMs || 0, session.turnMs || session.startedMs || 0) || session.lastMs;
  const { matched, claimed } = matchProcesses(sessions, [...live, ...exits], (session, proc) => {
    if (session.kind !== proc.mode || (session.model && proc.model && session.model.toLowerCase() !== proc.model.toLowerCase()) ||
        (proc.exitedAtMs && proc.exitedAtMs < activityStart(session))) return Infinity;
    const distance = Math.abs((session.createdMs || session.startedMs || session.turnMs || session.lastMs) - proc.startedAtMs);
    return distance <= CODEX_SPAWN_WINDOW_MS ? distance : Infinity;
  });
  const canConfirm = processes.canConfirm("codex");
  const reconciled = sessions.map((session) => {
    if (session.kind !== "exec" && session.kind !== "cli") return session;
    const proc = matched.get(session);
    if (proc && !proc.exitedAtMs) {
      const active = !session.hasEnd && (proc.mode === "exec" || session.running || session.turnMs > 0);
      const effort = session.effort ?? proc.effort;
      return { ...session, model: session.model ?? proc.model, ...(effort ? { effort } : {}), running: active,
        startedMs: active ? session.startedMs || session.turnMs || proc.startedAtMs : 0 };
    }
    if (!session.running || (!proc && (!canConfirm || processes.checkedAt - activityStart(session) < CLI_SPAWN_GRACE_MS))) return session;
    return { ...session, running: false, startedMs: 0 };
  });
  for (const proc of live) {
    if (claimed.has(proc)) continue;
    reconciled.push({ model: proc.model, effort: proc.effort, running: true, startedMs: proc.startedAtMs, lastMs: proc.startedAtMs, label: ACTIVITY_LABELS.other });
  }
  for (const proc of exits) {
    if (!claimed.has(proc)) reconciled.push({ model: proc.model, effort: proc.effort, running: false, lastMs: proc.exitedAtMs });
  }
  return reconciled;
}

const claudeFamily = (model) => /^(?:claude-)?(sonnet|opus|haiku)(?:-|$)/i.exec(cleanModel(model) ?? "")?.[1].toLowerCase();

export function claudeModelLane(value, effort = null) {
  const model = cleanModel(value);
  const family = claudeFamily(model);
  const tier = cleanEffort(effort);
  if (!family && !tier) return null;
  const id = family ?? "sonnet";
  const short = id[0].toUpperCase() + id.slice(1);
  return { ...PROVIDER_ADAPTERS.claude.model, id: `model-claude-${id}${tier ? `-${tier}` : ""}`,
    name: `Claude · ${short}${tier ? ` (${effortName(tier)})` : ""}`, short,
    ...(model ? { model } : {}), ...(tier ? { effort: tier } : {}) };
}

function claudeVariants(sessions, live, matched, claimed, { now, useSensor, processes, claudeExit }) {
  const variants = new Map();
  const add = (model, effort, running, start, last, tool, sessionStart) => {
    if (!running && (!last || now - last > SESSION_RECENT_MS)) return;
    const identity = claudeModelLane(model, effort);
    const key = identity?.id ?? "claude";
    const variant = variants.get(key) ?? { identity, workers: 0, startedMs: 0, oldest: Infinity, lastMs: 0 };
    if (running) {
      variant.workers++;
      if (start > 0) variant.startedMs = Math.min(variant.startedMs || start, start);
      if (sessionStart > 0) variant.oldest = Math.min(variant.oldest, sessionStart);
      if (!variant.running || last >= variant.activityMs) {
        variant.activityMs = last;
        variant.tool = tool;
        variant.label = claudeActivity(tool);
      }
      variant.running = true;
    }
    variant.lastMs = Math.max(variant.lastMs, last);
    variants.set(key, variant);
  };
  for (const session of sessions) {
    const proc = matched.get(session);
    const running = live.includes(proc) || (session.sessionFresh && !session.sessionExited &&
      (session.turnOpen === true || (session.turnOpen !== false && (!useSensor ||
        (processes && !claudeExit && !processes.canConfirm("claude"))) && (session.last > 0 || !session.fromStart))));
    add(session.model ?? proc?.model, session.effort ?? proc?.effort, running,
      timestampMs(session.startedAt) || proc?.startedAtMs || 0, Math.max(session.last || session.mtime, proc?.startedAtMs ?? 0),
      session.lastTool, proc?.startedAtMs || session.sessionStartedMs);
  }
  for (const proc of live) {
    if (!claimed.has(proc)) add(proc.model, proc.effort, true, proc.startedAtMs, proc.startedAtMs, undefined, proc.startedAtMs);
  }
  const ordered = [...variants.values()].sort((a, b) => Number(Boolean(b.running)) - Number(Boolean(a.running)) || b.lastMs - a.lastMs);
  // Anchor the core identity to the oldest running session, even when a different variant writes next.
  const selected = ordered.reduce((core, variant) => variant.running && variant.oldest < core.oldest ? variant : core, ordered[0]);
  return { primary: selected, extras: ordered.filter((variant) => variant !== selected && variant.identity) };
}

/** One optional, privacy-minimal summary of a project's newest delegation: no command, prompt, output, path, id or model. */
function summarize(delegation) {
  const background = delegation.background === true;
  const outcome = background ? delegation.outcome
    : delegation.state === "running" ? "pending" : delegation.ok === true ? "completed" : delegation.ok === false ? "failed" : "unknown";
  return {
    caller: "claude",
    cli: CLI_LABELS[delegation.target],
    mode: background ? "background" : "foreground",
    launchedAt: delegation.startedAt ?? null,
    returnedAt: (background ? delegation.acknowledgedAt : delegation.endedAt) ?? null,
    notifiedAt: delegation.notifiedAt ?? null,
    live: delegation.state === "running",
    outcome,
    reportDelivery: "unverified",
  };
}

function transcriptDirectory(claudeHome, root) {
  return join(claudeHome, "projects", String(root).normalize("NFC").replace(/[^a-z0-9_-]/gi, "-"));
}

// Identity of a path for deduplication: lower-cased on Windows (case-insensitive file
// system), exact elsewhere. `caseInsensitive` is injectable so tests cover both modes.
export const CASE_INSENSITIVE_FS = process.platform === "win32";
export const pathIdentity = (path, caseInsensitive = CASE_INSENSITIVE_FS) => {
  const nfc = String(path).normalize("NFC");
  return caseInsensitive ? nfc.toLowerCase() : nfc;
};

// Registered worktrees of a watched root, from read-only `git worktree list --porcelain -z`
// (NUL-delimited, never C-quoted, so non-ASCII paths are exact; needs git 2.36+).
// Membership is Git registration only, never a transcript-folder name prefix. Prunable
// (stale) entries are skipped. Any failure returns [] so root detection is unaffected.
export function parseWorktreeList(output) {
  const paths = [];
  let current = null;
  const flush = () => { if (current && !current.prunable) paths.push(current.path); current = null; };
  for (const field of String(output).split("\0")) {
    if (field.startsWith("worktree ")) { flush(); current = { path: field.slice(9), prunable: false }; }
    else if (current && /^prunable(\s|$)/.test(field)) current.prunable = true;
  }
  flush();
  return paths;
}

function gitWorktrees(root) {
  if (!localWorkspace(root) || windowsWorkspace(root) !== (process.platform === "win32")) return [];
  try {
    const out = execFileSync("git", [...readOnlyGitArgs, "-C", String(root), "worktree", "list", "--porcelain", "-z"], {
      ...readOnlyGitOptions(), stdio: ["ignore", "pipe", "ignore"],
    });
    return parseWorktreeList(out);
  } catch {
    return [];
  }
}

// Git discovery is cached per root so the 3-second poll does not spawn git each time;
// the worktree set is refreshed at most every WORKTREE_CACHE_MS (failures are cached too).
const worktreeCache = new Map();
function cachedWorktrees(root, now) {
  const hit = worktreeCache.get(root);
  if (hit && now - hit.at >= 0 && now - hit.at < WORKTREE_CACHE_MS) return hit.paths;
  const paths = gitWorktrees(root);
  worktreeCache.set(root, { at: now, paths });
  return paths;
}

const readWorktrees = (file, args, options, finish) =>
  execFile(file, [...readOnlyGitArgs, ...args], { ...options, ...readOnlyGitOptions() }, finish);

export function createWorktreeCache({ ttlMs = WORKTREE_CACHE_MS, timeoutMs = GIT_TIMEOUT_MS, execGit = readWorktrees, onChange, signal } = {}) {
  const entries = new Map();
  return (root, now = Date.now()) => {
    if (signal?.aborted) return [];
    const hit = entries.get(root);
    if (hit && (hit.pending || (now >= hit.at && now - hit.at < ttlMs))) return hit.paths;
    const entry = { at: now, paths: hit?.paths ?? [], lastOkAt: hit?.lastOkAt ?? now, pending: true };
    entries.set(root, entry);
    const finish = (error, stdout) => {
      entry.pending = false;
      if (signal?.aborted) return;
      if (error && now - entry.lastOkAt < 3 * ttlMs) return;
      if (!error) entry.lastOkAt = now;
      const paths = error ? [] : parseWorktreeList(stdout);
      const changed = paths.length !== entry.paths.length || paths.some((path, i) => path !== entry.paths[i]);
      entry.paths = paths;
      if (changed) onChange?.(root);
    };
    try {
      execGit("git", ["-C", String(root), "worktree", "list", "--porcelain", "-z"], {
        timeout: timeoutMs, windowsHide: true, encoding: "utf8", maxBuffer: 1024 * 1024,
        ...(signal ? { signal } : {}),
      }, finish);
    } catch (error) { finish(error); }
    return hit?.paths ?? [];
  };
}

// Read only the first valid assistant/user timestamp within `HEAD_READ_BYTES` of offset 0.
function readHeadStartMs(fd, size) {
  try {
    const length = Math.min(size, HEAD_READ_BYTES);
    if (length <= 0) return 0;
    const buffer = Buffer.alloc(length);
    const count = readSync(fd, buffer, 0, length, 0);
    if (count <= 0) return 0;
    const text = buffer.toString("utf8", 0, count);
    const lines = text.split("\n");
    const limit = count < size && !text.endsWith("\n") ? lines.length - 1 : lines.length;
    for (let i = 0; i < limit; i++) {
      const line = lines[i];
      if (!line || !line.trim()) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      if (!record || typeof record !== "object") continue;
      if (record.type !== "assistant" && record.type !== "user") continue;
      const ms = parseIsoTimestamp(record.timestamp);
      if (Number.isFinite(ms) && ms > 0) return ms;
    }
  } catch { /* fall back cleanly */ }
  return 0;
}

// Read only the last `readBytes` of a file via the low-level fs API; never the whole file.
function readTail(file, readBytes) {
  const fd = openSync(file, "r");
  try {
    const { size, ino, birthtimeMs, mtimeMs, ctimeMs } = fstatSync(fd);
    const fromStart = size <= readBytes;
    const offset = fromStart ? 0 : size - readBytes;
    const length = fromStart ? size : readBytes;
    const buffer = Buffer.alloc(length);
    const count = readSync(fd, buffer, 0, length, offset);
    const headStartMs = !fromStart ? readHeadStartMs(fd, size) : 0;
    return { text: buffer.toString("utf8", 0, count), fromStart, headStartMs, size, mtimeMs, ctimeMs, ino,
      identity: `${ino}:${birthtimeMs}`, complete: count === length };
  } finally {
    closeSync(fd);
  }
}

const watchState = new WeakMap(); // parse and poll history belong to the activity epoch
const tailStamp = ({ size, mtimeMs, ctimeMs, ino }, readBytes) => `${size}:${mtimeMs}:${ino}:${readBytes}:${ctimeMs}`;

function parsedTail(entry, { tails, readBytes, activeMs, agents, parseKey }) {
  const stamp = tailStamp(entry, readBytes);
  const hit = tails.get(entry.key);
  tails.delete(entry.key);
  if (hit?.stamp === stamp && hit.parseKey === parseKey) {
    tails.set(entry.key, hit);
    return hit;
  }
  const { text, fromStart, headStartMs, size, identity, complete, ...stat } = readTail(entry.file, readBytes);
  const parsed = { tail: parseTranscriptTail(text, { fromStart, gapMs: activeMs, agents }), fromStart, headStartMs, size, identity, stamp, parseKey };
  // A writer can append or replace a file between stat and open. Cache only the matching complete read.
  if (complete && tailStamp({ size, ...stat }, readBytes) === stamp) {
    tails.set(entry.key, parsed);
    if (tails.size > MAX_PARSED_TAILS) tails.delete(tails.keys().next().value);
  }
  return parsed;
}

function watchProject(id, paths, claudeHome, { now, activeMs, readBytes, caseInsensitive, activity, codex, ledger, runStarts, activeStarts,
  agents, processes, useSensor, tails, parseKey, seenShortRuns, baselineShortRuns, shortRuns, limitActivityPaths, claudeCwds }) {
  const directories = [];
  const seenDirectories = new Set();
  for (const p of claudeHome ? paths : []) {
    const directory = transcriptDirectory(claudeHome, p);
    const key = pathIdentity(directory, caseInsensitive);
    if (seenDirectories.has(key)) continue;
    seenDirectories.add(key);
    directories.push(directory);
  }
  const project = { claude: { active: false, lastActivity: null, sessions: 0 }, delegations: [], agents: [], lastPrompt: null };
  // Internal only (never sent as is): what projectRoles turns into fixed activity labels and run start times.
  // `sessions`: Codex parent/exec sessions; `claudeModel`: newest transcript's model; `externals`: registry CLI launches.
  const run = { claude: null, codex: null, sol: null, sessions: [], claudeModel: null, claudeEffort: null, externals: [] };
  // Sources that could not be read. A missing transcript directory is a genuinely empty project, not a failure.
  const failed = new Set();

  // A completion is new when its transcript evidence first appears, even if the log was flushed late.
  const shortRunsAfterMs = now - SESSION_RECENT_MS;
  const noteShortRun = (provider, session, lane, { startedMs, endedMs }) => {
    if (endedMs <= shortRunsAfterMs || endedMs > now) return;
    const sessionKey = `${provider}\0${session}`;
    const runKey = `${startedMs}:${endedMs}`;
    let keys = seenShortRuns.get(sessionKey);
    if (keys?.has(runKey)) return;
    if (!keys) keys = new Set();
    keys.add(runKey);
    if (keys.size > MAX_SHORT_RUNS) keys.delete(keys.values().next().value);
    seenShortRuns.delete(sessionKey);
    seenShortRuns.set(sessionKey, keys);
    if (seenShortRuns.size > MAX_SHORT_RUN_SESSIONS) seenShortRuns.delete(seenShortRuns.keys().next().value);
    if (!baselineShortRuns) shortRuns.push({ project: id, lane, session, startedMs, endedMs });
  };

  const seen = new Set();
  let files = [];
  for (const directory of directories) {
    try {
      files.push(...readdirSync(directory, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
        .flatMap((entry) => {
          const file = join(directory, entry.name);
          const key = pathIdentity(file, caseInsensitive);
          if (seen.has(key)) return [];
          seen.add(key);
          try {
            const { size, mtimeMs, ctimeMs, dev, ino } = statSync(file);
            return [{ file, key, size, mtimeMs, ctimeMs, dev, ino }];
          } catch { failed.add("transcripts"); failed.add("agents"); return []; }
        }));
    } catch (error) {
      // A missing directory means no sessions yet; any other error means we could not look.
      // Undiscovered transcripts also hide their subagents, which are read from those parents.
      if (error?.code !== "ENOENT") { failed.add("transcripts"); failed.add("agents"); }
    }
  }
  // Newest MAX_SESSIONS transcripts across the root and its registered worktrees.
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const rejected = new Set();
  if (claudeCwds) {
    // Claude's folder slug collapses spaces and punctuation. A transcript head disambiguates its workspace.
    const identities = new Set(paths.map(localWorkspace).filter(Boolean).map(workspaceKey));
    files = files.slice(0, MAX_CLAUDE_CWD_CHECKS).filter((entry) => {
      const stamp = `${entry.dev}:${entry.ino}:${entry.ctimeMs}:${entry.mtimeMs}:${entry.size}`;
      let cached = claudeCwds.get(entry.key);
      if (cached?.stamp !== stamp) {
        const cwd = localWorkspace(readClaudeSessionCwd(entry.file, entry));
        cached = { stamp, cwd };
        claudeCwds.set(entry.key, cached);
        if (claudeCwds.size > MAX_PARSED_TAILS * 4) claudeCwds.delete(claudeCwds.keys().next().value);
      }
      if (cached.cwd && identities.has(workspaceKey(cached.cwd))) return true;
      rejected.add(entry.key);
      return false;
    });
  }
  files = files.slice(0, MAX_SESSIONS);

  try {
    // Subagents and prompts (spec 006a): additive fields, a failure leaves the rest intact.
    if (limitActivityPaths && activity.files instanceof Map) {
      // The activity cache can follow a parent with open children even after it leaves the recent list.
      for (const [file, state] of activity.files) {
        if (state.project === id && (rejected.has(pathIdentity(file, caseInsensitive)) ||
          !seenDirectories.has(pathIdentity(dirname(file), caseInsensitive)))) activity.files.delete(file);
      }
    }
    const observed = activity.observe(id, files.map((entry) => entry.file), now);
    project.agents = observed.agents;
    project.lastPrompt = observed.lastPrompt;
    if (observed.partial) failed.add("agents"); // a read error swallowed inside the adapter
  } catch {
    // Unreadable activity state never breaks the watch payload, but its zero is no longer verified.
    failed.add("agents");
  }
  try {
    // Codex Desktop threads (read-only, distinct "codex-" ids): merged into the same additive fields.
    const seen = codex?.observe(id, paths, now, activeMs, processes?.live.codex, shortRunsAfterMs, { exactRoots: Boolean(claudeCwds) });
    if (seen) {
      project.agents = [...project.agents, ...seen.agents].sort((a, b) => timestampMs(b.startedAt) - timestampMs(a.startedAt)).slice(0, 20);
      const later = (value) => timestampMs(value?.at);
      if (later(seen.lastPrompt) > later(project.lastPrompt)) project.lastPrompt = seen.lastPrompt;
      if (seen.activity) run.codex = seen.activity;
      if (Array.isArray(seen.sessions)) run.sessions = seen.sessions;
      for (const item of seen.shortRuns ?? []) {
        const lane = isCoreCodexModel(item.model) ? "codex" : modelLane(item.model, item.effort)?.id;
        if (lane) noteShortRun("codex", item.session, lane, item);
      }
      if (seen.partial) failed.add("agents");
    }
  } catch {
    // An unreadable Codex home never breaks the watch payload, but the worker count is partial.
    failed.add("agents");
  }
  run.sessions = codexWithProcesses(run.sessions, processes);
  const liveClaude = processes?.live.claude ?? [];
  const claudeCli = liveClaude.reduce((best, proc) => !best || proc.startedAtMs > best.startedAtMs ? proc : best, null);
  const claudeExits = processes?.exits.claude ?? [];
  const claudeExit = claudeExits.reduce((last, proc) => Math.max(last, proc.exitedAtMs), 0);
  const sessionStates = [];

  project.claude.sessions = files.length;
  if (files.length) {
    const newest = files[0].mtimeMs;
    project.claude.lastActivity = new Date(newest).toISOString();
    project.claude.active = now - newest <= activeMs;
  }

  const collected = [];
  const everySeen = []; // every delegation read this poll, for the newest-delegation summary (no extra reads)
  for (const entry of files) {
    const { file, key: fileKey, mtimeMs: mtime } = entry;
    const sessionActive = now - mtime <= activeMs;
    let parsed;
    let sessionFresh = false;
    try {
      const { tail, fromStart, headStartMs, size, identity } = parsedTail(entry, { tails, readBytes, activeMs, agents, parseKey });
      const last = timestampMs(tail.lastTimestamp);
      sessionFresh = sessionActive && (last > 0 ? now - last <= activeMs : true);
      const turnOpen = tail.turnOpen;
      const turnMs = tail.turnEvidenceMs;
      const sessionStartedMs = (fromStart ? tail.firstTimestampMs : headStartMs) || tail.firstTimestampMs || 0;
      for (const launch of tail.externals) {
        const startedMs = timestampMs(launch.startedAt);
        const endedMs = timestampMs(launch.endedAt);
        // A launch without an end runs while its session writes; a background launch is never more than "recent" after that.
        if (startedMs > 0) run.externals.push({ agent: launch.agent, model: launch.model, provider: launch.provider, effort: launch.effort,
          running: sessionFresh && !endedMs,
          startedMs, endedMs, lastMs: Math.max(startedMs, endedMs, !endedMs && sessionFresh ? mtime : 0) });
      }
      let startedAt = null;
      if (sessionFresh) {
        const key = `${id}\0${fileKey}`;
        const previous = runStarts.get(key);
        startedAt = tail.runStartedAt;
        // Join a truncated tail to previously verified evidence only when it still overlaps or follows within the run gap.
        if (!startedAt && !fromStart && previous?.identity === identity && size >= previous.size &&
            tail.firstTimestampMs > 0 && tail.firstTimestampMs - previous.last <= activeMs && last >= previous.last && now - last <= activeMs) {
          startedAt = previous.startedAt;
        }
        if (startedAt) activeStarts.set(key, { startedAt, last, size, identity });
      }
      sessionStates.push({
        file, fileKey, mtime, sessionActive, sessionFresh, last, fromStart, sessionStartedMs, turnOpen, turnMs, shortRuns: tail.shortRuns,
        model: tail.model, effort: tail.effort, lastTool: tail.lastTool, startedAt,
        shortEnd: turnOpen === false && tail.shortRuns.at(-1)?.endedMs === turnMs ? turnMs : 0,
      });
      // The ledger can settle a launch using observations outside the cached tail.
      parsed = ledger.reconcile(id, file, { ...tail, delegations: tail.delegations.map((item) => ({ ...item })) }, now).delegations;
    } catch {
      failed.add("transcripts"); // Unreadable file never throws, but its delegations were not seen.
      continue;
    }
    for (const delegation of parsed) {
      // A dangling foreground tool_use whose session stopped updating is not "running" anymore; a background launch
      // is judged by its own evidence and kept as "launched, outcome unknown" (see settleLiveness).
      const liveness = settleLiveness(delegation, now, activeMs, sessionFresh);
      const effective = settleProcessDelegation(liveness, processes);
      const { taskId: _taskId, evidenceMs: _evidenceMs, audit: _audit, ...visible } = effective;
      if (effective.target === "sol" && effective.state === "running" && timestampMs(effective.startedAt) >= timestampMs(run.sol?.startedAt)) {
        run.sol = { startedAt: effective.startedAt, audit: effective.audit === true };
      }
      if (sessionActive || liveness !== delegation) collected.push(visible);
      everySeen.push({ file, delegation: liveness });
    }
  }
  const { matched, claimed } = matchProcesses(sessionStates, [...liveClaude, ...claudeExits], (session, proc) => {
    const delay = session.sessionStartedMs - proc.startedAtMs;
    const family = claudeFamily(session.model), processFamily = claudeFamily(proc.model);
    if ((family && processFamily && family !== processFamily) || (session.effort && proc.effort && session.effort !== proc.effort)) return Infinity;
    return delay >= 0 && delay <= CLI_SPAWN_GRACE_MS ? delay : Infinity;
  });
  const stopped = new Set();
  for (const [session, proc] of matched) {
    session.sessionExited = proc.exitedAtMs > 0 && session.turnMs <= proc.exitedAtMs;
    if (session.turnOpen === false && session.turnMs > 0 && processes.checkedAt <= session.turnMs) stopped.add(proc);
  }
  const activeProcs = liveClaude.filter((proc) => !stopped.has(proc));
  const activeCli = activeProcs.reduce((best, proc) => !best || proc.startedAtMs > best.startedAtMs ? proc : best, null);
  const claudeCliRunning = Boolean(activeCli);

  const openDesktopSessions = sessionStates.filter((s) => s.sessionFresh && s.turnOpen === true && !s.sessionExited);
  const anyOpenDesktopTurn = openDesktopSessions.length > 0;
  const anyActiveUnclosed = sessionStates.some((s) =>
    s.sessionFresh && !s.sessionExited && s.turnOpen !== false &&
    (s.turnOpen === true || s.last > 0 || !s.fromStart));

  const cliMatched = activeCli ? sessionStates.find((s) => matched.get(s) === activeCli && s.sessionActive) : null;
  const pickedRun =
    cliMatched ??
    (!activeCli ? openDesktopSessions[0] : null) ??
    (!useSensor ? sessionStates.find((s) => s.sessionFresh && !s.sessionExited) : null);

  if (pickedRun) {
    run.claude = { tool: pickedRun.lastTool, startedAt: pickedRun.startedAt, truncated: !pickedRun.fromStart };
  }
  const modelSource = pickedRun ?? (!activeCli ? sessionStates.find((s) => s.model || s.effort) : null);
  run.claudeModel = modelSource?.model ?? activeCli?.model ?? null;
  run.claudeEffort = modelSource?.effort ?? activeCli?.effort ?? null;
  run.claudeShortEnd = sessionStates.reduce((latest, s) => Math.max(latest, s.shortEnd), 0);

  // A project can contain both a Desktop transcript and an independent headless process.
  run.claudeDesktop = project.claude.active && anyOpenDesktopTurn;
  if (processes) {
    project.claude.active = Boolean(claudeCliRunning || run.claudeDesktop ||
      (!claudeExit && anyActiveUnclosed && !processes.canConfirm("claude") && project.claude.active));
    const activityMs = Math.max(timestampMs(project.claude.lastActivity), claudeCli?.startedAtMs ?? 0, claudeExit);
    if (activityMs > 0) project.claude.lastActivity = new Date(activityMs).toISOString();
    if (claudeCliRunning) {
      run.claude ??= {};
      run.claude.startedAt ??= activeCli.startedAtMs > 0 ? new Date(activeCli.startedAtMs).toISOString() : null;
    }
  } else if (!anyOpenDesktopTurn && sessionStates.some((s) => s.sessionActive) && !anyActiveUnclosed) {
    project.claude.active = false;
  }
  const preferred = claudeModelLane(run.claudeModel, run.claudeEffort);
  const variants = claudeVariants(sessionStates, activeProcs, matched, claimed, { now, useSensor, processes, claudeExit });
  run.claudeVariants = variants.extras;
  run.claudeParallel = variants.primary?.workers ?? 0;
  if (variants.primary) {
    const { identity, running, startedMs, tool } = variants.primary;
    if (running && identity?.id !== preferred?.id) run.claude = { tool, startedAt: iso(startedMs) };
    if (identity || preferred) {
      run.claudeModel = identity?.model ?? null;
      run.claudeEffort = identity?.effort ?? null;
    }
  }
  for (const session of sessionStates) {
    const proc = matched.get(session);
    for (const item of session.shortRuns) {
      const identity = claudeModelLane(item.model ?? proc?.model, item.effort ?? proc?.effort);
      noteShortRun("claude", session.fileKey, identity && identity.id !== variants.primary?.identity?.id && variants.primary?.running
        ? identity.id : "claude", item);
    }
  }
  run.claudeExitedAt = !project.claude.active ? claudeExit : 0;
  // Keyed by transcript home as well as project, so a different Claude home never inherits another home's summary.
  const latest = ledger.latest(`${pathIdentity(claudeHome, caseInsensitive)}\0${id}`, everySeen, now, activeMs);
  if (latest) project.lastDelegation = summarize(settleProcessDelegation(latest, processes));

  project.delegations = collected
    .sort((a, b) => timestampMs(b.startedAt) - timestampMs(a.startedAt))
    .slice(0, MAX_DELEGATIONS);
  // Additive and omitted when every source was read, so a healthy payload is unchanged.
  if (failed.size) project.partial = [...failed].sort();
  return { project, run };
}

// Watch-only roots: the six board projects, in room order. Kept apart from cli-bridge's projectRoots
// Watching a project never makes it a runner target. Plain folders still work when Git returns no worktrees.
const defaultCodex = new CodexActivity(defaultActivity);
const defaultLedger = createDelegationLedger();
const defaultRunStarts = new Map();
const defaultAntigravity = createAntigravityActivity();
const defaultCursor = createCursorActivity();
const defaultAgents = createOfficeAgents();
const defaultProjects = createOfficeProjects();

/**
 * Additive per-project role summary for the flow map: Neon (Antigravity) from its own read-only source, Claude and Codex
 * from fields this watcher already computed. Claude workers are running non-"codex-" agents, Codex workers the "codex-" ones.
 * A running Claude or Codex role also carries `activity` (one of ACTIVITY_LABELS, never free text) and, when known,
 * `startedAt` (ISO) for the flow map's elapsed timer.
 */
function projectRoles(project, neon, neonPartial, run, { now, activeMs, agents, processes, cursorRole, antigravityModels }) {
  const isCodex = (agent) => typeof agent?.agentId === "string" && agent.agentId.startsWith("codex-");
  const running = project.agents.filter((agent) => agent?.state === "running" &&
    (isCodex(agent) || !run.claudeExitedAt || timestampMs(agent.startedAt) > run.claudeExitedAt));
  const codexAgents = project.agents.filter(isCodex);
  const codexWorkers = running.filter(isCodex).length;
  const solLive = project.delegations.some((d) => d.target === "sol" && d.state === "running") ||
    (project.lastDelegation?.cli === CLI_LABELS.sol && project.lastDelegation.live === true);
  // Sessions without model metadata share the core lane. Anchor the core card on the oldest run.
  const sessions = Array.isArray(run.sessions) ? run.sessions : [];
  const coreSessions = sessions.filter((session) => isCoreCodexModel(session.model));
  const coreRunning = coreSessions.filter((session) => session.running).sort((a, b) =>
    (a.startedMs || a.lastMs) - (b.startedMs || b.lastMs) || (a.createdMs || 0) - (b.createdMs || 0) || a.lastMs - b.lastMs);
  const parallel = coreRunning.length > 1;
  let codexLast = 0;
  for (const agent of codexAgents) codexLast = Math.max(codexLast, timestampMs(agent.lastActivityAt ?? agent.startedAt));
  for (const session of coreSessions) codexLast = Math.max(codexLast, session.lastMs);
  const claudeLast = isoOrNull(project.claude.lastActivity);
  const claudeWorkers = running.length - codexWorkers;
  const claudeParallel = run.claudeParallel > 1 ? run.claudeParallel : 0;
  const claudeActive = project.claude.active === true;
  const codexActive = codexWorkers > 0 || solLive || coreRunning.length > 0;
  // A running subagent can supply a fallback when there is no truncated parent run with an unknown start.
  const firstWorker = running.filter((agent) => !isCodex(agent)).map((agent) => isoOrNull(agent.startedAt)).filter(Boolean).sort()[0] ?? null;
  const claudeRun = claudeActive || claudeWorkers > 0
    ? timing(claudeActivity(run.claude?.tool), run.claude?.startedAt ?? (run.claude?.truncated ? null : firstWorker)) : {};
  // For concurrent sessions, each card takes its own session timing. With a single lane, retain Desktop child and
  // Claude dispatch precedence, including the audit label for a read-only `codex exec`.
  const desktop = codexWorkers > 0 && run.codex ? run.codex : null;
  const session = coreRunning[0];
  const sessionRun = session ? timing(fixedActivity(session.label), iso(session.startedMs)) : {};
  const codexRun = !codexActive ? {}
    : parallel ? sessionRun
    : desktop ? timing(fixedActivity(desktop.label), isoOrNull(desktop.startedAt))
    : solLive || !session ? timing(run.sol?.audit ? ACTIVITY_LABELS.audit : ACTIVITY_LABELS.other, isoOrNull(run.sol?.startedAt) ?? (solLive ? isoOrNull(project.lastDelegation?.launchedAt) : null))
    : sessionRun;
  const codexLastActivity = iso(parallel ? session.lastMs : codexLast);
  const claudeModel = cleanModel(run.claudeModel);
  // The dispatch's lane identity is internal: only its fixed target and label stay on roles.neon.
  const neonRole = neon && typeof neon === "object" ? neon : { active: false };
  let { agent: dispatchAgent, done: dispatchDone, ...dispatch } = neonRole.dispatch ?? {};
  const launchMs = timestampMs(dispatch.launchedAt);
  if (dispatchAgent?.model && !dispatchAgent.provider && !dispatchAgent.effort) {
    const inferred = codexLaunchLane(dispatchAgent.model, launchMs, sessions);
    if (inferred?.effort) {
      dispatchAgent = inferred;
      dispatch.target = inferred.id;
      dispatch.label = inferred.label;
    }
  }
  if (dispatch.live && launchMs > 0 && (dispatch.target === "codex" || dispatchAgent?.model)) {
    const matches = dispatch.target === "codex" ? coreSessions : sessions.filter((session) => modelLane(session.model, session.effort)?.id === dispatch.target);
    const completed = matches.reduce((last, session) => Math.max(last, completionMs(session)), 0);
    if (completed >= launchMs && !matches.some((session) => session.running && (session.startedMs || session.lastMs) > completed)) dispatch.live = false;
  }
  const desktopActive = dispatch.target === "claude" ? run.claudeDesktop :
    sessions.some((item) => item.kind === "parent" && item.running &&
      (dispatch.target === "codex" ? isCoreCodexModel(item.model) : dispatch.target === modelLane(item.model, item.effort)?.id)) ||
      (dispatch.target === "codex" && codexWorkers > 0);
  let transcriptLast = 0;
  if (dispatch.live && typeof dispatch.target === "string" && dispatch.target.startsWith("model-gemini-")) {
    for (const item of antigravityModels) {
      if (item?.active !== true || antigravityModelLane(item.model)?.id !== dispatch.target) continue;
      const last = timestampMs(item.lastActivity);
      if (last >= launchMs) transcriptLast = Math.max(transcriptLast, last);
    }
  }
  const processEnded = dispatch.live && processes?.gone(dispatch.target, launchMs, !desktopActive && !transcriptLast, transcriptLast);
  if (processEnded) dispatch.live = false;
  const extras = extraRoles({ sessions, coreRunning, dispatch: neonRole.dispatch ? { ...dispatch, agent: dispatchAgent, done: dispatchDone || processEnded } : null,
    externals: run.externals, claudeVariants: run.claudeVariants, agents, now, activeMs, processes, cursorRole, antigravityModels });
  return {
    // `partial`: the Antigravity home exists but could not be fully read, so a quiet Neon is unverified.
    neon: { ...neonRole, ...(neonRole.dispatch ? { dispatch } : {}), ...(neonPartial ? { partial: true } : {}) },
    claude: { active: claudeActive, workers: claudeParallel || claudeWorkers,
      ...(claudeParallel ? { claudeWorkers } : {}), ...(claudeLast ? { lastActivity: claudeLast } : {}), ...claudeRun,
      ...(claudeModel ? { model: claudeModel } : {}), ...(run.claudeEffort ? { effort: run.claudeEffort } : {}) },
    codex: { active: codexActive, workers: codexWorkers, ...(codexLastActivity ? { lastActivity: codexLastActivity } : {}), ...codexRun },
    // Additive model lanes and parallel Codex runs.
    ...(extras.length ? { extras } : {}),
  };
}
const timing = (activity, startedAt) => ({ activity, ...(startedAt ? { startedAt } : {}) });
const iso = (ms) => (ms > 0 ? new Date(ms).toISOString() : null);
const fixedActivity = (label) => Object.values(ACTIVITY_LABELS).includes(label) ? label : ACTIVITY_LABELS.other;
const MAX_EXTRAS = 12;
const parallelWorkers = (workers) => Number.isInteger(workers) && workers > 1 ? { workers: Math.min(workers, 999) } : {};
const EXTRA_ID = /^[a-z0-9][a-z0-9-]{1,39}$/;
const LANE_ACTIVITIES = new Set([...Object.values(ACTIVITY_LABELS), ...Object.values(FOCUS_LABELS)]);
const isExtraId = (id) => typeof id === "string" && EXTRA_ID.test(id) && !RESERVED_IDS.has(id);

function cursorSignals(id, cursor, sensorSnapshot, processes, now) {
  const observed = cursor?.projects && Object.hasOwn(cursor.projects, id) ? cursor.projects[id] : undefined;
  const ides = new Set(sensorSnapshot?.ideByProject?.get(id));
  if (observed?.ideOpen === true) ides.add("cursor");
  const presence = Object.keys(IDE_NAMES).filter((ide) => ides.has(ide)).map((ide) => ({ id: ide, name: IDE_NAMES[ide], label: IDE_OPEN_LABEL }));
  const live = processes?.live.cursor ?? [];
  const headless = live.filter((proc) => proc.mode === "headless");
  const cliStart = headless.reduce((first, proc) => proc.startedAtMs > 0 ? Math.min(first || Infinity, proc.startedAtMs) : first, 0);
  const transcriptStart = timestampMs(observed?.startedAt);
  const transcriptLast = timestampMs(observed?.lastActivity);
  const exits = processes?.exits.cursor ?? [];
  const transcripts = observed?.active === true ? observed.activeTranscripts ?? [{ startedMs: transcriptStart, lastMs: transcriptLast }] : [];
  const transcriptExit = transcripts.length === 1 && transcriptStart && !live.length ? exits.reduce((latest, proc) =>
    proc.startedAtMs > 0 && proc.startedAtMs <= transcriptStart + CLI_SPAWN_GRACE_MS && proc.exitedAtMs >= transcriptLast
      ? Math.max(latest, proc.exitedAtMs) : latest, 0) : 0;
  const last = exits.reduce((latest, proc) => proc.mode === "headless" ? Math.max(latest, proc.exitedAtMs) : latest,
    Math.max(transcriptLast, transcriptExit, cliStart));
  const { matched } = matchProcesses(transcriptExit ? [] : transcripts, [...headless, ...exits.filter((proc) => proc.mode === "headless")],
    (transcript, proc) => {
      const delay = transcript.startedMs - proc.startedAtMs;
      return delay >= 0 && delay <= CLI_SPAWN_GRACE_MS && (!proc.exitedAtMs || proc.exitedAtMs >= transcript.lastMs) ? delay : Infinity;
    });
  const activeTranscripts = transcriptExit ? [] : transcripts.filter((transcript) => !matched.get(transcript)?.exitedAtMs);
  const transcriptActive = activeTranscripts.length > 0;
  const active = transcriptActive || headless.length > 0;
  const transcriptWorkers = !transcriptActive ? 0 : observed.activeTranscripts ? activeTranscripts.length : parallelWorkers(observed.workers).workers ?? 1;
  const shared = activeTranscripts.filter((transcript) => matched.has(transcript)).length;
  const workers = headless.length + transcriptWorkers - shared;
  const startedAt = transcriptActive ? iso(Math.min(...activeTranscripts.map((transcript) => transcript.startedMs))) : iso(cliStart);
  const label = typeof observed?.activity === "string" ? observed.activity.normalize("NFC") : undefined;
  const activity = transcriptActive ? fixedActivity(label) : headless.length ? ACTIVITY_LABELS.run : label && fixedActivity(label);
  const role = active || (last > 0 && now >= last && now - last <= SESSION_RECENT_MS) ? {
    ...PROVIDER_ADAPTERS.cursor.lane, active, status: active ? "running" : "recent",
    ...parallelWorkers(workers),
    ...(activity ? { activity } : {}), ...(startedAt ? { startedAt } : {}), ...(last ? { lastActivity: iso(last) } : {}),
  } : undefined;
  return { ide: presence.length ? { open: true, ides: presence } : undefined, role };
}

function laneDispatch(value) {
  if (!value || typeof value.target !== "string" || typeof value.live !== "boolean") return null;
  const { target, live } = value;
  const label = typeof value.label === "string" ? value.label.normalize("NFC") : "";
  if (Object.hasOwn(DISPATCH_LABELS, target) ? label !== DISPATCH_LABELS[target]
    : !isExtraId(target) || !label.startsWith("Dispatch ") || !laneText(label.slice(9), 48)) return null;
  const launchedAt = isoOrNull(value.launchedAt);
  return { target, label, live, ...(launchedAt ? { launchedAt } : {}) };
}

function retainParallelStarts(project, previous, now) {
  const starts = new Map();
  for (const lane of project.lanes) {
    if (!lane.active || !lane.startedAt) continue;
    const key = lane.id === "claude" ? `claude:${lane.short}:${lane.effort ?? ""}` : lane.id;
    const old = previous?.get(key);
    const workers = Math.max(1, lane.workers ?? 1);
    const sourceStart = lane.startedAt;
    // Keep the current lane run when its membership changes between consecutive active snapshots.
    if (old && (old.sourceStart === sourceStart ||
        (old.workers !== workers && Math.max(old.workers, workers) > 1 && timestampMs(sourceStart) <= old.observedAt))) {
      lane.startedAt = old.startedAt;
      const role = lane.kind === "core" ? project.roles[lane.id] : project.roles.extras?.find((entry) => entry.id === lane.id);
      if (role) role.startedAt = lane.startedAt;
    }
    starts.set(key, { workers, sourceStart, startedAt: lane.startedAt, observedAt: now });
  }
  return starts;
}

// Build the canonical contract from the same evidence as the legacy roles, without changing them.
function projectLanes(project, registry, { neonReadFailed, cursorPartial, registryPartial, sensorPartial, claudeShortEnd, now }) {
  const { neon, claude, codex, extras = [] } = project.roles;
  const agentsFailed = project.partial?.includes("agents") === true;
  const transcriptsFailed = project.partial?.includes("transcripts") === true;
  const workersPartial = agentsFailed || transcriptsFailed;
  const claudeIdentity = claudeModelLane(claude.model, claude.effort);
  const dispatch = laneDispatch(neon.dispatch);

  const lane = ({ id, kind, provider, name, short, role }, source, { active = source.active === true, partial = false, withWorkers = false } = {}) => {
    const last = parseIsoTimestamp(source.lastActivity);
    const age = now - last;
    const status = active ? "running" : partial ? "unknown" : age >= 0 && age <= SESSION_RECENT_MS ? "recent" : "quiet";
    const model = cleanModel(source.model);
    const activity = typeof source.activity === "string" ? source.activity.normalize("NFC") : null;
    const startedAt = active ? isoOrNull(source.startedAt) : null;
    const workers = source.workers;
    const effort = cleanEffort(source.effort);
    return { id, kind, provider, name, short, role, status, active,
      ...(withWorkers && !agentsFailed && Number.isInteger(workers) && workers >= 0 && workers <= 999
        ? { workers } : !withWorkers || source.claudeWorkers !== undefined ? parallelWorkers(workers) : {}),
      ...(Number.isInteger(source.claudeWorkers) ? { claudeWorkers: source.claudeWorkers } : {}),
      ...(effort ? { effort } : {}),
      ...(model ? { model } : {}), ...(LANE_ACTIVITIES.has(activity) ? { activity } : {}),
      ...(startedAt ? { startedAt } : {}), ...(Number.isFinite(last) ? { lastActivity: new Date(last).toISOString() } : {}),
      ...(partial ? { partial: true } : {}) };
  };
  const lanes = [
    { ...lane(PROVIDER_ADAPTERS.antigravity.core, { ...neon, activity: neon.focus },
      { partial: neonReadFailed || neon.partial === true }), ...(dispatch ? { dispatch } : {}) },
    lane({ ...PROVIDER_ADAPTERS.claude.core, name: claudeIdentity?.name ?? "Claude · Sonnet", short: claudeIdentity?.short ?? "Sonnet" },
      !claude.active && claudeShortEnd ? { ...claude, lastActivity: iso(claudeShortEnd) } : claude,
      { active: claude.active || claude.workers > 0, partial: workersPartial || registryPartial || sensorPartial.claude, withWorkers: true }),
    lane(PROVIDER_ADAPTERS.codex.core, codex,
      { partial: workersPartial || registryPartial || sensorPartial.codex, withWorkers: true }),
  ];
  for (const extra of extras) {
    const { id } = extra;
    const name = laneText(extra.name, 48), short = laneText(extra.short, 16);
    if (!isExtraId(id) || !name || !short) continue;
    // A registry CLI can own a slot-like id; extraRoles already skips registered ids when assigning slots.
    if (id === "cursor") {
      lanes.push({ ...extra, ...(cursorPartial ? { partial: true } : {}) });
    } else if (id.startsWith("codex-slot-") && !registry.some((agent) => agent.id === id)) {
      lanes.push(lane({ ...PROVIDER_ADAPTERS.codex.parallel, id, name, short }, extra, { partial: agentsFailed || sensorPartial.codex }));
    } else if (id.startsWith("model-")) {
      const provider = extra.provider ?? (antigravityModelLane(extra.model) ? "antigravity" : "codex");
      const descriptor = PROVIDER_ADAPTERS[provider].model;
      const partial = descriptor.provider === "antigravity" ? sensorPartial.extras || neonReadFailed || neon.partial === true
        : workersPartial || sensorPartial[descriptor.provider] || (descriptor.provider === "cursor" && cursorPartial);
      lanes.push(lane({ ...descriptor, id, name, short }, extra, { partial }));
    } else {
      lanes.push(lane({ ...PROVIDER_ADAPTERS.external.lane, id, name, short }, extra,
        { partial: registryPartial || transcriptsFailed || sensorPartial.extras || neonReadFailed || neon.partial === true }));
    }
  }
  // Source health has no running or recent role and does not take an extra role's slot.
  if (cursorPartial && !lanes.some(({ id }) => id === "cursor")) {
    lanes.push({ ...PROVIDER_ADAPTERS.cursor.lane, status: "unknown", active: false, partial: true });
  }
  return lanes;
}

/**
 * Dynamic lanes of one project, with running lanes first. Concurrent Codex slots take capacity in run order and
 * vanish when they stop running. Other lanes keep id order and are dropped after SESSION_RECENT_MS of inactivity.
 */
function codexLaunchLane(model, startedMs, sessions) {
  let closest = DISPATCH_GRACE_MS + 1;
  let effort;
  for (const session of sessions) {
    if (session.model?.toLowerCase() !== model.toLowerCase()) continue;
    const distance = completionMs(session) === startedMs && startedMs > 0 ? 0
      : Math.min(...[session.createdMs, session.turnMs, session.startedMs].filter((at) => at > 0).map((at) => Math.abs(at - startedMs)));
    if (distance < closest) { closest = distance; effort = session.effort; }
  }
  return modelLane(model, effort);
}

function extraRoles({ sessions, coreRunning, dispatch, externals, claudeVariants, agents, now, activeMs, processes, cursorRole, antigravityModels }) {
  const lanes = new Map();
  const lane = (identity) => {
    let entry = lanes.get(identity.id);
    if (!entry) {
      entry = { id: identity.id, name: identity.name, short: identity.short, role: identity.role, active: false, lastMs: 0, startedMs: 0,
        launchMs: 0, completeMs: 0, workers: 0, activity: null, model: identity.model, provider: identity.provider, effort: identity.effort };
      lanes.set(identity.id, entry);
    }
    return entry;
  };
  const touch = (entry, { running, startedMs = 0, lastMs = 0, activity = null }) => {
    entry.lastMs = Math.max(entry.lastMs, lastMs, startedMs);
    if (!running) return;
    // The newest running source names the activity and its start.
    if (!entry.active || startedMs > entry.activityStart) { entry.activityStart = startedMs; entry.activity = activity ?? entry.activity; }
    if (startedMs > 0) entry.startedMs = Math.min(entry.startedMs || startedMs, startedMs);
    entry.active = true;
    entry.activity ??= ACTIVITY_LABELS.other;
  };
  for (const session of sessions) {
    if (isCoreCodexModel(session.model)) continue;
    const identity = modelLane(session.model, session.effort);
    if (identity) {
      const entry = lane(identity);
      entry.completeMs = Math.max(entry.completeMs, completionMs(session));
      if (session.running) entry.workers++;
      touch(entry, { running: session.running, startedMs: session.startedMs, lastMs: session.lastMs, activity: session.label });
    }
  }
  for (const variant of claudeVariants) {
    const entry = lane(variant.identity);
    entry.workers = variant.workers;
    touch(entry, { running: variant.running, startedMs: variant.startedMs, lastMs: variant.lastMs, activity: variant.label });
  }
  const registry = new Map(agents.map((agent) => [agent.id, agent]));
  const resolveExtraProc = (proc) => registry.get(proc.target) ??
    (typeof proc.target === "string" && proc.target.startsWith("model-") ? antigravityModelLane(proc.model) : null);
  const liveExtras = processes?.live.extras ?? [];
  for (const proc of liveExtras) {
    const identity = resolveExtraProc(proc);
    if (identity && identity.id === proc.target) {
      const entry = lane(identity);
      entry.workers++;
      touch(entry, { running: true, startedMs: proc.startedAtMs });
    }
  }
  for (const proc of processes?.exits.extras ?? []) {
    const identity = resolveExtraProc(proc);
    if (identity && identity.id === proc.target) touch(lane(identity), { running: false, lastMs: proc.exitedAtMs });
  }
  if (dispatch?.agent && typeof dispatch.agent.id === "string" && dispatch.agent.id === dispatch.target) {
    const identity = registry.get(dispatch.target) ?? (dispatch.target.startsWith("model-")
      ? (dispatch.agent.provider === "antigravity" ? antigravityModelLane(dispatch.agent.model) : modelLane(dispatch.agent.model, dispatch.agent.effort))
      : null);
    const at = timestampMs(dispatch.launchedAt);
    if (identity && identity.id === dispatch.target && at > 0) {
      const entry = lane(identity);
      entry.launchMs = at;
      if (dispatch.done) entry.completeMs = Math.max(entry.completeMs, at);
      touch(entry, { running: dispatch.live === true, startedMs: at, lastMs: at, activity: ACTIVITY_LABELS.other });
    }
  }
  const launches = externals.flatMap((launch) => {
    const identity = registry.get(launch.agent) ?? (launch.provider === "antigravity" ? antigravityModelLane(launch.model)
      : launch.effort ? modelLane(launch.model, launch.effort) : launch.model ? codexLaunchLane(launch.model, launch.startedMs, sessions) : null);
    return identity ? [{ ...launch, agent: identity.id, identity }] : [];
  });
  const externalLaunches = launches.filter((launch) => registry.has(launch.agent) && launch.running && !launch.endedMs);
  const { matched: matchedLaunches } = matchProcesses(externalLaunches, liveExtras, (launch, proc) => {
    const delay = proc.startedAtMs - launch.startedMs;
    return launch.agent === proc.target && delay >= -CLI_SPAWN_GRACE_MS && delay <= DISPATCH_GRACE_MS ? Math.abs(delay) : Infinity;
  });
  for (const launch of launches) {
    const entry = lane(launch.identity);
    entry.launchMs = Math.max(entry.launchMs, launch.startedMs);
    if (launch.endedMs || processes?.gone(launch.agent, launch.startedMs)) entry.completeMs = Math.max(entry.completeMs, launch.endedMs || launch.startedMs);
  }
  for (const launch of launches) {
    const entry = lanes.get(launch.agent);
    const registered = registry.has(launch.agent);
    const running = launch.running && (registered
      ? matchedLaunches.has(launch) || (!launch.endedMs && !processes?.gone(launch.agent, launch.startedMs))
      : launch.startedMs > entry.completeMs);
    if (running && registered && !matchedLaunches.has(launch)) entry.workers++;
    touch(entry, { running, startedMs: launch.startedMs, lastMs: launch.lastMs, activity: ACTIVITY_LABELS.run });
  }
  for (const item of antigravityModels) {
    const identity = antigravityModelLane(item?.model);
    if (!identity || isCoreAntigravityModel(identity.model)) continue;
    const entry = lane(identity);
    const running = item.active === true;
    if (running) entry.workers = Math.max(entry.workers, parallelWorkers(item.workers).workers ?? 1);
    const activity = fixedActivity(item.activity);
    touch(entry, { running, startedMs: timestampMs(item.startedAt), lastMs: timestampMs(item.lastActivity), activity });
    // A transcript can identify the work even when process or dispatch evidence has a newer start.
    if (running) entry.activity = activity;
  }
  // A registry logDir only refines liveness of an agent already attributed to this project; its contents are never read.
  for (const entry of lanes.values()) {
    const dir = registry.get(entry.id)?.logDir;
    if (!dir || entry.launchMs <= entry.completeMs) continue;
    const written = newestLog(dir, now);
    if (written >= entry.launchMs && now - written <= activeMs) touch(entry, { running: true, startedMs: entry.launchMs, lastMs: written, activity: entry.activity ?? ACTIVITY_LABELS.other });
  }
  let slot = 2;
  for (const session of coreRunning.slice(1, MAX_EXTRAS + 1)) {
    // Registry ids are shared across projects in the Flow Map, even if their agent is idle here.
    while (registry.has(`codex-slot-${slot}`) || lanes.has(`codex-slot-${slot}`)) slot++;
    const entry = lane({ id: `codex-slot-${slot}`, name: `Codex · Run ${slot}`, short: `Run ${slot}`, role: "Parallel lane" });
    entry.slot = slot;
    touch(entry, { running: true, startedMs: session.startedMs, lastMs: session.lastMs, activity: fixedActivity(session.label) });
    slot++;
  }
  const eligible = [...lanes.values()].filter((entry) => entry.active || (entry.lastMs > 0 && now - entry.lastMs <= SESSION_RECENT_MS));
  if (cursorRole) eligible.push(cursorRole);
  return eligible
    .sort((a, b) => Number(b.active) - Number(a.active) || (a.slot ?? Infinity) - (b.slot ?? Infinity) ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .slice(0, MAX_EXTRAS)
    .map((entry) => entry.id === "cursor" ? entry : ({ id: entry.id, name: entry.name, short: entry.short, role: entry.role, active: entry.active,
      ...(entry.model ? { model: entry.model } : {}),
      ...(entry.provider === "claude" || entry.provider === "cursor" ? { provider: entry.provider } : {}),
      ...(entry.effort ? { effort: entry.effort } : {}),
      ...parallelWorkers(entry.workers),
      ...(entry.active && entry.activity ? { activity: entry.activity } : {}),
      ...(entry.active && iso(entry.startedMs) ? { startedAt: iso(entry.startedMs) } : {}),
      ...(iso(entry.lastMs) ? { lastActivity: iso(entry.lastMs) } : {}) }));
}

export const watchRoots = new Map();
// Vite runs from either the web package or its staged copy. Fall back to the containing checkout.
export function fallbackWorkspaceRoot(moduleDir = dirname(OFFICE_AGENTS_FILE), repoOverride = process.env.RELAYDOCK_REPO_ROOT) {
  const override = existingWorkspace(repoOverride);
  if (override) return override.root;
  const stagedRepo = resolve(moduleDir, "..", "..", "..");
  return workspaceKey(moduleDir) === workspaceKey(join(stagedRepo, "runs", "phase3a-lab", "app"))
    ? stagedRepo : dirname(moduleDir);
}
const defaultClaudeHome = () => process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const defaultCodexHome = () => process.env.CODEX_HOME || join(homedir(), ".codex");

function configuredProjects(officeProjects, now) {
  try {
    const config = officeProjects?.(now);
    if (Array.isArray(config?.projects)) return config;
  } catch { /* An unavailable config leaves the existing roots in place. */ }
  return emptyOfficeProjects();
}

function configuredBrainRoot(override, config, live) {
  const root = localWorkspace(override === undefined ? (live ? sharedBrainRootFromEnv() ?? config.sharedBrainRoot : null) : override);
  return root && windowsWorkspace(root) === (process.platform === "win32") ? root : null;
}

function createBrainSources() {
  let current;
  return (root) => {
    if (!root) return {};
    if (current?.root !== root) current = { root, read: createSharedBrainCache({ root }), discover: createBrainDiscovery({ root }) };
    return current;
  };
}
const defaultBrainSources = createBrainSources();

function watchedEvents(activity, projects, replaceCatalog, since, epoch) {
  const events = activity.eventsSince(since, epoch);
  return replaceCatalog ? events.filter(({ project }) => Object.hasOwn(projects, project)) : events;
}

export function watchProjects({
  roots = watchRoots,
  claudeHome = roots === watchRoots ? defaultClaudeHome() : undefined,
  codexHome,
  cwd = fallbackWorkspaceRoot(),
  now = Date.now(),
  activeMs = DEFAULT_ACTIVE_MS,
  readBytes = DEFAULT_READ_BYTES,
  listWorktrees = cachedWorktrees,
  caseInsensitive = CASE_INSENSITIVE_FS,
  activity = defaultActivity,
  // Codex Desktop source: on for the shared default activity, off for injected test instances unless passed in.
  codex = activity === defaultActivity && roots === watchRoots ? defaultCodex : undefined,
  // Background-launch memory: shared for the live default activity, private to the call for injected test instances.
  ledger = activity === defaultActivity ? defaultLedger : createDelegationLedger(),
  runStarts = activity === defaultActivity ? defaultRunStarts : new Map(),
  sharedBrain,
  sharedBrainRoot,
  brainSources = defaultBrainSources,
  // Hygiene performs background probes only when the live middleware or an explicit caller supplies its cache.
  brainHygiene,
  // Read-only Antigravity (Neon) source: on for the shared default activity, off for injected test instances unless passed in.
  antigravity = activity === defaultActivity && roots === watchRoots ? defaultAntigravity : undefined,
  cursor = activity === defaultActivity && roots === watchRoots ? defaultCursor : undefined,
  // office-agents.json registry ((now) => entries): on for the shared default activity, off for injected test instances.
  agents = activity === defaultActivity && roots === watchRoots ? defaultAgents : undefined,
  officeProjects = activity === defaultActivity && roots === watchRoots ? defaultProjects : undefined,
  discover,
  autoDiscover = discoverWorkspaces,
  processSensor,
  since,
  epoch,
} = {}) {
  let registry = [];
  let registryPartial = false;
  try {
    const list = agents?.(now);
    if (Array.isArray(list)) registry = list.filter((agent) => agent.id !== "cursor");
    registryPartial = Boolean(agents) && (!Array.isArray(list) || agents.partial === true);
  } catch { registryPartial = true; }
  let state = watchState.get(activity);
  if (!state || state.epoch !== activity.epoch) {
    state = { epoch: activity.epoch, tails: new Map(), claudeCwds: new Map(), shortRunsByProject: new Map() };
    watchState.set(activity, state);
  }
  const parseKey = JSON.stringify([activeMs, registry.map(({ id, commandMatch }) => [id, commandMatch])]);
  const shortRuns = [];
  const defaultRoots = roots === watchRoots;
  const configured = configuredProjects(officeProjects, now);
  const replaceDefaults = configured.replaceDefaults === true && configured.projects.length > 0;
  const replaceCatalog = defaultRoots || replaceDefaults;
  const brainRoot = configuredBrainRoot(sharedBrainRoot, configured, defaultRoots);
  const sources = brainSources(brainRoot);
  if (sharedBrain === undefined) sharedBrain = sources.read;
  if (discover === undefined) discover = sources.discover;
  const configuredIds = new Set();
  const catalog = [];
  const brainNames = new Map();
  const hygieneCheckouts = new Map();
  roots = replaceDefaults ? new Map() : new Map(roots);
  const known = new Set([...roots.values()].map(workspaceKey));
  const knownBrains = new Set();
  const knownCheckouts = new Set(known);
  const worktreesByRoot = new Map();
  const registeredWorktrees = (root) => {
    if (worktreesByRoot.has(root)) return worktreesByRoot.get(root);
    let worktrees;
    try { worktrees = listWorktrees(root, now); } catch { /* root-only on failure */ }
    const paths = Array.isArray(worktrees) ? worktrees.filter((path) => typeof path === "string" && path) : [];
    worktreesByRoot.set(root, paths);
    return paths;
  };
  const claimWorktrees = (root) => {
    for (const path of registeredWorktrees(root)) knownCheckouts.add(workspaceKey(path));
  };
  const add = (items, fromBrain = false) => {
    for (const item of items) {
      if (catalog.length >= PROJECTS_MAX) break;
      const { id, name, brain, hygieneCheckout } = item ?? {};
      const root = localWorkspace(item?.root);
      const key = workspaceKey(root);
      if (!root || typeof id !== "string" || !AGENT_ID.test(id) || PROJECT_RESERVED_IDS.has(id) || projectSecretShaped(id) ||
          typeof name !== "string" || projectSecretShaped(name) || roots.has(id) || known.has(key)) continue;
      const brainKey = typeof brain === "string" ? brain.toLowerCase() : undefined;
      if (fromBrain && (knownCheckouts.has(key) || knownBrains.has(brainKey))) continue;
      const label = name.replace(/[^\p{L}\p{N} ._()-]+/gu, " ").trim();
      if (!/^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,47}$/u.test(label)) continue;
      known.add(key);
      knownCheckouts.add(key);
      roots.set(id, root);
      configuredIds.add(id);
      const entry = { id, name: label };
      if (safeWorkspace(root) && !root.split(/[\\/]/).some(projectSecretShaped)) entry.root = root;
      if (brainKey && PROJECT_BRAIN.test(brain) && !projectSecretShaped(brain)) {
        brainNames.set(id, brain);
        if (!fromBrain) knownBrains.add(brainKey);
        entry.brain = brain;
      }
      if (hygieneCheckout) {
        hygieneCheckouts.set(id, hygieneCheckout);
        knownCheckouts.add(workspaceKey(hygieneCheckout));
      }
      if (fromBrain) claimWorktrees(root);
      catalog.push(entry);
    }
  };
  add(configured.projects);
  if (defaultRoots && !replaceDefaults) {
    try {
      const found = discover?.(now);
      if (Array.isArray(found) && found.length) {
        for (const root of roots.values()) claimWorktrees(root);
        add(found, true);
      }
    } catch { /* An unavailable index does not prevent session discovery. */ }
  }
  const autoDiscovered = defaultRoots && !catalog.length;
  if (autoDiscovered) {
    add(autoDiscover({ claudeHome, codexHome: codexHome ?? codex?.home ?? defaultCodexHome(), cwd, limit: 8 }, now));
    if (!catalog.length) add(discoverWorkspaces({ claudeHome: null, codexHome: null, cwd }));
  }
  let brain;
  try { brain = sharedBrain?.(now, brainNames); } catch { brain = undefined; }
  const notes = brain?.available === true && brain.projects && typeof brain.projects === "object" ? brain.projects : {};
  const watchedRoots = new Map([...roots].map(([id, root]) => {
    const worktrees = registeredWorktrees(root);
    const aliases = autoDiscovered ? worktrees.filter((path) => !known.has(workspaceKey(path))) : worktrees;
    return [id, [root, ...aliases]];
  }));
  let snapshot;
  const sensorEnabled = Boolean(processSensor) && processSensor.supported !== false;
  try {
    if (sensorEnabled) snapshot = processSensor.read({ roots: watchedRoots, agents: registry, now });
  } catch { /* retain transcript evidence */ }
  const hasSample = snapshot?.available === true && snapshot.stale === false && snapshot.byProject instanceof Map;
  const canConfirm = (group) => {
    if (!hasSample) return false;
    try { return processSensor.canConfirm?.(group) ?? true; } catch { return false; }
  };
  const sensorPartial = Object.fromEntries(["claude", "codex", "extras"].map((group) => [group, sensorEnabled && !canConfirm(group)]));
  let neon;
  let neonReadFailed = false;
  try {
    neon = antigravity?.({ roots: watchedRoots, now, activeMs, agents: registry });
  } catch { neonReadFailed = true; }
  const neonByProject = neon?.projects && typeof neon.projects === "object" ? neon.projects : {};
  const neonPartial = neon?.partial === true;
  const sensorSnapshot = hasSample ? snapshot : undefined;
  let cursorActivity;
  let cursorPartial = false;
  try {
    cursorActivity = cursor?.({ roots: watchedRoots, now, activeMs, caseInsensitive,
      ideHosts: sensorSnapshot?.ideHosts, ideByProject: sensorSnapshot?.ideByProject,
      cursorHasExplicitWorkspace: sensorSnapshot?.cursorHasExplicitWorkspace });
    cursorPartial = cursorActivity?.partial === true;
  } catch { cursorPartial = true; }
  const projects = {};
  const activeStarts = new Map();
  const shortRunsByProject = new Map();
  const laneStartsByProject = new Map();
  for (const [id, paths] of watchedRoots) {
    const previousShortRuns = state.shortRunsByProject.get(id);
    const seenShortRuns = previousShortRuns ?? new Map();
    const processes = processEvidence(hasSample ? snapshot : null, id, registry, (group) => !sensorPartial[group]);
    const watched = watchProject(id, paths, claudeHome, { now, activeMs, readBytes, caseInsensitive, activity, codex, ledger, runStarts, activeStarts,
      agents: registry, processes, useSensor: sensorEnabled, tails: state.tails, parseKey,
      seenShortRuns, baselineShortRuns: !previousShortRuns, shortRuns,
      limitActivityPaths: configuredIds.has(id) || state.configuredIds?.has(id), claudeCwds: autoDiscovered ? state.claudeCwds : undefined });
    shortRunsByProject.set(id, seenShortRuns);
    projects[id] = watched.project;
    // Additive only: the live claude/agents/delegations/lastDelegation fields never depend on it.
    const note = Object.hasOwn(notes, id) ? notes[id] : null;
    if (note && typeof note === "object") projects[id].sharedBrain = note;
    const brainName = brainNames.get(id);
    if (brainName && brainHygiene) {
      try {
        const hygiene = brainHygiene(brainName, hygieneCheckouts.get(id) ?? roots.get(id), now);
        if (hygiene) projects[id].brainHygiene = hygiene;
      } catch { /* hygiene is independent of the other sources */ }
    }
    // Additive role summary for the flow map; derived after every other field, never feeding back into them.
    const cursor = cursorSignals(id, cursorActivity, sensorSnapshot, processes, now);
    if (cursor.ide) projects[id].ide = cursor.ide;
    const antigravityModels = Array.isArray(neon?.models?.[id]) ? neon.models[id] : [];
    projects[id].roles = projectRoles(projects[id], Object.hasOwn(neonByProject, id) ? neonByProject[id] : null, neonPartial, watched.run,
      { now, activeMs, agents: registry, processes, cursorRole: cursor.role, antigravityModels });
    projects[id].lanes = projectLanes(projects[id], registry, { neonReadFailed, cursorPartial, registryPartial, sensorPartial,
      claudeShortEnd: watched.run.claudeShortEnd, now });
    const previous = state.laneStartsByProject?.get(id);
    laneStartsByProject.set(id, { root: paths[0], starts: retainParallelStarts(projects[id], previous?.root === paths[0] ? previous.starts : null, now) });
  }
  // Only readable active sessions from this poll survive, at most MAX_SESSIONS per watched project.
  runStarts.clear();
  for (const [key, start] of activeStarts) runStarts.set(key, start);
  state.shortRunsByProject = shortRunsByProject;
  state.laneStartsByProject = laneStartsByProject;
  state.configuredIds = configuredIds;
  shortRuns.sort((a, b) => a.endedMs - b.endedMs || a.startedMs - b.startedMs ||
    a.project.localeCompare(b.project, "en") || a.lane.localeCompare(b.lane, "en") || a.session.localeCompare(b.session, "en"));
  for (const { project, lane, startedMs, endedMs } of shortRuns.slice(-MAX_SHORT_RUNS)) {
    activity.push?.("run_completed", project, { lane, startedAt: iso(startedMs), endedAt: iso(endedMs) });
  }
  return {
    projects,
    ...(replaceCatalog || catalog.length ? { catalog } : {}),
    ...(replaceCatalog ? { replaceCatalog: true } : {}),
    ...(brainRoot && brainNames.size && !brainRoot.split(/[\\/]/).some(projectSecretShaped) ? { brainRoot } : {}),
    observedAt: new Date(now).toISOString(),
    // First load sends no `since`: current state only, no replayed events.
    activity: { epoch: activity.epoch, cursor: activity.cursor(), events: watchedEvents(activity, projects, replaceCatalog, since, epoch) },
  };
}

// One handle per source. Until a directory exists, watch the nearest existing ancestor for its next component.
function watchSources(sources, signal, notify, cursor) {
  let timer;
  const changed = new Set();
  const cursorSources = new Map();
  const wake = (source) => {
    if (signal.aborted) return;
    changed.add(source);
    if (timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      const nudge = [...changed].some((item) => !item.sharedBrain);
      for (const item of changed) item.invalidate?.();
      changed.clear();
      refresh();
      notify(nudge);
    }, WATCH_DEBOUNCE_MS);
  };
  const bind = (source) => {
    let directory = source.directory;
    let name = source.name;
    let recursive = !source.sharedBrain && !source.cursorRoot && !name;
    for (;;) {
      try {
        let target = directory;
        if (source.cursorRoot) {
          // Only the immediate parent may watch for creation of the absent Cursor base, by name.
          target = source.discover && directory === dirname(source.cursorRoot) ? realpathSync(directory)
            : containedCursorPath(realpathSync(source.cursorRoot), directory, undefined, source.cursorRoot);
          if (!target) {
            const previous = source.handle;
            source.handle = undefined;
            previous?.close();
            source.retryAt = Date.now() + SSE_TICK_MS;
            return;
          }
        }
        if (source.handle && source.watching === directory && source.target === target) return;
        const handle = watch(target, { signal, recursive, persistent: false }, (event, file) => {
          if (event === "rename" && !name && (!file || pathIdentity(file) === pathIdentity(basename(directory)))) {
            source.handle = undefined;
            handle.close();
          } else if (file && (name ? pathIdentity(file) !== pathIdentity(name) :
            source.names && !source.names.has(pathIdentity(file)))) {
            return;
          }
          wake(source);
        });
        const disconnected = () => {
          if (source.handle !== handle) return;
          source.handle = undefined;
          source.retryAt = Date.now() + SSE_TICK_MS;
          wake(source);
        };
        handle.on("error", () => { disconnected(); handle.close(); });
        handle.on("close", disconnected);
        const previous = source.handle;
        const recovered = source.sharedBrain && source.retryAt;
        Object.assign(source, { handle, watching: directory, target, retryAt: 0 });
        previous?.close();
        if (recovered) wake(source);
        return;
      } catch (error) {
        if (recursive && error?.code === "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM") { recursive = false; continue; }
        const parent = dirname(directory);
        if (source.sharedBrain || !["ENOENT", "ENOTDIR"].includes(error?.code)) {
          source.retryAt = Date.now() + SSE_TICK_MS;
          return;
        }
        if (parent === directory || (source.cursorRoot && (!source.discover || directory === dirname(source.cursorRoot)))) return;
        name = basename(directory);
        directory = parent;
        recursive = false;
      }
    }
  };
  const refresh = (updateCursor = false) => {
    if (signal.aborted) return;
    if (updateCursor && cursor?.root && cursor.watchDirectories) {
      const directories = new Set(cursor.watchDirectories());
      for (const [directory, source] of cursorSources) {
        if (directories.has(directory)) continue;
        const handle = source.handle;
        source.handle = undefined;
        handle?.close();
        cursorSources.delete(directory);
      }
      for (const directory of directories) if (!cursorSources.has(directory)) {
        cursorSources.set(directory, { directory, cursorRoot: cursor.root, invalidate: () => cursor.invalidate?.() });
      }
    }
    for (const source of [...sources, ...cursorSources.values()]) {
      if ((source.cursorRoot || !source.handle || source.watching !== source.directory) && !(source.retryAt > Date.now())) bind(source);
    }
  };
  signal.addEventListener("abort", () => {
    clearTimeout(timer);
    changed.clear();
    for (const source of [...sources, ...cursorSources.values()]) {
      const handle = source.handle;
      source.handle = undefined;
      handle?.close();
    }
    cursorSources.clear();
  }, { once: true });
  refresh();
  return refresh;
}

export function sessionWatch(options = {}) {
  return {
    name: "izu-session-watch",
    configureServer(server) {
      const clients = new Set();
      const runStarts = options.runStarts ?? new Map();
      const sensor = options.processSensor === undefined && server.httpServer ? createProcessSensor() : options.processSensor;
      const activity = options.activity ?? defaultActivity;
      const host = options.allowedHost ?? "127.0.0.1:4173";
      let interval, pendingTick, pollLease;
      let closed = false, nudgePending = false;
      const notify = (nudge = false) => {
        if (closed || !clients.size) return;
        if (nudge === true) nudgePending = true;
        if (pendingTick) return;
        pendingTick = setImmediate(() => {
          pendingTick = undefined;
          const shouldNudge = nudgePending;
          nudgePending = false;
          tick();
          if (shouldNudge && clients.size) {
            try { sensor?.nudge?.(); } catch { /* Sampling failures must not interrupt SSE. */ }
          }
        });
      };
      const worktreeController = new AbortController();
      const fileController = new AbortController();
      const roots = options.roots ?? watchRoots;
      const live = roots === watchRoots;
      const defaultSources = live && activity === defaultActivity;
      const claudeHome = options.claudeHome ?? (live ? defaultClaudeHome() : undefined);
      const codexHome = options.codexHome ?? options.codex?.home ?? (live ? defaultCodexHome() : undefined);
      const codex = options.codex === undefined && defaultSources
        ? (defaultCodex.home === codexHome ? defaultCodex : new CodexActivity(activity, { home: codexHome })) : options.codex;
      const antigravity = options.antigravity === undefined && defaultSources ? defaultAntigravity : options.antigravity;
      const cursor = options.cursor === undefined && defaultSources ? defaultCursor : options.cursor;
      const agents = options.agents === undefined && defaultSources ? defaultAgents : options.agents;
      const officeProjects = options.officeProjects === undefined && defaultSources ? defaultProjects : options.officeProjects;
      const brainSources = createBrainSources();
      let watchedBrainRoot, brainController, refreshBrainWatches, hygiene, cachedWorkspaces;
      const autoDiscover = options.autoDiscover ?? ((inputs, now) => {
        if (!cachedWorkspaces || now < cachedWorkspaces.at || now - cachedWorkspaces.at >= AGENTS_TTL_MS) {
          cachedWorkspaces = { at: now, entries: discoverWorkspaces(inputs) };
        }
        return cachedWorkspaces.entries;
      });
      function syncBrain(root) {
        if (root === watchedBrainRoot) return;
        watchedBrainRoot = root;
        brainController?.abort();
        hygiene?.close();
        refreshBrainWatches = undefined;
        hygiene = undefined;
        if (!root || !server.httpServer) return;
        const sharedBrain = options.sharedBrain === undefined ? brainSources(root).read : options.sharedBrain;
        const discover = options.discover === undefined ? brainSources(root).discover : options.discover;
        const invalidate = () => { sharedBrain?.invalidate?.(); discover?.invalidate?.(); };
        brainController = new AbortController();
        refreshBrainWatches = watchSources([
          { directory: root, names: new Set(["BRAIN_INDEX.md", "ACTIVE_HANDOFF.md"].map((name) => pathIdentity(name))), sharedBrain: true, invalidate },
          { directory: join(root, "handoffs"), sharedBrain: true, invalidate },
        ], brainController.signal, notify);
        if (options.brainHygiene === undefined && live) hygiene = createBrainHygiene({ root, onChange: notify });
      }
      syncBrain(configuredBrainRoot(options.sharedBrainRoot, configuredProjects(officeProjects, options.now), live));
      const refreshWatches = server.httpServer ? watchSources([
        claudeHome && { directory: resolve(claudeHome, "projects") },
        codexHome && { directory: resolve(codexHome, "sessions"), invalidate: () => codex?.invalidate?.() },
        antigravity?.root && { directory: resolve(antigravity.root, "brain"), invalidate: () => antigravity.invalidate?.() },
        cursor?.root && { directory: resolve(cursor.root, "projects"), cursorRoot: cursor.root, discover: true, invalidate: () => cursor.invalidate?.() },
        agents?.file && { directory: dirname(resolve(agents.file)), name: basename(agents.file), invalidate: () => agents.invalidate?.() },
        officeProjects?.file && { directory: dirname(resolve(officeProjects.file)), name: basename(officeProjects.file), invalidate: () => officeProjects.invalidate?.() },
      ].filter(Boolean), fileController.signal, (nudge) => { refreshBrainWatches?.(); notify(nudge); }, cursor) : undefined;
      const worktrees = options.listWorktrees ?? createWorktreeCache({ onChange: notify, signal: worktreeController.signal });
      const read = (query = {}) => {
        const now = options.now ?? Date.now();
        const config = configuredProjects(officeProjects, now);
        const root = configuredBrainRoot(options.sharedBrainRoot, config, live);
        syncBrain(root);
        const payload = watchProjects({ ...options, now, roots, claudeHome, codexHome, codex, antigravity, cursor, agents,
          officeProjects: () => config, sharedBrainRoot: root, brainSources, autoDiscover, runStarts,
          listWorktrees: worktrees, processSensor: sensor, brainHygiene: options.brainHygiene ?? hygiene, ...query });
        refreshWatches?.(true);
        refreshBrainWatches?.();
        return payload;
      };
      // Each static root gets a head start. Newly discovered roots refresh on their first read.
      if (!options.listWorktrees) {
        const config = configuredProjects(officeProjects, options.now);
        const initialRoots = config.replaceDefaults === true ? config.projects.map(({ root }) => root) : roots.values();
        for (const root of initialRoots) worktrees(root, options.now);
      }

      const reply = (res, code, payload) => {
        res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
        res.end(JSON.stringify(payload));
      };
      const reject = (req, res) => {
        const origin = req.headers.origin;
        if (req.socket.remoteAddress !== "127.0.0.1" || req.headers.host !== host ||
            (origin !== undefined && origin !== `http://${host}`) || req.method !== "GET") {
          reply(res, 403, { error: "Localhost app only." });
          return true;
        }
        const path = (req.url || "").split("?", 1)[0];
        if (path === "/" || path === "") return false;
        reply(res, 404, { error: "Not found." });
        return true;
      };
      const cursorFrom = (req) => {
        const query = new URLSearchParams((req.url || "").split("?")[1] || "");
        return {
          since: /^[0-9]{1,9}$/.test(query.get("since") || "") ? Number(query.get("since")) : undefined,
          epoch: /^[0-9a-f]{12}$/.test(query.get("epoch") || "") ? query.get("epoch") : undefined,
        };
      };
      const stopStream = () => {
        clearInterval(interval);
        clearImmediate(pendingTick);
        interval = pendingTick = undefined;
        nudgePending = false;
        if (!pollLease) sensor?.stop?.();
      };
      const fingerprint = ({ observedAt, ...state }) => JSON.stringify(state);
      const push = (client, payload, key) => {
        const events = watchedEvents(activity, payload.projects, payload.replaceCatalog, client.since, client.epoch);
        const data = { ...payload, activity: { ...payload.activity, events } };
        client.since = payload.activity.cursor;
        client.epoch = payload.activity.epoch;
        client.key = key;
        client.sentAt = Date.now();
        const frame = `event: snapshot\ndata: ${JSON.stringify(data)}\n\n`;
        try {
          client.blocked = client.res.write(frame) === false;
        } catch {
          client.close(true);
        }
      };
      const tick = () => {
        if (closed || !clients.size) return;
        const payload = read();
        const key = fingerprint(payload);
        const now = Date.now();
        for (const client of clients) {
          if (client.blocked) {
            if (now - client.sentAt >= 2 * SSE_HEARTBEAT_MS) client.close(true);
            continue;
          }
          if (key !== client.key || now - client.sentAt >= SSE_HEARTBEAT_MS - SSE_TICK_MS) push(client, payload, key);
        }
      };

      server.middlewares.use("/__izu/stream", (req, res) => {
        if (reject(req, res)) return;
        if (closed || clients.size >= MAX_SSE_CLIENTS) return reply(res, 503, { error: "Watch stream unavailable." });
        const client = { res, ...cursorFrom(req), close: (end = false) => {
          if (!clients.delete(client)) return;
          req.removeListener?.("close", disconnect);
          res.removeListener?.("close", disconnect);
          res.removeListener?.("drain", drain);
          if (end) {
            try {
              if (client.blocked && res.destroy) res.destroy();
              else res.end();
            } catch { /* The transport may already be closed. */ }
          }
          if (!clients.size) stopStream();
        } };
        const disconnect = () => client.close();
        const drain = () => { client.blocked = false; notify(); };
        clients.add(client);
        req.on?.("close", disconnect);
        res.on?.("close", disconnect);
        res.on?.("drain", drain);
        res.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-store",
          Connection: "keep-alive", "X-Accel-Buffering": "no" });
        res.flushHeaders?.();
        const payload = read();
        push(client, payload, fingerprint(payload));
        if (clients.size && !interval) {
          clearTimeout(pollLease);
          pollLease = undefined;
          sensor?.start?.(notify);
          interval = setInterval(tick, SSE_TICK_MS);
          interval.unref();
        }
      });

      server.middlewares.use("/__izu/watch", (req, res) => {
        if (reject(req, res)) return;
        const payload = read(cursorFrom(req));
        if (!closed && !clients.size && server.httpServer && sensor) {
          // Legacy clients poll every 3 seconds. Release sampling shortly after a missed poll.
          if (!pollLease) sensor.start?.(notify);
          clearTimeout(pollLease);
          pollLease = setTimeout(() => { pollLease = undefined; if (!clients.size) sensor.stop?.(); }, POLL_ACTIVE_MS);
          pollLease.unref();
        }
        return reply(res, 200, payload);
      });
      server.httpServer?.on?.("close", () => {
        if (closed) return;
        closed = true;
        fileController.abort();
        brainController?.abort();
        cursor?.close?.();
        worktreeController.abort();
        (options.brainHygiene ?? hygiene)?.close?.();
        clearTimeout(pollLease);
        pollLease = undefined;
        for (const client of clients) client.close(true);
        stopStream();
        sensor?.close?.();
      });
    },
  };
}
