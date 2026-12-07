import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentActivity } from "../agent-activity.mjs";
import { CodexActivity } from "../codex-activity.mjs";
import { watchProjects } from "../session-watch.mjs";
import { ActivityCues } from "../src/presence.ts";

// Synthetic fixtures only. Record shapes follow the Codex Desktop rollouts inspected for spec 006a (names, ids,
// timestamps and outcomes only); every text field carries a marker that must never reach the payload.
const T = Date.parse("2026-11-15T10:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const line = (record) => JSON.stringify(record) + "\n";
const slug = (root) => root.replace(/[^a-z0-9_-]/gi, "-");
const SECRET = "CODEX_REPORT_SECRET";
const ROOT = "proj-a";

const PARENT = "0a1b2c3d-0000-4000-8000-000000000001";
const CHILD = "0a1b2c3d-0000-4000-8000-000000000002";
const FRESH_CHAT = "0a1b2c3d-0000-4000-8000-000000000003";
const EXEC = "0a1b2c3d-0000-4000-8000-000000000004";
const CLAUDE_SESSION = "11111111-1111-4111-8111-111111111111";
const CLAUDE_CHILD = "agentCLAUDE1";
const CLAUDE_TOOL = "toolu_CLAUDE1";

function world(initialBytes) {
  const claudeHome = mkdtempSync(join(tmpdir(), "izu-cx-claude-"));
  const codexHome = mkdtempSync(join(tmpdir(), "izu-cx-codex-"));
  const activity = new AgentActivity();
  const codex = new CodexActivity(activity, { home: codexHome, initialBytes });
  const roots = new Map([["p0", ROOT]]);
  const day = new Date(T);
  const dir = join(codexHome, "sessions", String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
  mkdirSync(dir, { recursive: true });
  const touch = (file, at) => utimesSync(file, new Date(at), new Date(at));
  return {
    claudeHome, codex, activity, roots, dir, touch,
    poll: (now, window = {}) => watchProjects({ roots, claudeHome, now, activity, codex, listWorktrees: () => [], ...window }),
  };
}

function rollout(w, id, meta) {
  const file = join(w.dir, `rollout-2026-11-15T17-00-00-${id}.jsonl`);
  writeFileSync(file, line({ timestamp: iso(T), type: "session_meta", payload: { id, cwd: ROOT, originator: "Codex Desktop", source: "vscode", thread_source: "user", ...meta } }));
  return {
    file,
    add(at, ...records) { appendFileSync(file, records.map((r) => line({ timestamp: iso(at), ...r })).join("")); w.touch(file, at); },
  };
}

const started = (turn, trigger, extra = {}) => ({ type: "event_msg", payload: { type: "task_started", turn_id: turn, turn_attribution: { turn_trigger: trigger, ...extra } } });
const complete = (turn, error) => ({ type: "event_msg", payload: { type: "task_complete", turn_id: turn, last_agent_message: SECRET, ...(error ? { error: { message: SECRET, codex_error_info: "x" } } : {}) } });
const fromChild = (author = "/root/helper") => ({ type: "response_item", payload: { type: "agent_message", author, recipient: "/root", content: [{ type: "input_text", text: SECRET }] } });

test("bare Codex CLI aliases stay idle at session_meta and follow turn starts, completions and aborts", () => {
  for (const meta of [{ originator: "codex_cli_rs", source: "terminal" }, { originator: "fixture", source: "cli" }]) {
    const w = world();
    const cli = rollout(w, EXEC, meta);
    const rooms = (now) => w.poll(now).projects.p0.roles;
    const session = (now) => w.codex.observe("p0", [ROOT], now).sessions[0];
    w.touch(cli.file, T);
    assert.equal(session(T).kind, "cli");
    assert.equal(rooms(T).codex.active, false);
    cli.add(T + 100, started(PARENT));
    assert.equal(rooms(T + 100).codex.active, true);
    assert.equal(rooms(T + 100).codex.startedAt, iso(T + 100));
    cli.add(T + 200, complete(PARENT));
    assert.equal(rooms(T + 200).codex.active, false);
    cli.add(T + 300, started(CHILD));
    assert.equal(rooms(T + 300).codex.active, true);
    cli.add(T + 400, { type: "event_msg", payload: { type: "turn_aborted", turn_id: CHILD, reason: SECRET } });
    assert.equal(rooms(T + 400).codex.active, false);
    assert.equal(w.poll(T + 400).projects.p0.lastPrompt, null);
    assert.doesNotMatch(JSON.stringify(w.poll(T + 400)), /CODEX_REPORT_SECRET/);
  }
});

// Claude side (same shapes as tests/agent-activity.test.mjs).
function claudeSession(w) {
  const dir = join(w.claudeHome, "projects", slug(ROOT));
  mkdirSync(join(dir, CLAUDE_SESSION, "subagents"), { recursive: true });
  const file = join(dir, `${CLAUDE_SESSION}.jsonl`);
  writeFileSync(file, "");
  const note = (status) => `<task-notification>\n<task-id>${CLAUDE_CHILD}</task-id>\n<tool-use-id>${CLAUDE_TOOL}</tool-use-id>\n<status>${status}</status>\n<summary>${SECRET}</summary></task-notification>`;
  return {
    add: (...records) => appendFileSync(file, records.map(line).join("")),
    launch(at) {
      this.add(
        { type: "assistant", isSidechain: false, timestamp: iso(at), message: { content: [{ type: "tool_use", id: CLAUDE_TOOL, name: "Agent", input: { run_in_background: true } }] } },
        { type: "user", isSidechain: false, timestamp: iso(at), message: { content: [{ type: "tool_result", tool_use_id: CLAUDE_TOOL, is_error: false }] }, toolUseResult: { isAsync: true, status: "async_launched", agentId: CLAUDE_CHILD } });
    },
    child(at, endTurn) {
      const base = join(dir, CLAUDE_SESSION, "subagents", `agent-${CLAUDE_CHILD}`);
      writeFileSync(`${base}.meta.json`, JSON.stringify({ agentType: "Explore", toolUseId: CLAUDE_TOOL, requestShape: "background", finished: endTurn }));
      writeFileSync(`${base}.jsonl`, line({ type: "user", isSidechain: true, timestamp: iso(at) }) + line({ type: "assistant", isSidechain: true, timestamp: iso(at), message: { stop_reason: endTurn ? "end_turn" : "tool_use" } }));
      w.touch(`${base}.jsonl`, at);
    },
    deliver(at) {
      this.add(
        { type: "queue-operation", operation: "enqueue", timestamp: iso(at), content: note("completed") },
        { type: "user", isSidechain: false, promptId: "n-1", timestamp: iso(at), origin: { kind: "task-notification", producer: "session-task", runId: "r" }, message: { content: note("completed") } });
    },
    prompt(id, at) { this.add({ type: "user", isSidechain: false, promptId: id, timestamp: iso(at), origin: { kind: "human" }, message: { content: SECRET } }); },
  };
}

test("a Codex child and a Claude child in one room stay separate; Codex never hands off or reports back, Claude's verified cues still work", () => {
  const w = world();
  const cues = new ActivityCues();
  const claude = claudeSession(w);
  const codexParent = rollout(w, PARENT, {});
  claude.prompt("p0", T);
  codexParent.add(T, started("0a1b2c3d-1000-4000-8000-000000000000", "composer"));
  const rooms = ["p0"];
  const poll = (now) => {
    const query = new URLSearchParams(cues.query()); // the client passes its cursor back, as the real poll does
    const payload = w.poll(now, query.has("since") ? { since: Number(query.get("since")), epoch: query.get("epoch") } : {});
    return { payload, cues: cues.accept(payload, rooms), project: payload.projects.p0 };
  };

  // Baseline: both parents already exist, so nothing is announced.
  let step = poll(T + 1000);
  assert.deepEqual(step.cues, []);
  assert.deepEqual(step.payload.activity.events, []);

  // A new chat alone, a codex exec run, and turns that no human started are not handoffs.
  rollout(w, FRESH_CHAT, {}).add(T + 2000);
  const exec = rollout(w, EXEC, { originator: "codex_exec", source: "exec" });
  exec.add(T + 2000, started("0a1b2c3d-1000-4000-8000-000000000009", "exec"));
  codexParent.add(T + 2000,
    started("0a1b2c3d-1000-4000-8000-000000000008", "resume_interrupted_task"),
    started("0a1b2c3d-1000-4000-8000-000000000007", "composer", { parent_turn_id: "x" }),
    started("0a1b2c3d-1000-4000-8000-000000000006", "guardian_review"));
  step = poll(T + 3000);
  assert.deepEqual(step.cues, [], "no handoff from a new chat, exec origin, or non-human turn triggers");

  // A human prompt in the Codex Desktop parent stays lastPrompt metadata (Codex-prefixed ids) and emits no event or cue.
  codexParent.add(T + 4000, started("0a1b2c3d-1000-4000-8000-000000000010", "composer"));
  step = poll(T + 5000);
  assert.deepEqual(step.cues, [], "Codex prompts never drive the Claude visitor handoff");
  assert.ok(!step.payload.activity.events.some((event) => event.type === "prompt_received" && String(event.sessionId).startsWith("codex-")));
  assert.equal(step.project.lastPrompt.sessionId, "codex-" + PARENT);
  assert.equal(step.project.lastPrompt.promptId, "codex-0a1b2c3d-1000-4000-8000-000000000010");
  // A verified Claude human prompt still hands off.
  claude.prompt("p1", T + 5500);
  step = poll(T + 6000);
  assert.deepEqual(step.cues.map((cue) => [cue.kind, cue.sessionId, cue.promptId]), [["handoff", CLAUDE_SESSION, "p1"]]);

  // Both children start: separate ids, separate parents, same room.
  const child = rollout(w, CHILD, { thread_source: "subagent", source: { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1, agent_path: "/root/helper" } } } });
  child.add(T + 6000, started("0a1b2c3d-2000-4000-8000-000000000001", "composer", { parent_turn_id: "p", initiating_agent_path: "/root" }));
  claude.launch(T + 6000);
  claude.child(T + 6000, false);
  step = poll(T + 7000);
  const byId = Object.fromEntries(step.project.agents.map((agent) => [agent.agentId, agent]));
  assert.deepEqual(Object.keys(byId).sort(), [CLAUDE_CHILD, "codex-" + CHILD].sort());
  assert.equal(byId["codex-" + CHILD].parentSessionId, "codex-" + PARENT);
  assert.equal(byId[CLAUDE_CHILD].parentSessionId, CLAUDE_SESSION);
  assert.equal(byId["codex-" + CHILD].state, "running");
  assert.equal(byId[CLAUDE_CHILD].state, "running");
  assert.deepEqual(step.cues, [], "a start is not a report");
  assert.ok(!step.payload.activity.events.some((event) => event.type === "child_delivered"));

  // Both children finish. A finished child alone proves no report-back.
  child.add(T + 20000, complete("0a1b2c3d-2000-4000-8000-000000000001"));
  claude.child(T + 20000, true);
  step = poll(T + 21000);
  const finished = Object.fromEntries(step.project.agents.map((agent) => [agent.agentId, agent]));
  assert.equal(finished["codex-" + CHILD].outcome, "pending");
  assert.equal(finished["codex-" + CHILD].delivery, "unknown");
  assert.equal(finished[CLAUDE_CHILD].outcome, "pending");
  assert.deepEqual(step.cues, []);

  // An earlier interim note from the child (before its completion) is not a receipt of the completion.
  codexParent.add(T + 19000, fromChild());
  step = poll(T + 22000);
  assert.equal(step.project.agents.find((agent) => agent.agentId === "codex-" + CHILD).delivery, "unknown");
  assert.deepEqual(step.cues, []);

  // An agent_message recorded in the parent AFTER the child's task_complete only proves that a message arrived, not
  // that it was this child's report: Codex delivery stays unknown and no report-back cue is produced.
  codexParent.add(T + 23000, fromChild("/root/other_child"));
  codexParent.add(T + 25000, fromChild());
  step = poll(T + 26000);
  assert.deepEqual(step.cues, [], "no Codex report-back from an agent_message after task_complete");
  const after = Object.fromEntries(step.project.agents.map((agent) => [agent.agentId, agent]));
  assert.equal(after["codex-" + CHILD].delivery, "unknown");
  assert.equal(after["codex-" + CHILD].deliveredAt, null);
  assert.equal(after["codex-" + CHILD].outcome, "pending", "observed state stays visible: finished, unverified");
  assert.equal(after["codex-" + CHILD].state, "stopped");
  assert.equal(after[CLAUDE_CHILD].delivery, "unknown", "the Claude child is untouched by the Codex message");
  assert.ok(!step.payload.activity.events.some((event) => event.type === "child_delivered" && event.agentId === "codex-" + CHILD));

  // The Claude child reports only through its own Claude receipt.
  claude.deliver(T + 30000);
  step = poll(T + 31000);
  assert.deepEqual(step.cues.map((cue) => [cue.kind, cue.agentId, cue.sessionId]), [["report", CLAUDE_CHILD, CLAUDE_SESSION]]);

  // Nothing from the Codex rollouts' text ever reaches the payload.
  assert.ok(!JSON.stringify(step.payload).includes(SECRET));
  assert.ok(!JSON.stringify(step.payload).includes("proj-a/"));
});

