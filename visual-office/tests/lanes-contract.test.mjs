import assert from "node:assert/strict";
import * as fs from "node:fs";
import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { cleanModel, EXEC_LIVE_MS, modelLane, SESSION_RECENT_MS } from "../codex-activity.mjs";
import { createCursorActivity } from "../cursor-activity.mjs";
import { classifyProcesses, createProcessSensor } from "../process-sensor.mjs";
import { watchProjects } from "../session-watch.mjs";
import { boardView } from "../src/board-model.ts";
import { createEventFeed } from "../src/event-feed.ts";
import { flowMapModel, WATCHDOG_MS } from "../src/flow-map-model.ts";
import { deskRoles, officeSnapshot, unverifiedLanes } from "../src/office-snapshot.ts";
import { activeRoles, roomState } from "../src/studio-live.ts";
import { coreHealthy, iso, multiEffortWorkers, multiProjectWorktrees, multiProvider, parallelLanes, SENTINELS, shortRun, stalePartial, unicodeLanes } from "./fixtures/synthetic-watch-fixtures.mjs";

const ids = (lanes) => lanes.map((lane) => lane.id);
const statuses = (lanes) => lanes.map((lane) => lane.status);
const core = ["neon", "claude", "codex"];
const fixture = (t, make) => {
  const world = make();
  t.after(world.cleanup);
  const options = world.createOptions();
  return {
    ...world,
    poll: (now = world.now, overrides) => watchProjects({ ...options, now, ...overrides }),
    snapshot: (payload) => officeSnapshot(payload, world.now, [...options.roots.keys()]),
  };
};
const noLeak = (value) => {
  const json = JSON.stringify(value);
  for (const sentinel of SENTINELS) assert.ok(!json.includes(JSON.stringify(sentinel).slice(1, -1)), "private fixture text leaked");
};

test("lanes: four-project multi-effort and parallel worker matrix flows from sources to desktop roles", (t) => {
  const w = fixture(t, multiEffortWorkers);
  const process = (ProcessId, name, args, age) => ({
    ProcessId, ParentProcessId: 0, Name: name + ".exe", ExecutablePath: `G:\\Synthetic\\bin\\${name}.exe`,
    CommandLine: `${name} ${args}`, CreationDate: iso(w.now - age),
  });
  const cli = [
    process(1, "claude", ' -p --add-dir "G:\\Synthetic\\alpha" --model sonnet --effort=HIGH fixture', 350),
    process(2, "codex", 'exec -C "G:\\Synthetic\\alpha" -m gpt-6.2-sol -c model_reasoning_effort=HIGH fixture', 810),
    process(3, "cursor-agent", '-p --workspace "G:\\Synthetic\\alpha" fixture', 2500),
    process(4, "cursor-agent", '-p --workspace "G:\\Synthetic\\alpha" fixture', 4500),
    process(5, "deepseek", '--cd "G:\\Synthetic\\alpha" fixture', 250),
    process(6, "deepseek", '--cd "G:\\Synthetic\\alpha" fixture', 230),
    process(7, "deepseek", '--cd "G:\\Synthetic\\alpha" fixture', 7000),
    process(8, "claude", '-p --add-dir "G:\\Synthetic\\delta" --model sonnet --effort invalid-effort fixture', 7000),
  ];
  let sampled = cli;
  const processSensor = {
    read: ({ roots, agents, now }) => ({ available: true, stale: false, checkedAt: now,
      byProject: classifyProcesses(sampled, { roots, agents, isDirectory: () => true }), seenExit: new Map() }),
    canConfirm: (group) => group !== "codex",
  };
  const cursor = () => ({ projects: { alpha: { active: true, startedAt: iso(w.now - 2400), lastActivity: iso(w.now - 100) } } });
  const wire = w.poll(w.now, { processSensor, cursor });
  const counts = ({ lanes }) => Object.fromEntries(lanes.filter((lane) => lane.active).map((lane) => [lane.id, lane.workers || 1]));
  assert.deepEqual(counts(wire.projects.alpha), {
    neon: 2, claude: 2, cursor: 2, deepseek: 3, "model-claude-opus-medium": 1, "model-claude-sonnet-high": 2,
    "model-gemini-4-hydrogen-high": 5, "model-gpt-6-2-sol-high": 3, "model-gpt-6-2-sol-medium": 1,
    "model-gpt-6-luna-high": 1, "model-gpt-6-luna-max": 1, "model-gpt-6-2-astra": 1,
  });
  assert.deepEqual(counts(wire.projects.beta), { claude: 1, "model-gemini-4-hydrogen-high": 1, "model-gpt-6-2-sol-medium": 1 });
  assert.deepEqual(counts(wire.projects.gamma), { claude: 1, "model-gpt-6-luna-max": 1 });
  assert.deepEqual(counts(wire.projects.delta), { claude: 1, "model-claude-sonnet-high": 1, "model-gpt-6-2-astra-medium": 2 });
  const snapshot = w.snapshot(wire);
  for (const [projectId, project] of Object.entries(wire.projects)) {
    const desk = snapshot.desks[projectId];
    const roles = deskRoles(desk);
    assert.deepEqual(counts(desk), counts(project));
    assert.equal(roles.claude.effort, project.roles.claude.effort);
    assert.equal(roles.claude.workers, project.roles.claude.workers);
    for (const extra of project.roles.extras ?? []) {
      for (const role of [desk.roles.extras.find(({ id }) => id === extra.id), roles.extras.find(({ id }) => id === extra.id)]) {
        assert.equal(role.workers, extra.workers, extra.id);
        assert.equal(role.effort, extra.effort, extra.id);
      }
    }
  }
  const alpha = wire.projects.alpha;
  const lane = (id) => alpha.lanes.find((item) => item.id === id);
  assert.equal(lane("claude").name, "Claude · Opus (Low)");
  assert.equal(lane("claude").effort, "low");
  assert.equal(lane("model-claude-sonnet-high").provider, "claude");
  assert.equal(lane("model-claude-sonnet-high").kind, "model");
  assert.equal(lane("model-claude-opus-medium").effort, "medium");
  assert.equal(lane("model-gemini-4-hydrogen-high").effort, "high");
  assert.equal(alpha.roles.extras.find(({ id }) => id === "model-gemini-4-hydrogen-high").effort, "high");
  assert.equal(lane("model-gpt-6-2-sol-high").name, "Sol 6.2 (High)");
  assert.equal(lane("model-gpt-6-luna-high").name, "Luna 6 (High)");
  assert.equal(lane("model-gpt-6-luna-max").name, "Luna 6 (Max)");
  assert.equal(lane("model-gpt-6-2-astra").effort, undefined);
  assert.equal(lane("neon").dispatch.target, "model-gpt-6-2-sol-high");

  sampled = cli.filter(({ ProcessId }) => ProcessId !== 7);
  const scaled = w.poll(w.now + 1, { processSensor, cursor }).projects.alpha.lanes.find(({ id }) => id === "deepseek");
  assert.equal(scaled.workers, 2);
  assert.equal(scaled.startedAt, lane("deepseek").startedAt, "scaling down keeps the active lane's start");
  const launchOnly = w.poll(w.now + 2).projects.alpha.lanes.find(({ id }) => id === "deepseek");
  assert.equal(launchOnly.workers, 2, "two active registry launches count even without process telemetry");
  noLeak(wire);
});

