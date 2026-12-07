// Read-only Shared Brain source for the work board (Packet 2). Reads the router row of each watched project in
// ACTIVE_HANDOFF.md and a few bounded sections of its handoffs/<Project>.md. Nothing is written, no model is called,
// and every string is sanitized before it leaves this module. Any failure returns { available: false } or a null
// project entry; it never throws, so /__izu/watch keeps serving the live watcher fields.
import { closeSync, constants, fstatSync, openSync, readSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { linkFreeStat } from "./src/link-free-stat.mjs";
import { parseIsoTimestamp } from "./src/telemetry-time.mjs";
import { localWorkspace, windowsWorkspace } from "./src/workspace-path.mjs";

export { safeWorkspace } from "./src/workspace-path.mjs";
export const DEFAULT_ROOT = null;
export const sharedBrainRootFromEnv = () => process.env.RELAYDOCK_SHARED_BRAIN_ROOT || process.env.IZU_SHARED_BRAIN_ROOT || DEFAULT_ROOT;
// Board key -> Shared Brain project name (the file name under handoffs/ and the router's snapshot link).
export const BRAIN_PROJECTS = new Map();
export const MAX_ITEMS = 3;
export const MAX_ITEM = 160;
export const MAX_STATUS = 220;
const MAX_BYTES = 64 * 1024;
const CACHE_MS = 8000;
const REDACTED = "[redacted]";
const PRIVATE_PATH = "[private path]";
// Built from parts so this file never carries the literal protected names.
const PRIVATE_MARKERS = ["_" + "private", "pha10_" + "decode"];
// A raw line longer than this is dropped before any parsing: never scanned, never cut mid-secret.
export const MAX_RAW_LINE = 2048;
const PATH_END = new Set(["|", ";", ",", "]", "`", '"', "'", "\n", "\r"]);
const PATH_START = new Set([...PATH_END, "(", ")", "["]);
const DRIVE_ROOT = /(?<![A-Za-z\\/])(?:(?:\\{2,}|\/\/)\?[\\/]+)?[A-Za-z]:[\\/]+/.source;
const NETWORK_ROOT = /(?<![\w:\\/])(?:\\{2,}|\/\/)(?=[^\\/\s])/.source;
const HOME_ROOT = /(?<![\w\\/~.-])(?:~[\\/]|\/(?:home|users)\/)/.source;
const UNC_HOST = /(?:\?[\\/]+UNC[\\/]+)?[^\\/\s()[\]"'\x60|;,<>]+[\\/]+/.source;
const UNC_SHARE = /(?:[^\\/\r\n[\]"'\x60|;,<>]+[\\/]+)?/.source;
const PROFILE_ROOT = [
  String.raw`${DRIVE_ROOT}users[\\/]+`,
  String.raw`${NETWORK_ROOT}${UNC_HOST}${UNC_SHARE}(?:users|home)[\\/]+`,
  HOME_ROOT,
].join("|");
const PATH_ROOT = new RegExp([DRIVE_ROOT, NETWORK_ROOT, HOME_ROOT].join("|"), "gi");
const PRIVATE_PATH_HIT = new RegExp([`(?<profile>${PROFILE_ROOT})`, ...PRIVATE_MARKERS].join("|"), "gi");
const QUOTE = /["'\x60]/;

function quotedEnd(text, start, quote, depth) {
  let slashes = 0;
  for (let at = start; at < text.length; at += 1) {
    const char = text[at];
    if (char === "\r" || char === "\n") return at;
    if (char === "\\") {
      slashes += 1;
      continue;
    }
    // At this encoding depth a delimiter has n slashes. Each literal slash pair adds 2(n + 1).
    if (char === quote && slashes % (2 * (depth + 1)) === depth) return at;
    slashes = 0;
  }
  return text.length;
}

function pathDelimiter(text, at) {
  const char = text[at];
  // Punctuation glued to the next component can still belong to the path.
  const next = text[at + 1] ?? "";
  if (char === ";" || char === ",") return !/\S/.test(next);
  if (char === "'") return !/[^\s|;,)\]"\x60]/.test(next);
  return PATH_END.has(char);
}

function pathEnd(text, start) {
  const quote = text[start - 1] ?? "";
  if (QUOTE.test(quote)) {
    let open = start - 1;
    while (open > 0 && text[open - 1] === "\\") open -= 1;
    const depth = start - 1 - open;
    const end = quotedEnd(text, start, quote, depth);
    return text[end] === quote ? end - depth : end;
  }

  let parens = 0;
  let brackets = 0;
  let end = start;
  for (; end < text.length; end += 1) {
    const char = text[end];
    if (char === "(") parens += 1;
    else if (char === ")" && parens > 0) parens -= 1;
    else if (char === "[") brackets += 1;
    else if (char === "]" && brackets > 0) brackets -= 1;
    else if (char === ")" || pathDelimiter(text, end)) break;
  }
  return end;
}

/**
 * Scan for profile roots and private markers, then redact their paths from the root (or relative token start).
 * Quoted paths keep their matching wrapper. Unquoted paths may contain balanced brackets and parentheses.
 */
function redactPaths(text) {
  let out = "";
  let done = 0;
  for (const match of text.matchAll(PRIVATE_PATH_HIT)) {
    const hit = match.index;
    if (hit < done) continue;
    let start = hit;
    let end;
    if (!match.groups.profile) {
      let segment = hit;
      while (segment > done && !pathDelimiter(text, segment - 1)) segment -= 1;
      for (const root of text.slice(segment, hit + 1).matchAll(PATH_ROOT)) start = segment + root.index;
      // A root in a preceding parenthesized phrase may end before this marker.
      if (start !== hit) end = pathEnd(text, start);
      if (end === undefined || end <= hit) {
        start = hit;
        while (start > done && !PATH_START.has(text[start - 1]) && !/\s/.test(text[start - 1])) start -= 1;
        end = undefined;
      }
    }
    out += text.slice(done, start) + PRIVATE_PATH;
    done = end ?? pathEnd(text, start);
  }
  return out + text.slice(done);
}

const SECRET_KEY = /^(?:authorization|password|passwd|pwd|token|secret|api[_-]?key|account[_-]?id|database[_-]?id)$/i;
// Consume each slash run once, including runs that do not end in a quote.
const KEYED_SECRET_START = /\\+["'\x60]?|["'\x60]|(?<!\w)(?:password|passwd|pwd|token|secret|api[_-]?key|account[_-]?id|database[_-]?id)[ \t]*[:=][ \t]*/gi;
const QUOTED_KEY_CHAR = /[a-z_-]/i;
const UNICODE_KEY_ESCAPE = /u00([2-7][0-9a-f])/iy;
const KEY_SEPARATOR = /[ \t]*[:=][ \t]*/y;
const UNQUOTED_SECRET_END = /[|;,)\]\r\n]/;

function backslashEnd(text, at) {
  while (text[at] === "\\") at += 1;
  return at;
}

function quotedKeyValueStart(text, at, opening) {
  let key = "";
  // Authorization is the longest recognized key. Keep source offsets while decoding each candidate.
  for (let length = 0; length < "authorization".length; length += 1) {
    if (QUOTED_KEY_CHAR.test(text[at] ?? "")) {
      key += text[at++];
      continue;
    }
    if (text[at] !== "\\") break;
    const end = backslashEnd(text, at);
    const slashes = end - at;
    // An escaped backslash in the key needs one more slash than the encoded quote.
    if (slashes !== 1 && slashes !== opening.length) break;
    UNICODE_KEY_ESCAPE.lastIndex = end;
    const escape = UNICODE_KEY_ESCAPE.exec(text);
    if (!escape) break;
    key += String.fromCharCode(Number.parseInt(escape[1], 16));
    at = UNICODE_KEY_ESCAPE.lastIndex;
  }
  if (!SECRET_KEY.test(key) || !text.startsWith(opening, at)) return -1;
  KEY_SEPARATOR.lastIndex = at + opening.length;
  return KEY_SEPARATOR.test(text) ? KEY_SEPARATOR.lastIndex : -1;
}

function secretValueEnd(text, start) {
  const opening = backslashEnd(text, start);
  const quote = text[opening] ?? "";
  if (QUOTE.test(quote)) {
    const end = quotedEnd(text, opening + 1, quote, opening - start);
    return text[end] === quote ? end + 1 : end;
  }
  let end = start;
  while (end < text.length && !UNQUOTED_SECRET_END.test(text[end])) end += 1;
  return end;
}

function redactKeyedSecrets(text) {
  let out = "";
  let done = 0;
  for (let match; (match = KEYED_SECRET_START.exec(text)); ) {
    let start = KEYED_SECRET_START.lastIndex;
    if (QUOTE.test(match[0].at(-1))) {
      start = quotedKeyValueStart(text, start, match[0]);
      if (start < 0) continue;
    } else if (match[0][0] === "\\") continue;
    out += text.slice(done, match.index) + REDACTED;
    done = secretValueEnd(text, start);
    KEYED_SECRET_START.lastIndex = done;
  }
  return out + text.slice(done);
}

/**
 * Any address with a local part and a domain, dotted or not (user@localhost), including a quoted local part
 * ("jane doe"@corp): found by index, not by a backtracking pattern.
 */
function redactEmails(text) {
  let out = "";
  let done = 0;
  for (let at = text.indexOf("@"); at >= 0; at = text.indexOf("@", at + 1)) {
    if (at < done) continue;
    let start = at;
    if (text[at - 1] === '"') {
      // Bounded look-back for the opening quote on the same line.
      const open = text.lastIndexOf('"', at - 2);
      if (open >= done && at - open <= 130 && !/[\r\n]/.test(text.slice(open, at))) start = open;
    }
    if (start === at) while (start > done && /[\w.+-]/.test(text[start - 1])) start -= 1;
    let end = at + 1;
    if (start === at || !/[A-Za-z0-9]/.test(text[end] ?? "")) continue;
    while (end < text.length && /[\w.-]/.test(text[end])) end += 1;
    while (text[end - 1] === "." || text[end - 1] === "-") end -= 1;
    out += text.slice(done, start) + REDACTED;
    done = end;
  }
  return out + text.slice(done);
}

/** Removes secrets, emails, UUIDs, long keys and private paths; collapses whitespace. Linear in the input length. */
export function sanitize(text) {
  // Keyed secrets go first, so a path redaction can never consume the key and strand its value.
  // A quoted value is redacted whole, spaces included; an unquoted one up to the next delimiter, since its end is ambiguous.
  // An Authorization header value (Basic, Digest, Bearer or any scheme) is redacted to the end of its line.
  const keyed = redactKeyedSecrets(String(text).replace(/\bAuthorization[ \t]*[:=][^\r\n]*/gi, REDACTED));
  return redactEmails(redactPaths(keyed))
    .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{4,}/g, REDACTED)
    .replace(/\b(?:gh[pousr]_|github_pat_|glpat-|npm_|xox[abprs]-|AKIA|ASIA|AIDA|AROA)[A-Za-z0-9_-]{4,}/g, REDACTED)
    .replace(/\bBearer[ \t]+[A-Za-z0-9._~+/=-]+/gi, REDACTED)
    // Bare Basic credentials can be all letters. The length floor still preserves "Basic setup".
    .replace(/\bBasic[ \t]+[A-Za-z0-9+/=]{8,}/g, REDACTED)
    .replace(/\bDigest[ \t]+\w+=[^\r\n]*/g, REDACTED)
    // Anywhere, so a prefixed id (session_0f1e…, run-0f1e…) is still caught.
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, REDACTED)
    .replace(/\b[0-9a-f]{32,}\b/gi, REDACTED)
    .replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, REDACTED)
    .replace(/\s+/g, " ")
    .trim();
}

