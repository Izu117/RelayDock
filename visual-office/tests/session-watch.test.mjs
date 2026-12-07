import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { AgentActivity } from "../agent-activity.mjs";
import { projectRoots, verifyGitRoot } from "../cli-bridge.mjs";
import { CodexActivity } from "../codex-activity.mjs";
import { createProcessSensor } from "../process-sensor.mjs";
import { execFileSync } from "node:child_process";
import { officeSnapshot } from "../src/office-snapshot.ts";
import { watchKeys } from "../src/office-rooms.ts";
import { createDelegationLedger, createOfficeProjects, createWorktreeCache, parseTranscriptTail, parseWorktreeList, pathIdentity, sessionWatch as liveSessionWatch, watchProjects as liveWatchProjects, watchRoots } from "../session-watch.mjs";

// Unit fixtures never read the host's real Shared Brain, ~/.codex or ~/.gemini; a test that targets one passes its own.
const ISOLATED = { sharedBrain: null, codex: null, antigravity: null };
// The additive role summary of a project with no activity at all.
const QUIET_ROLES = { neon: { active: false }, claude: { active: false, workers: 0 }, codex: { active: false, workers: 0 } };
const watchProjects = (options) => liveWatchProjects({ ...ISOLATED, ...options });
const sessionWatch = (options) => liveSessionWatch({ ...ISOLATED, processSensor: null, ...options });

// Synthetic fixtures only; every test injects its own claudeHome under os.tmpdir().
const iso = (ms) => new Date(ms).toISOString();
const line = (record) => JSON.stringify(record) + "\n";
const projectDir = (home, root) => join(home, "projects", root.replace(/[^a-z0-9_-]/gi, "-"));

// The six watched keys, in room order, each on a synthetic relative root.
const KEYS = ["alpha", "beta", "gamma", "delta", "epsilon", "relay"];
const FIXTURE_ROOTS = new Map(KEYS.map((id) => [id, id + "-project"]));

test("process nudges sample after 400ms, remain single-flight, and respect closure", async (t) => {
  const callbacks = [];
  let now = 1000;
  const exec = (_file, _args, _options, done) => callbacks.push(done);
  const sensor = createProcessSensor({ platform: "win32", clock: () => now, exec });
  t.after(() => sensor.close());
  const inputs = { roots: FIXTURE_ROOTS, agents: [] };
  sensor.read(inputs);
  callbacks[0](null, "[]");
  await setImmediate();
  now += 399;
  sensor.nudge();
  assert.equal(callbacks.length, 1);
  now += 1;
  sensor.read(inputs);
  assert.equal(callbacks.length, 1, "read still respects its 1500ms cache");
  sensor.nudge();
  assert.equal(callbacks.length, 2, "only an explicit nudge refreshes early");
  now += 500;
  sensor.nudge();
  assert.equal(callbacks.length, 2, "a nudge never overlaps a running query");
  callbacks[1](new Error("synthetic query failure"));
  await setImmediate();
  assert.equal(sensor.read(inputs).stale, true);
  sensor.nudge();
  assert.equal(callbacks.length, 3, "a later nudge can recover from a query failure");
  sensor.close();
  callbacks[2](null, "[]");
  await setImmediate();
  now += 500;
  sensor.nudge();
  createProcessSensor({ platform: "linux", exec }).nudge();
  assert.equal(callbacks.length, 3, "closed and unsupported sensors do no work");
});

const SESSION = "10000000-0000-4000-8000-000000000001";

function assistant(command, { id, name = "Bash", at }) {
  return {
    type: "assistant",
    timestamp: iso(at),
    cwd: "C:\\fixture",
    sessionId: SESSION,
    version: "2.1.321",
    message: { content: [{ type: "tool_use", id, name, input: { command, description: "delegate" } }] },
  };
}

function result(toolUseId, { at, isError = false, interrupted = false } = {}) {
  return {
    type: "user",
    timestamp: iso(at),
    cwd: "C:\\fixture",
    sessionId: SESSION,
    version: "2.1.321",
    message: { content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: isError }] },
    toolUseResult: { stdout: "STDOUT_SENTINEL", stderr: "", interrupted },
  };
}

function writeTranscript(home, root, records, mtimeMs) {
  const dir = projectDir(home, root);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "session.jsonl");
  writeFileSync(file, records.map(line).join(""));
  if (mtimeMs !== undefined) {
    const t = new Date(mtimeMs);
    utimesSync(file, t, t);
  }
  return file;
}

test("the runner has an empty allowlist by default", () => {
  assert.deepEqual([...projectRoots], []);
});

test("A1: a fresh transcript marks only its own project active, then goes idle", () => {
  const home = mkdtempSync(join(tmpdir(), "izu-watch-a1-"));
  const now = Date.now();
  const file = writeTranscript(home, "beta-project", [assistant("git status", { id: "x", at: now })], now);
  const active = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now });
  assert.equal(active.projects.beta.claude.active, true);
  assert.equal(active.projects.beta.claude.sessions, 1);
  assert.equal(active.projects.alpha.claude.active, false);
  assert.equal(active.projects.delta.claude.active, false);

  utimesSync(file, new Date(now - 120001), new Date(now - 120001));
  const idle = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now });
  assert.equal(idle.projects.beta.claude.active, false);
});

test("Claude role uses fixed tool labels and a new run never inherits the previous run's tool", () => {
  const home = mkdtempSync(join(tmpdir(), "izu-watch-role-"));
  const now = Date.parse("2026-12-02T08:00:00Z");
  const old = now - 600_000;
  const start = now - 5000;
  const prompt = "PROMPT_CLAUDE_FIXTURE";
  const command = "echo COMMAND_CLAUDE_FIXTURE";
  const path = "C:\\fixture\\PATH_CLAUDE_FIXTURE.txt";
  const record = { type: "user", timestamp: iso(start), message: { content: prompt } };
  const previous = assistant(command, { id: "old", name: "Bash", at: old });
  const read = (time = now) => watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now: time }).projects.alpha.roles.claude;
  writeTranscript(home, "alpha-project", [previous, record], start);
  assert.deepEqual(read(), { active: true, workers: 0, lastActivity: iso(start), activity: "Working", startedAt: iso(start) });

  const cases = [["Read", "Reading code"], ["Edit", "Editing code"], ["PowerShell", "Running command"], ["Agent", "Calling subagent"], ["mcp__PROMPT_CLAUDE_FIXTURE", "Working"]];
  for (const [name, activity] of cases) {
    const call = assistant(command, { id: "call", name, at: now });
    Object.assign(call.message.content[0].input, { file_path: path, prompt });
    writeTranscript(home, "alpha-project", [previous, record, call], now);
    const role = read();
    assert.deepEqual(role, { active: true, workers: 0, lastActivity: iso(now), activity, startedAt: iso(start) });
    assert.doesNotMatch(JSON.stringify(role), /PROMPT_CLAUDE_FIXTURE|COMMAND_CLAUDE_FIXTURE|PATH_CLAUDE_FIXTURE/);
  }
  const idle = read(now + 120_001);
  assert.equal(idle.active, false);
  assert.equal("activity" in idle || "startedAt" in idle, false);
});

test("Claude-launched Codex gets a fixed audit label for read-only dispatches and keeps the launch time", () => {
  const home = mkdtempSync(join(tmpdir(), "izu-watch-audit-role-"));
  const now = Date.parse("2026-12-02T08:00:00Z");
  const start = now - 8000;
  for (const [options, expected] of [["--sandbox read-only", "Auditing"], ["--sandbox workspace-write", "Working"]]) {
    const dispatch = assistant(`codex exec ${options} "PROMPT_CODEX_FIXTURE C:\\fixture\\PATH_CODEX_FIXTURE"`, { id: "cli", at: start });
    writeTranscript(home, "alpha-project", [dispatch], now);
    const { roles } = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now }).projects.alpha;
    assert.deepEqual(roles.codex, { active: true, workers: 0, activity: expected, startedAt: iso(start) });
    assert.doesNotMatch(JSON.stringify(roles), /PROMPT_CODEX_FIXTURE|PATH_CODEX_FIXTURE|codex exec|--sandbox/);
  }
});

test("Claude drops malformed timestamp text and emits canonical UTC delegation and role times", () => {
  const home = mkdtempSync(join(tmpdir(), "izu-watch-time-"));
  const now = Date.parse("2026-12-02T09:00:00.123Z");
  const launch = assistant("codex exec", { id: "cli", at: now });
  const bad = ["0", "Wed, 02 Dec 2026 09:00:00 GMT (STAMP_MARKER)"];
  for (const timestamp of bad) {
    writeTranscript(home, "alpha-project", [{ ...launch, timestamp }], now);
    const { roles, delegations, lastDelegation } = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now }).projects.alpha;
    assert.equal(roles.claude.startedAt, undefined);
    assert.equal(roles.codex.startedAt, undefined);
    assert.equal(delegations[0].startedAt, null);
    assert.equal(lastDelegation, undefined);
    assert.doesNotMatch(JSON.stringify({ roles, delegations }), /STAMP_MARKER/);
  }
  const begin = "2026-12-02T16:00:00.123456789+07:00";
  const end = "2026-12-02T16:00:01.123+07:00";
  const records = [{ ...launch, timestamp: begin }, { ...result("cli", { at: now + 1000 }), timestamp: end }];
  const tail = parseTranscriptTail(records.map(line).join(""), { fromStart: true });
  assert.equal(tail.lastTimestamp, iso(now + 1000));
  assert.equal(tail.runStartedAt, iso(now));
  writeTranscript(home, "alpha-project", records, now + 1000);
  const { roles, lastDelegation } = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now: now + 1000 }).projects.alpha;
  assert.equal(roles.claude.startedAt, iso(now));
  assert.equal(lastDelegation.launchedAt, iso(now));
  assert.equal(lastDelegation.returnedAt, iso(now + 1000));
});