test("a failed Codex child turn is failed, an aborted one is unknown; neither is success", () => {
  const w = world();
  const parent = rollout(w, PARENT, {});
  parent.add(T, started("0a1b2c3d-1000-4000-8000-000000000000", "composer"));
  w.poll(T + 1000);
  const meta = (path) => ({ thread_source: "subagent", source: { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1, agent_path: path } } } });
  const bad = rollout(w, CHILD, meta("/root/helper"));
  bad.add(T + 2000, started("0a1b2c3d-2000-4000-8000-000000000001", "composer", { parent_turn_id: "p" }));
  const aborted = rollout(w, "0a1b2c3d-0000-4000-8000-000000000005", meta("/root/other"));
  aborted.add(T + 2000, started("0a1b2c3d-2000-4000-8000-000000000002", "composer", { parent_turn_id: "p" }));
  bad.add(T + 3000, complete("0a1b2c3d-2000-4000-8000-000000000001", true));
  aborted.add(T + 3000, { type: "event_msg", payload: { type: "turn_aborted", turn_id: "0a1b2c3d-2000-4000-8000-000000000002" } });
  const agents = w.poll(T + 4000).projects.p0.agents;
  assert.equal(agents.find((a) => a.agentId === "codex-" + CHILD).outcome, "failed");
  assert.equal(agents.find((a) => a.agentId === "codex-0a1b2c3d-0000-4000-8000-000000000005").outcome, "unknown");
});

