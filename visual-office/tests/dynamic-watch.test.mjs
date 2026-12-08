import assert from "node:assert/strict";
import { appendFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { AgentActivity } from "../agent-activity.mjs";
import { analyzeCommand, readAntigravityActivity } from "../antigravity-activity.mjs";
import { projectRoots } from "../cli-bridge.mjs";
import { cleanModel, CodexActivity, EXEC_LIVE_MS, modelLane } from "../codex-activity.mjs";
import { createOfficeAgents, createOfficeProjects, parseOfficeAgents, parseOfficeProjects, parseTranscriptTail, watchProjects } from "../session-watch.mjs";
import { discoverBrainProjects, parseBrainIndex, safeWorkspace } from "../shared-brain-reader.mjs";
import { boardView, projectDetail } from "../src/board-model.ts";
import { flowMapModel, projectLinkId } from "../src/flow-map-model.ts";
import { rooms, watchKeys } from "../src/office-rooms.ts";
import { officeSnapshot } from "../src/office-snapshot.ts";

// Synthetic fixtures only: every home is a fresh folder under os.tmpdir(); the real ~/.claude, ~/.codex, ~/.gemini and
// Shared Brain are never read. Every free-text field carries a marker that must never reach the payload.
const T = Date.parse("2026-12-02T10:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const line = (record) => JSON.stringify(record) + "\n";
const SECRET = "EXEC_PROMPT_SECRET";
const ROOT = "proj-exec";
const EXEC = "0a1b2c3d-0000-4000-8000-0000000000e1";
const EXEC2 = "0a1b2c3d-0000-4000-8000-0000000000e2";
const REGISTRY = parseOfficeAgents(JSON.stringify({ agents: [
  { id: "fable", name: "Fable", short: "Fable", role: "External agent", commandMatch: ["fable"], logDir: "" },
  { id: "kryptonite", name: "Kryptonite", short: "Kryptonite", role: "External agent", commandMatch: ["kryptonite"] },
] }));

function world(initialBytes, t) {
  const claudeHome = mkdtempSync(join(tmpdir(), "izu-dyn-claude-"));
  const codexHome = mkdtempSync(join(tmpdir(), "izu-dyn-codex-"));
  t?.after(() => {
    rmSync(claudeHome, { recursive: true });
    rmSync(codexHome, { recursive: true });
  });
  const activity = new AgentActivity();
  const codex = new CodexActivity(activity, { home: codexHome, initialBytes });
  const day = new Date(T);
  const dir = join(codexHome, "sessions", String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
  mkdirSync(dir, { recursive: true });
  const roots = new Map([["p0", ROOT]]);
  return {
    claudeHome, dir,
    poll: (now, extra = {}) => watchProjects({ roots, claudeHome, now, activity, codex, listWorktrees: () => [], ...extra }),
  };
}

// A `codex exec` rollout: session_meta (originator codex_exec, source exec), then appended records.
function execRollout(w, id, { originator = "codex_exec", source = "exec", threadSource, createdAt = T, cwd = ROOT } = {}) {
  const file = join(w.dir, `rollout-2026-12-02T17-00-00-${id}.jsonl`);
  writeFileSync(file, line({ timestamp: iso(createdAt), type: "session_meta", payload: { id, cwd, originator, source, thread_source: threadSource, instructions: SECRET } }));
  return {
    file,
    add(at, ...records) { appendFileSync(file, records.map((r) => line({ timestamp: iso(at), ...r })).join("")); utimesSync(file, new Date(at), new Date(at)); },
  };
}
const context = (model, cwd = ROOT, effort) => ({ type: "turn_context", payload: { cwd, model, effort, user_instructions: SECRET } });
const started = (turn) => ({ type: "event_msg", payload: { type: "task_started", turn_id: turn } });
const complete = (turn) => ({ type: "event_msg", payload: { type: "task_complete", turn_id: turn, last_agent_message: SECRET } });
const aborted = (turn) => ({ type: "event_msg", payload: { type: "turn_aborted", turn_id: turn, reason: SECRET } });
const tool = (name) => ({ type: "response_item", payload: { type: "function_call", name, arguments: JSON.stringify({ command: SECRET }) } });
const parentRollout = (w, id) => execRollout(w, id, { originator: "Codex Desktop", source: "vscode", threadSource: "user" });
const toolUse = (command, id = "tool-fixture") => ({ type: "tool_use", id, name: "Bash", input: { command } });

function writeClaude(w, at, parts, ...records) {
  const dir = join(w.claudeHome, "projects", (w.root ?? ROOT).replace(/[^a-z0-9_-]/gi, "-"));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "10000000-0000-4000-8000-0000000000c1.jsonl");
  writeFileSync(file, [{ type: "assistant", timestamp: iso(at), message: { content: parts } }, ...records].map(line).join(""));
  utimesSync(file, new Date(at), new Date(at));
}

function neonLaunch(command, at) {
  return ({ roots, now, activeMs, agents }) => {
    const cwd = "C:\\fixture\\proj-neon";
    const text = line({ type: "PLANNER_RESPONSE", created_at: iso(at),
      tool_calls: [{ name: "run_command", args: { Cwd: cwd, CommandLine: command } }] });
    return readAntigravityActivity({ roots: new Map([...roots.keys()].map((id) => [id, cwd])), now, activeMs, agents, root: "fixture-home", io: {
      readdir: () => [{ name: "c", isDirectory: () => true }],
      stat: () => ({ mtimeMs: at, size: text.length }),
      readTail: () => ({ text, fromStart: true }),
    } });
  };
}

test("modelLane: deterministic slug id, clean name and fixed dispatch label; free text is refused", () => {
  assert.deepEqual(modelLane("gpt-6.2-astra"), { id: "model-gpt-6-2-astra", name: "Astra 6.2", short: "Astra", role: "Dynamic model", model: "gpt-6.2-astra", label: "Dispatch Astra 6.2" });
  assert.equal(modelLane("o5-mini").name, "Codex · o5-mini");
  assert.equal(modelLane("o5-mini").label, "Dispatch o5-mini");
  assert.equal(modelLane("a_").id, "model-a");
  for (const bad of [null, "", "x", "rm -rf /", "C:\\Users\\x", "gpt 6", "a".repeat(41), "<script>",
    "sk-secret1234", "PK_secret1234", "ghp_synthetic", "xoxb-synthetic", "akia-example", "a".repeat(32), "234-model", "aaaaaaa1-abcd-1234-abcd-100000000000"]) {
    assert.equal(modelLane(bad), null, String(bad));
  }
});

test("cleanModel rejects AWS key and identity shapes without separators", () => {
  for (const value of ["AKIAIOSFODNN7EXAMPLE", "asiAiosfodnn7example", "AIDAIOSFODNN7EXAMPLE", "AROAIOSFODNN7EXAMPLE"]) {
    assert.equal(cleanModel(value), null);
  }
});

test("a long model stays running from a Codex rollout through the snapshot and flow map", (t) => {
  const w = world(undefined, t);
  const model = "gpt-6.2-longreasoningmodel";
  const id = "model-gpt-6-2-longreasoningmodel";
  execRollout(w, EXEC).add(T + 1000, context(model), started("turn"));
  const now = T + 2000;
  const roots = new Map(watchKeys.map((key) => [key, key === "relay" ? ROOT : "fixture-" + key]));
  const raw = w.poll(now, { roots });
  const [extra] = raw.projects.relay.roles.extras;
  assert.equal(extra.model, model);
  assert.ok(extra.short.length <= 16);
  const snapshot = officeSnapshot(raw, now);
  assert.equal(snapshot.desks.relay.roles.extras.find((lane) => lane.id === id)?.active, true);
  const map = flowMapModel("connected", snapshot, now);
  assert.equal(map.agents.find((lane) => lane.id === id)?.tone, "running");
  assert.equal(map.links.find((link) => link.id === id + ":relay")?.state, "running");
  const [{ agent }] = analyzeCommand("codex exec -m " + model).dispatches;
  assert.equal(agent.short, extra.short, "Neon uses the same short name");
});

test("codex exec with gpt-6.2-astra: a dynamic lane runs with its model, a fixed activity and start; nothing else leaks", () => {
  const w = world();
  const exec = execRollout(w, EXEC);
  exec.add(T + 1000, context("gpt-6.2-astra"), started("turn-a"));
  exec.add(T + 2000, tool("shell_command"));
  const out = w.poll(T + 3000);
  const roles = out.projects.p0.roles;
  assert.deepEqual(roles.extras, [{ id: "model-gpt-6-2-astra", name: "Astra 6.2", short: "Astra", role: "Dynamic model", active: true, model: "gpt-6.2-astra",
    activity: "Running command", startedAt: iso(T + 1000), lastActivity: iso(T + 2000) }]);
  assert.equal(roles.codex.active, false, "a distinct model never lights the core Codex lane");
  assert.deepEqual(out.projects.p0.agents, [], "an exec rollout is never a subagent");
  assert.equal(out.projects.p0.lastPrompt, null, "and never a human prompt");
  assert.doesNotMatch(JSON.stringify(out), new RegExp(SECRET + "|shell_command|" + EXEC));
});

test("Codex uses the generic lane only when the model is unreported", () => {
  const w = world();
  const exec = execRollout(w, EXEC);
  exec.add(T + 1000, context("gpt-6.2-sol"), started("turn-s"), tool("apply_patch"));
  const { codex, extras } = w.poll(T + 2000).projects.p0.roles;
  assert.equal(codex.active, false);
  assert.deepEqual(extras.map(({ id, model, active }) => [id, model, active]), [["model-gpt-6-2-sol", "gpt-6.2-sol", true]]);
  const bare = world();
  execRollout(bare, EXEC2).add(T + 1000, started("turn-x"));
  const role = bare.poll(T + 2000).projects.p0.roles;
  assert.equal(role.codex.active, true);
  assert.equal("model" in role.codex, false, "no model claimed when none was observed");
  assert.equal("extras" in role, false);
});

test("concurrent unmodeled Codex rollouts reach the snapshot, Flow Map, Work Board and Project Detail", (t) => {
  const w = world(undefined, t);
  const model = null;
  const roots = new Map(watchKeys.map((key) => [key, key === "relay" ? ROOT : "fixture-" + key]));
  const first = execRollout(w, EXEC);
  first.add(T + 1000, context(model), started(EXEC), tool("apply_patch"));
  const before = w.poll(T + 2000, { roots }).projects.relay.roles;
  assert.equal(Object.hasOwn(before, "extras"), false);

  const second = execRollout(w, EXEC2, { createdAt: T + 4000 });
  second.add(T + 5000, context(model), started(EXEC2));
  second.add(T + 6000, tool("shell_command"));
  const now = T + 8000;
  const raw = w.poll(now, { roots });
  const { codex, extras } = raw.projects.relay.roles;
  const slot = { id: "codex-slot-2", name: "Codex · Run 2", short: "Run 2", role: "Parallel lane", active: true,
    activity: "Running command", startedAt: iso(T + 5000), lastActivity: iso(T + 6000) };
  assert.deepEqual(codex, before.codex, "the first rollout keeps the core card and its own timing");
  assert.deepEqual(extras, [slot]);
  assert.doesNotMatch(JSON.stringify(raw), new RegExp(`${SECRET}|shell_command|${EXEC}|${EXEC2}`));

  const snapshot = officeSnapshot(raw, now);
  const { startedAt, lastActivity, ...identity } = slot;
  assert.deepEqual(snapshot.desks.relay.roles.extras, [{ ...identity, startedAt: Date.parse(startedAt), lastActivityAt: Date.parse(lastActivity) }]);
  const map = flowMapModel("connected", snapshot, now);
  for (const [id, label, elapsedMs] of [["codex", "Editing code", 7000], [slot.id, slot.activity, 3000]]) {
    const card = map.agents.find((item) => item.id === id);
    assert.deepEqual([card?.tone, card?.focus, card?.elapsedMs], ["running", label, elapsedMs]);
    const link = map.links.find((item) => item.id === projectLinkId(id, "relay"));
    assert.deepEqual([link?.state, link?.label, link?.elapsedMs], ["running", label, elapsedMs]);
  }
  const room = rooms.find((item) => item.id === "relay");
  const board = boardView("connected", snapshot, now);
  assert.equal(board.active.find((item) => item.id === room.id)?.label, "Codex · Run 2 running");
  const detail = projectDetail(room, "connected", snapshot, now);
  assert.equal(Object.fromEntries(detail.rows)["Active agents"], "Codex (Editing code) · Run 2 (Running command)");

  second.add(T + 9000, complete(EXEC2));
  const afterSecond = w.poll(T + 10000, { roots }).projects.relay.roles;
  assert.equal(afterSecond.codex.active, true);
  assert.equal(afterSecond.codex.startedAt, iso(T + 1000));
  assert.equal(afterSecond.codex.activity, "Editing code");
  assert.equal(Object.hasOwn(afterSecond, "extras"), false);

  second.add(T + 11000, started("turn-2"), tool("shell_command"));
  assert.equal(w.poll(T + 12000, { roots }).projects.relay.roles.extras[0].startedAt, iso(T + 11000));
  first.add(T + 13000, complete(EXEC));
  const afterFirst = w.poll(T + 14000, { roots }).projects.relay.roles;
  assert.equal(afterFirst.codex.active, true);
  assert.equal(afterFirst.codex.startedAt, iso(T + 11000));
  assert.equal(afterFirst.codex.activity, "Running command");
  assert.equal(afterFirst.codex.model, undefined);
  assert.equal(Object.hasOwn(afterFirst, "extras"), false);
});

test("three concurrent core rollouts use the creation-time tie-break and omit unknown models", (t) => {
  const w = world(undefined, t);
  const first = execRollout(w, EXEC, { createdAt: T });
  first.add(T + 2000, started(EXEC), tool("apply_patch"));
  const second = execRollout(w, EXEC2, { createdAt: T + 1000 });
  second.add(T + 2000, started(EXEC2), tool("shell_command"));
  second.add(T + 4000, tool("shell_command"));
  execRollout(w, "0a1b2c3d-0000-4000-8000-0000000000e3").add(T + 3000, started("third"), tool("read_file"));
  const roles = w.poll(T + 5000).projects.p0.roles;
  assert.equal(roles.codex.activity, "Editing code");
  assert.deepEqual(roles.extras.map(({ id, activity, startedAt }) => [id, activity, startedAt]), [
    ["codex-slot-2", "Running command", iso(T + 2000)], ["codex-slot-3", "Reading code", iso(T + 3000)],
  ]);
  assert.ok(roles.extras.every((item) => !Object.hasOwn(item, "model")));
});

test("deep-reasoning liveness: an open turn stays running up to EXEC_LIVE_MS of silence, and stops at once on task_complete or turn_aborted", () => {
  assert.equal(EXEC_LIVE_MS, 600_000);
  const w = world();
  const exec = execRollout(w, EXEC);
  exec.add(T, context("gpt-6.2-astra"), started("turn-1"));
  const lane = (now) => w.poll(now).projects.p0.roles.extras?.[0];
  assert.equal(lane(T + 300_000).active, true, "5 silent minutes: still reasoning");
  assert.equal(lane(T + 600_000).active, true, "exactly the watchdog ceiling");
  const late = lane(T + 600_001);
  assert.equal(late.active, false, "past the ceiling: recent, not running");
  assert.equal("activity" in late || "startedAt" in late, false);
  exec.add(T + 700_000, started("turn-2"));
  assert.equal(lane(T + 700_500).active, true, "a new turn runs again");
  // Polls are 3 s apart in the page; the rollout scan itself is cached for 1.5 s.
  exec.add(T + 701_000, complete("turn-2"));
  assert.equal(lane(T + 703_500).active, false, "task_complete ends it on the next poll, not after the 10-minute ceiling");
  exec.add(T + 704_000, started("turn-3"));
  assert.equal(lane(T + 706_500).active, true);
  exec.add(T + 707_000, aborted("turn-3"));
  assert.equal(lane(T + 709_500).active, false, "turn_aborted ends it on the next poll");
  assert.equal(lane(T + 707_000 + 15 * 60_000 + 1), undefined, "idle past 15 minutes: the lane disappears");
});

test("a truncated tail without task_started keeps the safe mtime rule and claims no start", () => {
  const w = world(512);
  const exec = execRollout(w, EXEC);
  exec.add(T, started("turn-old"), context("gpt-6.2-astra"));
  exec.add(T + 1000, ...Array.from({ length: 20 }, () => ({ type: "event_msg", payload: { type: "agent_reasoning", text: SECRET.repeat(4) } })));
  exec.add(T + 2000, context("gpt-6.2-astra"));
  const now = T + 2000 + 60_000;
  const fresh = w.poll(now).projects.p0.roles.extras[0];
  assert.equal(fresh.active, true, "written within activeMs");
  assert.equal("startedAt" in fresh, false, "the start fell outside the read window");
  assert.equal(w.poll(T + 2000 + 120_001).projects.p0.roles.extras[0].active, false, "no open turn in view: plain recency only");
});

const processGroup = (overrides = {}) => ({ codex: [], claude: [], extras: [], ...overrides });
const processInfo = (target, mode, model = null) => ({ target, mode, model, pid: 42, startedAtMs: T });
const samples = () => {
  let state = {};
  return {
    read: ({ now }) => ({ available: true, stale: false, checkedAt: now, byProject: new Map(), seenExit: new Map(), ...state }),
    set: (next) => { state = next; },
  };
};
const forProject = (group) => new Map([["p0", processGroup(group)]]);

test("Hydrogen transcript activity must reach the launch and outlast its CLI exit to keep a dispatch live", (t) => {
  const w = world(undefined, t);
  const processSensor = samples();
  const model = "gemini-4-hydrogen-high";
  const target = `model-${model}`;
  const launchedAt = T + 3000;
  const exitedAt = T + 5000;
  const launch = neonLaunch(`agy -p --model=${model} go`, launchedAt);
  processSensor.set({ seenExit: forProject({ extras: [
    { ...processInfo(target, "headless", model), startedAtMs: launchedAt, exitedAtMs: exitedAt },
  ] }) });
  const dispatch = (last, processes = processSensor, now = T + 8000) => w.poll(now, {
    processSensor: processes,
    antigravity: (options) => ({ ...launch(options), models: { p0: [{ model, active: true, lastActivity: iso(last) }] } }),
  }).projects.p0.roles.neon.dispatch;

  assert.deepEqual(dispatch(T + 1000), { target, label: "Dispatch Hydrogen", live: false, launchedAt: iso(launchedAt) });
  assert.equal(dispatch(launchedAt).live, false, "the CLI exit is newer than the transcript");
  assert.equal(dispatch(exitedAt).live, true, "a matching timestamp is not a newer exit");
  assert.equal(dispatch(T + 6500).live, true, "activity after the exit is still live");
  assert.equal(dispatch(T + 1000, samples(), T + 60_000).live, false, "pre-launch activity cannot override confirmed absence");
  assert.equal(dispatch(launchedAt, samples(), T + 60_000).live, true, "activity at the launch can override process absence");
});

test("three projects project eight concurrent lanes through watcher, snapshot and Flow Map", (t) => {
  const w = world(undefined, t);
  const epsilon = "G:\\fixture\\Lane Epsilon", relay = "G:\\fixture\\Lane Relay", alpha = "G:\\fixture\\Lane Alpha";
  const roots = new Map([["relay", relay], ["alpha", alpha], ["epsilon", epsilon]]);
  const sessions = [
    ["relay", null, "apply_patch", "codex", "Editing code"],
    ["relay", null, "shell_command", "codex-slot-2", "Running command"],
    ["relay", "gpt-6.2-astra", "read_file", "model-gpt-6-2-astra", "Reading code"],
    ["alpha", "gpt-6-luna", "shell_command", "model-gpt-6-luna", "Running command"],
    ["epsilon", "gpt-6.1-terra", "apply_patch", "model-gpt-6-1-terra", "Editing code"],
  ];
  const live = new Map([...roots.keys()].map((key) => [key, processGroup()]));
  const privateIds = [];
  for (const [index, [project, model, name]] of sessions.entries()) {
    const id = `0a1b2c3d-0000-4000-8000-0000000001a${index}`;
    privateIds.push(id);
    const startedAtMs = T + (index + 1) * 1000;
    const cwd = roots.get(project);
    execRollout(w, id, { cwd, createdAt: startedAtMs }).add(startedAtMs, context(model, cwd), started(id), tool(name));
    live.get(project).codex.push({ ...processInfo("codex", "exec", model), pid: 100 + index, startedAtMs });
  }
  writeClaude({ ...w, root: alpha }, T + 2000, [{ type: "tool_use", id: "private-tool-id", name: "Read", input: { file_path: SECRET } }]);
  live.get("alpha").claude.push({ ...processInfo("claude", "cli", "sonnet"), pid: 200 });

  const root = mkdtempSync(join(tmpdir(), "izu-dyn-antigravity-"));
  t.after(() => rmSync(root, { recursive: true }));
  const transcript = (id, ms, model, name, args) => {
    const dir = join(root, "brain", id, ".system_generated", "logs");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "transcript.jsonl");
    writeFileSync(file, line({ type: "PLANNER_RESPONSE", created_at: iso(ms), model, content: SECRET, thinking: SECRET, tool_calls: [{ name, args }] }));
    utimesSync(file, new Date(ms), new Date(ms));
    return file;
  };
  const hydrogen = "model-gemini-4-hydrogen-high";
  const launchedAt = T + 1000;
  const helper = "G:\\fixture\\brain-fixture";
  transcript("neon", launchedAt, "gemini-4-neon-high", "run_command", {
    CommandLine: `agy -p --add-dir "${epsilon}" --add-dir "${helper}" --model=gemini-4-hydrogen-high "${SECRET}"`,
  });
  const hydrogenFile = transcript("hydrogen", T + 6500, "gemini-4-hydrogen-tiered-high", "replace_file_content", { Path: epsilon + "\\main.py" });
  const now = T + 8000;
  const processSensor = samples();
  processSensor.set({ byProject: live, seenExit: new Map([["epsilon", processGroup({ extras: [
    { ...processInfo(hydrogen, "headless", "gemini-4-hydrogen-high"), startedAtMs: launchedAt, exitedAtMs: T + 3000 },
  ] })]]) });
  const poll = () => w.poll(now, { roots, processSensor, antigravity: (options) => readAntigravityActivity({ ...options, root }) });
  const raw = poll();
  assert.deepEqual(raw.projects.epsilon.roles.neon.dispatch, { target: hydrogen, label: "Dispatch Hydrogen", live: true, launchedAt: iso(launchedAt) });

  const keys = [...roots.keys()];
  const snapshot = officeSnapshot(JSON.parse(JSON.stringify(raw)), now, keys);
  assert.ok(snapshot);
  const expected = [
    ...sessions.map(([project, , , id, label]) => [project, id, label]),
    ["epsilon", "neon", "Coordinating"], ["alpha", "claude", "Reading code"], ["epsilon", hydrogen, "Editing code"],
  ];
  assert.equal(snapshot.desks.epsilon.lanes.find(({ id }) => id === hydrogen).provider, "antigravity");
  assert.equal(snapshot.desks.epsilon.lanes.find(({ id }) => id === hydrogen).model, "gemini-4-hydrogen-high");
  const map = flowMapModel("connected", snapshot, now, {}, rooms.filter(({ id }) => roots.has(id)));
  const sort = (rows) => rows.sort((a, b) => a.join(":").localeCompare(b.join(":")));
  assert.deepEqual(sort(map.agents.map(({ id, tone, focus }) => [id, tone, focus])), sort(expected.map(([, id, label]) => [id, "running", label])));
  assert.equal(map.links.length, 31, "eight project links per desk and seven coordinator links");
  assert.equal(new Set(map.links.map(({ id }) => id)).size, 31);
  for (const key of keys) {
    const expectedHere = expected.filter(([project]) => project === key).map(([, id, label]) => [id, label]);
    for (const project of [raw.projects[key], snapshot.desks[key]]) {
      assert.deepEqual(sort(project.lanes.filter(({ active }) => active).map(({ id, activity }) => [id, activity])), sort(expectedHere));
      for (const { id, status } of project.lanes) assert.equal(status, expectedHere.some(([running]) => running === id) ? "running" : "quiet");
    }
    const mapProject = map.projects.find(({ id }) => id === key);
    assert.equal(mapProject.tone, "running");
    assert.deepEqual([...mapProject.activeAgents].sort(), expectedHere.map(([id]) => id).sort());
    for (const { id } of map.agents) {
      const label = expectedHere.find(([running]) => running === id)?.[1];
      const link = map.links.find((item) => item.id === projectLinkId(id, key));
      assert.deepEqual([link.from, link.to, link.state, link.label], [id, key, label ? "running" : "quiet", label]);
    }
  }
  const hubs = map.links.filter(({ from, to }) => from === "neon" && !roots.has(to));
  assert.deepEqual(hubs.map(({ to }) => to).sort(), map.agents.filter(({ id }) => id !== "neon").map(({ id }) => id).sort());
  for (const { to, state, label } of hubs) {
    assert.deepEqual([state, label], to === hydrogen ? ["running", "Dispatch Hydrogen"] : ["quiet", undefined]);
  }
  const serialized = JSON.stringify({ raw, snapshot, map });
  for (const secret of [SECRET, ...privateIds, "private-tool-id", "brain-fixture", "Lane Epsilon", "Lane Relay", "Lane Alpha", "agy -p", "replace_file_content", "thinking", "tiered"]) {
    assert.equal(serialized.includes(secret), false, secret);
  }
  rmSync(hydrogenFile);
  const after = poll().projects.epsilon.roles;
  assert.equal(after.neon.dispatch.live, false, "the process exit settles the dispatch once transcript evidence is gone");
  assert.equal(after.extras.find(({ id }) => id === hydrogen).active, false);
});

test("parallel Codex slots skip registry ids and stay within the extra lane cap", (t) => {
  const w = world(undefined, t);
  const processSensor = samples();
  const collision = "codex-slot-2";
  const registry = parseOfficeAgents(JSON.stringify({ agents: [{ id: collision, name: "External CLI", commandMatch: ["external-cli"] }] }));
  const external = processInfo(collision, "cli");
  const codex = Array.from({ length: 14 }, (_, i) => ({ ...processInfo("codex", "exec"), pid: 100 + i, startedAtMs: T + i }));
  const roles = () => w.poll(T + 1000, { processSensor, agents: () => registry }).projects.p0.roles;

  processSensor.set({ byProject: forProject({ codex: codex.slice(0, 2), extras: [external] }) });
  const mixed = roles().extras;
  assert.equal(mixed.find((item) => item.id === collision)?.name, "External CLI");
  assert.equal(mixed.find((item) => item.id === "codex-slot-3")?.startedAt, iso(T + 1));

  processSensor.set({ byProject: forProject({ codex: [...codex].reverse() }) });
  const capped = roles();
  assert.equal(capped.codex.startedAt, iso(T));
  assert.deepEqual(capped.extras.map(({ id, startedAt }) => [id, startedAt]),
    Array.from({ length: 12 }, (_, i) => [`codex-slot-${i + 3}`, iso(T + i + 1)]));
});

test("process-only Codex and registry agents start immediately, and keep their recent state after exit", (t) => {
  const w = world(undefined, t);
  const processSensor = samples();
  const codex = processInfo("codex", "exec", "gpt-6.2-astra");
  const fable = processInfo("fable", "cli");
  processSensor.set({ byProject: forProject({ codex: [codex], extras: [fable] }) });
  const roles = (now) => w.poll(now, { processSensor, agents: () => REGISTRY }).projects.p0.roles;
  const live = roles(T + 1000);
  assert.equal(live.codex.active, false);
  assert.deepEqual(live.extras.map((lane) => [lane.id, lane.active, lane.startedAt]), [["fable", true, iso(T)], [modelLane(codex.model).id, true, iso(T)]]);
  processSensor.set({ seenExit: forProject({ codex: [{ ...codex, exitedAtMs: T + 1500 }], extras: [{ ...fable, exitedAtMs: T + 1500 }] }) });
  assert.deepEqual(roles(T + 1500).extras.map((lane) => [lane.active, lane.lastActivity]), [[false, iso(T + 1500)], [false, iso(T + 1500)]]);
});

test("interactive Codex with a live process obeys idle and end-of-turn state; a killed exec settles without completion", (t) => {
  const w = world(undefined, t);
  const processSensor = samples();
  const cli = processInfo("codex", "cli");
  processSensor.set({ byProject: forProject({ codex: [cli] }) });
  const roles = (now) => w.poll(now, { processSensor }).projects.p0.roles;
  assert.equal(roles(T).codex.startedAt, iso(T), "process exists before its rollout");
  const r = execRollout(w, EXEC, { originator: "codex_cli_rs", source: "cli" });
  r.add(T + 1500);
  assert.equal(roles(T + 1500).codex.active, false, "prompt with no turn stays idle");
  r.add(T + 1510, started(EXEC));
  assert.equal(roles(T + 1510).codex.startedAt, iso(T + 1510));
  r.add(T + 1520, complete(EXEC));
  assert.equal(roles(T + 1520).codex.active, false, "the shell can stay open after its turn ended");
  assert.equal(roles(T + 16 * 60_000).codex.active, false, "the same idle shell stays quiet after the recent window");

  const exec = processInfo("codex", "exec");
  const daemon = execRollout(w, EXEC2);
  daemon.add(T + 1600, started(EXEC2));
  processSensor.set({ byProject: forProject({ codex: [exec] }) });
  assert.equal(roles(T + 3000).codex.active, true);
  processSensor.set({ seenExit: forProject({ codex: [{ ...exec, exitedAtMs: T + 3100 }] }) });
  assert.equal(roles(T + 3100).codex.active, false, "seen exit settles even inside the spawn grace");
  processSensor.set({ stale: true });
  assert.equal(roles(T + 3200).codex.active, true, "stale sample is never proof of absence");
  processSensor.set({});
  assert.equal(roles(T + 3600).codex.active, false, "missing process settles even without an observed exit");
});

test("a surviving Codex exec keeps only its own rollout running", (t) => {
  const w = world(undefined, t);
  const processSensor = samples();
  let canConfirm = true;
  processSensor.canConfirm = () => canConfirm;
  const model = null;
  const oldProc = processInfo("codex", "exec", model);
  const newProc = { ...oldProc, pid: 43, startedAtMs: T + 5000 };
  const oldTurn = T + 100;
  const newTurn = T + 5100;
  execRollout(w, EXEC).add(oldTurn, context(model), started(EXEC));
  execRollout(w, EXEC2, { createdAt: newProc.startedAtMs }).add(newTurn, context(model), started(EXEC2));
  const roles = (now) => w.poll(now, { processSensor }).projects.p0.roles;

  processSensor.set({ byProject: forProject({ codex: [oldProc, newProc] }) });
  const concurrent = roles(newTurn);
  assert.equal(concurrent.codex.startedAt, iso(oldTurn));
  assert.equal(concurrent.extras.find((lane) => lane.id === "codex-slot-2")?.startedAt, iso(newTurn));

  const byProject = forProject({ codex: [oldProc] });
  processSensor.set({ byProject });
  const one = roles(newTurn + 2000);
  assert.equal(one.codex.startedAt, iso(oldTurn), "the newer unclaimed rollout settles after spawn grace");
  assert.equal(Object.hasOwn(one, "extras"), false);

  canConfirm = false;
  processSensor.set({ byProject, seenExit: forProject({ codex: [{ ...newProc, exitedAtMs: newTurn + 100 }] }) });
  const exited = roles(newTurn + 100);
  assert.equal(exited.codex.startedAt, iso(oldTurn), "the matching exit settles before grace even with ambiguous absences");
  assert.equal(Object.hasOwn(exited, "extras"), false);
});

test("CLI absence leaves Desktop parents open and settles Neon dispatches only after grace or a matching exit", (t) => {
  const w = world(undefined, t);
  const processSensor = samples();
  const at = T + 10;
  const dispatch = (command, now) => w.poll(now, { processSensor, antigravity: neonLaunch(command, at), agents: () => REGISTRY }).projects.p0.roles;
  assert.equal(dispatch("codex exec go", at + 2999).neon.dispatch.live, true);
  assert.equal(dispatch("codex exec go", at + 3000).neon.dispatch.live, false);
  processSensor.set({ seenExit: forProject({ codex: [{ ...processInfo("codex", "exec", "gpt-6.2-astra"), exitedAtMs: at + 500 }] }) });
  assert.equal(dispatch("codex exec -m gpt-6.2-astra go", at + 500).neon.dispatch.live, false);
  assert.equal(dispatch("codex exec go", at + 500).neon.dispatch.live, true, "another model's exit does not settle Sol");
  assert.equal(dispatch("fable go", at + 3000).extras.find((lane) => lane.id === "fable").active, false);
  assert.equal(dispatch("claude -p go", at + 3000).neon.dispatch.live, false);
  const parent = parentRollout(w, EXEC);
  parent.add(at + 4000, started(EXEC));
  const desktop = dispatch("codex exec go", at + 5000);
  assert.equal(desktop.codex.active, true);
  assert.equal(desktop.neon.dispatch.live, true);
});

test("Codex Desktop parent turns count as sessions; a turn that spawned subagents is left to those children", () => {
  const w = world();
  const parent = execRollout(w, EXEC, { originator: "Codex Desktop", source: "vscode" });
  // Rewrite the meta line as a Desktop parent (thread_source user).
  writeFileSync(parent.file, line({ timestamp: iso(T), type: "session_meta", payload: { id: EXEC, cwd: ROOT, originator: "Codex Desktop", source: "vscode", thread_source: "user" } }));
  parent.add(T + 1000, context("gpt-6.2-sol"), started("parent-turn"));
  const [codex] = w.poll(T + 200_000).projects.p0.roles.extras;
  assert.equal(codex.active, true, "a long Desktop turn without children stays live");
  assert.equal(codex.model, "gpt-6.2-sol");
});

test("model names are allowlisted: free-text or oversized models are dropped, the session still counts", () => {
  const w = world();
  execRollout(w, EXEC).add(T + 1000, context("gpt 6 " + SECRET), started("turn"));
  const out = w.poll(T + 2000);
  assert.equal(out.projects.p0.roles.codex.active, true);
  assert.equal("model" in out.projects.p0.roles.codex, false);
  assert.doesNotMatch(JSON.stringify(out), new RegExp(SECRET));
});

test("Claude transcript: the newest allowlisted model becomes roles.claude.model; registry CLIs become dynamic lanes", () => {
  const w = world();
  const dir = join(w.claudeHome, "projects", ROOT.replace(/[^a-z0-9_-]/gi, "-"));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "10000000-0000-4000-8000-0000000000c1.jsonl");
  const assistant = (at, model, parts) => ({ type: "assistant", timestamp: iso(at), message: { model, content: parts } });
  writeFileSync(file, [
    assistant(T, "claude-sonnet-5-5", []),
    assistant(T + 1000, "claude-opus-5-5", [{ type: "tool_use", id: "tu-f", name: "Bash", input: { command: `cd G:/x && fable run "${SECRET}"` } }]),
    assistant(T + 1500, "<synthetic>", []),
  ].map(line).join(""));
  utimesSync(file, new Date(T + 1500), new Date(T + 1500));
  const agents = () => REGISTRY;
  let roles = w.poll(T + 2000, { agents }).projects.p0.roles;
  assert.equal(roles.claude.model, "claude-opus-5-5", "the synthetic marker is not a model");
  assert.deepEqual(roles.extras, [{ id: "fable", name: "Fable", short: "Fable", role: "External agent", active: true, activity: "Running command", startedAt: iso(T + 1000), lastActivity: iso(T + 1500) }]);
  appendFileSync(file, line({ type: "user", timestamp: iso(T + 3000), message: { content: [{ type: "tool_result", tool_use_id: "tu-f", content: SECRET }] } }));
  utimesSync(file, new Date(T + 3000), new Date(T + 3000));
  roles = w.poll(T + 4000, { agents }).projects.p0.roles;
  assert.equal(roles.extras[0].active, false, "its tool call returned: recent");
  assert.equal(w.poll(T + 3000 + 16 * 60_000, { agents }).projects.p0.roles.extras, undefined, "zero idle clutter");
  assert.equal(w.poll(T + 4000).projects.p0.roles.extras, undefined, "without a registry nothing is matched");
  assert.doesNotMatch(JSON.stringify(roles), new RegExp(SECRET + "|fable run"));
  // The pure parser: echo or a mention is not a launch.
  const parsed = parseTranscriptTail([assistant(T, "m1", [{ type: "tool_use", id: "e", name: "Bash", input: { command: "echo fable kryptonite" } }])].map(line).join(""), { fromStart: true, agents: REGISTRY });
  assert.deepEqual(parsed.externals, []);
});