test("Claude retains a verified start across the 256 KiB tail cutoff and forgets it after inactivity", () => {
  const home = mkdtempSync(join(tmpdir(), "izu-watch-tail-start-"));
  const start = Date.parse("2026-12-02T09:00:00Z");
  const file = writeTranscript(home, "alpha-project", [assistant("read", { id: "start", name: "Read", at: start })], start);
  const runStarts = new Map();
  const poll = (now, cache = runStarts) => watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now, runStarts: cache, listWorktrees: () => [] }).projects.alpha.roles.claude;
  const append = (at) => {
    appendFileSync(file, "x".repeat(256 * 1024) + "\n" + line(assistant("edit", { id: "follow-up", name: "Edit", at })));
    utimesSync(file, new Date(at), new Date(at));
  };
  assert.equal(poll(start).startedAt, iso(start));
  const ongoing = start + 90_000;
  append(ongoing);
  assert.deepEqual(poll(ongoing), { active: true, workers: 0, lastActivity: iso(ongoing), activity: "Editing code", startedAt: iso(start) });
  assert.equal(poll(ongoing, new Map()).startedAt, undefined, "a cold tail cannot establish the start");
  assert.equal(poll(ongoing + 120_001).active, false);
  assert.equal(runStarts.size, 0);
  const restart = ongoing + 121_000;
  append(restart);
  assert.equal(poll(restart).startedAt, undefined);
  appendFileSync(file, line(assistant("read", { id: "new-run", name: "Read", at: restart + 120_001 })));
  utimesSync(file, new Date(restart + 120_001), new Date(restart + 120_001));
  assert.equal(poll(restart + 120_001).startedAt, iso(restart + 120_001), "a visible gap verifies a new start");
});

test("A2: delegation targets, running/ended, TASK labels, redaction and length cap", () => {
  const home = mkdtempSync(join(tmpdir(), "izu-watch-a2-"));
  const now = Date.now();
  const secret = "sk-live-0123456789abcdef0123456789abcdef";
  const longLabel = "word ".repeat(60).trim();

  const solCommand = 'codex exec --json "\\nTASK: Build the Beta trainer\\nCANARY_PROMPT_BODY token=' + secret + '"';
  const ds1Command = 'opencode run --standalone --agent build "\nTASK: Run DeepSeek\nRead code"';
  const gem1Command = 'agy "\nTASK: Draw an illustration\nA blue kite"';
  const ds2Command = '& "C:\\apps\\opencode-cli.exe" run "\nTASK: Run Pro\ndeepseek pro task"';
  const longCommand = 'codex exec "\nTASK: ' + longLabel + '\nbody"';
  const redactCommand = 'opencode run "\nTASK: use secret ' + secret + '\nbody"';

  const records = [
    assistant(solCommand, { id: "sol1", at: now }),
    assistant(ds1Command, { id: "ds1", at: now + 1 }),
    result("ds1", { at: now + 2 }),
    assistant(gem1Command, { id: "gem1", at: now + 3 }),
    result("gem1", { at: now + 4, interrupted: true }),
    assistant(ds2Command, { id: "ds2", name: "PowerShell", at: now + 5 }),
    result("ds2", { at: now + 6 }),
    assistant(longCommand, { id: "long1", at: now + 7 }),
    assistant(redactCommand, { id: "redact1", at: now + 8 }),
  ];
  writeTranscript(home, "beta-project", records, now + 8);
  const observed = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now: now + 8 });
  const delegations = observed.projects.beta.delegations;
  const byId = (id) => delegations.find((d) => d.id === id);

  assert.equal(byId("sol1").target, "sol");
  assert.equal(byId("sol1").label, "Build the Beta trainer");
  assert.equal(byId("sol1").state, "running");
  assert.equal("ok" in byId("sol1"), false);

  assert.equal(byId("ds1").target, "deepseek");
  assert.equal(byId("ds1").label, "Run DeepSeek");
  assert.equal(byId("ds1").state, "ended");
  assert.equal(byId("ds1").ok, true);

  assert.equal(byId("gem1").target, "gemini");
  assert.equal(byId("gem1").label, "Draw an illustration");
  assert.equal(byId("gem1").state, "ended");
  assert.equal(byId("gem1").ok, false);

  assert.equal(byId("ds2").target, "deepseek");
  assert.equal(byId("ds2").state, "ended");
  assert.equal(byId("ds2").ok, true);

  assert.equal(byId("long1").label.length, 80);
  assert.ok(byId("long1").label.endsWith("…"));

  assert.equal(byId("redact1").label, "use secret [redacted]");

  const payload = JSON.stringify(observed);
  assert.equal(payload.includes("CANARY_PROMPT_BODY"), false);
  assert.equal(payload.includes(secret), false);
  assert.equal(payload.includes("STDOUT_SENTINEL"), false);
});

test("TASK labels redact profile paths and UUIDs while retaining the tool-use identifier", () => {
  const at = Date.parse("2026-12-03T08:00:00Z");
  const paths = [String.raw`C:\Users\Test User\private.txt`, "~/private file.txt", "/Users/fixture/private.txt", "/home/fixture/private.txt"];
  for (const path of paths) {
    const command = `codex exec "\nTASK: Check '${path}' for run-${SESSION}\n"`;
    const records = [assistant(command, { id: SESSION, at }), result(SESSION, { at: at + 1 })];
    const [delegation] = parseTranscriptTail(records.map(line).join(""), { fromStart: true }).delegations;
    assert.equal(delegation.id, SESSION);
    assert.equal(delegation.label, "Check '[redacted]' for run-[redacted]");
    assert.equal(delegation.ok, true);
  }
});

test("TASK labels use the shared sanitizer for credentials and private paths", () => {
  const cases = [
    ["Email fixture@example.com; continue", "Email [redacted]; continue"],
    ["Key AKIA0123456789ABCDEF", "Key [redacted]"],
    ["Key ASIA0123456789ABCDEF", "Key [redacted]"],
    ["Slack xoxb-fixture-token", "Slack [redacted]"],
    ["GitHub gho_fixture1234", "GitHub [redacted]"],
    [String.raw`Read 'G:\fixtures\_private\draft.txt'; continue`, "Read '[redacted]'; continue"],
    ["Header Authorization: Basic Zml4dHVyZQ==", "Header [redacted]"],
    ["Header Authorization: Basic dXNlcjpwYXNz", "Header [redacted]"],
    ["Header Basic dXNlcjpwYXNz; continue", "Header [redacted]; continue"],
    ['Use secret="my top secret"; continue', "Use [redacted]; continue"],
    [String.raw`Use secret='it\'s top secret'; continue`, "Use [redacted]; continue"],
  ];
  for (const [label, expected] of cases) {
    const record = assistant(`codex exec "\nTASK: ${label}\n"`, { id: "redaction-fixture", at: Date.now() });
    const [delegation] = parseTranscriptTail(line(record), { fromStart: true }).delegations;
    assert.equal(delegation.label, expected);
  }
});

test("A3: two simultaneous sessions in two projects show independent delegations", () => {
  const home = mkdtempSync(join(tmpdir(), "izu-watch-a3-"));
  const now = Date.now();
  writeTranscript(home, "beta-project", [assistant('codex exec "\nTASK: Beta\nbody"', { id: "sol-beta", at: now })], now);
  writeTranscript(home, "alpha-project", [assistant('opencode run "\nTASK: Alpha\nbody"', { id: "ds-alpha", at: now })], now);
  const observed = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now });

  assert.equal(observed.projects.beta.claude.active, true);
  assert.equal(observed.projects.alpha.claude.active, true);
  assert.equal(observed.projects.delta.claude.active, false);
  assert.equal(observed.projects.beta.delegations[0].target, "sol");
  assert.equal(observed.projects.beta.delegations[0].id, "sol-beta");
  assert.equal(observed.projects.alpha.delegations[0].target, "deepseek");
  assert.equal(observed.projects.alpha.delegations[0].id, "ds-alpha");
});

test("parseTranscriptTail drops the first line only when not fromStart", () => {
  const now = Date.now();
  const first = line(assistant('codex exec "\nTASK: first\nbody"', { id: "first", at: now }));
  const second = line(assistant('opencode run "\nTASK: second\nbody"', { id: "second", at: now + 1 }));
  const text = first + second;
  assert.deepEqual(parseTranscriptTail(text, { fromStart: false }).delegations.map((d) => d.id), ["second"]);
  assert.deepEqual(parseTranscriptTail(text, { fromStart: true }).delegations.map((d) => d.id), ["second", "first"]);
  assert.equal(parseTranscriptTail("", { fromStart: true }).delegations.length, 0);
  assert.equal(parseTranscriptTail("not json\n", { fromStart: true }).delegations.length, 0);
});

