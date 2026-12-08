import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentActivity } from "../agent-activity.mjs";
import { DISCOVERY_TTL_MS, DISPATCH_LABELS, FOCUS_LABELS, GEMINI_MODEL, MAX_LINE, analyzeCommand, antigravityModelLane, createAntigravityActivity, dispatchTarget, isCoreAntigravityModel, matchRoots, parseAntigravityTail, readAntigravityActivity } from "../antigravity-activity.mjs";
import { watchProjects } from "../session-watch.mjs";

// Synthetic Antigravity homes only, under os.tmpdir(); the host ~/.gemini is never read.
const NOW = Date.parse("2026-12-02T08:00:00Z");
const ROOTS = new Map([
  ["alpha", "G:\\Workspaces\\Projects\\Alpha"],
  ["gamma", "G:\\Workspaces\\LocalAI\\Gamma"],
  ["epsilon", "G:\\Workspaces\\Projects\\Epsilon"],
  ["relay", "G:\\Workspaces\\RelayDock"],
]);
const ALPHA = "G:\\Workspaces\\Projects\\Alpha";
const Epsilon = "G:\\Workspaces\\Projects\\Epsilon";
const RELAY = "G:\\Workspaces\\RelayDock";
const GAMMA = "G:\\Workspaces\\LocalAI\\Gamma";
const PROMPT_SENTINEL = "PROMPT_SENTINEL_XYZ";
const THINKING_SENTINEL = "THINKING_SENTINEL_XYZ";
const FIXED = new Set([...Object.values(FOCUS_LABELS), ...Object.values(DISPATCH_LABELS)]);
const at = (ms) => new Date(ms).toISOString();
const planner = (ms, toolCalls, extra = {}) => ({ step_index: 1, type: "PLANNER_RESPONSE", created_at: at(ms), content: "model text " + PROMPT_SENTINEL, thinking: THINKING_SENTINEL, tool_calls: toolCalls, ...extra });
const system = (ms) => ({ type: "SYSTEM_MESSAGE", created_at: at(ms), content: PROMPT_SENTINEL });
const userInput = (ms) => ({ type: "USER_INPUT", created_at: at(ms), content: `cd ${Epsilon} ${PROMPT_SENTINEL}`, tool_calls: [{ name: "update_focus", args: { focus: PROMPT_SENTINEL, Path: Epsilon } }] });
const run = (CommandLine, extra = {}) => ({ name: "run_command", args: { CommandLine, ...extra } });
const jsonl = (records) => records.map((record) => (typeof record === "string" ? record : JSON.stringify(record)) + "\n").join("");

function home() { return mkdtempSync(join(tmpdir(), "izu-agy-")); }
function conversation(root, id, records, mtimeMs) {
  const dir = join(root, "brain", id, ".system_generated", "logs");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "transcript.jsonl");
  writeFileSync(file, jsonl(records));
  utimesSync(file, new Date(mtimeMs), new Date(mtimeMs));
  return file;
}
const read = (root, extra = {}) => readAntigravityActivity({ root, roots: ROOTS, now: NOW, ...extra });
/** Every string value of the result is one of the fixed labels or an ISO time: no transcript text can leave. */
function assertFixedStrings(value) {
  const walk = (node) => {
    if (typeof node === "string") assert.ok(FIXED.has(node) || /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(node) || node === "claude" || node === "codex", "unexpected text: " + node);
    else if (node && typeof node === "object") for (const child of Object.values(node)) walk(child);
  };
  walk(value);
}

test("a claude -p dispatch: fixed labels only, never the TASK line, toolSummary or update_focus text", () => {
  const root = home();
  conversation(root, "c1", [
    userInput(NOW - 9000),
    planner(NOW - 8000, [{ name: "update_focus", args: { focus: "Review Alpha floor 06 " + PROMPT_SENTINEL } }]),
    planner(NOW - 5000, [run(`cd "${ALPHA}"; claude -p "TASK: Edit UI for floor 06\ndetails"`, { toolSummary: "Ask Opus to edit the UI for floor 06", Cwd: ALPHA })]),
  ], NOW - 4000);
  const out = read(root);
  assert.deepEqual(Object.keys(out.projects), ["alpha"], "USER_INPUT paths (Epsilon) are never read");
  assert.deepEqual(out, { projects: { alpha: { active: true, lastActivity: at(NOW - 5000), startedAt: at(NOW - 5000), focus: "Coordinating", dispatch: { target: "claude", label: "Dispatch Claude", live: true, launchedAt: at(NOW - 5000) } } } });
  const text = JSON.stringify(out);
  for (const sentinel of [PROMPT_SENTINEL, THINKING_SENTINEL, "details", "Edit UI", "Ask Opus", "Review"]) assert.equal(text.includes(sentinel), false, sentinel + " never leaves the module");
  assertFixedStrings(out);
});

test("Neon's run starts at the first project touch after a gap and expires with that project", () => {
  const root = home();
  const view = (project) => [{ name: "view_file", args: { Path: project + "\\fixture.txt" } }];
  conversation(root, "timing", [
    planner(NOW - 600_000, view(ALPHA)),
    planner(NOW - 60_000, view(ALPHA)),
    planner(NOW - 20_000, view(Epsilon)),
    planner(NOW - 1_000, view(ALPHA)),
  ], NOW - 1_000);
  const { alpha, epsilon } = read(root).projects;
  assert.equal(alpha.startedAt, at(NOW - 60_000));
  assert.equal(alpha.lastActivity, at(NOW - 1_000));
  assert.equal(epsilon.startedAt, at(NOW - 20_000));
  const idle = read(root, { now: NOW + 600_000 }).projects.alpha;
  assert.equal(idle.active, false);
  assert.equal("startedAt" in idle, false);
});

test("Neon uses only strict timestamp evidence and emits canonical UTC times", () => {
  const root = home();
  const dispatch = run('claude -p "fixture"', { Cwd: ALPHA });
  for (const created_at of ["0", "Wed, 02 Dec 2026 08:00:00 GMT (STAMP_MARKER)"]) {
    conversation(root, "strict", [planner(NOW, [dispatch], { created_at })], NOW);
    assert.deepEqual(read(root), { projects: {} });
  }
  conversation(root, "strict", [planner(NOW, [dispatch], { created_at: "2026-12-02T15:00:00.123456789+07:00" })], NOW + 123);
  const out = read(root, { now: NOW + 123 });
  const role = out.projects.alpha;
  assert.deepEqual([role.lastActivity, role.startedAt, role.dispatch.launchedAt], Array(3).fill(at(NOW + 123)));
  assertFixedStrings(out);
});