test("office-agents.json: strict validation, a malformed or oversized file is [] and never throws", () => {
  const registry = new URL("../office-agents.json", import.meta.url);
  if (existsSync(registry)) {
    const shipped = parseOfficeAgents(readFileSync(registry, "utf8"));
    assert.deepEqual(shipped.map((agent) => agent.id), ["fable", "deepseek", "kryptonite"]);
    assert.deepEqual(shipped[1].commandMatch, ["deepseek", "opencode", "opencode-cli"]);
  }
  for (const bad of ["", "{", "null", "[]", '{"agents":{}}', '{"agents":"x"}']) assert.deepEqual(parseOfficeAgents(bad), [], bad);
  const parsed = parseOfficeAgents(JSON.stringify({ agents: [
    { id: "claude", name: "X", commandMatch: ["x1"] },
    { id: "model-x", name: "X", commandMatch: ["x2"] },
    { id: "Bad_Id", name: "X", commandMatch: ["x3"] },
    { id: "nocmd", name: "No command" },
    { id: "shell", name: "Shell", commandMatch: ["bash", "codex", "claude", "git"] },
    { id: "markup", name: "<img src=x>", commandMatch: ["x4"] },
    { id: "path", name: "C:\\Users\\bob", commandMatch: ["x5"] },
    { id: "ok", name: "Ok Agent", commandMatch: ["OkCli", "ok cli", "../x"], logDir: "..\\up" },
    { id: "ok", name: "Duplicate", commandMatch: ["dup"] },
    { id: "logs", name: "Logs", commandMatch: ["logs"], logDir: "D:\\agent\\logs" },
  ] }));
  assert.deepEqual(parsed, [
    { id: "ok", name: "Ok Agent", short: "Ok Agent", role: "External agent", commandMatch: ["okcli"], logDir: "" },
    { id: "logs", name: "Logs", short: "Logs", role: "External agent", commandMatch: ["logs"], logDir: "D:\\agent\\logs" },
  ]);
  const dir = mkdtempSync(join(tmpdir(), "izu-dyn-agents-"));
  const big = join(dir, "big.json");
  writeFileSync(big, JSON.stringify({ agents: [{ id: "big", name: "Big", commandMatch: ["big"] }], pad: "x".repeat(17 * 1024) }));
  assert.deepEqual(createOfficeAgents({ file: big })(T), [], "over 16 KiB");
  assert.deepEqual(createOfficeAgents({ file: join(dir, "missing.json") })(T), []);
  const small = join(dir, "small.json");
  const body = JSON.stringify({ agents: [{ id: "small", name: "Small", commandMatch: ["small"] }] });
  writeFileSync(small, body.padEnd(16 * 1024), "utf8");
  const load = createOfficeAgents({ file: small, ttlMs: 1000 });
  assert.equal(load(T)[0].id, "small");
  writeFileSync(small, "{broken");
  assert.equal(load(T + 500)[0].id, "small", "cached within the TTL");
  utimesSync(small, new Date(T + 5000), new Date(T + 5000));
  assert.deepEqual(load(T + 2000), [], "re-read on change; malformed is []");
});