test("a running delegation in a now-idle session is reported ended without ok", () => {
  const home = mkdtempSync(join(tmpdir(), "izu-watch-idle-"));
  const now = Date.now();
  writeTranscript(home, "beta-project", [
    assistant('codex exec "\nTASK: running\nbody"', { id: "run1", at: now - 180000 }),
  ], now - 180000);
  const observed = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now });
  assert.equal(observed.projects.beta.claude.active, false);
  const run = observed.projects.beta.delegations.find((d) => d.id === "run1");
  assert.equal(run.state, "ended");
  assert.equal("ok" in run, false);
});

test("A5: huge files are tail-read only, and malformed/missing/unreadable inputs never throw", () => {
  const home = mkdtempSync(join(tmpdir(), "izu-watch-a5-"));
  const now = Date.now();

  // Malformed and blank lines are ignored; api-request-blob never duplicates a delegation.
  const malformedDir = projectDir(home, "alpha-project");
  mkdirSync(malformedDir, { recursive: true });
  const malformed = join(malformedDir, "session.jsonl");
  writeFileSync(malformed, [
    "{ not json",
    "",
    JSON.stringify(assistant('codex exec "\nTASK: ok\nbody"', { id: "ok", at: now })),
    JSON.stringify({ type: "api-request-blob", timestamp: iso(now), message: { content: [{ type: "tool_use", id: "dup", name: "Bash", input: { command: "codex exec -m gpt-6.1-sol" } }] } }),
    JSON.stringify(assistant('codex exec "\nTASK: dup\nbody"', { id: "dup", at: now + 1 })),
    '{"type": "assistant"',
  ].join("\n") + "\n");
  utimesSync(malformed, new Date(now), new Date(now));
  const alpha = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now }).projects.alpha;
  assert.equal(alpha.claude.active, true);
  assert.equal(alpha.delegations.filter((d) => d.id === "dup").length, 1);
  assert.equal(alpha.delegations.find((d) => d.id === "ok").target, "sol");

  // 2 MiB file: only the last 256 KiB is read, so an early delegation is never seen.
  const betaDir = projectDir(home, "beta-project");
  mkdirSync(betaDir, { recursive: true });
  const big = join(betaDir, "big.jsonl");
  const head = line(assistant("echo head", { id: "head", at: now }));
  const early = line(assistant('codex exec "\nTASK: early\nbody"', { id: "early", at: now + 1 }));
  const late = line(assistant('opencode run "\nTASK: late\nbody"', { id: "late", at: now + 2 }));
  const filler = Buffer.alloc(2 * 1024 * 1024, 0x61); // 2 MiB of garbage, no newline
  writeFileSync(big, Buffer.concat([Buffer.from(head), Buffer.from(early), filler, Buffer.from("\n"), Buffer.from(late)]));
  utimesSync(big, new Date(now + 2), new Date(now + 2));
  const beta = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now: now + 2 }).projects.beta;
  assert.equal(beta.claude.active, true);
  assert.equal(beta.delegations.find((d) => d.id === "early"), undefined);
  assert.equal(beta.delegations.find((d) => d.id === "late").target, "deepseek");

  // Empty dir, missing dir and a file where a directory is expected all stay sane.
  mkdirSync(projectDir(home, "delta-project"), { recursive: true });
  const empty = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now });
  const { lanes: emptyLanes, ...emptyProject } = empty.projects.delta;
  assert.equal(emptyLanes.length, 3);
  assert.deepEqual(emptyProject, { claude: { active: false, lastActivity: null, sessions: 0 }, delegations: [], agents: [], lastPrompt: null, roles: QUIET_ROLES });

  const homeMissing = mkdtempSync(join(tmpdir(), "izu-watch-a5-missing-"));
  const missing = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: homeMissing, now });
  const { lanes: missingLanes, ...missingProject } = missing.projects.beta;
  assert.equal(missingLanes.length, 3);
  assert.deepEqual(missingProject, { claude: { active: false, lastActivity: null, sessions: 0 }, delegations: [], agents: [], lastPrompt: null, roles: QUIET_ROLES });

  const homeFile = mkdtempSync(join(tmpdir(), "izu-watch-a5-file-"));
  mkdirSync(join(homeFile, "projects"));
  writeFileSync(projectDir(homeFile, "alpha-project"), "not a directory"); // a file where the alpha directory should be
  const unreadable = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: homeFile, now });
  // A directory we could not look at is not an empty project: the zero is marked unverified.
  const { lanes: unreadableLanes, ...unreadableProject } = unreadable.projects.alpha;
  assert.deepEqual(unreadableLanes.map((lane) => lane.status), ["quiet", "unknown", "unknown"]);
  assert.deepEqual(unreadableProject, { claude: { active: false, lastActivity: null, sessions: 0 }, delegations: [], agents: [], lastPrompt: null, partial: ["agents", "transcripts"], roles: QUIET_ROLES });
});

function middleware(options) {
  let handler;
  sessionWatch(options).configureServer({ middlewares: { use: (_, callback) => { handler = callback; } } });
  return ({ method = "GET", url = "/", host = "127.0.0.1:4173", origin = "http://127.0.0.1:4173",
    remoteAddress = "127.0.0.1", omitOrigin = false } = {}) => new Promise((resolve) => {
    const headers = { host };
    if (!omitOrigin && origin !== undefined) headers.origin = origin;
    const request = Object.assign(Readable.from([]), { url, method, socket: { remoteAddress }, headers });
    let code;
    handler(request, {
      writeHead: (status) => { code = status; },
      end: (payload) => { resolve({ code, response: payload === undefined ? null : JSON.parse(payload) }); },
    });
  });
}

test("watch middleware is loopback-only, GET-only and exact-host/origin", async () => {
  const home = mkdtempSync(join(tmpdir(), "izu-watch-mw-"));
  const now = Date.now();
  writeTranscript(home, "beta-project", [assistant("git status", { id: "mw", at: now })], now);
  const call = middleware({ roots: FIXTURE_ROOTS, claudeHome: home, now });

  const ok = await call();
  assert.equal(ok.code, 200);
  assert.deepEqual(Object.keys(ok.response.projects), KEYS);
  assert.equal(typeof ok.response.observedAt, "string");

  const noOrigin = await call({ omitOrigin: true });
  assert.equal(noOrigin.code, 200);

  assert.deepEqual(await call({ method: "POST" }), { code: 403, response: { error: "Localhost app only." } });
  assert.equal((await call({ host: "localhost:4173" })).code, 403);
  assert.equal((await call({ origin: "http://evil.example" })).code, 403);
  assert.equal((await call({ remoteAddress: "192.168.1.10" })).code, 403);
  assert.deepEqual(await call({ url: "/other" }), { code: 404, response: { error: "Not found." } });
  assert.equal((await call({ url: "/" })).code, 200);
});

function streamWorld(t, options = {}) {
  const claudeHome = mkdtempSync(join(tmpdir(), "izu-stream-"));
  const httpServer = new EventEmitter();
  const handlers = new Map();
  t.after(() => { httpServer.emit("close"); rmSync(claudeHome, { recursive: true }); });
  sessionWatch({ claudeHome, roots: new Map([["relay", "relay-project"]]), listWorktrees: () => [], activity: new AgentActivity(), ...options })
    .configureServer({ httpServer, middlewares: { use: (path, fn) => handlers.set(path, fn) } });
  const connect = ({ endpoint = "/__izu/stream", host = "127.0.0.1:4173", origin, url = "/", remoteAddress = "127.0.0.1", method = "GET" } = {}) => {
    const req = Object.assign(new EventEmitter(), { url, method, socket: { remoteAddress }, headers: { host, origin } });
    const res = Object.assign(new EventEmitter(), { frames: [], writeHead(code, headers) { this.code = code; this.headers = headers; },
      flushHeaders() { this.flushed = true; }, write(frame) { this.frames.push(frame); return true; }, end(body) { this.body = body; this.ended = true; } });
    handlers.get(endpoint)(req, res);
    return { req, res };
  };
  return { connect, httpServer, handlers, claudeHome };
}

function streamPayload(frame) {
  assert.match(frame, /^event: snapshot\ndata: .+\n\n$/);
  return JSON.parse(frame.split("\n")[1].slice(6));
}

test("stream shares watch loopback policy and honors configurable host and the client cap", (t) => {
  const host = "127.0.0.1:4174";
  const { connect, handlers, httpServer } = streamWorld(t, { allowedHost: host });
  assert.deepEqual([...handlers.keys()], ["/__izu/stream", "/__izu/watch"]);
  for (const config of [{ host: "localhost:4174" }, { host, method: "POST" }, { host, origin: "https://evil.example" }, { host, remoteAddress: "::1" }]) {
    assert.equal(connect(config).res.code, 403);
  }
  assert.equal(connect({ host, url: "/other" }).res.code, 404);
  assert.equal(connect({ endpoint: "/__izu/watch", host, origin: `http://${host}` }).res.code, 200);
  const active = Array.from({ length: 16 }, () => connect({ host, url: "", origin: `http://${host}` }));
  const rejected = connect({ host }).res;
  assert.equal(rejected.code, 503);
  assert.deepEqual(JSON.parse(rejected.body), { error: "Watch stream unavailable." });
  active[0].req.emit("close");
  assert.equal(connect({ host }).res.code, 200);
  httpServer.emit("close");
  assert.equal(active[1].res.ended, true);
  assert.equal(connect({ host }).res.code, 503);
});

