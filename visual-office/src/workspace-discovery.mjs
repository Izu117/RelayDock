import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { linkFreeStat } from "./link-free-stat.mjs";
import { localWorkspace, windowsWorkspace } from "./workspace-path.mjs";

const MAX_WORKSPACES = 8;
const MAX_ENTRIES_PER_DIR = 2048;
const MAX_SESSION_FILES = 8192;
const MAX_SESSION_HEADS = 256;
const HEAD_BYTES = 16 * 1024;
const windows = process.platform === "win32";
const nativePath = (path) => windowsWorkspace(path) === windows && localWorkspace(path);
export const workspaceKey = (path) => windowsWorkspace(path) ? path.replace(/\//g, "\\").toLowerCase() : path;

function entries(directory) {
  let handle;
  const found = [];
  try {
    // Do not follow symlinks or junctions in the session tree.
    if (!lstatSync(directory).isDirectory()) return found;
    handle = opendirSync(directory);
    for (let i = 0; i < MAX_ENTRIES_PER_DIR; i++) {
      const entry = handle.readSync();
      if (!entry) break;
      found.push(entry);
    }
  } catch { /* A missing or unreadable session directory is normal. */ }
  finally { handle?.closeSync(); }
  return found;
}

function* claudeDirs(root) {
  for (const entry of entries(root)) if (entry.isDirectory()) yield join(root, entry.name);
}

function* codexDirs(root, depth = 0) {
  const pattern = depth === 0 ? /^\d{4}$/ : /^\d{2}$/;
  const dated = entries(root).filter((entry) => entry.isDirectory() && pattern.test(entry.name));
  dated.sort((a, b) => b.name.localeCompare(a.name));
  for (const entry of dated.slice(0, depth === 0 ? 2 : depth === 1 ? 4 : 31)) {
    const path = join(root, entry.name);
    if (depth === 2) yield path;
    else yield* codexDirs(path, depth + 1);
  }
}

function sessionFiles(directories, provider) {
  const files = [];
  for (const directory of directories) {
    for (const entry of entries(directory)) {
      if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
      const path = join(directory, entry.name);
      try {
        const stat = lstatSync(path);
        if (stat.isFile()) files.push({ path, stat, provider });
      } catch { /* The file may have disappeared since listing. */ }
      if (files.length >= MAX_SESSION_FILES) return files;
    }
  }
  return files;
}

function cwdIn(bytes, provider, { cutStart = false, cutEnd = false } = {}) {
  const text = bytes.toString("utf8").replace(/^\uFEFF/, "");
  const lines = text.split("\n");
  if (cutStart) lines.shift();
  if (cutEnd && !text.endsWith("\n")) lines.pop();
  for (const line of lines) {
    if (!line.includes('"cwd"')) continue;
    try {
      const record = JSON.parse(line);
      if (provider === "codex" && record?.type !== "session_meta") continue;
      const cwd = provider === "claude" ? record?.cwd : record.payload?.cwd;
      if (typeof cwd === "string") return cwd;
    } catch { /* An incomplete or malformed line carries no workspace metadata. */ }
  }
  return null;
}

function sessionCwd({ path, stat, provider, allowTail = false }) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | (windows ? 0 : (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino) return null;
    const buffer = Buffer.alloc(HEAD_BYTES);
    const count = readSync(fd, buffer, 0, buffer.length, 0);
    const cwd = cwdIn(buffer.subarray(0, count), provider, { cutEnd: count < opened.size });
    if (cwd || !allowTail || opened.size <= buffer.length) return cwd;
    // Once the workspace is known, a recent complete record can verify an older or oversized transcript head.
    const start = opened.size - buffer.length;
    const tailCount = readSync(fd, buffer, 0, buffer.length, start);
    if (tailCount > 0) {
      return cwdIn(buffer.subarray(0, tailCount), provider, { cutStart: true, cutEnd: true });
    }
  } catch { /* An unavailable session contributes no workspace. */ }
  finally { if (fd !== undefined) closeSync(fd); }
  return null;
}

export const readClaudeSessionCwd = (path, stat) => sessionCwd({ path, stat, provider: "claude", allowTail: true });

export function existingWorkspace(path, userHome = workspaceKey(homedir())) {
  const root = nativePath(path);
  if (!root || !linkFreeStat(root)?.isDirectory()) return null;
  try {
    const real = nativePath(realpathSync.native(root));
    if (!real || workspaceKey(real) === userHome) return null;
    return { root, key: workspaceKey(real) };
  } catch { return null; }
}

/** Watch-only workspace metadata, in descending transcript mtime order. */
export function discoverWorkspaces({
  claudeHome = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
  codexHome = process.env.CODEX_HOME || join(homedir(), ".codex"),
  cwd = process.cwd(), limit = MAX_WORKSPACES,
} = {}) {
  const files = [
    ...(claudeHome ? sessionFiles(claudeDirs(join(claudeHome, "projects")), "claude") : []),
    ...(codexHome ? sessionFiles(codexDirs(join(codexHome, "sessions")), "codex") : []),
  ].sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs || a.path.localeCompare(b.path));
  const userHome = workspaceKey(homedir());
  const seen = new Set();
  const found = [];
  const cap = Number.isInteger(limit) ? Math.max(1, Math.min(limit, MAX_WORKSPACES)) : MAX_WORKSPACES;
  for (const file of files.slice(0, MAX_SESSION_HEADS)) {
    const entry = existingWorkspace(sessionCwd(file), userHome);
    if (!entry || seen.has(entry.key)) continue;
    seen.add(entry.key);
    found.push(entry);
    if (found.length === cap) break;
  }
  if (!found.length) {
    const fallback = existingWorkspace(cwd, userHome);
    if (fallback) found.push(fallback);
  }
  return found.map(({ root, key }) => {
    const name = basename(root).normalize("NFC").replace(/[^\p{L}\p{M}\p{N} ._()-]+/gu, " ")
      .replace(/^[^\p{L}\p{N}]+/u, "").trim().slice(0, 48).replace(/[\uD800-\uDBFF]$/, "") || "Workspace";
    const slug = basename(key).normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    const prefix = (slug || "workspace").slice(0, 19).replace(/-$/, "");
    // A hash of the canonical path keeps identities stable as similarly named workspaces enter or leave the catalog.
    const suffix = createHash("sha256").update(key).digest("hex").slice(0, 12);
    return { id: `${prefix}-${suffix}`, name, root };
  });
}