test("lanes: one Codex process and rollout use the rollout effort beyond the spawn grace", (t) => {
  const w = fixture(t, coreHealthy);
  const pid = 20, at = w.now - 5000;
  const cwd = w.options.roots.get("beta");
  w.codex(cwd, at, { model: "gpt-6.2-sol", effort: "medium" });
  const proc = { pid, mode: "exec", target: "codex", model: "gpt-6.2-sol", effort: "high", startedAtMs: at - 100 };
  const processSensor = {
    read: ({ now }) => ({ available: true, stale: false, checkedAt: now,
      byProject: new Map([["beta", { codex: [proc] }]]), seenExit: new Map() }),
    canConfirm: () => true,
  };
  for (const now of [at + 1000, w.now]) {
    const project = w.poll(now, { processSensor }).projects.beta;
    const lanes = project.lanes.filter(({ active, provider }) => active && provider === "codex");
    assert.equal(lanes.length, 1);
    assert.equal(lanes[0].id, "model-gpt-6-2-sol-medium");
    assert.equal(lanes[0].effort, "medium");
    assert.equal(lanes[0].startedAt, iso(at));
    assert.equal(lanes[0].workers, undefined);
    assert.deepEqual(ids(project.roles.extras), [lanes[0].id]);
  }
});

test("lanes: credential-shaped model metadata never reaches watcher JSON", (t) => {
  const badModels = ["npm_secret123", "gpt-6-npm_secret123", "gpt-6.github_pat_fixture",
    "gpt-glpat-fixture", "gpt-sk_fixture", "gpt-pk-fixture", "gpt-rk_fixture", "gpt-ghp_fixture",
    "gpt-xoxb-fixture", "gpt-akia_fixture", "AKIA000000000000", "gpt.ASIA123456789012",
    "gpt_AIDA123456789012", "gpt-AROA123456789012-ver", "gpt-a1234567-0000-4000-8000-111111111111",
    "abcdef0123456789abcdef0123456789ab"];
  for (const model of badModels) {
    assert.equal(cleanModel(model), null);
    assert.equal(modelLane(model), null);
  }
  assert.equal(cleanModel("gpt-6.2-sol"), "gpt-6.2-sol");
  const w = fixture(t, coreHealthy);
  const cwd = w.options.roots.get("beta");
  w.codex(cwd, w.now - 1000, { model: "npm_secret123", effort: "high" });
  w.claude(cwd, w.now - 1000, { model: "claude-sonnet-npm_secret123" });
  const wire = w.poll();
  assert.deepEqual(ids(wire.projects.beta.lanes), core);
  assert.equal(wire.projects.beta.roles.extras, undefined);
  assert.doesNotMatch(JSON.stringify(wire), /npm[-_]secret123/i);
});