test("stream frames immediate snapshots, pushes process changes early and stops on the last disconnect", async (t) => {
  let sample = new Map();
  let changed;
  let stopped = 0;
  let started = 0;
  const processSensor = {
    start: (notify) => { changed = notify; started++; }, stop: () => { stopped++; },
    read: ({ roots, now }) => {
      assert.deepEqual(roots.get("relay"), ["relay-project", "registered-worktree"]);
      return { available: true, checkedAt: now, stale: false, byProject: sample, seenExit: new Map() };
    },
  };
  const now = Date.now();
  const { connect } = streamWorld(t, { processSensor, listWorktrees: () => ["registered-worktree"] });
  assert.equal(started, 0, "configureServer does not start sampling");
  const { req, res } = connect();
  assert.equal(res.code, 200);
  assert.deepEqual(res.headers, { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache, no-store",
    Connection: "keep-alive", "X-Accel-Buffering": "no" });
  assert.equal(res.flushed, true);
  assert.equal(started, 1);
  assert.deepEqual(streamPayload(res.frames[0]).projects.relay.roles, QUIET_ROLES);
  const proc = { target: "claude", mode: "headless", model: "claude-opus-4-6", pid: 987654, startedAtMs: now };
  sample = new Map([["relay", { claude: [proc], codex: [], extras: [] }]]);
  changed();
  await setImmediate();
  const second = streamPayload(res.frames[1]);
  assert.equal(second.projects.relay.roles.claude.active, true);
  assert.equal(second.projects.relay.roles.claude.startedAt, iso(now));
  assert.doesNotMatch(res.frames[1], /987654|registered-worktree/);
  const polling = connect({ endpoint: "/__izu/watch" });
  assert.deepEqual(JSON.parse(polling.res.body).projects, second.projects);
  sample = new Map();
  changed();
  await setImmediate();
  assert.equal(streamPayload(res.frames[2]).projects.relay.roles.claude.active, false);
  res.emit("close");
  req.emit("close");
  changed();
  await setImmediate();
  assert.equal(res.frames.length, 3);
  assert.equal(stopped, 1);
});

test("editing office-projects.json invalidates the cached config and wakes SSE", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relay-projects-wake-"));
  const file = join(dir, "office-projects.json");
  const officeProjects = createOfficeProjects({ file, ttlMs: 60000 });
  const { connect, httpServer } = streamWorld(t, { officeProjects });
  t.after(() => { httpServer.emit("close"); rmSync(dir, { recursive: true, force: true }); });
  const { res } = connect();
  assert.deepEqual(Object.keys(streamPayload(res.frames[0]).projects), ["relay"]);
  res.write = (frame) => { res.emit("snapshot", streamPayload(frame)); return true; };
  const controller = new AbortController();
  // Keep the event loop alive while the non-persistent watcher waits for the file change.
  const deadline = setTimeout(() => controller.abort(), 5000);
  try {
    const pushed = once(res, "snapshot", { signal: controller.signal });
    writeFileSync(file, JSON.stringify({ replaceDefaults: true, projects: [
      { id: "custom", name: "Custom", root: "C:\\Projects\\Custom" },
    ] }));
    const [updated] = await pushed;
    assert.equal(updated.replaceCatalog, true);
    assert.deepEqual(Object.keys(updated.projects), ["custom"]);
    assert.deepEqual(updated.catalog, [{ id: "custom", name: "Custom", root: "C:\\Projects\\Custom" }]);
  } finally {
    clearTimeout(deadline);
  }
});

test("stream removes a resetting client and still delivers the same tick to its sibling", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: new Date("2026-12-03T08:00:00Z") });
  const { connect } = streamWorld(t);
  const broken = connect();
  const healthy = connect();
  let writes = 0;
  let closes = 0;
  broken.res.write = () => { writes++; throw new Error("synthetic socket reset on write"); };
  broken.res.end = () => { closes++; throw new Error("synthetic socket reset on end"); };

  t.mock.timers.tick(2000);
  assert.equal(writes, 1);
  assert.equal(closes, 1);
  assert.equal(broken.req.listenerCount("close"), 0);
  assert.equal(healthy.res.frames.length, 2);
  assert.notEqual(streamPayload(healthy.res.frames[1]).observedAt, streamPayload(healthy.res.frames[0]).observedAt);

  t.mock.timers.tick(2000);
  assert.equal(writes, 1);
  assert.equal(healthy.res.frames.length, 3);
});

test("stream refreshes observedAt on a periodic snapshot and consumes transcript changes on a watch tick", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: new Date("2026-12-03T08:00:00Z") });
  const { connect, claudeHome } = streamWorld(t);
  const { req, res } = connect();
  const first = streamPayload(res.frames[0]);
  t.mock.timers.tick(1000);
  assert.equal(res.frames.length, 1, "observedAt alone does not trigger a change snapshot");
  t.mock.timers.tick(1000);
  assert.notEqual(streamPayload(res.frames[1]).observedAt, first.observedAt);
  writeTranscript(claudeHome, "relay-project", [assistant("git status", { id: "fixture", at: Date.now() })], Date.now());
  t.mock.timers.tick(1000);
  assert.equal(streamPayload(res.frames[2]).projects.relay.roles.claude.active, true);
  req.emit("close");
  t.mock.timers.tick(3000);
  assert.equal(res.frames.length, 3);
});

test("live Claude trusts newest desktop turn boundaries and keeps quit time for the recent lane", (t) => {
  const home = mkdtempSync(join(tmpdir(), "izu-proc-claude-"));
  t.after(() => rmSync(home, { recursive: true }));
  let live = [], exits = [];
  const processSensor = { read: ({ now }) => ({ available: true, stale: false, checkedAt: now,
    byProject: new Map([["relay", { claude: live }]]), seenExit: new Map([["relay", { claude: exits }]]) }) };
  const now = Date.now();
  const proc = { target: "claude", mode: "headless", model: "claude-opus-4-6", pid: 9, startedAtMs: now };
  const room = (at) => watchProjects({ roots: new Map([["relay", "test"]]), claudeHome: home, activity: new AgentActivity(), listWorktrees: () => [], now: at, processSensor }).projects.relay;
  live = [proc];
  assert.deepEqual(room(now + 200).roles.claude, { active: true, workers: 0, activity: "Working", lastActivity: iso(now), startedAt: iso(now), model: proc.model });
  writeTranscript(home, "test", [{ type: "assistant", timestamp: iso(now - 500), message: { model: "claude-sonnet-4-6", stop_reason: "end_turn" } },
    { type: "cost-state", timestamp: iso(now + 100) }], now + 100);
  assert.equal(room(now + 200).roles.claude.model, proc.model, "old turn bookkeeping does not replace the process model");
  assert.equal(room(now + 200).roles.claude.startedAt, iso(now));
  const user = { type: "user", timestamp: iso(now + 300), message: { content: "PRIVATE_PROMPT" } };
  const ending = { type: "assistant", timestamp: iso(now + 400), message: { stop_reason: "end_turn", content: [{ type: "text", text: "private" }] } };
  const transcript = [user, ending, ...["last-prompt", "atis-latch", "cost-state"].map((type) => ({ type, timestamp: iso(now + 450) }))];
  writeTranscript(home, "test", transcript, now + 450);
  assert.equal(parseTranscriptTail(transcript.map(line).join(""), { fromStart: true }).turnOpen, false);
  assert.equal(room(now + 500).roles.claude.active, true, "headless still running after end_turn");
  live = [];
  exits = [{ ...proc, exitedAtMs: now + 600 }];
  assert.equal(room(now + 600).roles.claude.active, false);
  assert.equal(room(now + 600).roles.claude.lastActivity, iso(now + 600));
  writeTranscript(home, "test", [user, { type: "user", timestamp: iso(now + 650), origin: { kind: "task-notification" },
    message: { content: "<task-notification><task-id>other</task-id><status>completed</status></task-notification>" } }], now + 650);
  assert.equal(room(now + 650).roles.claude.active, false, "a task notice does not reopen a turn after a CLI quit");
  transcript.push({ ...user, timestamp: iso(now + 700) });
  writeTranscript(home, "test", transcript, now + 700);
  assert.equal(room(now + 700).roles.claude.active, true, "a later desktop turn still opens after a recorded CLI exit");
  assert.equal(parseTranscriptTail([ending, result("id", { at: now + 800 })].map(line).join(""), { fromStart: true }).turnOpen, true);
});