test("Neon dispatch: Codex targets explicit model lanes and a registry CLI targets its own id", () => {
  const cwd = "G:\\fixture\\proj";
  const target = (command) => analyzeCommand(command, cwd, REGISTRY).dispatches.map(({ target, label }) => [target, label ?? null]);
  assert.deepEqual(target(`codex exec -m gpt-6.2-astra "TASK: ${SECRET}"`), [["model-gpt-6-2-astra", "Dispatch Astra 6.2"]]);
  assert.deepEqual(target(`codex exec --model=gpt-6.2-astra -s read-only "${SECRET}"`), [["model-gpt-6-2-astra", "Dispatch Astra 6.2"]]);
  assert.deepEqual(target(`codex exec -m gpt-6.2-sol "${SECRET}"`), [["model-gpt-6-2-sol", "Dispatch Sol 6.2"]]);
  assert.deepEqual(target(`codex exec -m "bad model ${SECRET}" "x"`), [["codex", null]], "an invalid model never becomes a lane");
  assert.deepEqual(target(`& "C:\\tools\\kryptonite.exe" run "${SECRET}"`), [["kryptonite", "Dispatch Kryptonite"]]);
  assert.deepEqual(target("kryptonite --help"), []);
  assert.deepEqual(analyzeCommand("kryptonite run", cwd).dispatches, [], "without the registry nothing matches");
});

