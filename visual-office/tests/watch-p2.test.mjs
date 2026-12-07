import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { performance } from "node:perf_hooks";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { classifyProcesses } from "../process-sensor.mjs";
import { createOfficeAgents, pathIdentity, sessionWatch, watchProjects } from "../session-watch.mjs";
import { iso, SENTINELS, shortRun, stalePartial, unicodeLanes } from "./fixtures/synthetic-watch-fixtures.mjs";

function fixture(t, make = shortRun, now) {
  const world = make(now);
  t.after(world.cleanup);
  const options = world.createOptions();
  return { ...world, options, poll: (now = world.now, overrides) => watchProjects({ ...options, now, ...overrides }) };
}

const lane = (wire, id, project = "relay") => wire.projects[project].lanes.find((item) => item.id === id);
const write = (file, contents) => {
  fs.mkdirSync(dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
};
const jsonl = (rows) => rows.map((row) => JSON.stringify(row) + "\n").join("");

test("P2 caches unchanged Claude tails and invalidates on same-size rewrites and parser inputs", async (t) => {
  const w = fixture(t);
  const root = w.options.roots.get("relay");
  const dir = join(w.options.claudeHome, "projects", root.replace(/[^a-z0-9_-]/gi, "-"));
  const file = join(dir, "cache.jsonl");
  const transcript = (name) => jsonl([{ type: "assistant", timestamp: iso(w.now), message: { stop_reason: "tool_use", content: [
    { type: "tool_use", id: "fixture", name, input: { command: "fable fixture" } },
  ] } }]);
  const rewrite = (name) => {
    write(file, transcript(name));
    fs.utimesSync(file, new Date(w.now), new Date(w.now));
  };
  rewrite("Read");
  const before = fs.statSync(file);
  w.options.activity.observe = () => ({ agents: [], lastPrompt: null });
  const open = fs.openSync;
  let reads = 0;
  const spy = t.mock.method(fs, "openSync", (path, ...args) => {
    if (path === file) reads++;
    return open(path, ...args);
  });
  syncBuiltinESMExports();
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports(); });

  assert.equal(lane(w.poll(), "claude").activity, "Reading code");
  assert.equal(lane(w.poll(w.now + 1), "claude").activity, "Reading code");
  assert.equal(reads, 1);
  await delay(20);
  rewrite("Edit");
  const after = fs.statSync(file);
  assert.deepEqual([after.size, after.mtimeMs, after.ino], [before.size, before.mtimeMs, before.ino]);
  assert.notEqual(after.ctimeMs, before.ctimeMs);
  assert.equal(lane(w.poll(w.now + 2), "claude").activity, "Editing code");
  assert.equal(reads, 2);
  assert.equal(lane(w.poll(w.now + 3, { readBytes: 1 }), "claude").activity, "Working");
  assert.equal(reads, 3);
  rewrite("Bash");
  assert.equal(lane(w.poll(w.now + 4), "fable"), undefined);
  const agents = () => [{ id: "fable", name: "Fable", short: "Fable", role: "External agent", commandMatch: ["fable"] }];
  assert.equal(lane(w.poll(w.now + 5, { agents }), "fable").status, "running");
  assert.equal(reads, 5);
});

test("P2 matches an NFD root to NFC Claude, Codex, Neon and process paths", (t) => {
  const w = fixture(t, unicodeLanes);
  const { nfd, nfc } = w.unicode;
  assert.equal(pathIdentity(nfd, false), pathIdentity(nfc, false));
  w.claude(nfc, w.now - 1000);
  w.codex(nfc, w.now - 1000);
  const procs = classifyProcesses([{ Name: "codex.exe", ProcessId: 123, ParentProcessId: 0,
    CommandLine: `codex exec -C "${nfc}" fixture`, CreationDate: w.now - 1000 }], { roots: w.options.roots });
  assert.equal(procs.get("relay").codex.length, 1);
  const wire = w.poll();
  assert.equal(lane(wire, "claude").status, "running");
  assert.equal(lane(wire, "codex").status, "running");
  assert.equal(lane(wire, "neon").lastActivity, iso(w.now - 1000));
  assert.equal(lane(wire, "neon").dispatch.label, "Dispatch Synthèse");
  assert.equal(lane(wire, "synthese").name, "Synthèse");
  assert.equal(lane(wire, "codex", "alpha").status, "quiet");
});