test("Neon retains a verified start across the 64 KiB tail cutoff and forgets it after inactivity", () => {
  const root = home();
  const touch = (ms) => planner(ms, [{ name: "view_file", args: { Path: ALPHA } }]);
  const file = conversation(root, "tail", [touch(NOW)], NOW);
  const reader = createAntigravityActivity({ root });
  const poll = (now) => reader({ roots: ROOTS, now }).projects.alpha;
  const append = (ms) => {
    appendFileSync(file, "x".repeat(64 * 1024) + "\n" + jsonl([touch(ms)]));
    utimesSync(file, new Date(ms), new Date(ms));
  };
  assert.equal(poll(NOW).startedAt, at(NOW));
  const ongoing = NOW + 90_000;
  append(ongoing);
  assert.equal(poll(ongoing).startedAt, at(NOW));
  assert.equal(poll(ongoing + 1000).startedAt, at(NOW));
  const cold = read(root, { now: ongoing }).projects.alpha;
  assert.equal(cold.active, true);
  assert.equal(cold.startedAt, undefined);
  assert.equal(poll(ongoing + 120_001).active, false);
  const restart = ongoing + 121_000;
  append(restart);
  assert.equal(poll(restart).startedAt, undefined);
  const later = restart + 120_001;
  appendFileSync(file, jsonl([touch(later)]));
  utimesSync(file, new Date(later), new Date(later));
  assert.equal(poll(later).startedAt, at(later), "a visible gap verifies a new start");
});

test("secrets in update_focus, toolSummary and TASK lines never leave: the focus is a fixed category", () => {
  const root = home();
  const secret = "Send alice@example.com key sk-abcdef123456 from C:\\Users\\alice\\secret\\notes.txt token=hunter2";
  conversation(root, "redact", [
    planner(NOW - 3000, [{ name: "update_focus", args: { focus: secret, Path: Epsilon + "\\a.py" } }]),
    planner(NOW - 2000, [run(`codex exec "TASK: ${secret}"`, { Cwd: RELAY, toolSummary: secret })]),
  ], NOW - 2000);
  const out = read(root);
  assert.equal(out.projects.epsilon.focus, "Coordinating");
  assert.deepEqual(out.projects.relay.dispatch, { target: "codex", label: "Dispatch Codex", live: true, launchedAt: at(NOW - 2000) });
  const text = JSON.stringify(out);
  for (const leak of ["alice", "example.com", "sk-abcdef", "hunter2", "notes.txt", "Send"]) assert.equal(text.includes(leak), false, leak);
  assertFixedStrings(out);
});

test("focus categories come from the tool name alone", () => {
  const parsed = parseAntigravityTail(jsonl([
    planner(NOW - 4000, [{ name: "view_file", args: { Path: ALPHA + "\\a.md" } }]),
    planner(NOW - 3000, [run("npm test", { Cwd: Epsilon })]),
    planner(NOW - 2000, [{ name: "write_to_file", args: { Target: RELAY + "\\brief.md" } }]),
    planner(NOW - 1000, [{ name: "mystery_tool", args: { Path: GAMMA } }]),
  ]), ROOTS, { fromStart: true });
  assert.deepEqual(Object.fromEntries(Object.entries(parsed.projects).map(([key, value]) => [key, value.focus])),
    { alpha: "Exploring", epsilon: "Verifying", relay: "Editing", gamma: "Working" });
});

test("an old codex exec is not live; the dispatch label is fixed", () => {
  const root = home();
  conversation(root, "c2", [
    planner(NOW - 900000, [run('& "C:\\tools\\codex.exe" exec --sandbox read-only "TASK: Audit read-only RelayDock\\nbody"', { Cwd: "G:/Workspaces/RelayDock/visual-office" })]),
  ], NOW - 600000);
  const out = read(root).projects;
  assert.equal(out.relay.active, false);
  assert.deepEqual(out.relay.dispatch, { target: "codex", label: "Dispatch Codex", live: false, launchedAt: at(NOW - 900000) });
  assert.equal(JSON.stringify(out).includes("Audit"), false);
});

test("liveness is the dispatch's own time: a 1-hour-old dispatch stays not live after a fresh USER_INPUT", () => {
  const root = home();
  conversation(root, "old", [planner(NOW - 3600000, [run("claude -p go", { Cwd: ALPHA })]), userInput(NOW - 1000)], NOW - 1000);
  const alpha = read(root).projects.alpha;
  assert.equal(alpha.dispatch.live, false, "the fresh transcript mtime never revives an hour-old dispatch");
  assert.equal(alpha.active, false, "the project's own evidence is an hour old");
  assert.equal(alpha.lastActivity, at(NOW - 3600000));
});

test("a later SYSTEM_MESSAGE, or a PLANNER_RESPONSE after a Blocking command, ends a dispatch", () => {
  const done = (records) => parseAntigravityTail(jsonl(records), ROOTS, { fromStart: true }).dispatches.alpha.done;
  assert.equal(done([planner(NOW - 5000, [run("claude -p go", { Cwd: ALPHA })]), system(NOW - 1000)]), true);
  assert.equal(done([planner(NOW - 5000, [run("claude -p go", { Cwd: ALPHA, Blocking: true })]), planner(NOW - 1000, [])]), true);
  assert.equal(done([planner(NOW - 5000, [run("claude -p go", { Cwd: ALPHA })]), planner(NOW - 1000, [])]), false, "a background dispatch keeps running while Neon works on");
  const root = home();
  conversation(root, "sys", [planner(NOW - 5000, [run("codex exec go", { Cwd: ALPHA })]), system(NOW - 2000)], NOW - 2000);
  assert.equal(read(root).projects.alpha.dispatch.live, false);
});

test("SYSTEM_MESSAGE tool calls cannot emit touches or dispatches", () => {
  const record = { ...system(NOW), tool_calls: [run("claude -p go", { Cwd: ALPHA }), { name: "view_file", args: { Path: Epsilon } }] };
  const parsed = parseAntigravityTail(jsonl([record]), ROOTS, { fromStart: true });
  assert.deepEqual(parsed.projects, {});
  assert.deepEqual(parsed.dispatches, {});
});

test("oversized planner and system metadata complete dispatches and require a colon", () => {
  const content = "x".repeat(MAX_LINE + 1);
  const blocking = planner(NOW - 5000, [run("claude -p go", { Cwd: ALPHA, Blocking: true })]);
  const background = planner(NOW - 5000, [run("claude -p go", { Cwd: ALPHA })]);
  const reply = planner(NOW - 1000, [], { content });
  const receipt = { ...system(NOW - 1000), content };
  const parse = (...records) => parseAntigravityTail(jsonl(records), ROOTS, { fromStart: true });
  assert.equal(parse(blocking, reply).dispatches.alpha.done, true);
  assert.equal(parse(background, reply).dispatches.alpha.done, false);
  assert.equal(parse(background, receipt).dispatches.alpha.done, true);

  for (const field of ["type", "created_at", "content", "model"]) {
    const valid = JSON.stringify({ ...reply, model: "gemini-4-hydrogen-high" });
    const invalid = valid.replace(`"${field}":`, `"${field}" `);
    assert.deepEqual(parse(invalid), parse());
    assert.equal(parse(blocking, invalid).dispatches.alpha.done, false);
  }
});