test("a resumed child shows running again: its earlier completion does not carry over", () => {
  const w = world();
  const cues = new ActivityCues();
  const parent = rollout(w, PARENT, {});
  parent.add(T, started("0a1b2c3d-1000-4000-8000-000000000000", "composer"));
  const poll = (now) => {
    const query = new URLSearchParams(cues.query());
    const payload = w.poll(now, query.has("since") ? { since: Number(query.get("since")), epoch: query.get("epoch") } : {});
    return { payload, cues: cues.accept(payload, ["p0"]), agent: payload.projects.p0.agents.find((a) => a.agentId === "codex-" + CHILD) };
  };
  poll(T + 1000);
  const child = rollout(w, CHILD, { thread_source: "subagent", source: { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1, agent_path: "/root/helper" } } } });
  child.add(T + 2000, started("0a1b2c3d-2000-4000-8000-000000000001", "composer", { parent_turn_id: "p" }));
  poll(T + 3000);
  child.add(T + 10000, complete("0a1b2c3d-2000-4000-8000-000000000001"));
  parent.add(T + 11000, fromChild());
  let step = poll(T + 12000);
  assert.equal(step.agent.outcome, "pending");
  assert.equal(step.agent.delivery, "unknown");
  assert.deepEqual(step.cues, [], "first turn: a message after task_complete does not report back");

  // The parent sends the child more work: a new turn starts, so the old completion no longer counts.
  child.add(T + 20000, started("0a1b2c3d-2000-4000-8000-000000000002", "composer", { parent_turn_id: "p" }));
  step = poll(T + 21000);
  assert.equal(step.agent.state, "running");
  assert.equal(step.agent.outcome, null);
  assert.equal(step.agent.delivery, "unknown");
  assert.equal(step.agent.deliveredAt, null);
  assert.deepEqual(step.cues, []);

  parent.add(T + 22000, fromChild());
  child.add(T + 30000, complete("0a1b2c3d-2000-4000-8000-000000000002"));
  step = poll(T + 31000);
  assert.equal(step.agent.outcome, "pending");
  assert.equal(step.agent.delivery, "unknown");
  assert.deepEqual(step.cues, []);
  parent.add(T + 32000, fromChild());
  step = poll(T + 33000);
  assert.equal(step.agent.outcome, "pending");
  assert.equal(step.agent.delivery, "unknown");
  assert.deepEqual(step.cues, [], "second turn: still no Codex report-back");
});