test("QA-1 rejects credential-shaped registry labels and canonical lane names", (t) => {
  const w = fixture(t);
  const secrets = ["AKIASYNTHETIC0000000", "ghp_fixture", "12345678-0000-4000-8000-000000000001", "ab".repeat(16)];
  const agents = secrets.map((name, index) => ({ id: `fixture-${index}`, name, short: "Fixture", commandMatch: [`fixture-${index}`] }));
  agents.push({ id: "fixture-short", name: "Fixture", short: "sk-fixture", commandMatch: ["fixture-short"] });
  agents.push({ id: "fixture-good", name: "Synthèse", short: "Synthèse", commandMatch: ["fixture-good"] });
  w.registry(agents);
  assert.deepEqual(w.options.agents(w.now).map(({ id }) => id), ["fixture-good"]);

  const processSensor = { read: () => ({ available: true, stale: false, checkedAt: w.now,
    byProject: new Map([["relay", { extras: agents.map(({ id }) => ({ target: id, startedAtMs: w.now })) }]]) }) };
  const injected = () => agents.map((item) => ({ ...item, name: item.name + " " }));
  const wire = w.poll(w.now, { agents: injected, processSensor });
  assert.deepEqual(wire.projects.relay.lanes.map(({ id }) => id), ["neon", "claude", "codex", "fixture-good"]);
});

test("P2 buffers only evidenced short completions in time order with shared cursors and no active timer", (t) => {
  const w = fixture(t);
  const { startAt, endAt, nextPollAt } = w.burst;
  const { epoch, cursor } = w.poll().activity;
  w.burst.write();
  const root = w.options.roots.get("relay");
  const file = join(w.options.claudeHome, "projects", root.replace(/[^a-z0-9_-]/gi, "-"), "short.jsonl");
  write(file, jsonl([
    { type: "user", timestamp: iso(startAt), message: { content: SENTINELS[0] } },
    { type: "assistant", timestamp: iso(endAt + 100), message: { stop_reason: "end_turn", content: [] } },
  ]));
  fs.utimesSync(file, new Date(nextPollAt), new Date(nextPollAt));
  const wire = w.poll(nextPollAt, { epoch, since: cursor });
  assert.deepEqual(wire.activity.events.filter((event) => event.type === "run_completed"), [
    { seq: wire.activity.cursor - 1, type: "run_completed", project: "relay", lane: "codex", startedAt: iso(startAt), endedAt: iso(endAt) },
    { seq: wire.activity.cursor, type: "run_completed", project: "relay", lane: "claude", startedAt: iso(startAt), endedAt: iso(endAt + 100) },
  ]);
  for (const [id, at] of [["codex", endAt], ["claude", endAt + 100]]) {
    const { status, active, startedAt, lastActivity } = lane(wire, id);
    assert.deepEqual({ status, active, startedAt, lastActivity }, { status: "recent", active: false, startedAt: undefined, lastActivity: iso(at) });
  }
  assert.deepEqual(w.poll(nextPollAt + 1, { epoch, since: wire.activity.cursor }).activity.events, []);
  assert.deepEqual(w.poll(nextPollAt + 2, { epoch: "000000000000", since: cursor }).activity.events, []);
  assert.deepEqual(w.poll(nextPollAt + 3).activity.events, []);
  assert.deepEqual(w.poll(nextPollAt + 4, { epoch, since: cursor }).activity.events, wire.activity.events);
});