test("a headless Claude exit settles its own open turn while an older Desktop turn stays open", (t) => {
  const home = mkdtempSync(join(tmpdir(), "izu-proc-claude-exit-"));
  t.after(() => rmSync(home, { recursive: true }));
  const at = Date.parse("2026-12-03T08:00:00Z");
  const proc = { target: "claude", mode: "headless", model: null, pid: 9, startedAtMs: at + 1000, exitedAtMs: at + 1600 };
  const processSensor = { read: ({ now }) => ({ available: true, stale: false, checkedAt: now,
    byProject: new Map(), seenExit: new Map([["relay", { claude: [proc] }]]) }), canConfirm: () => false };
  const room = (now) => watchProjects({ roots: new Map([["relay", "test"]]), claudeHome: home, activity: new AgentActivity(),
    listWorktrees: () => [], now, processSensor }).projects.relay;
  const desktop = assistant("do work", { id: "desktop", at });
  const desktopOutput = result("desktop", { at: at + 1500 });
  const file = writeTranscript(home, "test", [desktop, desktopOutput], at + 1500);
  assert.equal(room(proc.exitedAtMs).claude.active, true, "Desktop remains active even when its last write was during the CLI run");

  const ending = { type: "assistant", timestamp: iso(at + 1700), message: { stop_reason: "end_turn" } };
  appendFileSync(file, line(ending));
  utimesSync(file, new Date(at + 1700), new Date(at + 1700));
  assert.equal(room(at + 1700).claude.active, false);

  writeTranscript(home, "test", [assistant("do work", { id: "headless", at: at + 1100 })], at + 1100);
  assert.equal(room(proc.exitedAtMs).claude.active, false, "matched exit settles without waiting for end_turn or confirmation");
});

test("confirmed delegation exit settles to unknown and a later notification supplies the actual outcome", (t) => {
  const home = mkdtempSync(join(tmpdir(), "izu-proc-delegation-"));
  t.after(() => rmSync(home, { recursive: true }));
  const at = Date.now();
  const launch = assistant("codex exec -s read-only go", { id: "ftool", at });
  launch.message.content[0].input.run_in_background = true;
  const ack = result("ftool", { at: at + 100 });
  ack.toolUseResult.backgroundTaskId = "ftask";
  const file = writeTranscript(home, "test", [launch, ack], at + 100);
  const activity = new AgentActivity();
  let seenExit = new Map();
  const processSensor = { read: ({ now }) => ({ available: true, checkedAt: now, stale: false, byProject: new Map(), seenExit }) };
  const room = (now) => watchProjects({ roots: new Map([["relay", "test"]]), claudeHome: home, activity, listWorktrees: () => [], now, processSensor }).projects.relay;
  assert.equal(room(at + 2999).lastDelegation.live, true);
  seenExit = new Map([["relay", { codex: [{ target: "codex", mode: "exec", model: null, startedAtMs: at + 100, exitedAtMs: at + 1500 }] }]]);
  const stopped = room(at + 1500);
  assert.equal(stopped.delegations[0].state, "ended");
  assert.equal(stopped.delegations[0].outcome, "unknown");
  assert.equal(stopped.lastDelegation.live, false);
  assert.equal(stopped.lastDelegation.outcome, "unknown");
  assert.equal(stopped.roles.codex.active, false);
  appendFileSync(file, line({ type: "user", timestamp: iso(at + 1600), origin: { kind: "task-notification" },
    message: { content: "<task-notification><task-id>ftask</task-id><tool-use-id>ftool</tool-use-id><status>completed</status></task-notification>" } }));
  utimesSync(file, new Date(at + 1600), new Date(at + 1600));
  assert.equal(room(at + 1600).lastDelegation.outcome, "completed");
});

test("dispatch absence uses the sample's grace boundary and a late process restores background liveness", (t) => {
  const home = mkdtempSync(join(tmpdir(), "izu-proc-grace-"));
  t.after(() => rmSync(home, { recursive: true }));
  const at = Date.parse("2026-12-03T08:00:00Z");
  const launch = assistant("codex exec go", { id: "ftool", at });
  launch.message.content[0].input.run_in_background = true;
  const ack = result("ftool", { at: at + 100 });
  ack.toolUseResult.backgroundTaskId = "ftask";
  const file = writeTranscript(home, "test", [launch, ack], at + 100);
  let checkedAt = at + 2999;
  let byProject = new Map();
  const ledger = createDelegationLedger();
  const processSensor = { read: () => ({ available: true, checkedAt, stale: false, byProject }) };
  const activity = new AgentActivity();
  const room = (now) => watchProjects({ roots: new Map([["relay", "test"]]), claudeHome: home, activity, ledger,
    listWorktrees: () => [], now, processSensor }).projects.relay;
  assert.equal(room(at + 4000).lastDelegation.live, true);
  checkedAt = at + 3000;
  const missing = room(at + 4000);
  assert.equal(missing.delegations[0].outcome, "unknown");
  assert.equal(missing.lastDelegation.live, false);

  checkedAt = at + 4500;
  byProject = new Map([["relay", { codex: [{ target: "codex", mode: "exec", model: null, startedAtMs: at + 4000 }] }]]);
  const live = room(at + 4500);
  assert.equal(live.delegations[0].state, "running");
  assert.equal(live.lastDelegation.live, true);

  appendFileSync(file, line({ type: "user", timestamp: iso(at + 4600), origin: { kind: "task-notification" },
    message: { content: "<task-notification><task-id>ftask</task-id><status>completed</status></task-notification>" } }));
  utimesSync(file, new Date(at + 4600), new Date(at + 4600));
  assert.equal(room(at + 4600).lastDelegation.outcome, "completed");
  writeTranscript(home, "test", [launch, ack], at + 100);
  assert.equal(room(at + 4600).lastDelegation.live, false, "a terminal notification survives leaving the transcript tail");
});

test("worktree cache returns promptly, refreshes once per root and preserves the last readable list on failure", () => {
  const calls = [], changes = [];
  const cache = createWorktreeCache({ ttlMs: 3000, timeoutMs: 500, execGit: (...args) => calls.push(args), onChange: (root) => changes.push(root) });
  const root = "G:\\fixture\\example";
  assert.deepEqual(cache(root, 0), []);
  assert.deepEqual(cache(root, 8000), []);
  assert.equal(calls.length, 1);
  assert.deepEqual(cache("other", 8000), []);
  assert.equal(calls.length, 2);
  const [exe, args, options, finish] = calls[0];
  assert.equal(exe, "git");
  assert.deepEqual(args, ["-C", root, "worktree", "list", "--porcelain", "-z"]);
  assert.deepEqual(options, { timeout: 500, windowsHide: true, encoding: "utf8", maxBuffer: 1024 * 1024 });
  finish(null, "worktree G:/fixture/wt-é日本\0\0worktree G:/pruned\0prunable stale\0\0");
  assert.deepEqual(cache(root, 2999), ["G:/fixture/wt-é日本"]);
  assert.deepEqual(changes, [root]);
  assert.deepEqual(cache(root, 3000), ["G:/fixture/wt-é日本"]);
  calls[2][3](new Error("temporary git error"));
  assert.deepEqual(cache(root, 5999), ["G:/fixture/wt-é日本"]);
  cache(root, 6000);
  calls[3][3](null, "");
  assert.deepEqual(cache(root, 6000), []);
  assert.deepEqual(changes, [root, root]);
});

test("worktree cache drops stale paths after three TTLs of git errors and can recover", () => {
  const calls = [], changes = [];
  const ttlMs = 30_000;
  const root = "G:\\fixture\\example";
  const path = "G:/fixture/wt";
  const cache = createWorktreeCache({ ttlMs, execGit: (_file, _args, _opts, finish) => calls.push(finish),
    onChange: (changed) => changes.push(changed) });
  cache(root, 0);
  calls.shift()(null, `worktree ${path}\0\0`);
  for (const time of [ttlMs, 2 * ttlMs, 3 * ttlMs]) {
    assert.deepEqual(cache(root, time), [path]);
    calls.shift()(new Error("git error"));
  }
  assert.deepEqual(cache(root, 3 * ttlMs), []);
  assert.deepEqual(changes, [root, root]);
  cache(root, 4 * ttlMs);
  calls.shift()(new Error("git error"));
  assert.deepEqual(changes, [root, root]);
  cache(root, 5 * ttlMs);
  calls.shift()(null, `worktree ${path}\0\0`);
  assert.deepEqual(cache(root, 5 * ttlMs), [path]);
  assert.deepEqual(changes, [root, root, root]);
});

test("real-world command shapes: shell variables, compound commands, wrappers; heredoc bodies and look-alikes are not delegations", () => {
  const at = 1_000_000;
  const cases = [
    ['OC="C:/Users/x/AppData/ai.opencode.desktop/resources/opencode-cli.exe"; cd "G:/p" && "$OC" run --standalone --agent build -m m "go"', "deepseek"],
    ['cd "G:/p" && OC=/opt/opencode && "$OC" run -m x "go"', "deepseek"],
    ['$oc = "C:\\tools\\opencode-cli.exe"; & $oc run --agent build "go"', "deepseek"],
    ['cd G:/p && timeout 600 opencode run -m x "go"', "deepseek"],
    ['cd /p && codex exec --sandbox read-only "go"', "sol"],
    ['agy -p "draw"', "gemini"],
    ['git status && codex exec "go" | tee out.log', "sol"],
    ['cat > c.md <<\'EOF\'\nopencode run fake\nEOF\ngit status', undefined],
    ['echo codex exec is a command', undefined],
    ['grep -rn "opencode run" docs', undefined],
    ['ls agyfile', undefined],
  ];
  const records = cases.flatMap(([command], index) => [assistant(command, { id: "t" + index, at: at + index })]);
  const parsed = parseTranscriptTail(records.map(line).join(""), { fromStart: true });
  const byId = new Map(parsed.delegations.map((d) => [d.id, d.target]));
  cases.forEach(([command, target], index) => assert.equal(byId.get("t" + index), target, command));
});

