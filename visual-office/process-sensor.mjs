// Read-only Windows sampling. Process arguments and paths are discarded after each classification.
import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { win32 } from "node:path";
import { antigravityModelLane, cleanGeminiModel, isCoreAntigravityModel } from "./antigravity-activity.mjs";
import { createWorkspaceMatcher, fileUriPath } from "./cursor-activity.mjs";
import { cleanModel } from "./src/model-name.mjs";
import { cleanEffort, codexConfigEffort } from "./provider-adapters.mjs";

const SHELLS = ["pwsh", "powershell", "cmd"];
const IDE_HOSTS = new Map([["cursor", "cursor"], ["code", "vscode"], ["antigravity", "antigravity"]]);
const BASE_NAMES = ["claude", "codex", "node", "agy", "cursor-agent", ...IDE_HOSTS.keys(), ...SHELLS];
const QUERY_TIMEOUT_MS = 2500;
const EXIT_TTL_MS = 15 * 60 * 1000;
const LOCATION_FLAGS = new Set(["-C", "--cd", "--add-dir", "--project-config-root"]);
const VALUE_FLAGS = new Set(["-m", "--model", "--input-format", "--output-format", "-c", "--config",
  "--profile", "-s", "--sandbox", "-a", "--ask-for-approval", "-i", "--image", "--enable", "--disable",
  "--settings", "--permission-mode", "--resume", "--session-id", "--effort",
  "--mode", "--print-timeout", "--project", "--agent", "--conversation", "--log-file", "--json-schema"]);
const UTILITY_FLAGS = new Set(["-h", "--help", "-V", "-v", "--version"]);
const CODEX_UTILITIES = new Set(["help", "login", "logout", "mcp", "mcp-server", "app-server", "exec-server", "completion", "features", "debug"]);
const CURSOR_UTILITIES = new Set(["help", "login", "logout", "status", "mcp", "models", "update", "upgrade", "version", "acp"]);
const AGY_UTILITIES = new Set(["models", "help", "login", "logout", "version", "update"]);
const IDE_UTILITIES = new Set([...UTILITY_FLAGS, "--status", "--list-extensions", "--install-extension", "--uninstall-extension", "--update-extensions"]);
const IDE_SWITCHES = new Set(["-n", "--new-window", "-r", "--reuse-window", "-w", "--wait", "--disable-extensions", "--verbose"]);
const IDE_PATH_OPTIONS = new Map([["--user-data-dir", 1], ["--extensions-dir", 1], ["--profile", 1],
  ["-g", 1], ["--goto", 1], ["-d", 2], ["--diff", 2], ["--merge", 4]]);
const CLAUDE_MODEL = /^(?:claude-(?:opus|sonnet|haiku)-[a-z0-9._-]+|opus|sonnet|haiku)$/i;
const CODEX_MODEL = /^(?:gpt-\d+(?:\.\d+)*-[a-z0-9._-]+|o\d+[a-z0-9._-]*)$/i;
const groups = () => ({ claude: [], codex: [], extras: [] });
const baseName = (value) => win32.basename(String(value ?? "")).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, "");
const desktopClaude = /[\\/]windowsapps[\\/]claude_/i;
const desktopCodex = /[\\/]windowsapps[\\/]openai\.codex_/i;
const normalize = (path) => win32.normalize(path.normalize("NFC")).replace(/\\+$/, "").toLowerCase();

// Windows argv quoting: an even run of backslashes before a double quote toggles quoting,
// while an odd run escapes the quote. Single quotes are handled separately for shell scripts.
function argv(command) {
  const text = String(command ?? "");
  const args = [];
  for (let i = 0; i < text.length;) {
    if (/\s/.test(text[i])) { i++; continue; }
    let arg = "";
    let quoted = false;
    while (i < text.length && (quoted || !/\s/.test(text[i]))) {
      const from = i;
      while (text[i] === "\\") i++;
      const slashes = i - from;
      if (text[i] === '"') {
        arg += "\\".repeat(Math.floor(slashes / 2));
        if (slashes % 2) arg += '"';
        else if (quoted && text[i + 1] === '"') { arg += '"'; i++; }
        else quoted = !quoted;
        i++;
      } else {
        arg += "\\".repeat(slashes);
        if (i < text.length && (quoted || !/\s/.test(text[i]))) arg += text[i++];
      }
    }
    args.push(arg);
  }
  return args;
}