test("Codex Desktop publishes only the current turn's fixed activity and startedAt", () => {
  const w = world();
  rollout(w, PARENT, {}).add(T, started("parent-turn", "composer"));
  const child = rollout(w, CHILD, { thread_source: "subagent", source: { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1, agent_path: "/root/helper" } } } });
  const role = (now) => w.poll(now).projects.p0.roles.codex;
  const verify = (now, activity, start) => {
    const actual = role(now);
    assert.deepEqual(actual, { active: true, workers: 1, lastActivity: iso(now - 1), activity, startedAt: iso(start) });
    assert.doesNotMatch(JSON.stringify(actual), /CODEX_REPORT_SECRET|COMMAND_CODEX_FIXTURE|PATH_CODEX_FIXTURE/);
  };
  const start = T + 1000;
  const tools = [
    ["read_file", "Reading code"], ["apply_patch", "Editing code"], ["exec_command", "Running command"],
    ["review", "Auditing"], ["CODEX_REPORT_SECRET", "Working"],
  ];
  child.add(start, started("turn-one", "composer", { parent_turn_id: "parent-turn" }));
  verify(start + 1, "Working", start);
  for (const [i, [name, activity]] of tools.entries()) {
    const now = start + (i + 1) * 3000;
    child.add(now, { type: "response_item", payload: { type: "function_call", name, arguments: JSON.stringify({
      command: "echo COMMAND_CODEX_FIXTURE", path: "C:\\fixture\\PATH_CODEX_FIXTURE.txt", prompt: SECRET,
    }) } });
    verify(now + 1, activity, start);
  }
  child.add(T + 19_000, { type: "event_msg", payload: { type: "patch_apply_begin", changes: { PATH_CODEX_FIXTURE: SECRET } } });
  verify(T + 19_001, "Editing code", start);
  child.add(T + 22_000, complete("turn-one"));
  const parentRole = role(T + 22_001);
  assert.equal(parentRole.active, true, "the parent's open turn becomes visible after the child finishes");
  assert.equal(parentRole.workers, 0);
  assert.equal(parentRole.activity, "Working");
  assert.equal(parentRole.startedAt, iso(T));
  child.add(T + 25_000, started("turn-two", "composer", { parent_turn_id: "parent-turn" }));
  verify(T + 25_001, "Working", T + 25_000);
});