test("the live watcher ships no static roots and leaves explicit roots isolated", () => {
  assert.equal(watchRoots.size, 0);
  const observed = watchProjects({
    roots: new Map([["alpha", "fixture"]]),
    discover: () => assert.fail("the Shared Brain index must not be loaded for injected roots"),
    autoDiscover: () => assert.fail("session discovery must not run for injected roots"),
  });
  assert.deepEqual(Object.keys(observed.projects), ["alpha"]);
  assert.equal(observed.catalog, undefined);
});

test("a non-Git project root (gamma) is watched as a plain folder: no worktrees, no partial marker, no throw", (t) => {
  const prerequisite = gitPrerequisite();
  if (prerequisite.skip) {
    t.skip(prerequisite.skip);
    return;
  }
  // A plain folder outside any repository, like G:\Workspaces\LocalAI\Gamma today, plus a sibling whose
  // name only starts with the same text. Both homes are synthetic: the real ~/.claude and ~/.codex are never read.
  const base = mkdtempSync(join(tmpdir(), "relay gamma plain-"));
  const plain = join(base, "Gamma");
  const sibling = join(base, "Gamma-copy");
  mkdirSync(plain);
  mkdirSync(sibling);
  assert.throws(() => execFileSync("git", ["-C", plain, "rev-parse", "--show-toplevel"], { stdio: "ignore" }), "the fixture is not inside a Git checkout");
  const claudeHome = mkdtempSync(join(tmpdir(), "izu-watch-gamma-claude-"));
  const codexHome = mkdtempSync(join(tmpdir(), "izu-watch-gamma-codex-"));
  const now = Date.now();
  writeTranscript(claudeHome, plain, [assistant('codex exec "\nTASK: trim video\nbody"', { id: "dv", at: now })], now);

  // Codex Desktop threads: one parent inside the root written in another case and slash style, one in the sibling.
  const day = new Date(now);
  const dayDir = join(codexHome, "sessions", String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
  mkdirSync(dayDir, { recursive: true });
  const rollout = (id, payload) => {
    const file = join(dayDir, `rollout-2026-12-02T10-00-00-${id}.jsonl`);
    writeFileSync(file, line({ timestamp: iso(now - 1000), type: "session_meta", payload: { id, originator: "Codex Desktop", ...payload } }));
    utimesSync(file, new Date(now), new Date(now));
  };
  const thread = (n) => `2c0d0000-0000-4000-8000-00000000000${n}`;
  const parent = (id, cwd) => rollout(id, { cwd, source: "vscode", thread_source: "user" });
  const child = (id, parentId) => rollout(id, { cwd: "elsewhere", thread_source: "subagent",
    source: { subagent: { thread_spawn: { parent_thread_id: parentId, agent_path: "/root/worker" } } } });
  parent(thread(1), ((process.platform === "win32" ? plain.toUpperCase() : plain).replace(/\\/g, "/") + "/Render/").replace(/\/+/g, "//"));
  child(thread(2), thread(1));
  parent(thread(3), sibling);
  child(thread(4), thread(3));

  const roots = new Map(KEYS.map((id) => [id, id === "gamma" ? plain : id + "-project"]));
  const activity = new AgentActivity();
  const codex = new CodexActivity(activity, { home: codexHome });
  const poll = (options = {}) => watchProjects({ roots, claudeHome, now, activity, codex, ...options });

  // (a) Default (real) worktree discovery: `git worktree list` fails on the plain folder and is treated as "no
  // worktrees"; a throwing lookup is handled the same way. Claude transcripts still count either way.
  for (const out of [poll(), poll({ listWorktrees: () => { throw new Error("git gone"); } })]) {
    const gamma = out.projects.gamma;
    assert.equal("partial" in gamma, false, "a non-Git root is not a read failure");
    assert.equal(gamma.claude.sessions, 1);
    assert.equal(gamma.claude.active, true);
    assert.equal(gamma.delegations[0].target, "sol");
    // (b) the Codex thread inside the root matches whatever its case or slash style; (c) the sibling prefix does not.
    assert.deepEqual(gamma.agents.map((agent) => agent.agentId), ["codex-" + thread(2)]);
    assert.doesNotMatch(JSON.stringify(out), new RegExp(thread(4)), "Gamma-copy is not inside Gamma");
    const desk = officeSnapshot(out, 0).desks.gamma;
    assert.equal(desk.state, "running");
    assert.equal(desk.partial, undefined);
  }
  // The runner never accepts it: verifyGitRoot fails closed on a folder that is not its own Git top level.
  assert.equal(verifyGitRoot(plain), undefined);
});

// ---- Registered Git worktree support (synthetic fixtures; no real transcripts) ----
const sidecar = (home, path, name, records, mtimeMs) => {
  const dir = projectDir(home, path);
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, records.map(line).join(""));
  const t = new Date(mtimeMs);
  utimesSync(file, t, t);
  return file;
};
const touch = (at) => [assistant("echo hi", { id: "t", at })];
const NOW = Date.parse("2026-11-13T03:00:00.000Z");
const registered = (map) => (root) => map[root] ?? [];

test("W1: root-only behaviour is unchanged when no worktree is registered", () => {
  const home = mkdtempSync(join(tmpdir(), "izu-wt-"));
  sidecar(home, "beta-project", "a.jsonl", touch(NOW), NOW - 5000);
  const out = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now: NOW, listWorktrees: () => [] });
  assert.equal(out.projects.beta.claude.active, true);
  assert.equal(out.projects.alpha.claude.active, false);
});

test("W2/W3: a registered worktree counts for its owner only; unregistered lookalikes are excluded", () => {
  const home = mkdtempSync(join(tmpdir(), "izu-wt-"));
  sidecar(home, "wt/beta-feature", "a.jsonl", touch(NOW), NOW - 3000);
  sidecar(home, "beta-project-lookalike", "b.jsonl", touch(NOW), NOW - 1000); // prefix lookalike, not registered
  sidecar(home, "wt/alpha-other", "c.jsonl", touch(NOW), NOW - 1000); // registered for alpha only
  const out = watchProjects({
    roots: FIXTURE_ROOTS, claudeHome: home, now: NOW,
    listWorktrees: registered({ "beta-project": ["wt/beta-feature"], "alpha-project": ["wt/alpha-other"] }),
  });
  assert.equal(out.projects.beta.claude.sessions, 1);
  assert.equal(out.projects.beta.claude.active, true);
  assert.equal(out.projects.alpha.claude.sessions, 1);
  assert.equal(out.projects.delta.claude.active, false);
  assert.equal(out.projects.delta.claude.sessions, 0);
});

test("W4: worktree activity expires after the 120 s window", () => {
  const home = mkdtempSync(join(tmpdir(), "izu-wt-"));
  sidecar(home, "wt/beta-feature", "a.jsonl", touch(NOW), NOW - 119000);
  const opts = { roots: FIXTURE_ROOTS, claudeHome: home, listWorktrees: registered({ "beta-project": ["wt/beta-feature"] }) };
  assert.equal(watchProjects({ ...opts, now: NOW }).projects.beta.claude.active, true);
  assert.equal(watchProjects({ ...opts, now: NOW + 3000 }).projects.beta.claude.active, false);
});

test("W5: the five-transcript cap is applied across root and worktrees, newest first, no duplicates", () => {
  const home = mkdtempSync(join(tmpdir(), "izu-wt-"));
  for (let i = 0; i < 4; i++) sidecar(home, "beta-project", `r${i}.jsonl`, touch(NOW), NOW - 600000 - i * 1000);
  for (let i = 0; i < 4; i++) sidecar(home, "wt/beta-feature", `w${i}.jsonl`, touch(NOW), NOW - 300000 - i * 1000);
  sidecar(home, "wt/beta-feature", "fresh.jsonl", touch(NOW), NOW - 1000);
  const out = watchProjects({
    roots: FIXTURE_ROOTS, claudeHome: home, now: NOW,
    // The root listed again and a duplicate worktree entry must not double count.
    listWorktrees: registered({ "beta-project": ["beta-project", "wt/beta-feature", "wt/beta-feature"] }),
  });
  assert.equal(out.projects.beta.claude.sessions, 5);
  assert.equal(out.projects.beta.claude.active, true);
  assert.equal(out.projects.beta.claude.lastActivity, iso(NOW - 1000));
});

test("W6: discovery failure keeps root detection; missing or invalid worktree entries are ignored", () => {
  const home = mkdtempSync(join(tmpdir(), "izu-wt-"));
  sidecar(home, "beta-project", "a.jsonl", touch(NOW), NOW - 2000);
  const throwing = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now: NOW, listWorktrees: () => { throw new Error("git gone"); } });
  assert.equal(throwing.projects.beta.claude.active, true);
  const junk = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now: NOW, listWorktrees: () => ["", null, 7, "wt/does-not-exist"] });
  assert.equal(junk.projects.beta.claude.active, true);
  assert.equal(junk.projects.beta.claude.sessions, 1);
  const notArray = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now: NOW, listWorktrees: () => "oops" });
  assert.equal(notArray.projects.beta.claude.active, true);
});