function parseArgs(args, cli) {
  const dirs = [];
  const modelFamily = cli === "claude" ? CLAUDE_MODEL : cli === "codex" ? CODEX_MODEL : null;
  let cwd, subcommand, model = null, effort = null, print = false, stream = false, utility = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") break;
    const equals = arg.startsWith("-") ? arg.indexOf("=") : -1;
    const flag = equals >= 0 ? arg.slice(0, equals) : arg;
    if (UTILITY_FLAGS.has(flag)) utility = true;
    if (flag === "-p" || flag === "--print") print = true;
    const cursorWorkspace = cli === "cursor-agent" && flag === "--workspace";
    if (LOCATION_FLAGS.has(flag) || VALUE_FLAGS.has(flag) || cursorWorkspace || (cli === "codex" && flag === "-p")) {
      const value = equals >= 0 ? arg.slice(equals + 1) : args[++i];
      if (flag === "-C" || flag === "--cd" || cursorWorkspace) cwd = value;
      else if (cli !== "cursor-agent" && LOCATION_FLAGS.has(flag) && value) dirs.push(value);
      if (flag === "-m" || flag === "--model") {
        model = cli === "agy" ? cleanGeminiModel(value)
          : typeof value === "string" && modelFamily?.test(value) ? cleanModel(value.toLowerCase()) : null;
      }
      if (cli === "claude" && flag === "--effort") effort = cleanEffort(value);
      if (cli === "codex" && (flag === "-c" || flag === "--config")) effort = codexConfigEffort(value) ?? effort;
      if (flag === "--input-format" && value === "stream-json") stream = true;
    } else if (!arg.startsWith("-")) {
      subcommand ??= arg;
    }
  }
  return { cwd, dirs, subcommand, model, effort, print, stream, utility };
}

function ideProjects(args, workspace, isDirectory, detectWorkspace) {
  const projects = new Set();
  let explicitWorkspace = false;
  const add = (path, knownFolder) => {
    const match = workspace.match(path);
    if (!match && !detectWorkspace) return;
    if (knownFolder ? workspace.isPath(path) : match?.exact || (workspace.isPath(path) && isDirectory(path))) {
      explicitWorkspace = true;
      if (match) projects.add(match.id);
    }
  };
  let positional = true;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      for (const path of args.slice(i + 1)) add(path, false);
      break;
    }
    const equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    if (flag === "--folder-uri" || flag === "--file-uri") {
      const path = fileUriPath(equals < 0 ? args[++i] : arg.slice(equals + 1));
      add(path, flag === "--folder-uri");
    } else if (IDE_PATH_OPTIONS.has(flag)) {
      i += IDE_PATH_OPTIONS.get(flag) - Number(equals >= 0);
    } else if (arg.startsWith("-")) {
      // An unfamiliar option may take a path value (e.g. an editor profile or a data directory).
      if (equals < 0 && !IDE_SWITCHES.has(flag)) positional = false;
    } else if (positional) add(arg, false);
  }
  return { projects, explicitWorkspace };
}

const directoryOnDisk = (path) => {
  try { return statSync(path).isDirectory(); } catch { return false; }
};