test("a truncated first read does not use the session creation time for a running Codex turn", () => {
  const w = world(512);
  rollout(w, PARENT, {}).add(T, started("parent-turn", "composer"));
  const child = rollout(w, CHILD, { thread_source: "subagent", source: { subagent: { thread_spawn: { parent_thread_id: PARENT, agent_path: "/root/helper" } } } });
  const start = T + 10 * 60_000;
  child.add(start, started("turn-one", "composer", { parent_turn_id: "parent-turn" }),
    { type: "response_item", payload: { type: "message", content: "x".repeat(1024) } });
  child.add(start + 2000, { type: "response_item", payload: { type: "function_call", name: "read_file" } });
  const role = (now) => w.poll(now).projects.p0.roles.codex;
  const current = { active: true, workers: 1, lastActivity: iso(start + 2000), activity: "Reading code" };
  assert.deepEqual(role(start + 2000), current);
  assert.deepEqual(role(start + 3000), current, "an incremental poll still has no observed start");
  child.add(start + 4000, started("turn-two", "composer", { parent_turn_id: "parent-turn" }));
  assert.equal(role(start + 4001).startedAt, iso(start + 4000), "an observed start restores the timer");
});

test("a large child rollout rebase drops turn state from before the skipped region", async (t) => {
  for (const previous of ["running", "pending", "unknown"]) {
    await t.test(`previous turn was ${previous}`, () => {
      const w = world();
      rollout(w, PARENT, {}).add(T, started("parent-turn", "composer"));
      const child = rollout(w, CHILD, { thread_source: "subagent", source: { subagent: { thread_spawn: { parent_thread_id: PARENT, agent_path: "/root/helper" } } } });
      const observe = (now) => w.codex.observe("p0", [ROOT], now);
      child.add(T + 1000, started("turn-one", "composer", { parent_turn_id: "parent-turn" }));
      assert.equal(observe(T + 1000).activity.startedAt, iso(T + 1000));

      if (previous === "unknown") {
        child.add(T + 3000, { type: "event_msg", payload: { type: "turn_aborted", turn_id: "turn-one" } });
      } else {
        child.add(T + 3000, complete("turn-one"));
      }
      if (previous !== "running") assert.equal(observe(T + 3000).agents[0].outcome, previous);

      const next = T + 10 * 60_000;
      child.add(next, started("turn-two", "composer", { parent_turn_id: "parent-turn" }),
        { type: "response_item", payload: { type: "message", content: "x".repeat(1024 * 1024) } });
      child.add(next + 2000, { type: "response_item", payload: { type: "function_call", name: "read_file" } });

      const rebased = observe(next + 2000);
      assert.equal(rebased.agents[0].state, "running");
      assert.deepEqual(rebased.activity, { label: "Reading code" });
    });
  }
});