test("QA-1 baselines startup history and emits delayed Claude and Codex short runs only once", (t) => {
  const w = fixture(t);
  const root = w.options.roots.get("relay");
  const file = join(w.options.claudeHome, "projects", root.replace(/[^a-z0-9_-]/gi, "-"), "delay.jsonl");
  const turn = (start, end) => jsonl([
    { type: "user", timestamp: iso(start), message: { content: SENTINELS[0] } },
    { type: "assistant", timestamp: iso(end), message: { stop_reason: "end_turn", content: [] } },
  ]);
  w.codex(root, w.now - 2000, { end: w.now - 1500 });
  write(file, turn(w.now - 2000, w.now - 1500));
  fs.utimesSync(file, new Date(w.now - 1500), new Date(w.now - 1500));
  const { epoch, cursor } = w.poll().activity;
  const { startAt, endAt, nextPollAt } = w.burst;
  const replay = (now, since = cursor, overrides) => w.poll(now, { epoch, since, ...overrides }).activity;
  assert.deepEqual(replay(nextPollAt).events, []);

  w.burst.write();
  fs.appendFileSync(file, turn(startAt, endAt + 100));
  fs.utimesSync(file, new Date(nextPollAt + 1500), new Date(nextPollAt + 1500));
  const late = replay(nextPollAt + 1500);
  assert.deepEqual(late.events.map(({ type, lane, startedAt, endedAt }) => [type, lane, startedAt, endedAt]), [
    ["run_completed", "codex", iso(startAt), iso(endAt)],
    ["run_completed", "claude", iso(startAt), iso(endAt + 100)],
  ]);
  assert.deepEqual(replay(nextPollAt + 1501, late.cursor, { readBytes: 128 * 1024 }).events, []);
  assert.deepEqual(replay(nextPollAt + 1502).events, late.events);
  const restarted = w.createOptions();
  assert.equal(watchProjects({ ...restarted, now: nextPollAt + 1503 }).activity.cursor, 0);
});

test("QA-1 a cached Claude process cannot keep a completed turn active", (t) => {
  const w = fixture(t);
  const { startAt, endAt, nextPollAt } = w.burst;
  const process = { target: "claude", mode: "headless", startedAtMs: startAt, model: "claude-opus-4-6" };
  const sample = { available: true, stale: false, checkedAt: startAt, byProject: new Map([["relay", { claude: [process] }]]) };
  const processSensor = { read: () => sample };
  const { epoch, cursor } = w.poll(startAt, { processSensor }).activity;
  const root = w.options.roots.get("relay");
  const file = join(w.options.claudeHome, "projects", root.replace(/[^a-z0-9_-]/gi, "-"), "cached-process.jsonl");
  write(file, jsonl([
    { type: "user", timestamp: iso(startAt), message: { content: SENTINELS[0] } },
    { type: "assistant", timestamp: iso(endAt), message: { stop_reason: "end_turn", content: [] } },
  ]));
  fs.utimesSync(file, new Date(nextPollAt), new Date(nextPollAt));
  const wire = w.poll(nextPollAt, { processSensor, epoch, since: cursor });
  assert.deepEqual(wire.activity.events.map(({ type, lane }) => [type, lane]), [["run_completed", "claude"]]);
  assert.equal(wire.projects.relay.claude.active, false);
  assert.equal(wire.projects.relay.roles.claude.active, false);
  assert.equal(lane(wire, "claude").status, "recent");
  assert.equal(lane(wire, "claude").startedAt, undefined);

  process.startedAtMs = nextPollAt + 1;
  sample.checkedAt = process.startedAtMs;
  const later = w.poll(process.startedAtMs, { processSensor });
  assert.equal(lane(later, "claude").status, "running");
  assert.equal(lane(later, "claude").startedAt, iso(process.startedAtMs));
});