test("escaped double quotes keep model options inside the prompt", () => {
  for (const escape of ["\\", "\x60"]) {
    const prompt = '"TASK: ' + escape + '"text -m gpt-6.2-astra text' + escape + '""';
    assert.equal(analyzeCommand("codex exec " + prompt).dispatches[0]?.target, "codex");
    assert.equal(analyzeCommand("codex exec -m gpt-6.2-orion " + prompt).dispatches[0]?.target, "model-gpt-6-2-orion");
  }
});

test("quoted heredoc markers preserve the following command, while real heredoc bodies stay hidden", () => {
  for (const [command, expected] of [
    ['echo "<<EOF"; fable run', ["fable"]],
    ["echo '<<EOF'; fable run", ["fable"]],
    ["cat <<'EOF'\nfable run\nEOF", []],
  ]) {
    const transcript = line({ type: "assistant", timestamp: iso(T), message: { content: [toolUse(command)] } });
    const parsed = parseTranscriptTail(transcript, { fromStart: true, agents: REGISTRY });
    assert.deepEqual(parsed.externals.map(({ agent }) => agent), expected);
    assert.deepEqual(analyzeCommand(command, null, REGISTRY).dispatches.map(({ target }) => target), expected);
  }
});

test("watcher: a Neon dispatch to a dynamic lane becomes roles.extras; the payload keeps only the fixed target and label", () => {
  const root = "C:\\fixture\\proj-neon";
  const text = line({ type: "PLANNER_RESPONSE", created_at: iso(T - 5000), content: SECRET,
    tool_calls: [{ name: "run_command", args: { Cwd: root, CommandLine: `codex exec -m gpt-6.2-astra "TASK: ${SECRET}"` } }] });
  const antigravity = ({ roots, now, activeMs, agents }) => readAntigravityActivity({ roots, now, activeMs, agents, root: "fixture-home", io: {
    readdir: () => [{ name: "c", isDirectory: () => true }], stat: () => ({ mtimeMs: T - 5000, size: text.length }), readTail: () => ({ text, fromStart: true }),
  } });
  const out = watchProjects({ roots: new Map([["p0", root]]), claudeHome: mkdtempSync(join(tmpdir(), "izu-dyn-neon-")), now: T, activity: new AgentActivity(),
    listWorktrees: () => [], antigravity, agents: () => REGISTRY });
  const roles = out.projects.p0.roles;
  assert.deepEqual(roles.neon.dispatch, { target: "model-gpt-6-2-astra", label: "Dispatch Astra 6.2", live: true, launchedAt: iso(T - 5000) });
  assert.deepEqual(roles.extras, [{ id: "model-gpt-6-2-astra", name: "Astra 6.2", short: "Astra", role: "Dynamic model", active: true, model: "gpt-6.2-astra",
    activity: "Working", startedAt: iso(T - 5000), lastActivity: iso(T - 5000) }]);
  assert.doesNotMatch(JSON.stringify(out), new RegExp(SECRET + "|codex exec|proj-neon"));
});