test("dispatch detection: exact subcommands and flags only, never a mention, version or help", () => {
  const cases = [
    ['claude -p "go"', "claude"], ['cd G:/p && claude --print "go"', "claude"], ['"C:/x/claude.exe" -p go', "claude"], ["claude --model opus -p go", "claude"],
    ['codex exec "go"', "codex"], ['timeout 600 codex exec go', "codex"], ["C:\\bin\\codex.cmd exec go", "codex"], ["codex -C G:/x exec go", "codex"],
    ["$log = 'x'\\nclaude -p --model opus", "claude"], ["Set-Location G:/p\\r\\ncodex exec --sandbox read-only", "codex"],
    ['echo codex exec', null], ['claude --version', null], ['claude -v', null], ['claude --help', null], ['claude.exe', null], ['claude "hi"', null],
    ['codex --version', null], ['codex --help', null], ['codex.exe -V', null], ['codex exec --help', null], ['codex login', null],
    ['grep -rn "claude -p" docs', null], ["cat <<'EOF'\ncodex exec x\nEOF", null], ["git status", null],
  ];
  for (const [command, target] of cases) assert.equal(dispatchTarget(command), target, command);
});

test("command analysis: location commands run in order, -C only on codex itself, prompt text is never a location", () => {
  const a = analyzeCommand('cd "G:/a b"; Set-Location -LiteralPath \'G:/c\'\\npushd G:/d && git -C "G:/e" status; claude -p "cd G:/prompt; codex exec x"');
  assert.deepEqual(a.dispatches, [{ target: "claude", dir: "G:\\d" }]);
  assert.deepEqual(a.places, ["G:\\d"], "git ran in G:/d; its own -C never moves the shell");
  assert.deepEqual(a.mentions, [' git -C "G:/e" status']);
  assert.deepEqual(analyzeCommand("cd G:/p/Epsilon; codex exec -C ..\\Alpha go").dispatches, [{ target: "codex", dir: "G:\\p\\Alpha" }]);
  assert.deepEqual(analyzeCommand("pushd G:/x; git status; popd; claude -p go", "G:/home").dispatches, [{ target: "claude", dir: "G:\\home" }]);
  assert.deepEqual(analyzeCommand("cd sub; claude -p go").dispatches, [{ target: "claude", dir: null }], "relative with no base: unknown");
  assert.deepEqual(analyzeCommand("cmd /c \"cd /d G:\\q && codex exec x\"").dispatches, [], "a nested shell string is one word: not followed");
});

test("cross-project: a dispatch belongs only to its single effective directory; focus only to projects with path evidence", () => {
  const root = home();
  conversation(root, "cross", [
    planner(NOW - 3000, [{ name: "read_file", args: { Path: GAMMA + "\\notes.md" } }]),
    planner(NOW - 2000, [run(`git -C "${ALPHA}" status && cd "${Epsilon}" && codex exec "TASK: view ${GAMMA} and ${RELAY}"`, { Cwd: RELAY, toolSummary: "Dispatch request" })]),
    planner(NOW - 1000, [run("codex exec \"TASK: audit\"", { toolSummary: "Project is unclear" })]),
  ], NOW - 1000);
  const out = read(root).projects;
  assert.deepEqual(Object.keys(out).sort(), ["alpha", "epsilon", "gamma", "relay"]);
  assert.deepEqual(out.epsilon.dispatch, { target: "codex", label: "Dispatch Codex", live: true, launchedAt: at(NOW - 2000) }, "codex ran after cd into Epsilon");
  assert.equal(out.epsilon.focus, "Coordinating");
  for (const key of ["alpha", "relay", "gamma"]) assert.equal(out[key].dispatch, undefined, key + " never gets Epsilon's dispatch");
  assert.equal(out.alpha.focus, "Verifying", "git -C named Alpha: verify, not coordinate");
  assert.equal(out.relay.focus, "Verifying", "git ran in the initial Cwd");
  assert.equal(out.gamma.focus, "Exploring", "Gamma was only read; the prompt naming it is not evidence");
  assert.equal(out.relay.lastActivity, at(NOW - 2000), "the third, project-less dispatch touches nothing");
});

test("multi-project transcript: each project's activity is its own evidence time, never the conversation's", () => {
  const root = home();
  conversation(root, "two", [
    planner(NOW - 3600000, [{ name: "read_file", args: { Path: Epsilon + "\\a.py" } }]),
    planner(NOW - 1000, [{ name: "read_file", args: { Path: ALPHA + "\\b.ts" } }]),
  ], NOW - 1000);
  const out = read(root).projects;
  assert.equal(out.alpha.active, true);
  assert.equal(out.epsilon.active, false, "Epsilon was touched an hour ago, Alpha's fresh work is not broadcast to it");
  assert.equal(out.epsilon.lastActivity, at(NOW - 3600000));
});

test("root matching: case-insensitive, slash-agnostic, normalized, and only at an exact root or separator boundary", () => {
  assert.deepEqual(matchRoots("g:/workspaces/localai/gamma/main.py", ROOTS), ["gamma"]);
  assert.deepEqual(matchRoots("G:\\Workspaces\\LocalAI\\Gamma", ROOTS), ["gamma"]);
  assert.deepEqual(matchRoots('cd "G:\\Workspaces\\LocalAI\\Gamma" && dir', ROOTS), ["gamma"]);
  assert.deepEqual(matchRoots("cd G:\\Workspaces\\LocalAI\\Gamma && dir", ROOTS), ["gamma"]);
  assert.deepEqual(matchRoots("G:/Workspaces/LocalAI/Gamma-copy/main.py", ROOTS), []);
  assert.deepEqual(matchRoots("G:/Workspaces/LocalAI/Gammaor", ROOTS), []);
  assert.deepEqual(matchRoots("XG:/Workspaces/Projects/Epsilon/a", ROOTS), [], "a root must start at a boundary too");
  assert.deepEqual(matchRoots("G:/Workspaces/RelayDock/visual-office/src", ROOTS), ["relay"]);
  assert.deepEqual(matchRoots("G:\\\\Workspaces\\\\LocalAI\\\\Gamma\\\\main.py", ROOTS), ["gamma"], "JSON-escaped double backslashes still match");
  assert.deepEqual(matchRoots("G:\\\\Workspaces\\\\LocalAI\\\\Gamma-copy", ROOTS), []);
  // A spaced sibling folder and a `..` escape are both other folders.
  assert.deepEqual(matchRoots("G:/Workspaces/LocalAI/Gamma copy/a", ROOTS), [], "Gamma copy/a");
  assert.deepEqual(matchRoots('type "G:\\Workspaces\\LocalAI\\Gamma copy\\a.py"', ROOTS), [], "quoted spaced sibling");
  assert.deepEqual(matchRoots("G:/Workspaces/LocalAI/Gamma/../Gamma-copy/a", ROOTS), [], "Gamma/../Gamma-copy/a");
  assert.deepEqual(matchRoots("G:/Workspaces/LocalAI/Gamma-copy/../Gamma/x", ROOTS), ["gamma"], "`..` back into the root does match");
  // A key may carry its Git-registered worktrees; an unregistered sibling with the same prefix still never matches.
  const withWorktrees = new Map([["alpha", [ALPHA, "G:\\Workspaces\\Projects\\Alpha-worktrees\\feature-layout"]]]);
  assert.deepEqual(matchRoots("G:\\Workspaces\\Projects\\Alpha-worktrees\\feature-layout\\src\\a.ts", withWorktrees), ["alpha"]);
  assert.deepEqual(matchRoots("G:\\Workspaces\\Projects\\Alpha-worktrees\\scratch\\a.ts", withWorktrees), []);
  assert.deepEqual(matchRoots("G:\\Workspaces\\Projects\\Alpha-worktrees\\feature-layout-fix\\a.ts", withWorktrees), []);
  const root = home();
  conversation(root, "copy", [
    planner(NOW - 2000, [{ name: "read_file", args: { Path: "G:\\Workspaces\\LocalAI\\Gamma-copy\\x.py" } }]),
    planner(NOW - 1500, [{ name: "read_file", args: { Path: "G:\\Workspaces\\LocalAI\\Gamma copy\\a" } }]),
    planner(NOW - 1000, [{ name: "read_file", args: { Path: "G:\\Workspaces\\LocalAI\\Gamma\\..\\Gamma-copy\\a" } }]),
    planner(NOW - 900, [run("codex exec go", { Cwd: "G:\\Workspaces\\LocalAI\\Gamma\\..\\Gamma-copy" })]),
  ], NOW - 900);
  assert.deepEqual(read(root), { projects: {} });
});