test("lanes: a newer Opus run leaves Sonnet anchored and only Opus finishes", (t) => {
  const w = fixture(t, coreHealthy);
  const cwd = w.options.roots.get("beta");
  const sonnetAt = w.now - 3000;
  const opusAt = w.now + 10;
  const end = opusAt + 30;
  const opus = "claude-opus-4-6";
  w.claude(cwd, sonnetAt, { effort: "high" });
  const feed = createEventFeed([{ id: "beta", name: "Fixture", watchKey: "beta" }]);
  let previous;
  const observe = (now) => {
    const wire = w.poll(now, { since: previous?.cursor, epoch: previous?.epoch });
    previous = wire.activity;
    feed.observe("connected", w.snapshot(wire));
    const project = wire.projects.beta;
    const lane = project.lanes.find(({ id }) => id === "claude");
    assert.equal(lane.name, "Claude · Sonnet (High)");
    assert.equal(lane.startedAt, iso(sonnetAt));
    assert.equal(lane.status, "running");
    assert.equal(project.roles.claude.effort, "high");
    return project.lanes.find(({ id }) => id === "model-claude-opus-low");
  };
  assert.equal(observe(w.now), undefined);
  const transcript = w.claude(cwd, opusAt, { model: opus, effort: "low", history: 1 });
  assert.equal(observe(opusAt).status, "running");
  assert.ok(!feed.events().some(({ text }) => text.includes("just finished")));
  fs.appendFileSync(transcript, JSON.stringify({ timestamp: iso(end), type: "assistant", effort: "low",
    message: { model: opus, stop_reason: "end_turn", content: [] } }) + "\n");
  utimesSync(transcript, new Date(end), new Date(end));
  assert.equal(observe(end).status, "recent");
  assert.deepEqual(previous.events.filter(({ type }) => type === "run_completed").map(({ lane }) => lane), ["model-claude-opus-low"]);
  assert.deepEqual(feed.events().filter(({ text }) => text.includes("just finished")).map(({ text }) => text), ["Opus · Fixture · just finished"]);
});

test("lanes: Cursor counts distinct active transcripts and matches each headless process once", (t) => {
  const w = fixture(t, coreHealthy);
  const root = join(w.dir, "cursor");
  const cwd = w.options.roots.get("beta");
  const transcriptDir = join(root, "projects", "G--Synthetic-Idle", "agent-transcripts");
  mkdirSync(transcriptDir, { recursive: true });
  const write = (index, at, closed = false) => {
    const file = join(transcriptDir, `transcript-${index}.jsonl`);
    const rows = [{ timestamp: iso(at), type: "turn_start", cwd },
      { timestamp: iso(w.now), type: closed ? "turn_complete" : "tool_call", name: "Edit" }];
    writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    utimesSync(file, new Date(w.now), new Date(w.now));
  };
  const at = [w.now - 7000, w.now - 3000];
  write(1, at[0]);
  write(2, at[1]);
  write(3, w.now - 1000, true);
  const cursor = createCursorActivity({ root, cursorAppData: null });
  t.after(cursor.close);
  const observed = cursor({ roots: w.options.roots, now: w.now });
  assert.equal(observed.projects.beta.workers, 2);
  assert.doesNotMatch(JSON.stringify(observed), /activeTranscripts|transcript-/);
  const procs = at.map((start, index) => ({ pid: 40 + index, target: "cursor", mode: "headless", startedAtMs: start - 100 }));
  let cursorProcs = procs;
  const processSensor = {
    read: ({ now }) => ({ available: true, stale: false, checkedAt: now,
      byProject: new Map([["beta", { cursor: cursorProcs }]]), seenExit: new Map() }),
    canConfirm: () => true,
  };
  const verify = (project, workers) => {
    const lane = project.lanes.find(({ id }) => id === "cursor");
    assert.equal(lane.workers, workers);
    assert.deepEqual(project.roles.extras, [lane]);
  };
  verify(w.poll(w.now, { cursor }).projects.beta, 2);
  verify(w.poll(w.now, { cursor, processSensor }).projects.beta, 2);
  cursorProcs = [...procs, { ...procs[0], pid: 50, startedAtMs: w.now - 10_000 }];
  verify(w.poll(w.now, { cursor, processSensor }).projects.beta, 3);
  write(2, at[1], true);
  cursor.invalidate();
  assert.equal(cursor({ roots: w.options.roots, now: w.now }).projects.beta.workers, undefined);
  verify(w.poll(w.now, { cursor }).projects.beta, undefined);
});

test("lanes: effort values and future Cursor model metadata are validated independently", (t) => {
  for (const [tier, label] of [["xlow", "XLow"], ["low", "Low"], ["medium", "Medium"], ["high", "High"], ["xhigh", "XHigh"], ["max", "Max"]]) {
    const lane = modelLane("gpt-6.2-sol", tier.toUpperCase());
    assert.equal(lane.id, `model-gpt-6-2-sol-${tier}`);
    assert.equal(lane.name, `Sol 6.2 (${label})`);
    assert.equal(lane.effort, tier);
  }
  const long = modelLane("gpt-12345.678910.111213.141516-custom", "medium");
  assert.match(long.id, /^[a-z0-9][a-z0-9-]{1,39}$/);
  assert.match(long.id, /[^-]-medium$/);
  assert.ok(long.name.length <= 48 && long.short.length <= 16);
  assert.deepEqual(modelLane("gpt-6.2-sol", SENTINELS[1]), modelLane("gpt-6.2-sol"));

  const w = fixture(t, coreHealthy);
  const wire = w.poll();
  const base = { kind: "model", provider: "cursor", name: "Cursor model", short: "Cursor", role: "Dynamic model", status: "running", active: true };
  wire.projects.relay.lanes.push({ ...base, id: "model-cursor-fixture", workers: 999, effort: "XLOW" },
    { ...base, id: "model-cursor-invalid", workers: 1000, effort: SENTINELS[1] });
  const desk = w.snapshot(wire).desks.relay;
  assert.equal(desk.lanes.at(-2).provider, "cursor");
  assert.equal(desk.lanes.at(-2).workers, 999);
  assert.equal(desk.lanes.at(-2).effort, "xlow");
  assert.equal(desk.lanes.at(-1).workers, undefined);
  assert.equal(desk.lanes.at(-1).effort, undefined);
  assert.equal(deskRoles(desk).extras.find(({ id }) => id === "model-cursor-fixture").workers, 999);
});