test("W7: parseWorktreeList parses NUL-delimited -z output: spaces, non-ASCII, newlines, prunable skipped", () => {
  const out = [
    "worktree G:/Workspaces/RelayDock", "HEAD abc", "branch refs/heads/main", "",
    "worktree G:/Workspaces/Worktrees/Claude/RelayDock/wt-a", "HEAD def", "detached", "",
    "worktree G:/Coördination/wt-é日本", "HEAD 456", "detached", "",
    "worktree G:/odd/with\nnewline", "HEAD 789", "detached", "",
    "worktree G:/gone/wt-b", "HEAD 123", "detached", "prunable gitdir file points to non-existent location", "",
  ].join("\0");
  assert.deepEqual(parseWorktreeList(out), [
    "G:/Workspaces/RelayDock",
    "G:/Workspaces/Worktrees/Claude/RelayDock/wt-a",
    "G:/Coördination/wt-é日本",
    "G:/odd/with\nnewline",
  ]);
  assert.deepEqual(parseWorktreeList(""), []);
  // Windows path equivalence: backslash and forward-slash spellings map to one transcript folder.
  assert.equal(projectDir("h", "G:/Workspaces/RelayDock/wt"), projectDir("h", "G:\\Workspaces\\RelayDock\\wt"));
});

test("W7b: a root and its forward-slash spelling from Git are one directory", () => {
  const home = mkdtempSync(join(tmpdir(), "izu-wt-"));
  const root = "G:\\Fixture Root\\Proj";
  sidecar(home, root, "a.jsonl", touch(NOW), NOW - 2000);
  const out = watchProjects({ roots: new Map([["beta", root]]), claudeHome: home, now: NOW, listWorktrees: () => ["G:/Fixture Root/Proj"] });
  assert.equal(out.projects.beta.claude.sessions, 1);
});

test("W8: worktree delegations keep parsing and confidentiality rules", () => {
  const home = mkdtempSync(join(tmpdir(), "izu-wt-"));
  const secretCmd = 'codex exec "TASK: audit token=SECRETVALUE123"\n';
  sidecar(home, "wt/beta-feature", "a.jsonl", [assistant(secretCmd, { id: "d1", at: NOW - 4000 })], NOW - 3000);
  const out = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now: NOW, listWorktrees: registered({ "beta-project": ["wt/beta-feature"] }) });
  const [d] = out.projects.beta.delegations;
  assert.equal(d.target, "sol");
  assert.equal(d.state, "running");
  assert.doesNotMatch(JSON.stringify(out), /SECRETVALUE123|wt[\\/]beta-feature|codex exec/);
});

// Only genuinely missing prerequisites (no git, or git older than 2.36 which lacks
// `worktree list -z`) skip W9, with the reason reported; any other failure fails the test.
function gitPrerequisite() {
  let version;
  try {
    version = execFileSync("git", ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    return { skip: "git executable not available" };
  }
  const match = version.match(/(\d+)\.(\d+)/);
  if (!match) return { skip: `unrecognised git version output (${version.trim().slice(0, 40)})` };
  const [major, minor] = [Number(match[1]), Number(match[2])];
  if (major < 2 || (major === 2 && minor < 36)) return { skip: `git ${major}.${minor} lacks 'worktree list -z' (needs 2.36+)` };
  return { skip: null };
}

test("W9: real git -z discovery finds a registered worktree with spaces and non-ASCII (temp repo)", (t) => {
  const prerequisite = gitPrerequisite();
  if (prerequisite.skip) {
    t.skip(prerequisite.skip);
    return;
  }
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "relay wt git-")));
  const repo = join(base, "main repo");
  const wt = join(base, "linked wt é日本");
  const git = (...args) => execFileSync("git", args, { cwd: base, stdio: ["ignore", "ignore", "pipe"] });
  mkdirSync(repo);
  // Setup failures are real failures: no catch here.
  git("-C", repo, "init", "-q");
  git("-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "--allow-empty", "-q", "-m", "x");
  git("-C", repo, "worktree", "add", "-q", "--detach", wt);
  const home = mkdtempSync(join(tmpdir(), "izu-wt-"));
  sidecar(home, wt, "a.jsonl", touch(NOW), NOW - 2000);
  const out = watchProjects({ roots: new Map([["beta", repo]]), claudeHome: home, now: NOW });
  assert.equal(out.projects.beta.claude.sessions, 1);
  assert.equal(out.projects.beta.claude.active, true);
  const none = watchProjects({ roots: new Map([["alpha", join(base, "nowhere")]]), claudeHome: home, now: NOW });
  assert.equal(none.projects.alpha.claude.active, false);
});

test("W10: case-only aliases are one identity on Windows and do not consume session slots", () => {
  assert.equal(pathIdentity("C:\\Proj\\A", true), pathIdentity("c:\\proj\\a", true));
  assert.notEqual(pathIdentity("C:\\Proj\\A", false), pathIdentity("c:\\proj\\a", false));
  const home = mkdtempSync(join(tmpdir(), "izu-wt-"));
  for (let i = 0; i < 3; i++) sidecar(home, "beta-project", `r${i}.jsonl`, touch(NOW), NOW - 1000 - i * 1000);
  // The same folder reached through a case-only alias (same files on a case-insensitive FS).
  const out = watchProjects({
    roots: FIXTURE_ROOTS, claudeHome: home, now: NOW, caseInsensitive: true,
    listWorktrees: registered({ "beta-project": ["Beta-PROJECT", "Beta-Project"] }),
  });
  assert.equal(out.projects.beta.claude.sessions, 3);
});

test("W10b: case-sensitive mode keeps case-different directories distinct", (t) => {
  const home = mkdtempSync(join(tmpdir(), "izu-wt-"));
  sidecar(home, "case-proj", "a.jsonl", touch(NOW), NOW - 1000);
  const probe = join(home, "projects", "CASE-PROJ");
  mkdirSync(probe, { recursive: true });
  if (readdirSync(join(home, "projects", "case-proj")).length === 0 || readdirSync(probe).length !== 0) {
    t.skip("file system is case-insensitive: case-different directories cannot coexist");
    return;
  }
  sidecar(home, "CASE-PROJ", "b.jsonl", touch(NOW), NOW - 2000);
  const out = watchProjects({
    roots: new Map([["beta", "case-proj"]]), claudeHome: home, now: NOW, caseInsensitive: false,
    listWorktrees: registered({ "case-proj": ["CASE-PROJ"] }),
  });
  assert.equal(out.projects.beta.claude.sessions, 2);
});

test("R1: a project with no prior sessions is genuinely empty and carries no partial marker", () => {
  const home = mkdtempSync(join(tmpdir(), "izu-watch-r1-"));
  mkdirSync(projectDir(home, "delta-project"), { recursive: true }); // exists, no transcripts
  const out = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now: Date.now() }); // the others: no directory at all
  for (const id of KEYS) assert.equal("partial" in out.projects[id], false, id + " is healthy");
  const desks = officeSnapshot(out, 0).desks;
  for (const id of KEYS) {
    const { lanes, ...desk } = desks[id];
    assert.deepEqual(lanes.map(({ id, kind, status }) => ({ id, kind, status })), [
      { id: "neon", kind: "core", status: "quiet" },
      { id: "claude", kind: "core", status: "quiet" },
      { id: "codex", kind: "core", status: "quiet" },
    ], id + " has three quiet core lanes");
    assert.deepEqual(desk, { state: "quiet", recent: false, workers: 0, delegations: 0, roles: QUIET_ROLES }, id + " is a verified quiet zero");
  }
});

test("R2: a read failure marks the source partial and can never produce a verified zero", () => {
  const home = mkdtempSync(join(tmpdir(), "izu-watch-r2-"));
  mkdirSync(join(home, "projects"));
  writeFileSync(projectDir(home, "beta-project"), "not a directory"); // the beta transcript directory is unreadable (ENOTDIR)
  const out = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now: Date.now() });
  assert.deepEqual(out.projects.beta.partial, ["agents", "transcripts"], "undiscovered transcripts also hide their subagents");
  assert.equal("partial" in out.projects.alpha, false, "a missing directory elsewhere is just empty");
  const beta = officeSnapshot(out, 0).desks.beta;
  assert.equal(beta.state, "partial");
  assert.equal(beta.delegations, null, "unknown, not 0");
  assert.deepEqual(beta.partial, { agents: true, transcripts: true });
  assert.equal(beta.workers, null, "unknown, not 0");

  // The agent source throwing is the other way a zero used to be invented.
  const broken = { epoch: "abcdef012345", cursor: () => 0, eventsSince: () => [], observe: () => { throw new Error("disk gone"); } };
  const agents = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: mkdtempSync(join(tmpdir(), "izu-watch-r2b-")), now: Date.now(), activity: broken });
  assert.deepEqual(agents.projects.alpha.partial, ["agents"]);
  const alpha = officeSnapshot(agents, 0).desks.alpha;
  assert.equal(alpha.state, "partial");
  assert.equal(alpha.workers, null, "unknown, not 0");
  assert.equal(alpha.delegations, 0, "the healthy transcript source still verifies its own zero");
});