test("an oversized raw line is skipped before parsing; a torn first line of a tail is ignored", () => {
  const big = JSON.stringify(planner(NOW, [{ name: "update_focus", args: { focus: "BIG", Path: Epsilon + "\\x" } }], { content: "z".repeat(MAX_LINE) }));
  assert.ok(big.length > MAX_LINE);
  assert.deepEqual(parseAntigravityTail(jsonl([big]), ROOTS, { fromStart: true }).projects, {});
  const torn = parseAntigravityTail(jsonl([planner(NOW, [{ name: "update_focus", args: { focus: "TORN", Path: Epsilon } }])]), ROOTS);
  assert.deepEqual(torn.projects, {}, "without fromStart the first line may be partial and is dropped");
});

test("oversized run_command records survive both the parser limit and the live 64 KiB tail boundary", () => {
  const command = run("codex exec " + PROMPT_SENTINEL, { Cwd: ALPHA, Blocking: true });
  const fake = planner(NOW + 2, [{ name: "update_focus", args: { Path: Epsilon } }], { content: "run_command", thinking: "x".repeat(MAX_LINE) });
  const user = { ...planner(NOW + 3, [run("claude -p go", { Cwd: Epsilon })], { content: "y".repeat(MAX_LINE) }), type: "USER_INPUT" };
  for (const size of [MAX_LINE + 1, 70 * 1024, 250 * 1024]) {
    const real = planner(NOW, [command, { name: "update_focus", args: { Path: Epsilon } }], { content: "x".repeat(size) });
    const result = parseAntigravityTail(jsonl([real, fake, user]), ROOTS, { fromStart: true });
    assert.deepEqual(result.dispatches.alpha, { target: "codex", at: NOW, done: false });
    assert.deepEqual(Object.keys(result.projects), ["alpha"]);
    assert.equal(result.newest, NOW);
    const root = home();
    conversation(root, "large", [system(NOW - 1), real, fake, user], NOW + 3);
    const live = read(root, { now: NOW + 3 });
    assert.deepEqual(live.projects.alpha.dispatch, { target: "codex", label: DISPATCH_LABELS.codex, launchedAt: at(NOW), live: true });
    assert.equal(live.projects.epsilon, undefined);
    assert.doesNotMatch(JSON.stringify(live), /PROMPT_SENTINEL|Workspaces/);
  }
});

test("parser and file tail apply the same 256 KiB limit to UTF-8 dispatch lines", (t) => {
  const root = home();
  t.after(() => rmSync(root, { recursive: true }));
  const record = planner(NOW, [run("codex exec go", { Cwd: ALPHA })], { content: "" });
  const limit = 256 * 1024;
  const baseBytes = Buffer.byteLength(JSON.stringify(record), "utf8");
  for (const bytes of [limit - 1, limit, limit + 1]) {
    const padding = bytes - baseBytes;
    const text = JSON.stringify({ ...record, content: "界".repeat(Math.floor(padding / 3)) + "a".repeat(padding % 3) });
    assert.equal(Buffer.byteLength(text, "utf8"), bytes);
    assert.ok(text.length < limit);
    const records = [system(NOW - 1), text];
    const parsed = parseAntigravityTail(jsonl(records), ROOTS, { fromStart: true });
    conversation(root, "utf8", records, NOW);
    assert.equal(parsed.dispatches.alpha?.target, bytes <= limit ? "codex" : undefined);
    assert.equal(read(root).projects.alpha?.dispatch?.target, parsed.dispatches.alpha?.target);
  }
});

test("missing, null, file-instead-of-folder and transcript-less homes are empty and not partial, never a throw", () => {
  assert.deepEqual(readAntigravityActivity({ roots: ROOTS, now: NOW }), { projects: {} }, "no root given: nothing is read");
  assert.deepEqual(read(null), { projects: {} });
  assert.deepEqual(read(join(home(), "missing")), { projects: {} });
  const file = home();
  writeFileSync(join(file, "brain"), "not a folder");
  assert.deepEqual(read(file), { projects: {} });
  const empty = home();
  mkdirSync(join(empty, "brain", "no-transcript"), { recursive: true });
  conversation(empty, "garbage", ["{not json", "[]", "null"], NOW);
  assert.deepEqual(read(empty), { projects: {} });
});

test("an unreadable Antigravity home or transcript (EACCES) is partial, not quiet", () => {
  const denied = (path) => Object.assign(new Error("EACCES: permission denied, " + path), { code: "EACCES" });
  assert.deepEqual(read(home(), { io: { readdir: (dir) => { throw denied(dir); } } }), { projects: {}, partial: true });
  const root = home();
  conversation(root, "ok", [planner(NOW - 1000, [{ name: "read_file", args: { Path: ALPHA + "\\a" } }])], NOW - 1000);
  const blocked = conversation(root, "blocked", [planner(NOW - 500, [{ name: "read_file", args: { Path: Epsilon + "\\a" } }])], NOW - 500);
  const out = read(root, { io: { readTail: (path) => { if (path === blocked) throw denied(path); return { text: jsonl([planner(NOW - 1000, [{ name: "read_file", args: { Path: ALPHA + "\\a" } }])]), fromStart: true }; } } });
  assert.equal(out.partial, true);
  assert.equal(out.projects.alpha.active, true, "the readable conversation still counts");
  assert.equal(out.projects.epsilon, undefined);
});

