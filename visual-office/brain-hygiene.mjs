import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { join, parse, resolve, sep } from "node:path";
import { sharedBrainRootFromEnv, parseHandoff, parseHandoffTime } from "./shared-brain-reader.mjs";
import { parseIsoTimestamp } from "./src/telemetry-time.mjs";

const TTL_MS = 60_000;
const STALE_MS = 120_000;
const MAX_ACTIVE = 2;
const MAX_HANDOFF_BYTES = 64 * 1024;
const MAX_GITDIR_BYTES = 4096;
const HEAD_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const LABELS = {
  fresh: "Synced", stale: "Commit drift", dirty: "Uncommitted",
  oversized: "Over 60 lines", missing: "Missing handoff", unknown: "Unchecked",
};
const countOrNull = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;

/** Only fixed labels, counts and the short commit ID leave the reader. */
export function classifyBrainHygiene({
  handoffLines, handoffAt, handoffHasHead, headSha, headAt, dirtyCount, aheadCount,
} = {}) {
  handoffLines = countOrNull(handoffLines);
  dirtyCount = countOrNull(dirtyCount);
  aheadCount = countOrNull(aheadCount);
  headSha = typeof headSha === "string" && /^(?:[0-9a-f]{7,12}|[0-9a-f]{40}|[0-9a-f]{64})$/.test(headSha)
    ? headSha.slice(0, 7) : null;
  const result = (status, issues) => ({ status, label: LABELS[status], issues, handoffLines, headSha, dirtyCount, aheadCount });
  if (handoffLines === 0 || !headSha || !Number.isFinite(headAt) || dirtyCount === null) {
    headSha = dirtyCount = aheadCount = null;
    if (handoffLines === 0) return result("missing", ["missing"]);
    handoffLines = null;
    return result("unknown", []);
  }

  const issues = [];
  if (handoffLines === null) issues.push("missing");
  if (handoffLines > 60) issues.push("oversized");
  if (handoffLines !== null && Number.isFinite(handoffAt) && headAt - handoffAt > STALE_MS && !handoffHasHead) issues.push("stale");
  if (dirtyCount > 0) issues.push("dirty");
  if (aheadCount > 0) issues.push("unpushed");
  return result(issues.find((issue) => issue !== "unpushed") ?? "fresh", issues);
}

export const readOnlyGitArgs = ["-c", "core.fsmonitor=false", "-c", "log.showSignature=false", "--no-optional-locks"];
export function readOnlyGitOptions() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)));
  Object.assign(env, {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
    GIT_NO_LAZY_FETCH: "1",
    GIT_TERMINAL_PROMPT: "0",
  });
  return { env, timeout: 2000, maxBuffer: 256 * 1024, windowsHide: true, encoding: "utf8" };
}

function git(execGit, path, signal, ...args) {
  if (signal.aborted) return Promise.resolve(null);
  return new Promise((done) => {
    try {
      execGit("git", [...readOnlyGitArgs, "-C", path, ...args], { ...readOnlyGitOptions(), signal },
        (error, stdout) => done(error || signal.aborted ? null : stdout));
    } catch { done(null); }
  });
}