test("Codex option parsing stops at -- and secret-shaped values are absent across watcher roles", (t) => {
  const uuid = "aaaaaaa1-abcd-1234-abcd-100000000000";
  const secret = "sk-secret1234";
  const cwd = "C:\\fixture\\project";
  assert.deepEqual(analyzeCommand(`codex exec -- -m ${uuid} -C D:/elsewhere --help`, cwd).dispatches, [{ target: "codex", dir: cwd }]);
  for (const [command, forbidden] of [[`codex exec -- -m ${uuid}`, uuid], [`codex exec -m ${secret}`, secret]]) {
    const w = world(undefined, t);
    execRollout(w, EXEC).add(T + 1000, context(forbidden), started("turn"));
    writeClaude(w, T + 1000, [toolUse(command)], { type: "assistant", timestamp: iso(T + 1500), message: { model: forbidden, content: [] } });
    const roles = w.poll(T + 2000, { antigravity: neonLaunch(command, T) }).projects.p0.roles;
    assert.equal(roles.neon.dispatch.target, "codex");
    assert.equal(roles.extras, undefined);
    assert.equal("model" in roles.codex || "model" in roles.claude, false);
    assert.ok(!JSON.stringify(roles).includes(forbidden));
  }
});

test("a verified exec or Desktop completion settles the matching Neon dispatch, even at the launch timestamp", (t) => {
  for (const rollout of [execRollout, parentRollout]) {
    const w = world(undefined, t);
    const session = rollout(w, EXEC);
    const antigravity = neonLaunch("codex exec -m gpt-6.2-astra", T + 3000);
    session.add(T + 1000, context("gpt-6.2-astra"), started("before"), complete("before"));
    const poll = (now) => w.poll(now, { antigravity }).projects.p0.roles;
    assert.equal(poll(T + 3000).extras[0].active, true, "an earlier completion does not settle the new launch");
    session.add(T + 3000, started("current"), complete("current"));
    const finished = poll(T + 6000);
    assert.equal(finished.extras[0].active, false);
    assert.equal(finished.neon.dispatch.live, false);
    assert.equal(finished.codex.active, false);
  }
});