test("only the 20 newest conversations are read, and the newest one that touched a project wins", () => {
  const root = home();
  for (let i = 0; i < 22; i++) {
    const path = i < 2 ? Epsilon + "\\a" : ALPHA + "\\a";
    conversation(root, "c" + i, [planner(NOW, [{ name: i === 21 ? "view_file" : "update_focus", args: { focus: "focus " + i, Path: path } }])], NOW - (100 - i) * 60000);
  }
  const out = read(root).projects;
  assert.equal(out.epsilon, undefined, "the two oldest conversations are outside the newest 20");
  assert.equal(out.alpha.focus, "Exploring", "conversation 21 (view_file) is the newest");

  const twelve = home();
  for (let i = 0; i < 12; i++) {
    const path = i === 0 ? Epsilon + "\\a" : ALPHA + "\\a";
    conversation(twelve, "d" + i, [planner(NOW, [{ name: "view_file", args: { Path: path } }])], NOW - (12 - i) * 1000);
  }
  assert.equal(read(twelve).projects.epsilon.active, true, "conversation 12 back stays inside MAX_FILES = 20");
});

test("cached reader: an unchanged poll re-lists nothing within the TTL and parses nothing; a changed file is parsed once", () => {
  const root = home();
  const files = [0, 1, 2].map((i) => conversation(root, "k" + i, [planner(NOW - 1000, [{ name: "read_file", args: { Path: ALPHA + "\\a" } }])], NOW - 1000 - i));
  const calls = { readdir: 0, stat: 0, readTail: 0 };
  const io = {
    readdir: (dir) => { calls.readdir += 1; return readdirSync(dir, { withFileTypes: true }); },
    stat: (file) => { calls.stat += 1; return statSync(file); },
  };
  const reader = createAntigravityActivity({ root, io });
  const first = reader({ roots: ROOTS, now: NOW });
  assert.equal(first.projects.alpha.active, true);
  assert.deepEqual([calls.readdir, reader.stats().parses], [1, 3]);
  assert.equal(DISCOVERY_TTL_MS, 3000);
  const second = reader({ roots: ROOTS, now: NOW + 2999 });
  assert.deepEqual(second, first);
  assert.deepEqual([calls.readdir, reader.stats().parses], [1, 3], "before 3 s: no listing, no parse");
  reader({ roots: ROOTS, now: NOW + 3000 });
  assert.deepEqual([calls.readdir, reader.stats().parses], [2, 3], "at 3 s: re-list, reuse unchanged parses");
  conversation(root, "k1", [planner(NOW + 4000, [run("claude -p go", { Cwd: ALPHA })])], NOW + 4000);
  const third = reader({ roots: ROOTS, now: NOW + 6000 });
  assert.equal(reader.stats().parses, 4, "only the changed transcript is parsed again");
  assert.equal(third.projects.alpha.dispatch.live, true);
  reader({ roots: ROOTS, now: NOW + 11000 });
  assert.equal(calls.readdir, 4, "the brain/ listing refreshes after each 3 s TTL");
  assert.equal(reader.stats().cached, files.length);
  assert.deepEqual(createAntigravityActivity({ root, io }).stats(), { parses: 0, cached: 0 }, "each instance starts empty");
});

test("watcher roles: Neon from the injected source, Claude and Codex workers split by id, a failing source never breaks the payload", () => {
  const claudeHome = home();
  const codex = { observe: (id) => ({ agents: id === "relay" ? [
    { agentId: "codex-t1", parentSessionId: "codex-p", state: "running", startedAt: at(NOW - 5000), lastActivityAt: at(NOW - 1000) },
    { agentId: "a1", parentSessionId: "p", state: "running", startedAt: at(NOW - 4000) },
    { agentId: "a2", parentSessionId: "p", state: "ended", startedAt: at(NOW - 3000) },
  ] : [], lastPrompt: null }) };
  const neon = { alpha: { active: true, lastActivity: at(NOW - 1000), focus: "Coordinating", dispatch: { target: "claude", label: "Dispatch Claude", live: true } } };
  const base = { roots: ROOTS, claudeHome, now: NOW, activity: new AgentActivity(), codex, listWorktrees: () => [], sharedBrain: null };
  const out = watchProjects({ ...base, antigravity: () => ({ projects: neon }) });
  assert.deepEqual(out.projects.alpha.roles.neon, neon.alpha);
  assert.deepEqual(out.projects.relay.roles.codex, { active: true, workers: 1, lastActivity: at(NOW - 1000), activity: "Working" });
  assert.deepEqual(out.projects.relay.roles.claude, { active: false, workers: 1, activity: "Working", startedAt: at(NOW - 4000) });
  assert.deepEqual(out.projects.epsilon.roles, { neon: { active: false }, claude: { active: false, workers: 0 }, codex: { active: false, workers: 0 } });
  const failing = watchProjects({ ...base, antigravity: () => { throw new Error("boom"); } });
  assert.deepEqual(failing.projects.alpha.roles.neon, { active: false });
  assert.equal("partial" in failing.projects.alpha, false, "the Neon source never marks the Claude/agent sources partial");
  const partial = watchProjects({ ...base, antigravity: () => ({ projects: neon, partial: true }) });
  assert.deepEqual(partial.projects.epsilon.roles.neon, { active: false, partial: true }, "an unreadable Antigravity home: Neon is unverified");
  assert.equal(partial.projects.alpha.roles.neon.partial, true);
  assert.equal("partial" in partial.projects.epsilon, false, "the desk SOURCES marker is untouched");
  assert.deepEqual(Object.keys(watchProjects({ ...base }).projects.alpha.roles.neon), ["active"], "an injected activity turns the host source off");
  let seenRoots;
  watchProjects({ ...base, listWorktrees: (root) => (root.endsWith("Alpha") ? ["G:\\Workspaces\\Projects\\Alpha-worktrees\\a"] : []), antigravity: ({ roots }) => { seenRoots = roots; return { projects: {} }; } });
  assert.deepEqual(seenRoots.get("alpha"), [ALPHA, "G:\\Workspaces\\Projects\\Alpha-worktrees\\a"], "Neon sees each root plus its registered worktrees");
  assert.deepEqual(seenRoots.get("epsilon"), [Epsilon]);
});