test("lanes: live IDE presence stays quiet, while transcript and CLI runs reach lanes and legacy extras", async (t) => {
  const w = fixture(t, coreHealthy);
  const root = join(w.dir, "cursor"), cursorAppData = join(w.dir, "app-data");
  const storage = join(cursorAppData, "User", "workspaceStorage", "fake-hash");
  mkdirSync(storage, { recursive: true });
  const workspace = join(storage, "workspace.json");
  writeFileSync(workspace, JSON.stringify({ folder: "file:///G%3A/Synthetic/Idle" }));
  utimesSync(workspace, new Date(w.now), new Date(w.now));
  const db = join(storage, "state.vscdb");
  writeFileSync(db, "synthetic mtime fixture");
  utimesSync(db, new Date(w.now), new Date(w.now));
  const cursor = createCursorActivity({ root, cursorAppData });
  t.after(cursor.close);
  const processRow = (pid, app, args = "", at = w.now - WATCHDOG_MS - 1) => ({
    ProcessId: pid, Name: `${app}.exe`, CommandLine: `${app}.exe ${args}`, CreationDate: iso(at),
  });
  const onlyIdes = [processRow(1, "Cursor"), processRow(2, "Code", '--folder-uri="file:///G:/Synthetic/Idle"'),
    processRow(3, "Antigravity", '"G:\\Synthetic\\Idle"')];
  const interactive = processRow(4, "cursor-agent", '--workspace="G:\\Synthetic\\Idle"', w.now - 360_001);
  let records = [...onlyIdes, interactive];
  let now = w.now;
  const processSensor = createProcessSensor({ platform: "win32", clock: () => now, refreshMs: 1,
    exec: (_file, _args, _opts, done) => done(null, JSON.stringify(records)) });
  t.after(() => processSensor.close());
  const poll = () => w.poll(now, { cursor, processSensor });
  poll();
  await setImmediate();
  const wireIdle = poll();
  const ide = { open: true, ides: [
    { id: "antigravity", name: "Antigravity", label: "IDE open" },
    { id: "cursor", name: "Cursor", label: "IDE open" },
    { id: "vscode", name: "VS Code", label: "IDE open" },
  ] };
  const project = wireIdle.projects.beta;
  assert.deepEqual(project.ide, ide);
  assert.equal(wireIdle.projects.alpha.ide, undefined);
  assert.deepEqual(ids(project.lanes), core);
  assert.ok(project.lanes.every((lane) => lane.status === "quiet" && !lane.active && !lane.startedAt));
  assert.equal(project.roles.extras, undefined);
  const idle = w.snapshot(wireIdle);
  const room = { id: "beta", name: "Fixture", watchKey: "beta" };
  assert.deepEqual(idle.desks.beta.ide, ide);
  assert.equal(idle.desks.beta.state, "quiet");
  assert.equal(roomState(room, "connected", idle), "quiet");
  assert.deepEqual(activeRoles(deskRoles(idle.desks.beta)), []);
  assert.deepEqual(boardView("connected", idle, now, [room]).active, []);
  const map = flowMapModel("connected", idle, now, {}, [room]);
  assert.deepEqual(map.projects[0].activeAgents, []);
  assert.ok(map.agents.every((agent) => agent.count === 0 && !agent.watchdog));
  assert.ok(map.links.every((link) => link.state !== "running" && !link.watchdog));

  const transcriptDir = join(root, "projects", "G--Synthetic-Idle", "agent-transcripts");
  const transcript = join(transcriptDir, "synthetic.jsonl");
  mkdirSync(transcriptDir, { recursive: true });
  const rows = [
    { timestamp: iso(now - 200), type: "turn_start", cwd: String.raw`G:\Synthetic\Idle` },
    { timestamp: iso(now), type: "tool_call", name: "Edit", args: { command: SENTINELS.join(" ") } },
  ];
  const save = () => {
    writeFileSync(transcript, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    utimesSync(transcript, new Date(now), new Date(now));
    cursor.invalidate();
  };
  save();
  const running = poll();
  const lane = running.projects.beta.lanes.find(({ id }) => id === "cursor");
  assert.deepEqual(lane, { id: "cursor", kind: "ide", provider: "cursor", name: "Cursor · Agent", short: "Cursor", role: "IDE Agent",
    status: "running", active: true, activity: "Editing code", startedAt: iso(now - 200), lastActivity: iso(now) });
  assert.deepEqual(running.projects.beta.roles.extras, [lane]);
  assert.deepEqual(activeRoles(deskRoles(w.snapshot(running).desks.beta)), [{ short: "Cursor", activity: "Editing code" }]);
  assert.equal(roomState(room, "connected", w.snapshot(running)), "running");
  noLeak(running);

  // The same old interactive process can settle a newer, attributed transcript turn upon exit.
  now += 10;
  records = onlyIdes;
  poll();
  await setImmediate();
  const endedOnExit = poll().projects.beta.lanes.find(({ id }) => id === "cursor");
  assert.equal(endedOnExit.status, "recent");
  assert.equal(endedOnExit.startedAt, undefined);

  rows.push({ type: "turn_complete", timestamp: iso(now) });
  save();
  const recent = poll();
  const settled = recent.projects.beta.lanes.find(({ id }) => id === "cursor");
  assert.equal(settled.status, "recent");
  assert.equal(settled.active, false);
  assert.equal(settled.startedAt, undefined);
  assert.deepEqual(recent.projects.beta.roles.extras, [settled]);

  now += 10;
  records = [...onlyIdes, processRow(5, "cursor-agent", '-p PRIVATE_PROMPT --workspace="G:\\Synthetic\\Idle"', now - 5)];
  poll();
  await setImmediate();
  const cli = poll().projects.beta.lanes.find(({ id }) => id === "cursor");
  assert.equal(cli.status, "running");
  assert.equal(cli.activity, "Running command");
  assert.equal(cli.startedAt, iso(now - 5));
  now += 10;
  records = onlyIdes;
  poll();
  await setImmediate();
  assert.equal(poll().projects.beta.lanes.find(({ id }) => id === "cursor").status, "recent");
  now += SESSION_RECENT_MS + 1;
  assert.equal(poll().projects.beta.lanes.some(({ id }) => id === "cursor"), false);
});

test("lanes: Cursor EACCES emits canonical unknown health while ENOENT omits the lane", (t) => {
  const w = fixture(t, coreHealthy);
  const root = join(w.dir, "cursor"), projects = join(root, "projects");
  const absent = createCursorActivity({ root, cursorAppData: null });
  t.after(absent.close);
  assert.deepEqual(ids(w.poll(w.now, { cursor: absent }).projects.beta.lanes), core);
  mkdirSync(projects, { recursive: true });
  const cursor = createCursorActivity({ root, cursorAppData: null, fs: { ...fs,
    realpathSync(path) {
      if (path === projects) throw Object.assign(new Error(SENTINELS[0]), { code: "EACCES" });
      return fs.realpathSync(path);
    },
  } });
  t.after(cursor.close);
  const wire = w.poll(w.now, { cursor });
  const lane = { id: "cursor", kind: "ide", provider: "cursor", name: "Cursor · Agent", short: "Cursor", role: "IDE Agent",
    status: "unknown", active: false, partial: true };
  assert.deepEqual(wire.projects.beta.lanes.at(-1), lane);
  assert.equal(wire.projects.beta.roles.extras, undefined);
  const snapshot = w.snapshot(wire);
  const desk = snapshot.desks.beta;
  assert.deepEqual(desk.lanes.at(-1), lane);
  assert.deepEqual(unverifiedLanes(desk), ["cursor"]);
  assert.deepEqual(desk.partial, { agents: false, transcripts: false, cursor: true });
  const rooms = [{ id: "beta", name: "Fixture", watchKey: "beta" }];
  assert.equal(boardView("connected", snapshot, w.now, rooms).projects[0].label, "Incomplete data");
  const project = flowMapModel("connected", snapshot, w.now, {}, rooms).projects[0];
  assert.equal(project.tone, "unknown");
  assert.deepEqual(project.activeAgents, []);
  noLeak(wire);
  delete wire.projects.beta.lanes.at(-1).partial;
  assert.deepEqual(ids(w.snapshot(wire).desks.beta.lanes), core);
});

test("lanes: IDE presence and Cursor identities are allowlisted independently of core lane health", (t) => {
  const w = fixture(t, coreHealthy);
  const wire = w.poll(w.now, { cursor: () => ({ partial: true, projects: { beta: {
    active: false, lastActivity: iso(w.now - 456), startedAt: iso(w.now - 2000), activity: "Reading code",
  } } }) });
  const project = wire.projects.beta;
  assert.ok(project.lanes.slice(0, 3).every((lane) => lane.status === "quiet" && !lane.partial));
  const recent = project.lanes.at(-1);
  assert.equal(recent.partial, true);
  assert.equal(recent.status, "recent");
  assert.equal(recent.activity, "Reading code");
  assert.equal(recent.startedAt, undefined);
  project.ide = { open: true, ides: [
    { id: "vscode", name: "VS Code", label: "IDE open", raw: SENTINELS[0] },
    { id: "vscode", name: "VS Code", label: "IDE open" },
    { id: "cursor", name: SENTINELS[1], label: "IDE open" },
    { id: "antigravity", name: "Antigravity", label: "Running" },
    { id: "constructor", name: "X", label: "IDE open" }, null,
  ] };
  project.lanes.push({ ...recent, id: "other-cursor" });
  const snapshot = w.snapshot(wire);
  assert.deepEqual(snapshot.desks.beta.ide, { open: true, ides: [{ id: "vscode", name: "VS Code", label: "IDE open" }] });
  assert.deepEqual(ids(snapshot.desks.beta.lanes), [...core, "cursor"]);
  assert.equal(snapshot.desks.beta.lanes.at(-1).startedAt, undefined);
  noLeak(snapshot);
  project.ide.open = 1;
  assert.equal(w.snapshot(wire).desks.beta.ide, undefined);
});

test("lanes: core names, status, UTC times and legacy payload compatibility", (t) => {
  const w = fixture(t, coreHealthy);
  const wire = w.poll();
  const { relay, alpha, beta } = wire.projects;
  assert.deepEqual(ids(relay.lanes), core);
  assert.deepEqual(relay.lanes, [
    { id: "neon", kind: "core", provider: "antigravity", name: "Antigravity · Neon", short: "Neon", role: "Coordinator", status: "running",
      active: true, activity: "Coordinating", startedAt: iso(w.now - 3000), lastActivity: iso(w.now - 3000) },
    { id: "claude", kind: "core", provider: "claude", name: "Claude · Sonnet", short: "Sonnet", role: "Lead Coder", status: "running",
      active: true, activity: "Reading code", workers: 0, model: "claude-sonnet-4-6", startedAt: iso(w.now - 1000), lastActivity: iso(w.now - 1000) },
    { id: "codex", kind: "core", provider: "codex", name: "Codex", short: "Codex", role: "Backend & Audit", status: "running",
      active: true, activity: "Running command", workers: 0, startedAt: iso(w.now - 2000), lastActivity: iso(w.now - 2000) },
  ]);
  assert.deepEqual(statuses(alpha.lanes), ["recent", "recent", "recent"]);
  assert.equal(alpha.lanes[1].name, "Claude · Opus");
  assert.ok(alpha.lanes.every((lane) => !lane.active && !Object.hasOwn(lane, "startedAt")));
  assert.deepEqual(statuses(beta.lanes), ["quiet", "quiet", "quiet"]);
  assert.ok(beta.lanes.every((lane) => !Object.hasOwn(lane, "lastActivity") && !Object.hasOwn(lane, "partial")));
  const snapshot = w.snapshot(wire);
  assert.deepEqual(ids(snapshot.desks.relay.lanes), core);
  assert.equal(snapshot.desks.relay.lanes[0].startedAt, w.now - 3000);
  assert.equal(snapshot.desks.alpha.lanes[1].lastActivityAt, w.now - 180_000);
  const legacyWire = { ...wire, projects: Object.fromEntries(Object.entries(wire.projects).map(([id, { lanes, ...project }]) => [id, project])) };
  const legacySnapshot = w.snapshot(legacyWire);
  assert.equal(legacySnapshot.desks.relay.lanes, undefined);
  for (const [id, { lanes, ...desk }] of Object.entries(snapshot.desks)) assert.deepEqual(desk, legacySnapshot.desks[id]);
  noLeak(wire);
  noLeak(snapshot);
});

test("lanes: a dynamic Codex model and a registry CLI retain independent identities", (t) => {
  const w = fixture(t, multiProvider);
  const wire = w.poll();
  const { lanes, roles } = wire.projects.relay;
  assert.deepEqual(ids(lanes), [...core, "fable", "model-gpt-6-2-astra"]);
  assert.deepEqual(lanes.slice(3).map(({ kind, provider, role, status }) => [kind, provider, role, status]), [
    ["external", "external", "External agent", "running"], ["model", "codex", "Dynamic model", "running"],
  ]);
  assert.equal(roles.extras[0].role, "Assistant");
  assert.equal(lanes[2].status, "quiet");
  assert.equal(lanes[4].model, "gpt-6.2-astra");
  const dispatch = { target: lanes[4].id, label: "Dispatch Astra 6.2", live: true, launchedAt: iso(w.now - 2000) };
  assert.deepEqual(lanes[0].dispatch, dispatch);
  assert.deepEqual(w.snapshot(wire).desks.relay.lanes[0].dispatch, { ...dispatch, launchedAt: w.now - 2000 });
  noLeak(wire);
});

test("lanes: running first, parallel slot order, then id order with twelve extra lanes", (t) => {
  const w = fixture(t, parallelLanes);
  const wire = w.poll();
  const { lanes, roles } = wire.projects.relay;
  const ordered = ["codex-slot-2", "codex-slot-3", "alpha", "beta", "delta", "epsilon", "gamma", "theta", "zeta", "zeta-a", "zeta-b", "zeta-c"];
  assert.deepEqual(ids(lanes), [...core, ...ordered]);
  assert.equal(lanes[3].startedAt, iso(w.now - 4000));
  assert.equal(lanes[4].startedAt, iso(w.now - 3000));
  assert.ok(lanes.slice(3, 5).every((lane) => lane.kind === "parallel" && lane.role === "Parallel lane"));
  assert.deepEqual(ids(roles.extras), ordered);
  assert.deepEqual(ids(w.snapshot(wire).desks.relay.lanes), [...core, ...ordered]);
  const later = w.poll(w.now + EXEC_LIVE_MS + 1000).projects.relay.lanes.slice(3);
  assert.deepEqual(ids(later), ["alpha", "beta", "delta", "epsilon", "gamma", "model-gpt-6-2-astra", "theta", "zeta", "zeta-a", "zeta-b", "zeta-c", "zeta-d"]);
  assert.ok(later.every((lane) => lane.status === "recent"));
  const withCursor = w.poll(w.now, { cursor: () => ({ projects: { relay: { active: true, lastActivity: iso(w.now), startedAt: iso(w.now) } } }) }).projects.relay;
  const sorted = [...ordered.slice(0, 4), "cursor", ...ordered.slice(4, -1)];
  assert.deepEqual(ids(withCursor.lanes), [...core, ...sorted]);
  assert.deepEqual(ids(withCursor.roles.extras), sorted);
  const recent = w.poll(w.now, { cursor: () => ({ projects: { relay: { active: false, lastActivity: iso(w.now) } } }) }).projects.relay;
  assert.deepEqual(ids(recent.lanes), [...core, ...ordered]);
  assert.deepEqual(ids(recent.roles.extras), ordered);
  assert.ok(recent.lanes.slice(3).every((lane) => lane.status === "running"));
  const partial = w.poll(w.now, { cursor: () => ({ projects: {}, partial: true }) });
  assert.deepEqual(ids(partial.projects.relay.roles.extras), ordered);
  assert.deepEqual(ids(w.snapshot(partial).desks.relay.lanes), [...core, ...ordered, "cursor"]);
});

test("lanes: load NFD accented registry labels from disk and emit NFC names and dispatches", (t) => {
  const w = fixture(t, unicodeLanes);
  const wire = w.poll();
  const { lanes, roles } = wire.projects.relay;
  assert.equal(w.unicode.nfd.normalize("NFC"), w.unicode.nfc);
  assert.notEqual(w.unicode.name, w.unicode.name.normalize("NFC"));
  assert.equal(roles.extras[0].name, "Synthèse");
  assert.equal(roles.extras[0].role, "Réviseur");
  assert.equal(lanes[3].name, "Synthèse");
  assert.equal(lanes[0].dispatch.label, "Dispatch Synthèse");
  assert.equal(wire.projects.alpha.lanes[0].status, "running");
  const snapshot = w.snapshot(wire);
  assert.equal(snapshot.desks.relay.lanes[3].role, "External agent");
  assert.equal(snapshot.desks.relay.lanes[0].dispatch.label, "Dispatch Synthèse");
  noLeak(wire);
});

test("lanes: a Codex run completed between polls is recent without an active timer", (t) => {
  const w = fixture(t, shortRun);
  const burst = w.burst;
  assert.equal(w.poll().projects.relay.lanes[2].status, "quiet");
  assert.ok(burst.startAt > w.now && burst.endAt < burst.nextPollAt);
  assert.ok(burst.endAt - burst.startAt < 3000);
  burst.write();
  const wire = w.poll(burst.nextPollAt);
  const lane = wire.projects.relay.lanes[2];
  assert.equal(lane.status, "recent");
  assert.equal(lane.active, false);
  assert.equal(lane.startedAt, undefined);
  assert.equal(lane.lastActivity, iso(burst.endAt));
  assert.equal(w.snapshot(wire).desks.relay.lanes[2].lastActivityAt, burst.endAt);
});

test("lanes: partial zeros are unknown, healthy stale lanes are quiet, positive evidence stays running", (t) => {
  const w = fixture(t, stalePartial);
  const wire = w.poll();
  assert.deepEqual(wire.projects.relay.partial, ["agents", "transcripts"]);
  assert.deepEqual(statuses(wire.projects.relay.lanes), ["unknown", "unknown", "unknown"]);
  assert.ok(wire.projects.relay.lanes.every((lane) => lane.partial === true && !Object.hasOwn(lane, "workers")));
  assert.deepEqual(statuses(wire.projects.alpha.lanes), ["unknown", "quiet", "quiet"]);
  assert.equal(wire.projects.alpha.lanes[1].lastActivity, iso(w.now - SESSION_RECENT_MS - 1000));
  assert.equal(wire.projects.alpha.lanes[1].model, undefined);
  assert.deepEqual(statuses(wire.projects.beta.lanes), ["unknown", "running", "running"]);
  assert.equal(wire.projects.beta.lanes[2].partial, true);
  assert.deepEqual(statuses(w.snapshot(wire).desks.relay.lanes), ["unknown", "unknown", "unknown"]);
  noLeak(wire);
  noLeak(w.snapshot(wire));
  const thrown = w.poll(w.now, { antigravity: () => { throw new Error("read failed"); } }).projects.alpha;
  assert.equal(thrown.roles.neon.partial, undefined);
  assert.equal(thrown.lanes[0].status, "unknown");
  assert.equal(thrown.lanes[0].partial, true);
});

test("lanes: watchers and snapshots isolate six core rooms, two catalog rooms and registered worktrees", (t) => {
  const w = fixture(t, multiProjectWorktrees);
  const wire = w.poll();
  const rooms = ["alpha", "beta", "gamma", "delta", "epsilon", "relay", "fixture-studio", "fixture-tools"];
  assert.deepEqual(Object.keys(wire.projects), rooms);
  assert.deepEqual(Object.keys(w.snapshot(wire).desks), rooms);
  assert.deepEqual(wire.catalog.map(({ id }) => id), rooms);
  for (const project of Object.values(wire.projects)) {
    assert.deepEqual(ids(project.lanes.slice(0, 3)), core);
    assert.equal(project.claude.sessions, 4);
    assert.equal(project.lanes[0].status, "running");
  }
  const alpha = wire.projects.alpha.lanes;
  assert.equal(alpha[1].name, "Claude · Opus");
  assert.deepEqual(ids(alpha.slice(3)), ["codex-slot-2", "fable", "model-gpt-6-2-astra"]);
  for (const id of rooms.filter((id) => id !== "alpha")) assert.deepEqual(ids(wire.projects[id].lanes.slice(3)), ["model-o5-mini"]);
  noLeak(wire);
});

test("lanes: reject malformed lane items, preserve good siblings and drop only bad optional fields", (t) => {
  const w = fixture(t, multiProvider);
  const wire = w.poll();
  const [neon, claude, codex, external] = wire.projects.relay.lanes;
  wire.projects.relay.lanes = [
    { ...neon, name: SENTINELS[3] }, { ...neon, short: SENTINELS[1] }, { ...claude, role: SENTINELS[3] },
    { ...claude, id: "__proto__" }, { ...external, id: "constructor" }, { ...external, id: "prototype" },
    { ...neon, kind: "unknown" }, { ...neon, kind: { toString: 0 } }, { ...neon, provider: "other" },
    { ...neon, status: "partial" }, { ...neon, active: false }, { ...neon, ["__proto__"]: {} },
    { ...neon, startedAt: "2026-02-30T10:00:00Z", dispatch: { ...neon.dispatch, launchedAt: "2026-12-02" } },
    { ...neon, name: "Duplicate" },
    { ...claude, model: SENTINELS[2], activity: SENTINELS[0], workers: 1000, lastActivity: "2026-02-30T10:00:00Z", dispatch: neon.dispatch },
    { ...codex, workers: -1, startedAt: iso(w.now), partial: false },
    { ...external, short: "Synthèse".normalize("NFD"), activity: "Running command" },
  ];
  const desk = w.snapshot(wire).desks.relay;
  assert.deepEqual(ids(desk.lanes), [...core, "fable"]);
  assert.deepEqual(desk.lanes[0].dispatch, { target: "model-gpt-6-2-astra", live: true, label: "Dispatch Astra 6.2" });
  assert.equal(desk.lanes[0].startedAt, undefined);
  for (const key of ["model", "activity", "workers", "lastActivityAt", "dispatch"]) assert.equal(desk.lanes[1][key], undefined);
  for (const key of ["workers", "startedAt", "partial"]) assert.equal(desk.lanes[2][key], undefined);
  assert.equal(desk.lanes[3].short, "Synthèse");
  assert.equal(desk.lanes[3].activity, "Running command");
  assert.equal(desk.lanes[3].role, "External agent");
  const badDispatch = [SENTINELS[1], "Dispatch <img src=x>"];
  for (const label of badDispatch) {
    wire.projects.relay.lanes = [{ ...neon, dispatch: { ...neon.dispatch, label } }];
    assert.equal(w.snapshot(wire).desks.relay.lanes[0].dispatch, undefined);
  }
  wire.projects.relay.lanes = "bad collection";
  assert.equal(w.snapshot(wire).desks.relay.lanes, undefined);
  noLeak(desk);
});

test("lanes: antigravity dynamic model lanes pass snapshot, flow map and strict provider checks", async (t) => {
  const w = fixture(t, coreHealthy);
  const now = w.now;
  const proc = { target: "model-gemini-4-hydrogen-xhigh", mode: "headless", model: "gemini-4-hydrogen-xhigh", pid: 77, startedAtMs: now - 4000 };
  const processSensor = {
    read: () => ({ available: true, stale: false, checkedAt: now, byProject: new Map([["relay", { claude: [], codex: [], extras: [proc] }]]), seenExit: new Map() }),
    canConfirm: () => true,
  };
  const antigravity = () => ({
    projects: {
      relay: {
        active: true,
        lastActivity: iso(now - 4000),
        startedAt: iso(now - 4000),
        focus: "Coordinating",
        dispatch: {
          target: "model-gemini-4-hydrogen-xhigh",
          label: "Dispatch Hydrogen",
          live: true,
          launchedAt: iso(now - 4000),
          agent: {
            id: "model-gemini-4-hydrogen-xhigh",
            name: "Hydrogen 4 (XHigh)",
            short: "Hydrogen",
            role: "Dynamic model",
            provider: "antigravity",
            model: "gemini-4-hydrogen-xhigh",
          },
        },
      },
    },
  });
  const wire = w.poll(now, { processSensor, antigravity });
  const modelLane = wire.projects.relay.lanes.find(({ id }) => id === "model-gemini-4-hydrogen-xhigh");
  assert.deepEqual(modelLane, {
    id: "model-gemini-4-hydrogen-xhigh",
    kind: "model",
    provider: "antigravity",
    name: "Hydrogen 4 (XHigh)",
    short: "Hydrogen",
    role: "Dynamic model",
    status: "running",
    active: true,
    model: "gemini-4-hydrogen-xhigh",
    effort: "xhigh",
    activity: "Working",
    startedAt: iso(now - 4000),
    lastActivity: iso(now - 4000),
  });
  assert.deepEqual(Object.keys(wire.projects.relay.roles.extras[0]).sort(), ["active", "activity", "effort", "id", "lastActivity", "model", "name", "role", "short", "startedAt"]);
  assert.equal(wire.projects.relay.roles.extras[0].effort, "xhigh");

  const snapshot = w.snapshot(wire);
  assert.equal(snapshot.desks.relay.lanes.find(({ id }) => id === "model-gemini-4-hydrogen-xhigh")?.provider, "antigravity");
  const map = flowMapModel("connected", snapshot, now);
  assert.equal(map.agents.find(({ id }) => id === "model-gemini-4-hydrogen-xhigh")?.name, "Hydrogen 4 (XHigh)");
  assert.equal(map.links.find(({ id }) => id === "neon-model-gemini-4-hydrogen-xhigh")?.state, "running");

  // Spoofed providers remain rejected.
  const [neon, claude, codex] = wire.projects.relay.lanes;
  wire.projects.relay.lanes = [
    neon, claude, codex, modelLane,
    { ...modelLane, id: "model-spoof-claude", provider: "claude" },
    { ...modelLane, id: "model-spoof-external", provider: "external" },
    { ...codex, provider: "antigravity" },
  ];
  assert.deepEqual(ids(w.snapshot(wire).desks.relay.lanes), ["neon", "claude", "codex", "model-gemini-4-hydrogen-xhigh"]);
});