test("P2 reports failed sources as partial while preserving a healthy sibling's evidence", (t) => {
  const w = fixture(t, stalePartial);
  const healthy = { available: true, stale: false, byProject: new Map(), checkedAt: w.now };
  const registryDirectory = join(w.dir, "registry-directory.json");
  fs.mkdirSync(registryDirectory);
  const check = (wire, id, status, partial) => {
    const value = lane(wire, id, "alpha");
    assert.deepEqual([value.status, value.partial], [status, partial]);
  };
  const quiet = w.poll(w.now, { antigravity: null });
  check(quiet, "codex", "quiet", undefined);
  assert.equal(lane(quiet, "claude").partial, true);
  const neon = w.poll(w.now, { antigravity: () => { throw new Error(SENTINELS[0]); } });
  check(neon, "neon", "unknown", true);
  check(neon, "claude", "quiet", undefined);
  const failedRegistry = w.poll(w.now, { antigravity: null, agents: () => { throw new Error(SENTINELS[0]); } });
  check(failedRegistry, "neon", "quiet", undefined);
  check(failedRegistry, "codex", "unknown", true);
  assert.equal(lane(failedRegistry, "codex", "beta").status, "running");
  for (const processSensor of [{ read: () => { throw new Error(SENTINELS[0]); } }, { read: () => ({ ...healthy, stale: true }) }]) {
    const failed = w.poll(w.now, { antigravity: null, processSensor });
    check(failed, "neon", "quiet", undefined);
    check(failed, "claude", "unknown", true);
    check(failed, "codex", "unknown", true);
  }
  const unconfirmed = w.poll(w.now, { antigravity: null, processSensor: { read: () => healthy, canConfirm: (group) => group !== "claude" } });
  check(unconfirmed, "claude", "unknown", true);
  check(unconfirmed, "codex", "quiet", undefined);
  const readFailed = w.poll(w.now, { antigravity: null, agents: createOfficeAgents({ file: registryDirectory }) });
  check(readFailed, "claude", "unknown", true);
  assert.doesNotMatch(JSON.stringify([neon, failedRegistry, unconfirmed, readFailed]), /PROMPT_SECRET/);
});

test("P2 SSE wakes on all four file sources and closes its handles", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] }); // Never advance the 1 s fallback timer.
  const server = new EventEmitter();
  t.after(() => server.emit("close"));
  const w = fixture(t, shortRun, Date.now());
  let now = w.burst.startAt - 1;
  const handlers = new Map();
  const frames = new EventEmitter();
  const sharedBrainRoot = join(w.dir, "synthetic-brain");
  const router = join(sharedBrainRoot, "ACTIVE_HANDOFF.md");
  const handoff = join(sharedBrainRoot, "handoffs", "RelayDock.md");
  const index = join(sharedBrainRoot, "BRAIN_INDEX.md");
  write(router, "| RelayDock | [RelayDock](handoffs/RelayDock.md) | Initial status. |\n");
  write(handoff, "# RelayDock\n\n- Initial summary.\n");
  write(index, "# Shared Brain\n");
  const discover = Object.assign(() => [], { invalidate: () => frames.emit("discovery-invalidated") });
  let nudges = 0;
  const processSensor = {
    read: () => ({ available: true, stale: false, checkedAt: now, byProject: new Map() }),
    nudge: () => { nudges++; },
  };
  const projects = [{ id: "relay", name: "RelayDock", root: w.options.roots.get("relay"), brain: "RelayDock" }];
  const options = { ...w.options, officeProjects: () => ({ replaceDefaults: true, projects }), sharedBrainRoot,
    sharedBrain: undefined, discover, processSensor, get now() { return now; } };
  const root = options.roots.get("relay");
  w.claude(root, now - 5000, { complete: true });
  sessionWatch(options).configureServer({ httpServer: server, middlewares: { use: (path, handler) => handlers.set(path, handler) } });
  const req = Object.assign(new EventEmitter(), { url: "/", method: "GET", headers: { host: "127.0.0.1:4173" }, socket: { remoteAddress: "127.0.0.1" } });
  let ended = false;
  const res = Object.assign(new EventEmitter(), {
    writeHead: (status) => assert.equal(status, 200),
    write: (frame) => { frames.emit("snapshot", JSON.parse(frame.split("\n")[1].slice(6))); return true; },
    end: () => { ended = true; },
  });
  const initial = once(frames, "snapshot");
  handlers.get("/__izu/stream")(req, res);
  const [first] = await initial;
  assert.equal(lane(first, "codex").status, "quiet");
  assert.equal(first.projects.relay.sharedBrain.status, "Initial status.");
  const wake = async (source, mutate, event = "snapshot") => {
    const start = performance.now();
    const controller = new AbortController();
    // The synthetic server has no socket to keep the event loop alive.
    const deadline = setTimeout(() => controller.abort(), 950);
    try {
      const pending = once(frames, event, { signal: controller.signal });
      mutate();
      const [payload] = await pending;
      const elapsed = performance.now() - start;
      assert.ok(elapsed < 1000, `${source} did not wake SSE within a second`);
      t.diagnostic(`${source} write to snapshot: ${elapsed.toFixed(3)} ms`);
      return payload;
    } finally {
      clearTimeout(deadline);
    }
  };
  // This write lands inside Codex's 1.5 s scan TTL, so the file wake must also invalidate discovery.
  const completed = await wake("Codex", () => { now = w.burst.endAt; w.burst.write(); });
  assert.equal(lane(completed, "codex").status, "recent");
  assert.deepEqual(completed.activity.events.map(({ type, lane }) => [type, lane]), [["run_completed", "codex"]]);
  const claude = await wake("Claude", () => { now += 100; w.claude(root, now); });
  assert.equal(lane(claude, "claude").status, "running");
  const neon = await wake("Neon", () => { now += 100; w.neon(root, now, { command: "fable fixture" }); });
  assert.equal(lane(neon, "neon").status, "running");
  const registry = await wake("Registry", () => w.registry([{ id: "fable", name: "Fable", commandMatch: ["fable"] }]));
  assert.equal(lane(registry, "fable").status, "running");
  assert.equal(nudges, 4);
  const notes = await wake("Shared Brain router", () => write(router,
    "| RelayDock | [RelayDock](handoffs/RelayDock.md) | Updated status. |\n"));
  assert.equal(notes.projects.relay.sharedBrain.status, "Updated status.");
  const summary = await wake("Shared Brain handoff", () => write(handoff, "# RelayDock\n\n- Updated summary.\n"));
  assert.deepEqual(summary.projects.relay.sharedBrain.summary, ["Updated summary."]);
  await wake("Shared Brain index", () => write(index, "# Updated index\n"), "discovery-invalidated");
  assert.equal(nudges, 4, "Shared Brain-only wakes skip process sampling");
  server.emit("close");
  assert.equal(ended, true);
  let afterClose = 0;
  frames.on("snapshot", () => { afterClose++; });
  w.claude(root, now + 100);
  await delay(70);
  assert.equal(afterClose, 0);
  assert.equal(nudges, 4);
});