test("single-project conversations extend activity via non-path work and oversized records, while multi-project chats never do", () => {
  const root = home();
  const touchOcr = planner(NOW - 240_000, [{ name: "view_file", args: { Path: Epsilon + "\\main.py" } }]);
  const thinkingReply = { step_index: 2, type: "PLANNER_RESPONSE", created_at: at(NOW - 130_000), content: "reply " + PROMPT_SENTINEL, thinking: THINKING_SENTINEL };
  const toolResult = { step_index: 3, type: "GENERIC", created_at: at(NOW - 50_000), content: "ok" };
  const hugeWrite = JSON.stringify({
    step_index: 4,
    type: "PLANNER_RESPONSE",
    created_at: at(NOW - 10_000),
    tool_calls: [{ name: "write_to_file", args: { TargetFile: "ignored", CodeContent: "w".repeat(MAX_LINE + 4096) } }],
  });
  const huge260k = JSON.stringify({
    step_index: 5,
    type: "PLANNER_RESPONSE",
    tool_calls: [{ name: "write_to_file", args: { CodeContent: "z".repeat(260 * 1024) } }],
    created_at: at(NOW - 5_000),
  });
  const spoofedUser = JSON.stringify({
    type: "USER_INPUT",
    created_at: at(NOW - 1_000),
    content: '{"type":"PLANNER_RESPONSE","created_at":"' + at(NOW - 1_000) + '"} ' + "u".repeat(MAX_LINE),
  });
  const sysMsg = JSON.stringify({ type: "SYSTEM_MESSAGE", created_at: at(NOW - 500), content: "s".repeat(MAX_LINE + 100) });

  // Direct parser check covers >256 KiB write lines too.
  const parsedHuge = parseAntigravityTail(jsonl([touchOcr, thinkingReply, toolResult, hugeWrite, huge260k, spoofedUser, sysMsg]), ROOTS, { fromStart: true });
  assert.equal(parsedHuge.projects.epsilon.last, NOW - 5_000);
  assert.equal(parsedHuge.projects.epsilon.start, NOW - 240_000, "contiguous non-path work keeps original run start");

  // Gap > 120 s before non-path work resets run start cleanly.
  const gapParsed = parseAntigravityTail(jsonl([
    planner(NOW - 400_000, [{ name: "view_file", args: { Path: Epsilon + "\\a.py" } }]),
    { type: "PLANNER_RESPONSE", created_at: at(NOW - 30_000), content: "ok" },
  ]), ROOTS, { fromStart: true });
  assert.equal(gapParsed.projects.epsilon.start, NOW - 30_000);
  assert.equal(gapParsed.projects.epsilon.last, NOW - 30_000);

  // Live file read (under 64 KiB tail) with oversized write_to_file + USER_INPUT/SYSTEM_MESSAGE ignored.
  conversation(root, "single", [touchOcr, thinkingReply, toolResult, hugeWrite, spoofedUser, sysMsg], NOW - 500);
  const single = read(root).projects.epsilon;
  assert.equal(single.active, true);
  assert.equal(single.startedAt, at(NOW - 240_000));
  assert.equal(single.lastActivity, at(NOW - 10_000));

  // Multi-project coordinator chat: non-path work MUST NOT extend either idle project.
  const multi = home();
  conversation(multi, "coord", [
    planner(NOW - 3_600_000, [{ name: "read_file", args: { Path: Epsilon + "\\a.py" } }]),
    planner(NOW - 300_000, [{ name: "read_file", args: { Path: ALPHA + "\\b.ts" } }]),
    { type: "PLANNER_RESPONSE", created_at: at(NOW - 1_000), content: "thinking " + "m".repeat(MAX_LINE) },
  ], NOW - 1_000);
  const multiOut = read(multi).projects;
  assert.equal(multiOut.epsilon.active, false);
  assert.equal(multiOut.epsilon.lastActivity, at(NOW - 3_600_000));
  assert.equal(multiOut.alpha.active, false);
  assert.equal(multiOut.alpha.lastActivity, at(NOW - 300_000));
});

test("antigravityModelLane and agy -p dispatch handle dynamic Hydrogen models safely", () => {
  assert.equal(GEMINI_MODEL.test("gemini-4-hydrogen-xhigh"), true);
  assert.equal(isCoreAntigravityModel(null), true);
  assert.equal(isCoreAntigravityModel("neon"), true);
  assert.equal(isCoreAntigravityModel("gemini-4-neon"), true);
  assert.equal(isCoreAntigravityModel("gemini-4-hydrogen-xhigh"), false);

  assert.deepEqual(antigravityModelLane("gemini-4-hydrogen-xhigh"), {
    id: "model-gemini-4-hydrogen-xhigh",
    name: "Hydrogen 4 (XHigh)",
    short: "Hydrogen",
    role: "Dynamic model",
    provider: "antigravity",
    model: "gemini-4-hydrogen-xhigh",
    effort: "xhigh",
    label: "Dispatch Hydrogen",
  });
  for (const tier of ["xlow", "low", "medium", "high", "xhigh", "max"]) {
    assert.equal(antigravityModelLane(`GEMINI-4-HYDROGEN-TIERED-${tier.toUpperCase()}`)?.effort, tier);
  }
  assert.equal(antigravityModelLane("gemini-4-hydrogen-invalid")?.effort, undefined);
  for (const bad of ["", null, "gpt-6.2-astra", "gemini-4-sk-secret123", "gemini-4-AKIAIOSFODNN7EXAMPLE", "gemini-4-aaaaaaa1-abcd-1234-abcd-100000000000"]) {
    assert.equal(antigravityModelLane(bad), null, String(bad));
  }

  assert.equal(dispatchTarget(`agy -p --model gemini-4-hydrogen-xhigh "TASK: ${PROMPT_SENTINEL}"`), "model-gemini-4-hydrogen-xhigh");
  assert.equal(dispatchTarget(`agy --print --mode headless --project epsilon --model=gemini-4-hydrogen-high "go"`), "model-gemini-4-hydrogen-high");
  assert.equal(dispatchTarget(`agy -p "draw"`), "gemini");
  assert.equal(dispatchTarget(`agy -p --model gemini-4-neon "draw"`), "gemini");
  for (const ignored of ["agy models", "agy help", "agy login", "agy logout", "agy version", "agy update", "agy --help", "agy -v", "agy interactive"]) {
    assert.equal(dispatchTarget(ignored), null, ignored);
  }

  const singleAddDir = analyzeCommand(`agy -p --add-dir "${Epsilon}" --model gemini-4-hydrogen-xhigh "go"`);
  assert.equal(singleAddDir.dispatches.length, 1);
  assert.equal(singleAddDir.dispatches[0].target, "model-gemini-4-hydrogen-xhigh");
  assert.equal(singleAddDir.dispatches[0].dir, Epsilon);

  const multiAddDir = analyzeCommand(`agy -p --add-dir "${Epsilon}" --add-dir "${ALPHA}" --model gemini-4-hydrogen-xhigh "go"`);
  assert.equal(multiAddDir.dispatches[0].dir, null, "ambiguous --add-dir is not attributed");
  const relAddDir = analyzeCommand(`agy -p --add-dir relative/dir --model gemini-4-hydrogen-xhigh "go"`);
  assert.equal(relAddDir.dispatches[0].dir, null, "relative --add-dir without cwd is ignored");

  const root = home();
  conversation(root, "agy-dispatch", [
    planner(NOW - 3000, [run(`agy -p --add-dir "${Epsilon}" --model gemini-4-hydrogen-xhigh "TASK: ${PROMPT_SENTINEL}"`)]),
  ], NOW - 3000);
  const out = read(root);
  assert.deepEqual(out.projects.epsilon.dispatch, {
    target: "model-gemini-4-hydrogen-xhigh",
    label: "Dispatch Hydrogen",
    live: true,
    launchedAt: at(NOW - 3000),
    agent: {
      id: "model-gemini-4-hydrogen-xhigh",
      name: "Hydrogen 4 (XHigh)",
      short: "Hydrogen",
      role: "Dynamic model",
      provider: "antigravity",
      model: "gemini-4-hydrogen-xhigh",
    },
  });
  assert.equal(JSON.stringify(out).includes(PROMPT_SENTINEL), false);
});