test("default and explicit model completions settle Neon at launch unless a newer matching rollout is still running", (t) => {
  for (const [command, model] of [["codex exec", null], ["codex exec -m gpt-6.2-sol", "gpt-6.2-sol"]]) {
    const w = world(undefined, t);
    const session = execRollout(w, EXEC);
    const newer = execRollout(w, EXEC2);
    const antigravity = neonLaunch(command, T + 3000);
    const live = (now) => w.poll(now, { antigravity }).projects.p0.roles.neon.dispatch.live;
    session.add(T + 2000, ...(model ? [context(model, ROOT, "high")] : []), started("before"), complete("before"));
    execRollout(w, "0a1b2c3d-0000-4000-8000-0000000000e3").add(T + 3500, context("gpt-6.2-astra"), started("other"), complete("other"));
    assert.equal(live(T + 3600), true, "older and nonmatching completions leave the dispatch live");
    newer.add(T + 4000, context(model, ROOT, model ? "high" : undefined), started("newer"));
    session.add(T + 3000, started("current"), complete("current"));
    assert.equal(live(T + 5500), true, "a newer matching rollout is still open");
    newer.add(T + 5000, complete("newer"));
    assert.equal(live(T + 7500), false);
    assert.equal(w.poll(T + 7500, { antigravity: neonLaunch(command, T + 5000) }).projects.p0.roles.neon.dispatch.live, false,
      "a completion exactly at launch settles the dispatch");
  }
});

test("Claude routes explicit Codex models to dynamic lanes and ignores options after --", (t) => {
  const w = world(undefined, t);
  writeClaude(w, T + 1000, [
    toolUse('codex exec --model=gpt-6.2-astra "fixture"', "astra"),
    toolUse("codex exec -m gpt-6.1-sol fixture", "other"),
    toolUse("echo 'a; fable --quiet' && echo \"b | codex exec -m sample-model\"", "echo"),
  ]);
  const agents = () => REGISTRY;
  const launched = w.poll(T + 2000, { agents }).projects.p0;
  assert.deepEqual(launched.delegations, []);
  assert.equal(launched.roles.codex.active, false);
  assert.deepEqual(launched.roles.extras.map(({ model, active }) => [model, active]), [["gpt-6.1-sol", true], ["gpt-6.2-astra", true]]);
  writeClaude(w, T + 3000, [
    toolUse("codex exec -- -m gpt-6.2-astra", "positional"),
    toolUse("codex exec -m gpt-6.2-sol fixture", "sol"),
    toolUse("codex exec -m sk-secret1234 fixture", "unidentified"),
  ]);
  const core = w.poll(T + 4000, { agents }).projects.p0;
  assert.deepEqual(core.delegations.map(({ target }) => target), ["sol"]);
  assert.equal(core.roles.extras[0].model, "gpt-6.2-sol");
});

test("logDir liveness requires a project launch without a newer completion", (t) => {
  const w = world(undefined, t);
  const log = join(w.claudeHome, "fable.log");
  writeFileSync(log, SECRET);
  utimesSync(log, new Date(T + 180_000), new Date(T + 180_000));
  const agents = () => [{ ...REGISTRY[0], logDir: w.claudeHome }];
  writeClaude(w, T, [toolUse("echo 'a; fable'")]);
  assert.equal(w.poll(T + 180_000, { agents }).projects.p0.roles.extras, undefined);
  writeClaude(w, T, [toolUse("fable run fixture")]);
  assert.equal(w.poll(T + 180_000, { agents }).projects.p0.roles.extras[0].active, true);
  writeClaude(w, T + 1000, [toolUse("fable run fixture")], { type: "user", timestamp: iso(T + 2000),
    message: { content: [{ type: "tool_result", tool_use_id: "tool-fixture", content: SECRET }] } });
  assert.equal(w.poll(T + 184_000, { agents }).projects.p0.roles.extras[0].active, false, "even a recent write cannot revive a completed project launch");
});

test("Codex rebase keeps a verified completion until another start, and shrinking clears a cached model", (t) => {
  const w = world(undefined, t);
  const session = execRollout(w, EXEC);
  const meta = readFileSync(session.file);
  session.add(T + 1000, context("gpt-6.2-astra"), started("turn"));
  session.add(T + 2000, complete("turn"));
  const roles = (now) => w.poll(now).projects.p0.roles;
  assert.equal(roles(T + 3000).extras[0].active, false);
  session.add(T + 5000, { type: "event_msg", payload: { type: "agent_reasoning", text: "x".repeat(1024 * 1024) } }, tool("shell_command"));
  assert.equal(roles(T + 7000).extras[0].active, false);
  session.add(T + 9000, started("again"));
  assert.equal(roles(T + 11000).extras[0].active, true);
  writeFileSync(session.file, meta);
  session.add(T + 13000, started("after-shrink"), context("sk-secret1234"));
  const reset = roles(T + 15000);
  assert.equal(reset.codex.active, true);
  assert.equal(reset.codex.model, undefined);
  assert.equal(reset.extras, undefined);
});