const cap = (text, max) => (text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text);

/** Markdown inline syntax to plain text: links keep their label, emphasis and code marks are dropped. */
function plain(text) {
  return String(text)
    .replace(/!?\[([^[\]\n]{0,300})\]\([^()\n]{0,500}\)/g, "$1")
    .replace(/\*\*|__|`/g, "");
}

// Sanitized before and after the markdown pass, so stripping a mark can never reveal a redactable token.
const clean = (text, max) => cap(sanitize(plain(sanitize(text))), max);

function readBounded(file) {
  const expected = linkFreeStat(file);
  if (!expected?.isFile()) throw new Error("Shared Brain file is unavailable");
  const flags = constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const fd = openSync(file, flags);
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino) {
      throw new Error("Shared Brain file changed before it could be read");
    }
    const { size, mtimeMs } = opened;
    const buffer = Buffer.alloc(Math.min(size, MAX_BYTES));
    const count = readSync(fd, buffer, 0, buffer.length, 0);
    return { text: buffer.toString("utf8", 0, count).replace(/^\uFEFF/, ""), mtimeMs };
  } finally {
    closeSync(fd);
  }
}

/** Lines of a bounded file; an over-long line is dropped whole. */
const rawLines = (markdown) => String(markdown).split(/\r?\n/).filter((line) => line.length <= MAX_RAW_LINE);

/**
 * Router rows keyed by Shared Brain project name. A row with a snapshot link (handoffs/<Name>.md) is keyed by the link only;
 * if its first cell names a different known project, the row contradicts itself and is dropped. Without a link, the first cell.
 */
export function parseRouter(markdown, known = BRAIN_PROJECTS.values()) {
  const names = new Set([...known].map((name) => name.toLowerCase()));
  const rows = new Map();
  for (const line of rawLines(markdown)) {
    if (!/^\s*\|/.test(line)) continue;
    const cells = line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
    if (cells.length < 3 || cells.every((cell) => /^:?-{3,}:?$/.test(cell))) continue;
    const linked = cells[1].match(/\(handoffs\/([^)/\\]{1,80})\.md\)/)?.[1];
    const first = plain(cells[0]).trim();
    if (linked && names.has(first.toLowerCase()) && first.toLowerCase() !== linked.toLowerCase()) continue;
    const status = clean(cells.slice(2).join(" | "), MAX_STATUS);
    const name = linked || first;
    if (status && name && !rows.has(name)) rows.set(name, status);
  }
  return rows;
}

const SECTION_KINDS = [
  ["nextSteps", /bước\s+(?:tiếp|kế)|next\s*step/i],
  ["gates", /cổng|chờ\s+owner|pending\s+gate|\bgates?\b|còn\s+mở|blocker/i],
  ["summary", /trạng\s+thái|tóm\s+tắt|summary|\bstatus\b|hiện\s+hành/i],
];
const LIST_ITEM = /^( {0,1})(?:[-*+]|\d+[.)])\s+(.+)$/;
const LABEL = /^\*{0,2}([^:*]{1,30}?)\*{0,2}\s*:\s*\*{0,2}\s*(.*)$/;
// Capture clock and offset attempts with the date so validation cannot accept a shorter prefix.
const HEADER_TOKEN_CHAR = /[^\s"'`*(),;\[\]]/.source;
// A separated plus can still signal a malformed offset, while a spaced dash can introduce prose.
const HEADER_TIME_ATTEMPT = /T?\d{1,2}:|[+-][A-Za-z0-9]|(?:Z|UTC|GMT)(?![A-Za-z])|\+[^\S\r\n]+\d/.source;
const HANDOFF_HEADER_TIME = new RegExp(
  String.raw`(?<![^\s"'\x60*(\[])\d{4}-\d{2}-\d{2}${HEADER_TOKEN_CHAR}*` +
  String.raw`(?:[^\S\r\n]+(?=${HEADER_TIME_ATTEMPT})${HEADER_TOKEN_CHAR}+)*`,
  "i",
);

function isNoGate(item) {
  return /^(?:không\s+có|chưa\s+có|none|n\/a|—|-|0)\s*[.;:]?$/i.test(item)
    || /^(?:không\s+có|chưa\s+có)\s+(?:cổng(?:\s+(?:chặn|đang\s+chờ|chờ|mở|nào))?|blocker)(?:[\s.;:,]|$)/i.test(item)
    || /^no\s+(?:(?:pending|blocking|open)\s+)?(?:gates?|blockers?)(?:[\s.;:,]|$)/i.test(item);
}

function items(lines, exclude) {
  const list = [];
  for (const line of lines) {
    const match = line.match(LIST_ITEM);
    if (match) list.push(match[2]);
  }
  const source = list.length ? list : lines.filter((line) => line.trim() && !/^\s*(?:\||>|```|[-*+]\s)/.test(line));
  return source.map((text) => clean(text, MAX_ITEM)).filter((item) => item && !exclude?.(item)).slice(0, MAX_ITEMS);
}

/**
 * Bounded sections of one handoff file: header date, summary, pending gates and next steps (each at most 3 items).
 * Fenced code blocks are skipped. Returns null when nothing is recognized (no title, no known section, no metadata label),
 * so a garbage file never yields a date or an empty "no gates" claim.
 */
export function parseHandoff(markdown) {
  const preamble = [];
  const sections = {};
  let current = preamble;
  let titled = false;
  let fence = null;
  for (const line of rawLines(markdown)) {
    const mark = line.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (fence) {
      if (mark && mark[0] === fence[0] && mark.length >= fence.length) fence = null;
      continue;
    }
    if (mark) { fence = mark; continue; }
    const heading = line.match(/^#{2,6}\s+(.+?)\s*#*\s*$/);
    if (heading) {
      const kind = SECTION_KINDS.find(([, pattern]) => pattern.test(heading[1]))?.[0];
      current = kind && !sections[kind] ? (sections[kind] = []) : [];
      continue;
    }
    if (/^#\s+\S/.test(line)) { titled = true; continue; }
    current.push(line);
  }
  let updated = null;
  let status = null;
  let labeled = false;
  const rest = [];
  for (const line of preamble) {
    const item = line.match(LIST_ITEM)?.[2] ?? line;
    const label = item.match(LABEL);
    const name = label?.[1].trim().toLowerCase();
    if (name && /^(cập nhật|updated(at)?|last updated)$/.test(name)) {
      labeled = true;
      updated ??= label[2].match(HANDOFF_HEADER_TIME)?.[0].replace(/\.$/, "") ?? null;
    } else if (name && /^(trạng thái|status|tóm tắt|summary)$/.test(name)) {
      labeled = true;
      status ??= "- " + label[2];
    } else if (!name || !/^(workspace|nhánh|branch)$/.test(name)) {
      rest.push(line);
    } else {
      labeled = true;
    }
  }
  if (!titled && !labeled && !Object.keys(sections).length) return null;
  const summary = sections.summary ? items(sections.summary) : items(status ? [status] : rest.filter((line) => LIST_ITEM.test(line)));
  return { updated, summary, gates: items(sections.gates ?? [], isNoGate), nextSteps: items(sections.nextSteps ?? []) };
}

// setFullYear preserves years 0000–0099, which the multi-argument Date constructor maps to 1900–1999.
function localMidnight(year, month, day) {
  const date = new Date(2000, 0, 1);
  date.setFullYear(year, month - 1, day);
  return date;
}

/** A validated handoff timestamp, with both local day boundaries when the header contains only a date. */
export function parseHandoffTime(header) {
  const parts = header?.match(/^(\d{4})-(\d{2})-(\d{2})(?:(?:T|[^\S\r\n]+)(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:[^\S\r\n]*(Z|[+-]\d{2}:?\d{2}))?)?$/);
  if (!parts) return null;
  const [, y, m, d, hh, mm = "00", ss = "00", fraction = "", zone] = parts;
  const timestamp = `${y}-${m}-${d}T${hh ?? "00"}:${mm}:${ss}${fraction ? "." + fraction : ""}`;
  const validated = parseIsoTimestamp(timestamp + (zone?.replace(/^([+-]\d{2})(\d{2})$/, "$1:$2") ?? "Z"));
  if (!Number.isFinite(validated)) return null;
  if (zone) return { time: validated };

  const year = Number(y), month = Number(m), day = Number(d);
  const date = localMidnight(year, month, day);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null;
  if (hh === undefined) {
    const time = date.getTime();
    const nextDayStart = localMidnight(year, month, day + 1).getTime();
    return nextDayStart > time ? { time, nextDayStart } : null;
  }

  const hour = Number(hh), minute = Number(mm), second = Number(ss), ms = Number(fraction.padEnd(3, "0").slice(0, 3));
  date.setHours(hour, minute, second, ms);
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day ||
      date.getHours() !== hour || date.getMinutes() !== minute || date.getSeconds() !== second || date.getMilliseconds() !== ms) return null;
  return { time: date.getTime() };
}

function isoDate(header, mtimeMs) {
  const parsed = parseHandoffTime(header);
  if (parsed) return parsed.nextDayStart === undefined ? new Date(parsed.time).toISOString() : header;
  return Number.isFinite(mtimeMs) && mtimeMs > 0 ? new Date(mtimeMs).toISOString() : null;
}

/**
 * One read of the Shared Brain. `available` is false when neither the router nor any handoff could be read.
 * Each project entry comes only from its own router row and its own handoff file, or is null.
 */
export function readSharedBrain({ root = sharedBrainRootFromEnv(), projects } = {}) {
  root = localWorkspace(root);
  if (!root || windowsWorkspace(root) !== (process.platform === "win32")) return { available: false, projects: {} };
  try {
    if (projects === undefined) {
      projects = BRAIN_PROJECTS;
      try {
        const { text } = readBounded(join(root, "BRAIN_INDEX.md"));
        projects = new Map(parseBrainIndex(text).map(({ id, brain }) => [id, brain]));
      } catch { /* The optional index may not exist. */ }
    }
    let router = new Map();
    let readable = false;
    try {
      router = parseRouter(readBounded(join(root, "ACTIVE_HANDOFF.md")).text, projects.values());
      readable = true;
    } catch {
      // A missing router leaves only the handoff files.
    }
    const out = {};
    for (const [key, name] of projects) {
      if (!BRAIN_NAME.test(name) || ["constructor", "prototype", "__proto__"].includes(key)) continue;
      let handoff = null;
      try {
        const { text, mtimeMs } = readBounded(join(root, "handoffs", name + ".md"));
        readable = true;
        const parsed = parseHandoff(text);
        if (parsed) handoff = { ...parsed, mtimeMs };
      } catch {
        // Missing or unreadable: this project has only its router row, if any.
      }
      const status = router.get(name) ?? null;
      // Without a recognized handoff, gates and next steps are unknown (null), never an empty "none" list.
      out[key] = status || handoff ? {
        status,
        updatedAt: handoff ? isoDate(handoff.updated, handoff.mtimeMs) : null,
        summary: handoff?.summary ?? [],
        gates: handoff?.gates ?? null,
        nextSteps: handoff?.nextSteps ?? null,
      } : null;
    }
    return readable ? { available: true, projects: out } : { available: false, projects: {} };
  } catch {
    return { available: false, projects: {} };
  }
}

/**
 * A short-lived cache so the 3-second watch poll does not reread the files every time. `projects` (optional, board key ->
 * Shared Brain name) widens the read to discovered projects; a different set is a cache miss.
 */
export function createSharedBrainCache({ ttlMs = CACHE_MS, read = readSharedBrain, ...options } = {}) {
  let hit = null;
  const cached = (now = Date.now(), projects) => {
    const key = projects ? JSON.stringify([...projects]) : "";
    if (hit && hit.key === key && now >= hit.at && now - hit.at < ttlMs) return hit.value;
    let value;
    try { value = read(projects ? { ...options, projects } : options); } catch { value = { available: false, projects: {} }; }
    hit = { at: now, key, value };
    return value;
  };
  cached.invalidate = () => { hit = null; };
  return cached;
}

// ---------- Project discovery from BRAIN_INDEX.md (watch-only; never a runner target) ----------
export const MAX_DISCOVERED = 12;
const PROJECT_ID = /^[a-z0-9][a-z0-9-]{1,31}$/;
const BRAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DISPLAY_NAME = /^[\p{L}\p{N}][\p{L}\p{N} ._()-]{0,47}$/u;
const isDirectory = (path) => { try { return statSync(path).isDirectory(); } catch { return false; } };

/**
 * Pure parser of the BRAIN_INDEX.md workspace table: one { id, name, root, brain } per row with a snapshot link
 * (handoffs/<Name>.md), in table order. Paths can be absolute or relative to the explicit base or workspace table header.
 */
export function parseBrainIndex(markdown, projectsRoot) {
  const out = [];
  const ids = new Set();
  let base = localWorkspace(projectsRoot);
  for (const line of rawLines(markdown)) {
    if (!/^\s*\|/.test(line)) continue;
    const cells = line.trim().replace(/^\||\|$/g, "").split("|").map((cell) => cell.trim());
    if (cells.length < 2) continue;
    const brain = cells[1].match(/\(handoffs\/([^)/\\]{1,80})\.md\)/)?.[1];
    const workspace = cells[0].match(/`([^`]{1,200})`/)?.[1]?.trim();
    if (!brain && !base && /^(?:snapshot|handoff)$/i.test(cells[1])) base = localWorkspace(workspace);
    if (!brain || !workspace || !BRAIN_NAME.test(brain)) continue;
    const absolute = workspace.startsWith("/") || windowsWorkspace(workspace);
    if (!absolute && (!base || /^[~\\]|^[A-Za-z]:/.test(workspace))) continue;
    const root = localWorkspace(absolute ? workspace : base + (windowsWorkspace(base) ? "\\" : "/") + workspace);
    if (!root) continue;
    const name = basename(root.replace(/\\/g, "/")).normalize("NFC");
    const id = brain.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-$/, "");
    if (!PROJECT_ID.test(id) || ["constructor", "prototype", "unassigned"].includes(id) || ids.has(id) || !DISPLAY_NAME.test(name)) continue;
    ids.add(id);
    out.push({ id, name, root, brain });
  }
  return out;
}

/**
 * Active Shared Brain projects: rows of BRAIN_INDEX.md whose workspace folder exists on disk (a deleted workspace drops
 * out on its own), at most MAX_DISCOVERED. An unreadable index gives [].
 */
export function discoverBrainProjects({ root = sharedBrainRootFromEnv(), projectsRoot, exists = isDirectory } = {}) {
  root = localWorkspace(root);
  if (!root || windowsWorkspace(root) !== (process.platform === "win32")) return [];
  try {
    const { text } = readBounded(join(root, "BRAIN_INDEX.md"));
    const projects = parseBrainIndex(text, projectsRoot);
    let statuses = new Map();
    try {
      const { text: router } = readBounded(join(root, "ACTIVE_HANDOFF.md"));
      statuses = new Map([...parseRouter(router, projects.map((project) => project.brain))]
        .map(([name, status]) => [name.toLowerCase(), status]));
    } catch { /* A missing router leaves discovery based on the index and workspace. */ }
    return projects.filter((project) => !/đã hủy|retired/i.test(statuses.get(project.brain.toLowerCase()) ?? "") &&
      exists(project.root)).slice(0, MAX_DISCOVERED);
  } catch {
    return [];
  }
}

/** The discovery with the same short TTL as the notes, so the 3-second poll rereads BRAIN_INDEX.md at most every 8 s. */
export function createBrainDiscovery({ ttlMs = CACHE_MS, discover = discoverBrainProjects, ...options } = {}) {
  let hit = null;
  const cached = (now = Date.now()) => {
    if (hit && now >= hit.at && now - hit.at < ttlMs) return hit.value;
    let value;
    try { value = discover(options); } catch { value = []; }
    hit = { at: now, value: Array.isArray(value) ? value : [] };
    return hit.value;
  };
  cached.invalidate = () => { hit = null; };
  return cached;
}