function shellPaths(command, cli) {
  const raw = /\s(?:\/c|\/k|-c|-command)\s+([\s\S]+)/i.exec(command ?? "")?.[1].trim();
  if (!raw) return [];
  const args = argv(raw);
  const script = raw.startsWith('"') && args.length === 1 ? args[0] : raw;
  let location;
  const stack = [];
  for (const match of script.matchAll(/(?:"[^"]*"|'[^']*'|[^"';&|\r\n])+/g)) {
    const segment = match[0].trim();
    const cd = /^(cd|chdir|sl|set-location|pushd|push-location)\s+(?:(?:\/d|-literalpath|-path)\s+)?(.+)$/i.exec(segment);
    if (cd) {
      const next = cd[2].trim().replace(/^("|')(.*)\1$/, "$2");
      if (/^push/i.test(cd[1])) stack.push(location);
      location = win32.isAbsolute(next) ? next : location && !/^[~$%]/.test(next) ? win32.resolve(location, next) : undefined;
    } else if (/^(?:popd|pop-location)$/i.test(segment)) location = stack.pop();
    else if (baseName(argv(segment)[0]) === cli) return location ? [location] : [];
  }
  return location ? [location] : [];
}

function creationTime(value) {
  const dmtf = typeof value === "string" && /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})\.(\d{3})\d{3}([+-])(\d{3})$/.exec(value);
  if (dmtf) {
    const [, y, m, d, h, min, s, milli, sign, offset] = dmtf;
    return (Date.parse(`${y}-${m}-${d}T${h}:${min}:${s}.${milli}Z`) - Number(`${sign}${offset}`) * 60_000) || 0;
  }
  const time = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(time) && time > 0 && time <= 8.64e15 ? time : 0;
}

/** Returns only project ids and safe process metadata. */
export function classifyProcesses(records, options) {
  return classifySample(records, options).byProject;
}

function classifySample(records, { roots = new Map(), agents = [], isDirectory = directoryOnDisk } = {}) {
  const byPid = new Map(records.filter((record) => Number.isSafeInteger(record?.ProcessId) && record.ProcessId > 0)
    .map((record) => [record.ProcessId, record]).sort(([a], [b]) => a - b));
  const entries = [...roots].flatMap(([id, paths]) => [paths].flat().filter((path) => typeof path === "string" && path)
    .map((path) => ({ id, path: normalize(path) }))).sort((a, b) => b.path.length - a.path.length);
  const workspace = createWorkspaceMatcher(roots);
  const projectOf = (values, cursor) => {
    let hasPath = false;
    for (const value of values) {
      if (!/^[a-z]:[\\/][^<>:"|?*\r\n]*$/i.test(value)) continue;
      hasPath = true;
      if (cursor) {
        const match = workspace.match(value);
        if (match) return match.id;
        continue;
      }
      const full = normalize(value);
      const entry = entries.find(({ path }) => full === path || full.startsWith(path + "\\"));
      if (entry) return entry.id;
    }
    // null is ambiguous cwd. A definite path outside the watch set is other work.
    return hasPath ? undefined : null;
  };
  const registry = new Map(agents.flatMap((agent) => agent.commandMatch.map((name) => [baseName(name), agent.id])));
  registry.set("agy", "gemini");
  const candidates = new Map();
  const ideHosts = new Set();
  const ideByProject = new Map();
  let cursorHasExplicitWorkspace = false;
  for (const [pid, record] of byPid) {
    const { CommandLine, ExecutablePath } = record;
    const name = baseName(record.Name);
    const [program, ...args] = argv(CommandLine);
    const ide = IDE_HOSTS.get(name);
    if (ide) {
      if (!program || args.some((arg) => /^(?:--type(?:=|$)|--ms-enable-electron-run-as-node$)/.test(arg) ||
          IDE_UTILITIES.has(arg.split("=", 1)[0]) || /(?:^|[\\/])cli\.js$/i.test(arg))) continue;
      ideHosts.add(ide);
      const { projects, explicitWorkspace } = ideProjects(args, workspace, isDirectory, ide === "cursor");
      if (ide === "cursor") cursorHasExplicitWorkspace ||= explicitWorkspace;
      for (const id of projects) {
        if (!ideByProject.has(id)) ideByProject.set(id, new Set());
        ideByProject.get(id).add(ide);
      }
      continue;
    }
    const path = ExecutablePath || program || "";
    if (desktopCodex.test(path) || desktopClaude.test(path)) continue;
    const script = name === "node" ? args.findIndex((arg) => !arg.startsWith("-")) : -1;
    const shim = script >= 0 && /(?:^|[\\/])@openai[\\/]codex[\\/]bin[\\/]codex\.js$/i.test(args[script]);
    const cli = shim ? "codex" : name;
    const cursor = cli === "cursor-agent";
    const extra = cursor ? undefined : registry.get(cli);
    if (cli !== "claude" && cli !== "codex" && !cursor && !extra) continue;
    const options = parseArgs(shim ? args.slice(script + 1) : args, cli);
    if (options.utility || (cli === "claude" && options.stream) ||
        (cli === "codex" && CODEX_UTILITIES.has(options.subcommand)) ||
        (cursor && CURSOR_UTILITIES.has(options.subcommand)) ||
        (cli === "agy" && !options.print && AGY_UTILITIES.has(options.subcommand?.toLowerCase()))) continue;

    const parents = [];
    const seen = new Set([pid]);
    let desktopTab = false;
    const startedAtMs = creationTime(record.CreationDate);
    let childCreated = startedAtMs;
    for (let p = byPid.get(record.ParentProcessId); p && !seen.has(p.ProcessId); p = byPid.get(p.ParentProcessId)) {
      const parentCreated = creationTime(p.CreationDate);
      if (parentCreated > 0 && childCreated > 0 && parentCreated > childCreated) break;
      childCreated = parentCreated;
      seen.add(p.ProcessId);
      if (desktopClaude.test(p.ExecutablePath || argv(p.CommandLine)[0] || "")) desktopTab = true;
      parents.push(p);
    }
    if (cli === "claude" && desktopTab) continue;
    // Positional arguments may be prompt text. For agy, only distinct watched --add-dir projects count.
    const agyDirs = cli === "agy" && options.dirs.length > 0;
    const matched = agyDirs ? new Set(options.dirs.map((dir) => projectOf([dir], false)).filter((id) => id != null)) : null;
    let project = options.cwd ? projectOf([options.cwd], cursor) : projectOf(options.dirs, cursor);
    if (matched?.size === 1) project = matched.values().next().value;
    else if (matched && (matched.size > 1 || !options.cwd)) project = null;
    for (const parent of parents) {
      if (project !== null || matched?.size > 1) break;
      if (!SHELLS.includes(baseName(parent.Name))) continue;
      let paths = shellPaths(parent.CommandLine, cli);
      if (options.cwd) {
        paths = paths.filter((path) => win32.isAbsolute(path) && !/^[~$%]/.test(options.cwd))
          .map((path) => win32.resolve(path, options.cwd));
      }
      project = projectOf(paths, cursor);
    }
    if (project === null && matched?.size === 0) project = projectOf(options.dirs, false);
    const agyLane = cli === "agy" && options.model && !isCoreAntigravityModel(options.model) ? antigravityModelLane(options.model) : null;
    const model = cli === "agy" && !isCoreAntigravityModel(options.model) ? agyLane?.model ?? null : options.model;
    const mode = ((cli === "claude" || cursor || cli === "agy") && options.print) || (cursor && options.subcommand === "exec") ? "headless"
      : cli === "codex" && ["exec", "e"].includes(options.subcommand) ? "exec" : "cli";
    candidates.set(pid, { project, shim, parentPid: parents[0]?.ProcessId, group: cursor ? "cursor" : extra ? "extras" : cli,
      process: { target: cursor ? "cursor" : agyLane ? agyLane.id : extra ?? cli, mode, model, startedAtMs, pid,
        ...(options.effort ? { effort: options.effort } : {}) } });
  }
  for (const candidate of [...candidates.values()]) {
    if (candidate.shim || candidate.group !== "codex") continue;
    const parent = candidates.get(candidate.parentPid);
    if (!parent?.shim) continue;
    if (candidate.project === null) candidate.project = parent.project;
    candidate.process.model ??= parent.process.model;
    if (!candidate.process.effort && parent.process.effort) candidate.process.effort = parent.process.effort;
    if (parent.process.mode === "exec") candidate.process.mode = "exec";
    candidates.delete(candidate.parentPid);
  }
  const byProject = new Map();
  const unattributed = new Set();
  for (const { project, group, process } of candidates.values()) {
    if (project === null && process.mode !== "cli") unattributed.add(group);
    if (project == null) continue;
    if (!byProject.has(project)) byProject.set(project, groups());
    (byProject.get(project)[group] ??= []).push(process);
  }
  return { byProject, unattributed, ideHosts, ideByProject, cursorHasExplicitWorkspace };
}

function queryProcesses(run, agents) {
  const names = new Set([...BASE_NAMES, ...agents.flatMap((agent) => agent.commandMatch.map(baseName))]);
  const filter = [...names].filter((name) => /^[a-z0-9][a-z0-9._-]{0,31}$/.test(name)).map((name) => `Name = '${name}.exe'`).join(" OR ");
  const command = `$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); ` +
    `$records = @(Get-CimInstance Win32_Process -Filter "${filter}" | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine,` +
    `@{Name='CreationDate';Expression={if ($_.CreationDate) {$_.CreationDate.ToUniversalTime().ToString('o')}}}); ` +
    `ConvertTo-Json -InputObject $records -Compress`;
  return new Promise((resolve, reject) => {
    run("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command],
      { windowsHide: true, timeout: QUERY_TIMEOUT_MS, maxBuffer: 1024 * 1024 }, (error, stdout) => {
        if (error) return reject(error);
        try {
          const data = JSON.parse(String(stdout));
          const records = Array.isArray(data) ? data : [data];
          if (records.some((record) => !Number.isSafeInteger(record?.ProcessId) || typeof record.Name !== "string")) throw new Error("Invalid process sample");
          resolve(records);
        } catch (error) { reject(error); }
      });
  });
}

const MIN_NUDGE_MS = 400;

export function createProcessSensor({ platform = process.platform, refreshMs = 1500, exec = execFile, clock = Date.now } = {}) {
  let snapshot = { available: false, checkedAt: 0, stale: true, byProject: new Map(), seenExit: new Map(),
    ideHosts: new Set(), ideByProject: new Map(), cursorHasExplicitWorkspace: false };
  let unattributed = new Set();
  let inputs = { roots: new Map(), agents: [] };
  let scope = "", sampledScope = "", attemptedScope = "";
  let inFlight, timer, onChange;
  let attemptedAt = -Infinity;
  let closed = false;
  const fingerprint = () => JSON.stringify([snapshot.available, sampledScope, [...snapshot.byProject], [...snapshot.seenExit], [...unattributed],
    [...snapshot.ideHosts].sort(), [...snapshot.ideByProject].map(([id, ides]) => [id, [...ides].sort()]), snapshot.cursorHasExplicitWorkspace]);
  const schedule = () => {
    if (!onChange || inFlight || timer || closed || platform !== "win32") return;
    timer = setTimeout(() => { timer = undefined; refresh(); }, Math.max(0, attemptedAt + refreshMs - clock()));
    timer.unref();
  };
  const refresh = (nudged = false) => {
    if (closed || platform !== "win32" || inFlight) return;
    const now = clock();
    if (nudged) {
      if (now - attemptedAt < MIN_NUDGE_MS) return;
    } else if (attemptedScope === scope && now - attemptedAt < refreshMs) {
      schedule();
      return;
    }
    clearTimeout(timer);
    timer = undefined;
    attemptedAt = now;
    attemptedScope = scope;
    const sampledInputs = inputs;
    const key = scope;
    const before = fingerprint();
    inFlight = queryProcesses(exec, sampledInputs.agents).then((records) => {
      if (closed) return;
      const checkedAt = clock();
      const classified = classifySample(records, sampledInputs);
      unattributed = classified.unattributed;
      const current = new Map(records.map((record) => [record?.ProcessId, creationTime(record?.CreationDate)]));
      const seenExit = new Map();
      for (const id of new Set([...snapshot.seenExit.keys(), ...snapshot.byProject.keys()])) {
        const exits = groups();
        for (const group of [...Object.keys(exits), "cursor"]) {
          const groupExits = (snapshot.seenExit.get(id)?.[group] ?? []).filter((entry) => checkedAt - entry.exitedAtMs <= EXIT_TTL_MS);
          for (const old of snapshot.byProject.get(id)?.[group] ?? []) {
            const started = current.get(old.pid);
            if (started === undefined || (started && old.startedAtMs && started !== old.startedAtMs)) groupExits.push({ ...old, exitedAtMs: checkedAt });
          }
          if (group !== "cursor" || groupExits.length) exits[group] = groupExits;
        }
        if (Object.values(exits).some((list) => list.length)) seenExit.set(id, exits);
      }
      sampledScope = key;
      snapshot = { available: true, checkedAt, stale: false, byProject: classified.byProject, seenExit,
        ideHosts: classified.ideHosts, ideByProject: classified.ideByProject, cursorHasExplicitWorkspace: classified.cursorHasExplicitWorkspace };
    }).catch(() => {
      snapshot = { ...snapshot, available: false, stale: true };
    }).finally(() => {
      inFlight = undefined;
      if (before !== fingerprint()) onChange?.();
      schedule();
    });
  };
  const stop = () => {
    onChange = undefined;
    clearTimeout(timer);
    timer = undefined;
  };
  return {
    supported: platform === "win32",
    read({ roots, agents }) {
      if (platform !== "win32") return { ...snapshot };
      const key = JSON.stringify([[...roots], agents.map(({ id, commandMatch }) => [id, commandMatch])]);
      if (key !== scope) { scope = key; inputs = { roots, agents }; }
      refresh();
      return { ...snapshot, stale: snapshot.stale || sampledScope !== scope || clock() - snapshot.checkedAt >= refreshMs + QUERY_TIMEOUT_MS };
    },
    canConfirm(group) { return platform === "win32" && !unattributed.has(group); },
    nudge() { refresh(true); },
    start(notify) { onChange = notify; schedule(); },
    stop,
    close() { closed = true; stop(); },
  };
}