test("a Desktop parent is covered by a running child only and survives the newest-parent window while open", (t) => {
  const w = world(undefined, t);
  const parent = parentRollout(w, EXEC);
  parent.add(T, context("gpt-6.2-astra"), started("parent"));
  const child = execRollout(w, EXEC2, { originator: "Codex Desktop" });
  writeFileSync(child.file, line({ timestamp: iso(T + 1000), type: "session_meta", payload: { id: EXEC2, cwd: ROOT,
    originator: "Codex Desktop", thread_source: "subagent", source: { subagent: { thread_spawn: { parent_thread_id: EXEC, agent_path: "/root/fixture" } } } } }));
  child.add(T + 1000, started("child"));
  assert.equal(w.poll(T + 2000).projects.p0.roles.extras[0].active, false);
  child.add(T + 4000, complete("child"));
  assert.equal(w.poll(T + 6000).projects.p0.roles.extras[0].active, true, "the parent is still on its open turn");

  const old = world(undefined, t);
  parentRollout(old, EXEC).add(T, context("gpt-6.2-astra"), { type: "event_msg", payload: {
    type: "task_started", turn_id: EXEC, turn_attribution: { turn_trigger: "composer" },
  } });
  assert.equal(old.poll(T + 2000).projects.p0.roles.extras[0].active, true);
  for (let i = 1; i <= 7; i++) parentRollout(old, `0a1b2c3d-0000-4000-8000-00000000000${i}`).add(T + 4000 + i, complete("newer"));
  const retained = old.poll(T + 6000).projects.p0;
  assert.equal(retained.roles.extras[0].active, true);
  assert.equal(retained.lastPrompt.promptId, "codex-" + EXEC);
});

const INDEX = `# Shared Brain

| Workspace dưới \`G:\\Workspaces\\Projects\\\` | Snapshot | Thẻ dự án |
| --- | --- | --- |
| \`Beta\` | [Beta](handoffs/Beta.md) | [Beta](projects/Beta.md) |
| \`Alpha-worktrees\\feature-layout\` hoặc \`Alpha\` (gốc chỉ đọc) | [Alpha](handoffs/Alpha.md) | [Alpha](projects/Alpha.md) |
| \`Archive-Lab\` | [Archive-Lab](handoffs/Archive-Lab.md) | [Archive-Lab](projects/Archive-Lab.md) |
| \`Sample Workspace\` | [Sample-Workspace](handoffs/Sample-Workspace.md) | [Sample-Workspace](projects/Sample-Workspace.md) |
| \`..\` | [Escape](handoffs/Escape.md) | x |
| \`Evil<script>\` | [Evil](handoffs/Evil.md) | x |
| \`G:\\Workspaces\\LocalAI\\Gamma\` (ngoài \`Projects\\\`) | [Gamma](handoffs/Gamma.md) | x |
| \`G:\\Workspaces\\RelayDock\` (ngoài \`Projects\\\`) | [RelayDock](handoffs/RelayDock.md) | x |
`;

test("BRAIN_INDEX.md resolves relative and absolute workspace rows and skips missing projects", (t) => {
  const parsed = parseBrainIndex(INDEX);
  assert.deepEqual(parsed.map(({ id }) => id), ["beta", "alpha", "archive-lab", "sample-workspace", "gamma", "relaydock"]);
  assert.ok(parsed.find(({ id }) => id === "alpha").root.endsWith("Alpha-worktrees\\feature-layout"));
  const sample = parsed.find(({ id }) => id === "sample-workspace");
  const brain = mkdtempSync(join(tmpdir(), "izu-dyn-brain-"));
  t.after(() => rmSync(brain, { recursive: true, force: true }));
  writeFileSync(join(brain, "BRAIN_INDEX.md"), INDEX);
  assert.deepEqual(discoverBrainProjects({ root: brain, exists: (path) => path === sample.root }), [sample]);
  assert.deepEqual(discoverBrainProjects({ root: join(brain, "missing") }), []);
  const many = Array.from({ length: 20 }, (_, i) => "| \`Project" + i + "\` | [P](handoffs/Project" + i + ".md) |").join("\n");
  writeFileSync(join(brain, "BRAIN_INDEX.md"), many);
  assert.equal(discoverBrainProjects({ root: brain, projectsRoot: brain, exists: () => true }).length, 12);
});

test("Shared Brain discovery supplies the live catalog and keeps user profile paths off the wire", (t) => {
  const workspace = { id: "sample-workspace", name: "Sample Workspace", root: "G:\\Workspaces\\Sample Workspace", brain: "Sample-Workspace" };
  const profile = { id: "private", name: "Private", root: "C:\\Users\\fixture\\Private", brain: "Private" };
  const discover = () => [workspace, profile, { ...workspace, id: "dupe" }, { ...workspace, id: "escape", root: "G:\\root\\..\\escape" }];
  const base = { now: T, activity: new AgentActivity(), listWorktrees: () => [], discover, autoDiscover: () => assert.fail("index takes priority"),
    sharedBrain: (_, names) => {
      assert.deepEqual([...names], [["sample-workspace", "Sample-Workspace"], ["private", "Private"]]);
      return { available: true, projects: { "sample-workspace": { status: "In progress" } } };
    } };
  const live = watchProjects(base);
  assert.deepEqual(Object.keys(live.projects), ["sample-workspace", "private"]);
  assert.deepEqual(live.catalog, [workspace, { id: "private", name: "Private", brain: "Private" }]);
  assert.equal(live.replaceCatalog, true);
  assert.equal(live.projects["sample-workspace"].sharedBrain.status, "In progress");

  const injected = watchProjects({ ...base, sharedBrain: null, roots: new Map([["p0", "fixture"]]) });
  assert.deepEqual(Object.keys(injected.projects), ["p0"]);
  assert.equal("catalog" in injected, false);
  assert.equal(projectRoots.size, 0);
});

test("Shared Brain discovery skips retired rows and unsafe paths before checking existence", (t) => {
  const root = mkdtempSync(join(tmpdir(), "izu-dyn-discovery-"));
  t.after(() => rmSync(root, { recursive: true }));
  const roots = ["/var/log/fixture", "C:/Users./fixture/Private", "~/Private", "/home/fixture/.ssh", "/proc/session", "G:/fixture/../Escape"];
  const extra = roots.map((path, i) => "| \`" + path + "\` | [P](handoffs/Unsafe" + i + ".md) | x |").join("\n");
  writeFileSync(join(root, "BRAIN_INDEX.md"), INDEX + extra);
  writeFileSync(join(root, "ACTIVE_HANDOFF.md"), "| Archive-Lab | [Archive-Lab](handoffs/Archive-Lab.md) | **ĐÃ HỦY** |\n| Sample Workspace | [Sample](handoffs/Sample-Workspace.md) | Retired |");
  const checked = [];
  const found = discoverBrainProjects({ root, exists: (path) => { checked.push(path); return true; } });
  assert.equal(checked.length, 4);
  assert.deepEqual(found.map(({ id }) => id), ["beta", "alpha", "gamma", "relaydock"]);
  assert.equal(safeWorkspace("C:\\Users\\fixture\\Private"), false);
});

test("office-projects.json validates entries, normalizes names and deduplicates Windows roots", () => {
  const entry = { id: "my-app", name: "Synthèse (API)".normalize("NFD"), root: "C:\\Projects\\my-app", brain: "My-App.v2" };
  const valid = { ...entry, name: entry.name.normalize("NFC") };
  const invalid = [
    { id: "a" }, { id: "UPPER" }, { id: "bad_id" }, { id: "unassigned" }, { id: "constructor" },
    { id: "prototype" }, { id: "__proto__" }, { id: "ghp-synthetic" },
    { root: "C:\\Projects\\..\\Escape" }, { root: "\\\\server\\share" },
    { root: "C:\\Documents and Settings\\fixture\\Private" },
    { root: "C:\\" }, { root: "relative" }, { root: "C:\\Project::$DATA" },
    { name: "" }, { name: "x".repeat(33) }, { name: "Demo (ghp_synthetic)" }, { name: "C:\\Private" },
    { brain: "../Secret" }, { brain: "sk_synthetic" }, { brain: null },
  ];
  for (const override of invalid) {
    assert.deepEqual(parseOfficeProjects(JSON.stringify({ projects: [{ ...entry, ...override }] })).projects, [], JSON.stringify(override));
  }
  assert.deepEqual(parseOfficeProjects(JSON.stringify({ replaceDefaults: true, projects: [entry,
    { ...entry, root: "C:\\Projects\\duplicate-id" }, { ...entry, id: "dupe-root", root: "c:\\projects\\MY-APP\\" },
    { id: "my-api", name: "My API", root: "C:\\Projects\\my-api" },
  ] })), { replaceDefaults: true, projects: [valid, { id: "my-api", name: "My API", root: "C:\\Projects\\my-api" }] });
  for (const invalid of ["{", "null", '{"projects":{}}', '{"replaceDefaults":"false","projects":[]}',
    JSON.stringify({ projects: Array(13).fill(entry) }), JSON.stringify({ projects: [entry], $comment: "é".repeat(16384) })]) {
    assert.deepEqual(parseOfficeProjects(invalid), { projects: [], replaceDefaults: false });
  }
});