test("Codex ignores malformed turn and tool timestamps and normalizes a valid offset", () => {
  const w = world();
  rollout(w, PARENT, {}).add(T, started("parent-turn", "composer"));
  const child = rollout(w, CHILD, { thread_source: "subagent", source: { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1, agent_path: "/root/helper" } } } });
  const launch = started("turn", "composer", { parent_turn_id: "parent-turn" });
  child.add(T + 123, { ...launch, timestamp: "2026-11-15T17:00:00.123456789+07:00" });
  child.add(T + 1000,
    { ...launch, timestamp: "Wed, 02 Dec 2026 09:00:00 GMT (STAMP_MARKER)" },
    { type: "response_item", timestamp: "0", payload: { type: "function_call", name: "apply_patch" } });
  const project = w.poll(T + 1001).projects.p0;
  assert.deepEqual(project.roles.codex, { active: true, workers: 1, lastActivity: iso(T + 1000), activity: "Working", startedAt: iso(T + 123) });
  assert.doesNotMatch(JSON.stringify(project), /STAMP_MARKER/);
});

test("an agent_message after task_complete leaves Codex delivery unknown (unique or shared agent_path); observed state is still shown", () => {
  const w = world();
  const cues = new ActivityCues();
  const parent = rollout(w, PARENT, {});
  parent.add(T, started("0a1b2c3d-1000-4000-8000-000000000000", "composer"));
  const poll = (now) => {
    const query = new URLSearchParams(cues.query());
    const payload = w.poll(now, query.has("since") ? { since: Number(query.get("since")), epoch: query.get("epoch") } : {});
    return { payload, cues: cues.accept(payload, ["p0"]), agents: payload.projects.p0.agents };
  };
  poll(T + 1000);
  const meta = { thread_source: "subagent", source: { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1, agent_path: "/root/helper" } } } };
  const one = rollout(w, CHILD, meta);
  one.add(T + 2000, started("0a1b2c3d-2000-4000-8000-000000000001", "composer", { parent_turn_id: "p" }));
  let step = poll(T + 3000);
  one.add(T + 10000, complete("0a1b2c3d-2000-4000-8000-000000000001"));
  parent.add(T + 11000, fromChild());
  step = poll(T + 12000);
  assert.equal(step.agents[0].delivery, "unknown", "even a path naming one child is not proof of delivery");
  assert.equal(step.agents[0].outcome, "pending");
  assert.deepEqual(step.cues, []);

  // A second child under the same path: same result.
  const two = rollout(w, "0a1b2c3d-0000-4000-8000-000000000005", meta);
  two.add(T + 20000, started("0a1b2c3d-2000-4000-8000-000000000002", "composer", { parent_turn_id: "p" }));
  two.add(T + 30000, complete("0a1b2c3d-2000-4000-8000-000000000002"));
  parent.add(T + 31000, fromChild());
  step = poll(T + 32000);
  assert.equal(step.agents.length, 2);
  for (const agent of step.agents) {
    assert.equal(agent.delivery, "unknown");
    assert.equal(agent.outcome, "pending", "observed state: finished, unverified");
  }
  assert.deepEqual(step.cues, [], "no Codex report-back");
});