test("R3: a running worker from a healthy source stays visible while another source or room fails", () => {
  const now = Date.now();
  const home = mkdtempSync(join(tmpdir(), "izu-watch-r3-"));
  writeTranscript(home, "beta-project", [assistant('codex exec "\nTASK: build\nbody"', { id: "live", at: now })], now);
  const hocPath = projectDir(home, "alpha-project");
  mkdirSync(join(home, "projects"), { recursive: true });
  writeFileSync(hocPath, "a file where the alpha directory should be"); // alpha alone is unreadable
  const out = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now });
  assert.equal("partial" in out.projects.beta, false, "beta is healthy");
  assert.deepEqual(out.projects.alpha.partial, ["agents", "transcripts"]);
  const desks = officeSnapshot(out, 0).desks;
  assert.equal(desks.beta.state, "running");
  assert.equal(desks.beta.delegations, 1);
  assert.equal(desks.alpha.state, "partial");
  assert.equal(desks.delta.state, "quiet", "another healthy room keeps updating");

  // Same project, two sources: a running agent survives the transcript source failing.
  const payload = { observedAt: new Date(now).toISOString(), projects: Object.fromEntries(KEYS.map((id) => [id, { claude: { active: false }, agents: [], delegations: [] }])) };
  payload.projects.beta = { claude: { active: false }, agents: [{ state: "running" }], delegations: [], partial: ["transcripts"] };
  const mixed = officeSnapshot(payload, 0).desks;
  assert.equal(mixed.beta.state, "running");
  assert.equal(mixed.beta.workers, 1, "the healthy source count is kept");
  assert.equal(mixed.beta.delegations, null, "the failed source count is unknown");
  assert.equal(mixed.alpha.state, "quiet");
});

test("two sessions in one project: an older open session stays active and drives pickedRun when the newest session is closed", (t) => {
  const home = mkdtempSync(join(tmpdir(), "izu-watch-two-sessions-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const now = Date.parse("2026-12-04T09:00:00Z");
  const openRecords = [
    { type: "user", timestamp: iso(now - 8000), message: { content: "open prompt" } },
    { type: "assistant", timestamp: iso(now - 2000), message: { model: "claude-opus-4-6", stop_reason: "tool_use", content: [{ type: "tool_use", id: "open-1", name: "Edit", input: { file_path: "a.ts" } }] } },
  ];
  const closedRecords = [
    { type: "user", timestamp: iso(now - 5000), message: { content: "closed prompt" } },
    { type: "assistant", timestamp: iso(now - 4000), message: { model: "claude-sonnet-4-6", content: [{ type: "tool_use", id: "closed-1", name: "Read", input: { file_path: "b.ts" } }] } },
    { type: "assistant", timestamp: iso(now - 500), message: { model: "claude-sonnet-4-6", stop_reason: "end_turn", content: [{ type: "text", text: "done" }] } },
  ];
  sidecar(home, "beta-project", "newest-closed.jsonl", closedRecords, now - 500);
  sidecar(home, "wt/beta-feature", "active-open.jsonl", openRecords, now - 2000);

  const listWorktrees = registered({ "beta-project": ["wt/beta-feature"] });
  const processSensor = {
    read: ({ now: checkedAt }) => ({ available: true, stale: false, checkedAt, byProject: new Map(), seenExit: new Map() }),
    canConfirm: () => true,
  };
  for (const sensor of [null, processSensor]) {
    const out = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now, listWorktrees, processSensor: sensor });
    const beta = out.projects.beta;
    assert.equal(beta.claude.active, true);
    assert.equal(beta.roles.claude.active, true);
    assert.equal(beta.roles.claude.activity, "Editing code");
    assert.equal(beta.roles.claude.model, "claude-opus-4-6");
    assert.equal(beta.roles.claude.startedAt, iso(now - 8000));
  }
});

test("an idle Desktop transcript with a stale open turn stays inactive when cost-state metadata bumps mtime", (t) => {
  const home = mkdtempSync(join(tmpdir(), "izu-watch-stale-mtime-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const now = Date.parse("2026-12-04T09:00:00Z");
  const staleAt = now - 2 * 24 * 60 * 60 * 1000;
  writeTranscript(home, "beta-project", [
    { type: "user", timestamp: iso(staleAt - 2000), message: { content: "old prompt" } },
    { type: "assistant", timestamp: iso(staleAt), message: { model: "claude-opus-4-6", stop_reason: "tool_use", content: [{ type: "tool_use", id: "stale-edit", name: "Edit", input: { file_path: "a.ts" } }] } },
    { type: "assistant", timestamp: iso(staleAt), message: { content: [{ type: "tool_use", id: "stale-fg", name: "Bash", input: { command: "codex exec go" } }] } },
    { type: "cost-state", timestamp: iso(now) },
    { type: "bridge-session", timestamp: iso(now) },
    { type: "last-prompt", timestamp: iso(now) },
  ], now);

  const sensors = [
    null,
    { read: ({ now: checkedAt }) => ({ available: true, stale: false, checkedAt, byProject: new Map(), seenExit: new Map() }), canConfirm: () => true },
    { read: ({ now: checkedAt }) => ({ available: true, stale: false, checkedAt, byProject: new Map(), seenExit: new Map() }), canConfirm: () => false },
  ];
  for (const processSensor of sensors) {
    const out = watchProjects({ roots: FIXTURE_ROOTS, claudeHome: home, now, listWorktrees: () => [], processSensor });
    const beta = out.projects.beta;
    const expectedStatus = processSensor?.canConfirm?.() === false ? "unknown" : "recent";
    assert.equal(beta.claude.active, false);
    assert.equal(beta.roles.claude.active, false);
    assert.equal(beta.roles.claude.startedAt, undefined);
    assert.equal(beta.lanes.find((l) => l.id === "claude").status, expectedStatus);
    assert.notEqual(officeSnapshot(out, now).desks.beta.state, "running");
  }
});

test("headless >256 KiB transcript settles on exit via head start time and older >256 KiB closed session cannot steal cliMatched", (t) => {
  const home = mkdtempSync(join(tmpdir(), "izu-watch-large-headless-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const start = Date.parse("2026-12-04T09:00:00Z");
  const proc = { target: "claude", mode: "headless", model: "claude-opus-4-6", pid: 42, startedAtMs: start, exitedAtMs: start + 30_000 };
  let live = [proc];
  let exits = [];
  const processSensor = {
    read: ({ now }) => ({ available: true, stale: false, checkedAt: now, byProject: new Map([["relay", { claude: live }]]), seenExit: new Map([["relay", { claude: exits }]]) }),
    canConfirm: () => true,
  };
  // Head record at start + 100ms, followed by >256 KiB of records pushing tail.firstTimestampMs far past CLI_SPAWN_GRACE_MS.
  const padChunk = "p".repeat(4096);
  const bigRecords = [{ type: "user", timestamp: iso(start + 100), message: { content: "start prompt" } }];
  for (let i = 0; i < 70; i++) {
    bigRecords.push({ type: "assistant", timestamp: iso(start + 3000 + i * 200), message: { model: "claude-opus-4-6", content: [{ type: "text", text: padChunk }] } });
  }
  bigRecords.push({ type: "assistant", timestamp: iso(start + 25_000), message: { model: "claude-opus-4-6", stop_reason: "tool_use", content: [{ type: "tool_use", id: "open-big", name: "Edit", input: { file_path: "x.ts" } }] } });
  const bigFile = sidecar(home, "test", "headless-big.jsonl", bigRecords, start + 25_000);

  const poll = (now) => watchProjects({ roots: new Map([["relay", "test"]]), claudeHome: home, activity: new AgentActivity(), listWorktrees: () => [], now, processSensor }).projects.relay;
  const whileLive = poll(start + 26_000);
  assert.equal(whileLive.claude.active, true);
  assert.equal(whileLive.lanes.find((l) => l.id === "claude").status, "running");

  live = [];
  exits = [proc];
  const afterExit = poll(start + 30_000);
  assert.equal(afterExit.claude.active, false);
  assert.equal(afterExit.roles.claude.active, false);
  assert.equal(afterExit.lanes.find((l) => l.id === "claude").status, "recent");

  // An older >256 KiB finished session must not steal pickedRun from a newly spawned activeCli.
  rmSync(bigFile);
  const oldStart = start - 600_000;
  const oldClosed = [{ type: "user", timestamp: iso(oldStart), message: { content: "older session" } }];
  for (let i = 0; i < 70; i++) {
    oldClosed.push({ type: "assistant", timestamp: iso(oldStart + 5000 + i * 100), message: { model: "claude-sonnet-4-6", content: [{ type: "text", text: padChunk }] } });
  }
  oldClosed.push({ type: "assistant", timestamp: iso(start + 31_000), message: { model: "claude-sonnet-4-6", stop_reason: "end_turn", content: [{ type: "tool_use", id: "old-read", name: "Read", input: { file_path: "y.ts" } }] } });
  sidecar(home, "test", "old-closed-big.jsonl", oldClosed, start + 31_000);

  const nextCli = { target: "claude", mode: "headless", model: "claude-opus-4-6", pid: 43, startedAtMs: start + 30_500 };
  live = [nextCli];
  exits = [];
  const nextActive = poll(start + 31_500);
  assert.equal(nextActive.roles.claude.active, true);
  assert.equal(nextActive.roles.claude.model, "claude-opus-4-6");
  assert.equal(nextActive.roles.claude.startedAt, iso(start + 30_500));
});