function localPath(path) {
  if (typeof path !== "string" || /[\x00-\x1f]|^[\\/]{2}|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(path)) return null;
  if (process.platform === "win32") {
    if (!/^[A-Za-z]:[\\/][^<>:"|?*]*$/.test(path) || path.slice(3).split(/[\\/]/).some((part) => /[. ]$/.test(part))) return null;
  } else if (!path.startsWith("/")) return null;
  return resolve(path);
}

// Check parents before descending. Node lstat reports symbolic links and Windows junctions as links.
async function localStat(path, signal) {
  if (!path || signal.aborted) return null;
  const base = parse(path).root;
  let current = base;
  try {
    const parts = path.slice(base.length).split(sep).filter(Boolean);
    for (const part of parts.slice(0, -1)) {
      if (signal.aborted) return null;
      current = join(current, part);
      const info = await lstat(current);
      if (info.isSymbolicLink() || !info.isDirectory()) return null;
    }
    if (signal.aborted) return null;
    const info = await lstat(path);
    return info.isSymbolicLink() ? null : info;
  } catch { return null; }
}

async function readLocalFile(path, expected, limit, signal) {
  if (!expected?.isFile() || expected.size > limit || signal.aborted) return null;
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  let handle;
  try {
    handle = await open(path, flags);
    const info = await handle.stat();
    if (!info.isFile() || info.size > limit || info.dev !== expected.dev || info.ino !== expected.ino) return null;
    const buffer = Buffer.alloc(info.size);
    let offset = 0;
    while (offset < buffer.length) {
      if (signal.aborted) return null;
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) return null;
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (signal.aborted || after.size !== info.size || after.mtimeMs !== info.mtimeMs) return null;
    return { text: buffer.toString("utf8"), mtimeMs: info.mtimeMs };
  } catch { return null; }
  finally { await handle?.close(); }
}

async function inspectGit(path, execGit, signal) {
  if (!path) return null;
  const markerPath = join(path, ".git");
  const marker = await localStat(markerPath, signal);
  if (marker?.isFile()) {
    const pointer = await readLocalFile(markerPath, marker, MAX_GITDIR_BYTES, signal);
    const target = localPath(pointer?.text.match(/^gitdir: ([^\r\n]+)\r?\n?$/)?.[1]);
    if (!(await localStat(target, signal))?.isDirectory()) return null;
  } else if (!marker?.isDirectory()) return null;

  const status = await git(execGit, path, signal, "status", "--porcelain=v2", "--branch", "-uall", "-z",
    "--ahead-behind", "--no-renames", "--ignore-submodules=dirty");
  if (!status?.endsWith("\0")) return null;
  const fields = status.slice(0, -1).split("\0");
  const oid = fields.find((field) => field.startsWith("# branch.oid "))?.slice(13);
  if (!oid && !fields.some((field) => field.startsWith("# branch.head "))) return null;
  const counts = fields.find((field) => field.startsWith("# branch.ab "));
  const aheadCount = counts === undefined ? null : countOrNull(Number(counts.match(/^# branch\.ab \+(\d+) -\d+$/)?.[1]));
  if (counts !== undefined && aheadCount === null) return null;
  const dirtyCount = fields.filter((field) => /^(?:1|2|u|\?) /.test(field)).length;

  const log = await git(execGit, path, signal, "log", "-1", "--format=%H%x1f%cI", "HEAD", "--");
  const [headSha, iso, extra] = log?.trimEnd().split("\x1f") ?? [];
  const headAt = parseIsoTimestamp(iso);
  if (!HEAD_HASH.test(headSha) || !Number.isFinite(headAt) || extra !== undefined || (oid !== undefined && oid !== headSha)) return null;
  return { headSha, headAt, dirtyCount, aheadCount };
}

function handoffTime(text, mtimeMs, headAt) {
  const parsed = parseHandoffTime(parseHandoff(text)?.updated);
  if (!parsed) return mtimeMs;
  const { time, nextDayStart } = parsed;
  // Date-only headers use file mtime for commits on the same local calendar day.
  return nextDayStart !== undefined && headAt >= time && headAt < nextDayStart ? mtimeMs : time;
}

/** Synchronous cache lookup with async handoff metadata checks and at most two active checkout probes. */
export function createBrainHygiene({
  root = sharedBrainRootFromEnv(), onChange, execGit = execFile,
} = {}) {
  const handoffs = localPath(root);
  const entries = new Map();
  const queue = [];
  let active = 0;
  let closed = false;

  function drain() {
    while (!closed && active < MAX_ACTIVE && queue.length) {
      const job = queue.shift();
      if (entries.get(job.name) !== job.entry) continue;
      active++;
      void refresh(job).finally(() => {
        job.entry.pending = false;
        active--;
        drain();
      });
    }
  }

  async function refresh({ name, entry, file, info, stamp, now }) {
    const { signal } = entry.controller;
    let value = classifyBrainHygiene();
    try {
      const handoff = await readLocalFile(file, info, MAX_HANDOFF_BYTES, signal);
      const content = handoff?.text.replace(/^\uFEFF/, "");
      if (content !== undefined && !content.trim()) {
        if ((await localStat(entry.path, signal))?.isDirectory()) value = classifyBrainHygiene({ handoffLines: 0 });
      } else if (handoff || (file && !info)) {
        const state = await inspectGit(entry.path, execGit, signal);
        if (state && handoff) {
          const lines = content.split(/\r\n|[\r\n]/);
          if (lines.at(-1) === "") lines.pop();
          value = classifyBrainHygiene({
            ...state,
            handoffLines: lines.length,
            handoffAt: handoffTime(content, handoff.mtimeMs, state.headAt),
            handoffHasHead: content.toLowerCase().includes(state.headSha.slice(0, 7)),
          });
        } else if (state) {
          value = classifyBrainHygiene(state);
        }
      }
    } catch { /* a failed probe stays unknown */ }
    if (signal.aborted || entries.get(name) !== entry) return;
    entry.checkedAt = now;
    entry.stamp = stamp;
    if (JSON.stringify(entry.value) === JSON.stringify(value)) return;
    entry.value = value;
    try { onChange?.(); } catch { /* notifications do not affect the cached result */ }
  }

  function read(name, checkout, now = Date.now()) {
    if (closed || typeof name !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) return null;
    const path = localPath(checkout);
    const key = process.platform === "win32" ? path?.toLowerCase() : path;
    let entry = entries.get(name);
    if (!entry || entry.key !== key) {
      entry?.controller.abort();
      entry = { path, key, value: null, checkedAt: -Infinity, controller: new AbortController() };
      entries.set(name, entry);
    }
    if (!entry.pending) {
      entry.pending = true;
      const file = handoffs && join(handoffs, "handoffs", name + ".md");
      void localStat(file, entry.controller.signal).then((info) => {
        if (entry.controller.signal.aborted) return;
        const stamp = info ? [info.dev, info.ino, info.mtimeMs, info.size].join(":") : null;
        if (stamp === entry.stamp && now >= entry.checkedAt && now - entry.checkedAt < TTL_MS) {
          entry.pending = false;
          return;
        }
        queue.push({ name, entry, file, info, stamp, now });
        drain();
      });
    }
    return entry.value;
  }
  read.close = () => {
    closed = true;
    for (const entry of entries.values()) entry.controller.abort();
    queue.length = 0;
    entries.clear();
  };
  return read;
}