test("the session index is reused: old day folders are not re-listed, new rollouts and tracked threads stay discoverable", () => {
  const w = world();
  const older = join(w.dir, "..", String(new Date(T).getDate() - 3).padStart(2, "0"));
  mkdirSync(older, { recursive: true });
  const oldFile = join(older, `rollout-2026-11-12T09-00-00-0a1b2c3d-0000-4000-8000-0000000000aa.jsonl`);
  writeFileSync(oldFile, line({ timestamp: iso(T), type: "session_meta", payload: { id: "0a1b2c3d-0000-4000-8000-0000000000aa", cwd: ROOT, originator: "Codex Desktop", source: "vscode", thread_source: "user" } }));
  w.touch(oldFile, T);
  w.poll(T + 1000);
  const first = { ...w.codex.stats };
  w.poll(T + 5000); // within the full-pass interval: the unchanged old folder is not listed or re-statted file by file
  const delta = { listed: w.codex.stats.listed - first.listed, statted: w.codex.stats.statted - first.statted };
  assert.ok(delta.listed <= 2, `only today and yesterday are listed (${delta.listed})`);
  // A new rollout in today's folder is found on the next poll.
  const fresh = rollout(w, FRESH_CHAT, {});
  fresh.add(T + 6000, started("0a1b2c3d-1000-4000-8000-000000000011", "composer"));
  w.poll(T + 8000);
  assert.ok([...w.codex.index.values()].some((entry) => entry.id === FRESH_CHAT && entry.meta?.kind === "parent"));
});

test("project membership normalises Windows separators and case but keeps the directory boundary", () => {
  const w = world();
  const gitRoot = "G:/Workspaces/RelayDock"; // how git reports a worktree root
  const meta = (path) => ({ thread_source: "subagent", source: { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1, agent_path: path } } } });
  const parent = rollout(w, PARENT, { cwd: "G:\\Workspaces\\RelayDock\\visual-office" }); // how the transcript records the cwd
  parent.add(T, started("0a1b2c3d-1000-4000-8000-000000000000", "composer"));
  const poll = (now, root) => w.poll(now, { roots: new Map([["p0", root]]) }).projects.p0;
  poll(T + 1000, gitRoot);
  const child = rollout(w, CHILD, meta("/root/helper"));
  child.add(T + 2000, started("0a1b2c3d-2000-4000-8000-000000000001", "composer", { parent_turn_id: "p" }));
  assert.equal(poll(T + 3000, gitRoot).agents.length, 1, "G:/... root matches the G:\\... cwd");
  assert.equal(poll(T + 4000, "g:\\workspaces\\relaydock\\").agents.length, 1, "case, separator style and a trailing slash do not matter");
  assert.equal(poll(T + 5000, "G:/Workspaces/Relay").agents.length, 0, "a name prefix is not a parent folder");
  assert.equal(poll(T + 6000, "G:/Workspaces/RelayDock/visual-office/src").agents.length, 0, "a sub-folder root does not contain the parent cwd");
  assert.equal(poll(T + 7000, "G:/Workspaces/RelayDock/visual-office").agents.length, 1, "the cwd itself matches");
});