test("parseOfficeProjects rejects credential-shaped labels and IDs", () => {
  const entry = { id: "my-app", name: "My App", root: "C:\\Projects\\my-app" };
  for (const override of [
    { name: "My App (github_pat_synthetic)" }, { brain: "github_pat_synthetic" }, { id: "github_pat_synthetic" },
    { name: "npm_synthetic" }, { brain: "npm_synthetic" }, { id: "glpat-synthetic" },
  ]) {
    const projects = parseOfficeProjects(JSON.stringify({ projects: [{ ...entry, ...override }] })).projects;
    assert.deepEqual(projects, [], JSON.stringify(override));
  }
});

test("parseOfficeProjects enforces the configured catalog name pattern", () => {
  const entry = { id: "my-app", root: "C:\\Projects\\my-app" };
  for (const name of ["App + API", "App · API"]) {
    assert.deepEqual(parseOfficeProjects(JSON.stringify({ projects: [{ ...entry, name }] })).projects, [], name);
  }
});

test("office-projects.json reader honors TTL and invalidation and drops previously valid data on failure", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "relaydock-projects-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "office-projects.json");
  const read = createOfficeProjects({ file, ttlMs: 100 });
  const empty = { projects: [], replaceDefaults: false };
  const config = { replaceDefaults: true, projects: [{ id: "my-app", name: "My App", root: "C:\\Projects\\my-app" }] };
  assert.deepEqual(read(T), empty);
  assert.equal(read.partial, false);
  writeFileSync(file, "\uFEFF" + JSON.stringify(config));
  assert.deepEqual(read(T + 1), empty, "missing results are cached briefly");
  read.invalidate();
  assert.deepEqual(read(T + 1), config);
  assert.equal(read.partial, false);
  for (const [index, contents] of ["{", " ".repeat(32769), Buffer.from([0xff])].entries()) {
    writeFileSync(file, contents);
    assert.deepEqual(read(T + 101 + index * 100), empty);
    assert.equal(read.partial, true);
  }
  rmSync(file);
  read.invalidate();
  assert.deepEqual(read(T + 302), empty);
  assert.equal(read.partial, false);
});

test("configured projects replace the live catalog or merge with the Shared Brain index", () => {
  const entries = [
    { id: "my-app", name: "My App", root: "C:\\Projects\\MyApp", brain: "My-App" },
    { id: "alpha", name: "Alpha", root: "C:\\Users\\fixture\\Alpha" },
  ];
  const discovered = { id: "discovered", name: "Discovered", root: "C:\\Projects\\Discovered", brain: "Discovered" };
  const activity = new AgentActivity();
  activity.push("run_completed", "epsilon", {});
  activity.push("run_completed", "my-app", {});
  let discoveries = 0;
  const base = { now: T, activity, listWorktrees: () => [], since: 0, epoch: activity.epoch,
    discover: () => { discoveries++; return [{ ...discovered, id: "my-app" }, { ...discovered, id: "alias", root: entries[0].root.toUpperCase() }, discovered]; },
    autoDiscover: () => assert.fail("session discovery must not replace an existing catalog"),
  };
  const read = (replaceDefaults, projects = entries) => watchProjects({ ...base,
    officeProjects: () => parseOfficeProjects(JSON.stringify({ replaceDefaults, projects })) });
  const replaced = read(true);
  assert.equal(replaced.replaceCatalog, true);
  assert.deepEqual(Object.keys(replaced.projects), ["my-app", "alpha"]);
  assert.deepEqual(replaced.catalog, [entries[0], { id: "alpha", name: "Alpha" }]);
  assert.equal(discoveries, 0);
  assert.doesNotMatch(JSON.stringify(replaced), /Users|fixture/);
  assert.deepEqual(replaced.activity.events.map(({ project }) => project), ["my-app"]);

  const merged = read(false);
  assert.equal(merged.replaceCatalog, true);
  assert.deepEqual(Object.keys(merged.projects), ["my-app", "alpha", "discovered"]);
  assert.deepEqual(merged.catalog, [...replaced.catalog, discovered]);
  assert.equal(discoveries, 1);
  assert.equal(projectRoots.size, 0);

  const fallback = read(true, []);
  assert.deepEqual(Object.keys(fallback.projects), ["my-app", "alias"]);
  assert.equal(discoveries, 2);
});

test("HTTP rejects private registries and their Windows path aliases", async (t) => {
  const { default: config } = await import("../vite.config.mjs");
  let guard;
  config.plugins.find(({ name }) => name === "protect-office-agents").configureServer({
    config: { root: fileURLToPath(new URL("..", import.meta.url)) },
    middlewares: { use: (handler) => { guard = handler; } },
  });
  const server = createServer((req, res) => guard(req, res, () => { res.statusCode = 204; res.end(); }));
  await new Promise((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const call = (method, path) => new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port: server.address().port, method, path }, (res) => {
      res.resume();
      res.on("end", () => resolve(res.statusCode));
    }).on("error", reject).end();
  });
  for (const file of ["office-projects.json", "office-agents.json", "office-apps.json"]) {
    for (const path of ["/" + file, "/" + file + "::$DATA", "/" + file.toUpperCase() + "%3A%3A%24DATA?raw",
      "/nested/%2e%2e/%6f" + file.slice(1), "/@fs/C:/sample/" + file + ".%20/", "/" + file.replace(".", "%252E") + "?raw",
      "/" + file + "%ZZ", "/" + file + "/"]) {
      assert.equal(await call("GET", path), 403, path);
      assert.equal(await call("HEAD", path), 403, path);
    }
  }
  assert.equal(await call("GET", "/office-projects.example.json"), 204);
  assert.equal(await call("GET", "/office-apps.example.json"), 204);
});

test("HTTP guard denies private registries by filesystem identity", async (t) => {
  const { default: config } = await import("../vite.config.mjs");
  const root = mkdtempSync(join(tmpdir(), "izu-registry-identity-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "aliases"));
  let guard;
  config.plugins.find(({ name }) => name === "protect-office-agents").configureServer({
    config: { root },
    middlewares: { use: (handler) => { guard = handler; } },
  });
  const status = (url) => {
    const res = { end() {} };
    guard({ url }, res, () => { res.statusCode = 204; });
    return res.statusCode;
  };
  for (const [file, alias] of [["office-projects.json", "OFFICE~1.JSO"], ["office-agents.json", "OFFICE~2.JSO"],
    ["office-apps.json", "OFFICE~3.JSO"]]) {
    const aliasPath = join(root, "aliases", alias);
    assert.equal(status(`/aliases/${alias}`), 204, "a missing alias is passed through");
    // Hard links exercise the inode check even on volumes with 8.3 name generation disabled.
    writeFileSync(join(root, file), "{}");
    linkSync(join(root, file), aliasPath);
    const absoluteUrl = aliasPath.replace(/\\/g, "/").split("/").map(encodeURIComponent).join("/");
    assert.equal(status(`/${file}`), 403);
    assert.equal(status(`/aliases/${alias}?raw`), 403);
    assert.equal(status(`/@fs/${absoluteUrl}?import`), 403);
    if (process.platform === "win32") assert.equal(status(`/ALIASES/${alias.toLowerCase()}`), 403);
    for (const encoded of ["%23", "%2F"]) {
      // Vite's static decoder preserves reserved escapes in literal filenames.
      const escapedAlias = `/aliases/${alias}${encoded}shadow`;
      assert.equal(status(escapedAlias), 204, "a missing encoded alias is passed through");
      linkSync(join(root, file), join(root, escapedAlias));
      assert.equal(status(escapedAlias), 403);
      assert.equal(status(escapedAlias.replace("%", "%25")), 403, "second decoding pass");
    }
  }
  writeFileSync(join(root, "aliases", "public.json"), "{}");
  assert.equal(status("/aliases/public.json"), 204);
});
