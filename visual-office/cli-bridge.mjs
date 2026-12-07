import { execFileSync } from "node:child_process";
import { closeSync, openSync, readSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

// Phase 4A runner allowlist: only the approved runner roots. The watched board projects live in session-watch.mjs
// (watchRoots) and never widen this list. Every root still has to pass verifyGitRoot.
const projects = new Map();
export const projectRoots = projects;
const samePath = (left, right) => typeof left === "string" &&
  normalize(left).toLowerCase() === normalize(right).toLowerCase();
const processProbe = fileURLToPath(new URL("./Test-ClaudeProcess.ps1", import.meta.url));
const powershell = join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
const sessionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function verifiedRoot(project) {
  return verifyGitRoot(projects.get(project));
}

export function verifyGitRoot(root) {
  if (!root || process.platform !== "win32") return;
  try {
    if (!samePath(realpathSync.native(root), root)) return;
    const gitRoot = execFileSync("git.exe", ["-C", root, "rev-parse", "--show-toplevel"], {
      encoding: "utf8", timeout: 2000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (samePath(gitRoot, root)) return root;
  } catch {
    // Fail closed if the configured checkout is unavailable.
  }
}

function files(directory, suffix) {
  try {
    return readdirSync(directory, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith(suffix))
      .map((entry) => join(directory, entry.name));
  } catch {
    return [];
  }
}

function readMetadata(file, registry, transcript) {
  const fd = openSync(file, "r");
  try {
    const bytes = Buffer.alloc(64 * 1024);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    const text = bytes.toString("utf8", 0, count).replace(/^\uFEFF/, "");
    if (registry) return JSON.parse(text);
    if (!transcript) return JSON.parse(text.split("\n", 1)[0]);
    for (const line of text.split("\n").slice(0, 32)) {
      try {
        const record = JSON.parse(line);
        if (record.sessionId && record.cwd) return record;
      } catch {
        // A partial last line is expected while the CLI writes.
      }
    }
  } finally {
    closeSync(fd);
  }
}

function claudeProcessMatches(meta) {
  if (meta.kind !== "interactive" || !Number.isSafeInteger(meta.pid) || meta.pid < 1 ||
      meta.pid > 0xffffffff || typeof meta.procStart !== "string" || !/^\d{17,18}$/.test(meta.procStart)) return false;
  try {
    execFileSync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-File", processProbe,
      "-ProcessId", String(meta.pid), "-CreationStamp", meta.procStart], {
      timeout: 2000, windowsHide: true, stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

export function observeSessions(root, client, selected, {
  claudeHome = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"),
  codexHome = process.env.CODEX_HOME || join(homedir(), ".codex"),
  processMatches = claudeProcessMatches,
} = {}) {
  let candidates;
  if (client === "claude") {
    const projectDirectory = root.replace(/[^a-z0-9_-]/gi, "-");
    candidates = [
      ...files(join(claudeHome, "sessions"), ".json").map((file) => ({ file, registry: true })),
      ...files(join(claudeHome, "projects", projectDirectory), ".jsonl").map((file) => ({ file, transcript: true })),
    ];
  } else {
    const sessions = join(codexHome, "sessions");
    candidates = Array.from({ length: 7 }, (_, index) => {
      const date = new Date();
      date.setDate(date.getDate() - index);
      return files(join(sessions, String(date.getFullYear()),
        String(date.getMonth() + 1).padStart(2, "0"), String(date.getDate()).padStart(2, "0")), ".jsonl");
    }).flat().map((file) => ({ file }));
  }
  const recent = candidates.flatMap((candidate) => {
    try { return [{ ...candidate, mtime: statSync(candidate.file).mtimeMs }]; } catch { return []; }
  }).sort((a, b) => b.mtime - a.mtime).slice(0, 100);
  const observed = new Map();
  for (const { file, mtime, registry, transcript } of recent) {
    try {
      const header = readMetadata(file, registry, transcript);
      const meta = client === "claude" ? header : header?.type === "session_meta" && header.payload;
      if (client === "codex" && meta?.source !== "cli" && meta?.source !== "exec" &&
          !(meta?.source === "vscode" && ["codex-tui", "codex_cli_rs"].includes(meta.originator))) continue;
      const rawId = client === "claude" ? meta?.sessionId : meta?.id ?? meta?.session_id;
      if (typeof rawId !== "string" || !sessionId.test(rawId) || !samePath(meta.cwd, root)) continue;
      const id = rawId.toLowerCase();
      if (selected && selected !== id) continue;
      const state = registry && selected && processMatches(meta) ? "ACTIVE VERIFIED" : "LAST SEEN";
      if (observed.has(id) && state === "LAST SEEN") continue;
      observed.set(id, { id, state, source: registry ? "Claude session registry"
        : transcript ? "Claude transcript" : "Codex session header", lastActivity: new Date(mtime).toISOString(),
        observedAt: new Date().toISOString() });
    } catch {
      // Sessions can disappear or have an incomplete header while being written.
    }
  }
  return selected ? observed.get(selected) ?? { state: "UNKNOWN" } : [...observed.values()].slice(0, 12);
}