test("single-project start survives non-path work bridging two distant path touches without shifting before first touch", () => {
  const preReply = { step_index: 1, type: "PLANNER_RESPONSE", created_at: at(NOW - 300_000), content: "pre-touch" };
  const firstTouch = planner(NOW - 180_000, [{ name: "view_file", args: { Path: Epsilon + "\\a.py" } }]);
  const midReply = { step_index: 3, type: "PLANNER_RESPONSE", created_at: at(NOW - 90_000), content: "thinking" };
  const secondTouch = planner(NOW, [{ name: "view_file", args: { Path: Epsilon + "\\b.py" } }]);
  const parsed = parseAntigravityTail(jsonl([preReply, firstTouch, midReply, secondTouch]), ROOTS, { fromStart: true });
  assert.equal(parsed.projects.epsilon.first, NOW - 180_000);
  assert.equal(parsed.projects.epsilon.start, NOW - 180_000, "90s + 90s across non-path reply keeps the continuous start");
  assert.equal(parsed.projects.epsilon.last, NOW);

  const hugeBridge = JSON.stringify({
    step_index: 4,
    type: "PLANNER_RESPONSE",
    created_at: at(NOW - 90_000),
    tool_calls: [{ name: "write_to_file", args: { CodeContent: "w".repeat(MAX_LINE + 4096) } }],
  });
  const parsedHugeBridge = parseAntigravityTail(jsonl([firstTouch, hugeBridge, secondTouch]), ROOTS, { fromStart: true });
  assert.equal(parsedHugeBridge.projects.epsilon.start, NOW - 180_000);
  assert.equal(parsedHugeBridge.projects.epsilon.last, NOW);
});

test("tiered Antigravity options share canonical CLI and transcript lane identities", () => {
  for (const family of ["hydrogen", "carbon"]) {
    for (const effort of ["low", "medium", "high", "xhigh"]) {
      const model = `gemini-4-${family}-${effort}`;
      const tiered = `gemini-4-${family}-tiered-${effort}`;
      const lane = antigravityModelLane(tiered);
      assert.deepEqual(lane, antigravityModelLane(model));
      assert.equal(lane.model, model);
      assert.equal(dispatchTarget(`agy -p --model=${tiered} go`), `model-${model}`);
    }
  }
  assert.equal(antigravityModelLane("gemini-4-hydrogen-tiered-high").name, "Hydrogen 4 (High)");
});

test("Antigravity merges Hydrogen runs by lane and project independently of Neon and other models", (t) => {
  const root = home();
  t.after(() => rmSync(root, { recursive: true }));
  const touch = (ms, path, name, model) => planner(NOW + ms, [{ name, args: { Path: path } }], { model });
  conversation(root, "old-neon", [touch(-3000, Epsilon, "view_file", "gemini-4-neon-high")], NOW - 3000);
  conversation(root, "neon", [touch(-1000, Epsilon, "update_focus", "gemini-4-neon-high")], NOW - 1000);
  assert.equal(Object.hasOwn(read(root), "models"), false, "Neon alone preserves the legacy shape");
  conversation(root, "hydrogen-older", [touch(-8000, Epsilon, "view_file", "gemini-4-hydrogen-tiered-high"),
    touch(-7000, ALPHA, "replace_file_content", "gemini-4-hydrogen-tiered-high")], NOW - 7000);
  conversation(root, "hydrogen-newer", [touch(-2000, Epsilon, "write_to_file", "gemini-4-hydrogen-high")], NOW - 2000);
  conversation(root, "hydrogen-xhigh", [touch(-1500, Epsilon, "view_file", "gemini-4-hydrogen-tiered-xhigh")], NOW - 1500);
  conversation(root, "hydrogen-inactive", [touch(-240_000, Epsilon, "update_focus", "gemini-4-hydrogen-high")], NOW - 500);
  const result = read(root);
  assert.deepEqual(result.projects, { epsilon: { active: true, lastActivity: at(NOW - 1000), startedAt: at(NOW - 1000), focus: "Coordinating", workers: 2 } });
  assert.deepEqual(result.models.epsilon.map(({ id, active, startedAt, lastActivity, activity, workers }) => [id, active, startedAt, lastActivity, activity, workers]), [
    ["model-gemini-4-hydrogen-high", true, at(NOW - 8000), at(NOW - 2000), "Editing code", 2],
    ["model-gemini-4-hydrogen-xhigh", true, at(NOW - 1500), at(NOW - 1500), "Reading code", undefined],
  ]);
  assert.deepEqual(result.models.alpha, [{ id: "model-gemini-4-hydrogen-high", name: "Hydrogen 4 (High)", short: "Hydrogen",
    role: "Dynamic model", provider: "antigravity", model: "gemini-4-hydrogen-high", effort: "high", active: true,
    startedAt: at(NOW - 7000), lastActivity: at(NOW - 7000), activity: "Editing code" }]);
  assert.doesNotMatch(JSON.stringify(result), /PROMPT_SENTINEL|THINKING_SENTINEL|Projects|tiered/);
});

test("a transcript switching between Neon and Hydrogen retains both project attributions", (t) => {
  const root = home();
  t.after(() => rmSync(root, { recursive: true }));
  const model = "gemini-4-hydrogen-high";
  const launch = (ms, extra) => planner(ms, [run(`agy -p --model=${model} go`, { Cwd: Epsilon })], extra);
  const edit = (ms) => planner(ms, [{ name: "replace_file_content", args: { Path: Epsilon + "\\main.py" } }], { model });
  const cases = [
    [launch(NOW - 3000, { model: "gemini-4-neon-high" }), edit(NOW - 2000)],
    [edit(NOW - 3000), launch(NOW - 2000)],
  ];
  for (const records of cases) {
    conversation(root, "mixed", records, NOW - 2000);
    const launchAt = records.find(({ model: value }) => value !== model).created_at;
    const editAt = records.find(({ model: value }) => value === model).created_at;
    const result = read(root);
    assert.equal(result.projects.epsilon.lastActivity, launchAt);
    assert.equal(result.projects.epsilon.focus, "Coordinating");
    assert.equal(result.projects.epsilon.dispatch.target, `model-${model}`);
    assert.equal(result.projects.epsilon.dispatch.live, true);
    assert.equal(result.projects.epsilon.dispatch.launchedAt, launchAt);
    assert.deepEqual(result.models.epsilon.map(({ id, startedAt, lastActivity, activity }) => [id, startedAt, lastActivity, activity]),
      [[`model-${model}`, editAt, editAt, "Editing code"]]);
  }
});