test("QA-1 backs off synchronous fs.watch permission errors across file wakes", (t) => {
  const w = fixture(t);
  const server = new EventEmitter();
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: w.now });
  const claudeDir = join(w.options.claudeHome, "projects");
  const brainDir = join(w.dir, "unavailable-brain");
  const brainAttempts = new Map([[brainDir, 0], [join(brainDir, "handoffs"), 0]]);
  const recovered = new Set();
  let attempts = 0;
  let registryWake;
  const spy = t.mock.method(fs, "watch", (path, _options, callback) => {
    if (path === claudeDir && ++attempts === 1) throw Object.assign(new Error("synthetic permission failure"), { code: "EACCES" });
    if (path === w.dir) registryWake = callback;
    if (brainAttempts.has(path)) {
      const count = brainAttempts.get(path) + 1;
      brainAttempts.set(path, count);
      if (count === 1) throw Object.assign(new Error("synthetic Shared Brain failure"), { code: path === brainDir ? "ENOENT" : "EACCES" });
      recovered.add(path);
    }
    return Object.assign(new EventEmitter(), { close() { recovered.delete(path); this.emit("close"); } });
  });
  syncBuiltinESMExports();
  t.after(() => { server.emit("close"); spy.mock.restore(); syncBuiltinESMExports(); });
  sessionWatch({ ...w.options, codex: null, antigravity: null, processSensor: null,
    sharedBrainRoot: brainDir, sharedBrain: undefined }).configureServer({
    httpServer: server, middlewares: { use() {} },
  });
  assert.equal(attempts, 1);
  registryWake("change", "office-agents.json");
  t.mock.timers.tick(100);
  assert.equal(attempts, 1);
  assert.deepEqual([...brainAttempts.values()], [1, 1]);
  t.mock.timers.tick(900);
  registryWake("change", "office-agents.json");
  t.mock.timers.tick(100);
  assert.equal(attempts, 2);
  assert.deepEqual([...brainAttempts.values()], [2, 2]);
  registryWake("change", "office-agents.json");
  t.mock.timers.tick(100);
  assert.equal(attempts, 2);
  assert.equal(recovered.size, 2);
  server.emit("close");
  assert.equal(recovered.size, 0);
});