test("a child's end counts only for its active turn id: an earlier turn finishing late, or an unidentified end, never ends it", () => {
  const w = world();
  const parent = rollout(w, PARENT, {});
  parent.add(T, started("0a1b2c3d-1000-4000-8000-000000000000", "composer"));
  w.poll(T + 1000);
  const A = "0a1b2c3d-2000-4000-8000-0000000000aa";
  const B = "0a1b2c3d-2000-4000-8000-0000000000bb";
  const child = rollout(w, CHILD, { thread_source: "subagent", source: { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1, agent_path: "/root/helper" } } } });
  const agent = (now) => w.poll(now).projects.p0.agents.find((a) => a.agentId === "codex-" + CHILD);
  child.add(T + 2000, started(A, "composer", { parent_turn_id: "p" }));
  child.add(T + 3000, started(B, "composer", { parent_turn_id: "p" }));
  child.add(T + 4000, complete(A)); // A's completion arrives after B started
  assert.equal(agent(T + 5000).state, "running", "B is still active");
  assert.equal(agent(T + 5000).outcome, null);
  child.add(T + 6000, { type: "event_msg", payload: { type: "task_complete", last_agent_message: SECRET } }); // no turn id
  assert.equal(agent(T + 7000).state, "running", "an unidentified completion is not B's");
  child.add(T + 8000, { type: "event_msg", payload: { type: "turn_aborted", turn_id: A } });
  assert.equal(agent(T + 9000).state, "running", "A's abort does not stop B");
  assert.equal(agent(T + 9000).outcome, null);
  child.add(T + 10000, complete(B));
  const done = agent(T + 11000);
  assert.equal(done.state, "stopped");
  assert.equal(done.outcome, "pending", "B's own completion ends it: finished, unverified");
  assert.equal(done.delivery, "unknown");
  // Conflicting turn ids: B has already ended, a stale A end still changes nothing.
  child.add(T + 12000, complete(A, true));
  assert.equal(agent(T + 13000).outcome, "pending", "a stale failed turn A does not turn B's result into a failure");
  // Without an observed active turn id, or without an end id, an end event claims no outcome: the worker stays visible.
  const make = (id, ...records) => {
    const r = rollout(w, id, { thread_source: "subagent", source: { subagent: { thread_spawn: { parent_thread_id: PARENT, depth: 1, agent_path: "/root/" + id.slice(-2) } } } });
    records.forEach((rec, i) => r.add(T + 14000 + i * 1000, rec));
    return "codex-" + id;
  };
  const noId = { type: "event_msg", payload: { type: "task_started", turn_attribution: { turn_trigger: "composer", parent_turn_id: "p" } } };
  const noEnd = { type: "event_msg", payload: { type: "task_complete" } };
  const ids = [
    make("0a1b2c3d-0000-4000-8000-0000000000cc", complete(A)), // the bounded tail omitted the start
    make("0a1b2c3d-0000-4000-8000-0000000000dd", noId, complete(A)), // start without a turn_id
    make("0a1b2c3d-0000-4000-8000-0000000000ee", started(A, "composer", { parent_turn_id: "p" }), noEnd), // end without a turn_id
  ];
  const agents = w.poll(T + 20000).projects.p0.agents;
  for (const id of ids) {
    const found = agents.find((a) => a.agentId === id);
    assert.ok(found, "the worker stays visible: " + id);
    assert.equal(found.state, "running");
    assert.equal(found.outcome, null, "no outcome is claimed from that end");
  }
});