test("a newer Claude planner record cannot contribute to Neon activity", (t) => {
  const root = home();
  t.after(() => rmSync(root, { recursive: true }));
  const neonAt = NOW - 3000;
  const claudeAt = NOW - 1000;
  const neon = planner(neonAt, [{ name: "view_file", args: { Path: Epsilon } }], { model: "neon" });
  const claude = planner(claudeAt, [run("codex exec go", { Cwd: Epsilon })], { model: "claude-sonnet-5-5-medium" });
  conversation(root, "neon", [neon], neonAt);
  const expected = read(root);
  assert.deepEqual(expected, { projects: { epsilon: { active: true, lastActivity: at(neonAt), startedAt: at(neonAt), focus: "Exploring" } } });
  conversation(root, "claude", [claude], claudeAt);
  assert.deepEqual(read(root), expected);
  conversation(root, "neon", [neon, claude], claudeAt);
  assert.deepEqual(read(root), expected);

  conversation(root, "neon", [neon], neonAt);
  conversation(root, "claude", [planner(neonAt - 1000, [run("npm test", { Cwd: Epsilon })]), claude], claudeAt);
  assert.deepEqual(read(root), { projects: { epsilon: { ...expected.projects.epsilon, workers: 2 } } },
    "a later Claude write cannot move an older Neon touch ahead of a newer one");
});

test("only a recognized top-level planner model can update a conversation's identity", (t) => {
  const model = "gemini-4-hydrogen-tiered-high";
  const fake = "gemini-4-carbon-tiered-high";
  const body = THINKING_SENTINEL.repeat(4400);
  const touch = planner(NOW - 2000, [{ name: "view_file", args: { Path: Epsilon } }]);
  const parse = (...records) => parseAntigravityTail(jsonl(records), ROOTS, { fromStart: true }).model;
  for (const record of [
    { ...userInput(NOW - 1000), model: fake },
    { ...system(NOW - 1000), model: fake },
    { ...userInput(NOW - 1000), content: body, model: fake },
    { ...system(NOW - 1000), content: body, model: fake },
    { type: "GENERIC", payload: { type: "PLANNER_RESPONSE", model: fake }, content: body, model: fake },
    { type: "PLANNER_RESPONSE", payload: { model: fake }, thinking: body },
    { type: "PLANNER_RESPONSE", thinking: JSON.stringify({ model: fake }) + body },
    `{"type":"PLANNER_RESPONSE","model":"${fake}","content":"${body}","t\\u0079pe":"USER_INPUT"}`,
    planner(NOW - 1000, [], { model: "gemini-4-sk-secret123" }),
    planner(NOW - 1000, [], { model: "gemini-4-neon-sk-secret123" }),
    planner(NOW - 1000, [], { model: "gemini-4-aaaaaaa1-abcd-1234-abcd-100000000000" }),
  ]) {
    assert.equal(parse(touch, record), null);
    assert.equal(parse({ ...touch, model }, record), "gemini-4-hydrogen-high");
  }
  assert.equal(parse({ ...touch, model }, planner(NOW - 1000, [], { model: "gemini-4-neon-high" })), "gemini-4-neon-high");
  const oversized = { type: "PLANNER_RESPONSE", content: body, model, created_at: at(NOW - 3000) };
  assert.equal(parse({ ...oversized, content: body.repeat(4) }, touch), "gemini-4-hydrogen-high", "large tail metadata is read without parsing its body");
  const root = home();
  t.after(() => rmSync(root, { recursive: true }));
  conversation(root, "boundary", [oversized, touch], NOW - 2000);
  assert.equal(read(root).models.epsilon[0].model, "gemini-4-hydrogen-high", "metadata survives a line crossing the file tail boundary");
});

test("Antigravity dispatch resolves watched agy directories and uses shell location only if none match", () => {
  const helper = "G:/fixture/scratch";
  const runAgy = (...dirs) => run(`Set-Location "${ALPHA}"; agy -p ${dirs.map((dir) => `--add-dir="${dir}"`).join(" ")} --model=gemini-4-hydrogen-high go`);
  const parse = (...dirs) => parseAntigravityTail(jsonl([planner(NOW, [runAgy(...dirs)])]), ROOTS, { fromStart: true });
  assert.deepEqual(Object.keys(parse(Epsilon, helper).dispatches), ["epsilon"]);
  assert.deepEqual(Object.keys(parse(helper, helper + "/subdir").dispatches), ["alpha"]);
  assert.deepEqual(Object.keys(parse(Epsilon, Epsilon + "\\src", helper).dispatches), ["epsilon"]);
  assert.deepEqual(parse(Epsilon, ALPHA, helper).dispatches, {});
});

test("an agy --add-dir path is attributed to the most specific watched root", () => {
  const parent = "G:\\fixture\\project";
  const child = parent + "\\subproject";
  const roots = new Map([["project", parent], ["subproject", child]]);
  const record = planner(NOW, [run(`agy -p --add-dir="${child}" --model=gemini-4-hydrogen-high go`, { Cwd: parent })]);
  const parsed = parseAntigravityTail(jsonl([record]), roots, { fromStart: true });
  assert.deepEqual(Object.keys(parsed.projects), ["subproject"]);
  assert.deepEqual(Object.keys(parsed.dispatches), ["subproject"]);
});

test("agy dispatchOf handles .bat, =value flags, and -p with utility words as prompt", () => {
  assert.equal(dispatchTarget(`agy -p "help"`), "gemini");
  assert.equal(dispatchTarget(`agy -p=help`), "gemini");
  assert.equal(dispatchTarget(`agy --print=go`), "gemini");
  assert.equal(dispatchTarget(`agy --model=gemini-4-hydrogen-xhigh --print=go`), "model-gemini-4-hydrogen-xhigh");
  assert.equal(dispatchTarget(`agy -m=gemini-4-hydrogen-high -p=help`), "model-gemini-4-hydrogen-high");
  assert.equal(dispatchTarget(`C:\\tools\\agy.bat -p "go"`), "gemini");
  assert.equal(dispatchTarget(`agy.bat --model=gemini-4-hydrogen-xhigh -p "go"`), "model-gemini-4-hydrogen-xhigh");
  assert.equal(dispatchTarget(`agy help`), null);
  assert.equal(dispatchTarget(`agy models -p`), null);
});
