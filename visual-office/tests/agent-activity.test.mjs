import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentActivity, STALE_MS, parseNotification } from "../agent-activity.mjs";
import { Readable } from "node:stream";
import { sessionWatch, watchProjects } from "../session-watch.mjs";

// Synthetic fixtures only. Shapes follow the Claude Code 2.1.x trace documented in spec 006a.
const T = Date.parse("2026-11-15T10:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const line = (record) => JSON.stringify(record) + "\n";
const slug = (root) => root.replace(/[^a-z0-9_-]/gi, "-");

const SECRETS = ["PROMPT_SECRET", "SUMMARY_SECRET", "DESCRIPTION_SECRET", "RESULT_SECRET", "COMMAND_SECRET"];

function world(roots = ["proj-a"]) {
  const home = mkdtempSync(join(tmpdir(), "izu-activity-"));
  const map = new Map(roots.map((root, index) => [`p${index}`, root]));
  return {
    home,
    activity: new AgentActivity(),
    roots: map,
    poll(now, activity) {
      return watchProjects({ roots: map, claudeHome: home, now, activity: activity ?? this.activity, listWorktrees: () => [] });
    },
  };
}

function parent(w, root, sessionId) {
  const dir = join(w.home, "projects", slug(root));
  mkdirSync(join(dir, sessionId, "subagents"), { recursive: true });
  const file = join(dir, `${sessionId}.jsonl`);
  writeFileSync(file, "");
  return {
    file, sessionId,
    add(...records) { appendFileSync(file, records.map(line).join("")); },
    child(agentId, { toolUseId, finished = false, endTurn = false, mtime, shape = "background", lines = 3 }) {
      const base = join(dir, sessionId, "subagents", `agent-${agentId}`);
      writeFileSync(`${base}.meta.json`, JSON.stringify({ agentType: "Explore", description: "DESCRIPTION_SECRET", toolUseId, spawnDepth: 1, requestShape: shape, finished }));
      const records = [];
      for (let i = 0; i < lines; i++) records.push({ type: "user", isSidechain: true, agentId, timestamp: iso(T), message: { content: "PROMPT_SECRET" } });
      records.push({ type: "assistant", isSidechain: true, agentId, timestamp: iso(T), message: { stop_reason: endTurn ? "end_turn" : "tool_use", content: [] } });
      writeFileSync(`${base}.jsonl`, records.map(line).join(""));
      const when = new Date(mtime ?? T);
      utimesSync(`${base}.jsonl`, when, when);
    },
  };
}

const human = (promptId, at) => ({ type: "user", isSidechain: false, promptId, timestamp: iso(at), origin: { kind: "human" }, message: { content: "PROMPT_SECRET" } });
const launch = (toolUseId, at, background = true) => ({ type: "assistant", isSidechain: false, timestamp: iso(at), message: { content: [{ type: "tool_use", id: toolUseId, name: "Agent", input: { description: "DESCRIPTION_SECRET", run_in_background: background } }] } });
const bashLaunch = (toolUseId, at) => ({ type: "assistant", isSidechain: false, timestamp: iso(at), message: { content: [{ type: "tool_use", id: toolUseId, name: "Bash", input: { command: "COMMAND_SECRET" } }] } });
const ack = (toolUseId, agentId, at) => ({ type: "user", isSidechain: false, timestamp: iso(at), message: { content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: false }] }, toolUseResult: { isAsync: true, status: "async_launched", agentId, description: "DESCRIPTION_SECRET", prompt: "PROMPT_SECRET" } });
const fgResult = (toolUseId, agentId, at, status = "completed", isError = false) => ({ type: "user", isSidechain: false, timestamp: iso(at), message: { content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: isError, content: "RESULT_SECRET" }] }, toolUseResult: { status, agentId, agentType: "web-fetch", content: "RESULT_SECRET" } });
const noteText = (taskId, toolUseId, status) => `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<output-file>C:\\secret\\path.output</output-file>\n<status>${status}</status>\n<summary>SUMMARY_SECRET</summary>\n<result>RESULT_SECRET</result></task-notification>`;
const enqueue = (taskId, toolUseId, status, at) => ({ type: "queue-operation", operation: "enqueue", timestamp: iso(at), content: noteText(taskId, toolUseId, status) });
const dequeue = (at) => ({ type: "queue-operation", operation: "dequeue", timestamp: iso(at) });
const receipt = (taskId, toolUseId, status, at) => ({ type: "user", isSidechain: false, promptId: `n-${taskId}`, timestamp: iso(at), origin: { kind: "task-notification", producer: "session-task", runId: "run-1" }, message: { content: noteText(taskId, toolUseId, status) } });

const agentsOf = (payload, id = "p0") => payload.projects[id].agents;
const find = (payload, agentId, id = "p0") => agentsOf(payload, id).find((agent) => agent.agentId === agentId);
const types = (payload) => payload.activity.events.map((event) => `${event.type}:${event.agentId ?? event.promptId}${event.outcome ? ":" + event.outcome : ""}`);

test("parseNotification reads ids and status only, and rejects other text", () => {
  assert.deepEqual(parseNotification(noteText("a1", "toolu_1", "completed")), { taskId: "a1", toolUseId: "toolu_1", status: "completed" });
  assert.equal(parseNotification("plain user text"), null);
});

test("Claude subagent fallback cannot turn malformed launch timestamps into old watchdog starts", () => {
  const w = world();
  const p = parent(w, "proj-a", "s1");
  const stamps = ["0", "Sun, 15 Nov 2026 09:59:00 GMT (STAMP_MARKER)"];
  for (const [i, timestamp] of stamps.entries()) {
    const tool = `toolu_${i}`;
    p.add({ ...launch(tool, T), timestamp });
    p.child(`agent${i}`, { toolUseId: tool, mtime: T + 2000 });
  }
  const project = w.poll(T + 3000).projects.p0;
  assert.equal(project.agents.length, 2);
  assert.ok(project.agents.every((agent) => agent.startedAt === iso(T + 2000)));
  assert.equal(project.roles.claude.startedAt, iso(T + 2000));
});

test("two children finish out of order; A stays active; report-back needs a matching delivery", () => {
  const w = world();
  const p = parent(w, "proj-a", "s1");
  p.add(human("pr1", T), launch("toolu_A", T + 1000, true), launch("toolu_B", T + 1100, false), ack("toolu_A", "agentA", T + 1200));
  p.child("agentA", { toolUseId: "toolu_A", mtime: T + 2000 });
  p.child("agentB", { toolUseId: "toolu_B", shape: "foreground", mtime: T + 2000 });

  const first = w.poll(T + 3000);
  assert.deepEqual(first.activity.events, [], "first load never replays events");
  assert.equal(find(first, "agentA").state, "running");
  assert.equal(find(first, "agentB").state, "running"); // identity confirmed by meta
  const cursor = first.activity.cursor, epoch = first.activity.epoch;

  // B (foreground) finishes first: its tool_result is the delivery. A keeps working.
  p.add(fgResult("toolu_B", "agentB", T + 10000));
  p.child("agentA", { toolUseId: "toolu_A", mtime: T + 10500 });
  const second = w.poll(T + 11000);
  assert.equal(find(second, "agentB").outcome, "completed");
  assert.equal(find(second, "agentB").delivery, "delivered");
  assert.equal(find(second, "agentA").state, "running");
  assert.equal(find(second, "agentA").outcome, null);
  assert.equal(find(second, "agentA").delivery, "unknown");
  assert.deepEqual(types(w.poll(T + 11500)), [], "no since: no events replayed");
  const delta = watchProjects({ roots: w.roots, claudeHome: w.home, now: T + 11600, activity: w.activity, listWorktrees: () => [], since: cursor, epoch });
  assert.deepEqual(types(delta), ["child_finished:agentB:completed", "child_delivered:agentB"]);

  // A stops (end_turn): that alone is not success. No authoritative result yet.
  p.child("agentA", { toolUseId: "toolu_A", endTurn: true, finished: true, mtime: T + 20000 });
  const third = w.poll(T + 21000);
  assert.equal(find(third, "agentA").state, "stopped");
  assert.equal(find(third, "agentA").outcome, "pending");
  assert.equal(find(third, "agentA").delivery, "unknown");
  assert.equal(find(third, "agentA").deliveredAt, null);

  // The enqueue establishes the outcome only; an unrelated receipt is not A's receipt.
  p.add(enqueue("agentA", "toolu_A", "completed", T + 20100), receipt("other", "toolu_Z", "completed", T + 20200));
  const enq = find(w.poll(T + 22000), "agentA");
  assert.equal(enq.outcome, "completed");
  assert.equal(enq.delivery, "unknown");

  // The matching receipt delivers it.
  p.add(receipt("agentA", "toolu_A", "completed", T + 23000));
  const fourth = w.poll(T + 24000);
  assert.equal(find(fourth, "agentA").delivery, "delivered");
  assert.equal(find(fourth, "agentB").delivery, "delivered");
  const after = watchProjects({ roots: w.roots, claudeHome: w.home, now: T + 24100, activity: w.activity, listWorktrees: () => [], since: cursor, epoch });
  assert.deepEqual(types(after), [
    "child_finished:agentB:completed", "child_delivered:agentB",
    "child_stopped:agentA", "child_finished:agentA:completed", "child_delivered:agentA",
  ]);
});

test("receipt without a matching id is never matched by timestamp proximity", () => {
  const w = world();
  const p = parent(w, "proj-a", "s1");
  p.add(launch("toolu_A", T, true), ack("toolu_A", "agentA", T + 100));
  p.child("agentA", { toolUseId: "toolu_A", endTurn: true, mtime: T + 500 });
  w.poll(T + 1000);
  p.add(enqueue("agentA", "toolu_A", "completed", T + 600), {
    type: "user", isSidechain: false, promptId: "x", timestamp: iso(T + 601),
    origin: { kind: "task-notification", producer: "session-task", runId: "r" }, message: { content: "<task-notification>no ids</task-notification>" },
  });
  const payload = w.poll(T + 2000);
  assert.equal(find(payload, "agentA").outcome, "completed");
  assert.equal(find(payload, "agentA").delivery, "unknown");
});

test("unrelated Bash background notification is ignored; mismatched task id is ignored", () => {
  const w = world();
  const p = parent(w, "proj-a", "s1");
  p.add(launch("toolu_A", T, true), ack("toolu_A", "agentA", T + 100), bashLaunch("toolu_bash", T + 200));
  p.child("agentA", { toolUseId: "toolu_A", mtime: T + 300 });
  const base = w.poll(T + 1000);
  const cursor = base.activity.cursor, epoch = base.activity.epoch;
  p.add(enqueue("bgbash1", "toolu_bash", "failed", T + 1100), receipt("bgbash1", "toolu_bash", "failed", T + 1200), enqueue("wrongtask", "toolu_A", "failed", T + 1300));
  p.child("agentA", { toolUseId: "toolu_A", mtime: T + 1400 });
  const payload = watchProjects({ roots: w.roots, claudeHome: w.home, now: T + 2000, activity: w.activity, listWorktrees: () => [], since: cursor, epoch });
  assert.deepEqual(payload.activity.events, []);
  assert.equal(agentsOf(payload).length, 1);
  assert.equal(find(payload, "agentA").state, "running");
});

test("async_launched is an acknowledgement, not completion; unconfirmed children stay hidden", () => {
  const w = world();
  const p = parent(w, "proj-a", "s1");
  p.add(launch("toolu_A", T, true));
  const early = w.poll(T + 500);
  assert.deepEqual(agentsOf(early), [], "no agentId yet: not shown");
  p.add(ack("toolu_A", "agentA", T + 600));
  p.child("agentA", { toolUseId: "toolu_A", mtime: T + 700 });
  const payload = w.poll(T + 1000);
  assert.equal(find(payload, "agentA").state, "running");
  assert.equal(find(payload, "agentA").outcome, null);
  assert.equal(find(payload, "agentA").delivery, "unknown");
  const evs = watchProjects({ roots: w.roots, claudeHome: w.home, now: T + 1100, activity: w.activity, listWorktrees: () => [], since: 0, epoch: w.activity.epoch });
  assert.deepEqual(types(evs), ["child_started:agentA"]);
});

test("stale child becomes unknown after 120 s without activity; a live child outlives the parent's last write", () => {
  const w = world();
  const p = parent(w, "proj-a", "s1");
  p.add(launch("toolu_A", T, true), ack("toolu_A", "agentA", T + 100), launch("toolu_S", T, true), ack("toolu_S", "agentS", T + 100));
  p.child("agentA", { toolUseId: "toolu_A", mtime: T });
  p.child("agentS", { toolUseId: "toolu_S", mtime: T });
  const at = (ms) => { p.child("agentA", { toolUseId: "toolu_A", mtime: ms }); };
  w.poll(T + 1000);
  // Parent file is never written again. A keeps writing; S stops.
  at(T + STALE_MS - 1000);
  const live = w.poll(T + STALE_MS - 500);
  assert.equal(find(live, "agentS").state, "running");
  at(T + STALE_MS + 60000);
  const stale = w.poll(T + STALE_MS + 61000);
  assert.equal(find(stale, "agentA").state, "running", "child active although the parent is silent");
  assert.equal(find(stale, "agentS").state, "ended");
  assert.equal(find(stale, "agentS").outcome, "unknown");
  assert.equal(find(stale, "agentS").delivery, "unknown");
});

test("failed and killed outcomes are distinct; killed is labelled Killed", () => {
  const w = world();
  const p = parent(w, "proj-a", "s1");
  p.add(launch("toolu_K", T, true), ack("toolu_K", "agentK", T + 100), launch("toolu_F", T, true), ack("toolu_F", "agentF", T + 100));
  p.child("agentK", { toolUseId: "toolu_K", mtime: T + 200 });
  p.child("agentF", { toolUseId: "toolu_F", mtime: T + 200 });
  w.poll(T + 1000);
  p.add(enqueue("agentK", "toolu_K", "killed", T + 2000), receipt("agentK", "toolu_K", "killed", T + 2100), enqueue("agentF", "toolu_F", "failed", T + 2200));
  const payload = w.poll(T + 3000);
  assert.equal(find(payload, "agentK").outcome, "killed");
  assert.equal(find(payload, "agentK").label, "Killed");
  assert.equal(find(payload, "agentK").delivery, "delivered");
  assert.equal(find(payload, "agentF").outcome, "failed");
  assert.equal(find(payload, "agentF").delivery, "unknown");
});

test("prompt_received: confirmed human prompt only, deduplicated by prompt id", () => {
  const w = world();
  const p = parent(w, "proj-a", "s1");
  p.add(human("old", T));
  const base = w.poll(T + 500);
  assert.deepEqual(base.activity.events, [], "opening a session emits nothing");
  assert.equal(base.projects.p0.lastPrompt.promptId, "old");
  const cursor = base.activity.cursor, epoch = base.activity.epoch;
  p.add(
    human("pr2", T + 1000), human("pr2", T + 1100),
    { type: "user", isSidechain: false, promptId: "no-origin", timestamp: iso(T + 1200), message: { content: "PROMPT_SECRET" } },
    { ...human("side", T + 1300), isSidechain: true },
    receipt("x", "toolu_x", "completed", T + 1400),
    dequeue(T + 1500),
  );
  w.poll(T + 2000);
  w.poll(T + 3000);
  const payload = watchProjects({ roots: w.roots, claudeHome: w.home, now: T + 4000, activity: w.activity, listWorktrees: () => [], since: cursor, epoch });
  assert.deepEqual(types(payload), ["prompt_received:pr2"]);
});

test("restart and reconnect return current state without duplicate events", () => {
  const w = world();
  const p = parent(w, "proj-a", "s1");
  p.add(human("pr1", T), launch("toolu_A", T + 10, true), ack("toolu_A", "agentA", T + 20));
  p.child("agentA", { toolUseId: "toolu_A", endTurn: true, mtime: T + 100 });
  p.add(enqueue("agentA", "toolu_A", "completed", T + 110), receipt("agentA", "toolu_A", "completed", T + 120));
  const before = w.poll(T + 1000);
  const restarted = new AgentActivity();
  const after = w.poll(T + 4000, restarted);
  assert.deepEqual(after.activity.events, []);
  assert.notEqual(after.activity.epoch, before.activity.epoch);
  assert.deepEqual(agentsOf(after), agentsOf(before));
  // A viewer holding the old epoch/cursor gets state, not a replay.
  const reconnect = watchProjects({ roots: w.roots, claudeHome: w.home, now: T + 5000, activity: restarted, listWorktrees: () => [], since: before.activity.cursor, epoch: before.activity.epoch });
  assert.deepEqual(reconnect.activity.events, []);
  // New activity after the restart is reported exactly once.
  p.add(human("pr9", T + 6000));
  const live = w.poll(T + 6500, restarted);
  assert.deepEqual(live.activity.events, [], "no since: the cursor advances but events are not replayed");
  assert.equal(live.activity.cursor, 1);
  const delta = watchProjects({ roots: w.roots, claudeHome: w.home, now: T + 7000, activity: restarted, listWorktrees: () => [], since: 0, epoch: restarted.epoch });
  assert.deepEqual(types(delta), ["prompt_received:pr9"]);
});

test("concurrent sessions stay separate in one project and across projects", () => {
  const w = world(["proj-a", "proj-b"]);
  const s1 = parent(w, "proj-a", "s1"), s2 = parent(w, "proj-a", "s2"), s3 = parent(w, "proj-b", "s3");
  s1.add(launch("toolu_1", T, true), ack("toolu_1", "agent1", T + 10));
  s2.add(launch("toolu_2", T, true), ack("toolu_2", "agent2", T + 10));
  s3.add(launch("toolu_3", T, true), ack("toolu_3", "agent3", T + 10));
  s1.child("agent1", { toolUseId: "toolu_1", mtime: T + 100 });
  s2.child("agent2", { toolUseId: "toolu_2", mtime: T + 100 });
  s3.child("agent3", { toolUseId: "toolu_3", mtime: T + 100 });
  const base = w.poll(T + 1000);
  assert.deepEqual(agentsOf(base, "p0").map((a) => [a.agentId, a.parentSessionId]).sort(), [["agent1", "s1"], ["agent2", "s2"]]);
  assert.deepEqual(agentsOf(base, "p1").map((a) => [a.agentId, a.parentSessionId]), [["agent3", "s3"]]);
  s1.add(human("p1", T + 1500));
  s2.add(enqueue("agent2", "toolu_2", "completed", T + 1600), receipt("agent2", "toolu_2", "completed", T + 1700));
  s2.child("agent2", { toolUseId: "toolu_2", endTurn: true, mtime: T + 1600 });
  const payload = watchProjects({ roots: w.roots, claudeHome: w.home, now: T + 2000, activity: w.activity, listWorktrees: () => [], since: base.activity.cursor, epoch: base.activity.epoch });
  assert.equal(find(payload, "agent1").state, "running");
  assert.equal(find(payload, "agent2").delivery, "delivered");
  assert.equal(find(payload, "agent3", "p1").state, "running");
  const events = payload.activity.events;
  assert.ok(events.every((event) => (event.sessionId === "s1" && event.project === "p0") || (event.sessionId === "s2" && event.project === "p0")));
  assert.deepEqual(events.map((e) => `${e.sessionId}:${e.type}`).sort(), ["s1:prompt_received", "s2:child_delivered", "s2:child_finished"].sort());
});

test("partial lines and truncation never throw or duplicate", () => {
  const w = world();
  const p = parent(w, "proj-a", "s1");
  p.add(human("pr1", T));
  const base = w.poll(T + 100);
  const full = line(human("pr2", T + 200));
  appendFileSync(p.file, full.slice(0, 40)); // half a record
  assert.deepEqual(types(watchProjects({ roots: w.roots, claudeHome: w.home, now: T + 300, activity: w.activity, listWorktrees: () => [], since: base.activity.cursor, epoch: base.activity.epoch })), []);
  appendFileSync(p.file, full.slice(40));
  const done = watchProjects({ roots: w.roots, claudeHome: w.home, now: T + 400, activity: w.activity, listWorktrees: () => [], since: base.activity.cursor, epoch: base.activity.epoch });
  assert.deepEqual(types(done), ["prompt_received:pr2"]);
  truncateSync(p.file, 10);
  assert.doesNotThrow(() => w.poll(T + 500));
  p.add(human("pr3", T + 600));
  const again = watchProjects({ roots: w.roots, claudeHome: w.home, now: T + 700, activity: w.activity, listWorktrees: () => [], since: done.activity.cursor, epoch: done.activity.epoch });
  assert.deepEqual(types(again), []);
});

test("payload carries ids, enums and timestamps only: no prompts, reports, commands or paths", () => {
  const w = world();
  const p = parent(w, "proj-a", "s1");
  p.add(human("pr1", T), launch("toolu_A", T + 10, true), ack("toolu_A", "agentA", T + 20), bashLaunch("toolu_bash", T + 30));
  p.child("agentA", { toolUseId: "toolu_A", mtime: T + 100 });
  const base = w.poll(T + 1000);
  p.add(human("pr2", T + 1500), enqueue("agentA", "toolu_A", "completed", T + 1600), receipt("agentA", "toolu_A", "completed", T + 1700));
  p.child("agentA", { toolUseId: "toolu_A", endTurn: true, mtime: T + 1600 });
  const payload = watchProjects({ roots: w.roots, claudeHome: w.home, now: T + 2000, activity: w.activity, listWorktrees: () => [], since: base.activity.cursor, epoch: base.activity.epoch });
  const text = JSON.stringify(payload);
  for (const secret of SECRETS) assert.ok(!text.includes(secret), secret);
  assert.ok(!text.includes(w.home) && !text.includes("subagents") && !text.includes("secret\\\\path"));
  assert.deepEqual(Object.keys(find(payload, "agentA")).sort(), [
    "agentId", "agentType", "deliveredAt", "delivery", "endedAt", "label", "lastActivityAt", "mode", "outcome", "parentSessionId", "startedAt", "state",
  ]);
});

test("endpoint: additive payload, since/epoch query, still loopback-only GET", async () => {
  const w = world();
  const p = parent(w, "proj-a", "s1");
  p.add(human("pr1", T));
  let handler;
  sessionWatch({ roots: w.roots, claudeHome: w.home, now: T + 1000, activity: w.activity, listWorktrees: () => [] })
    .configureServer({ middlewares: { use: (_, callback) => { handler = callback; } } });
  const call = (url, remoteAddress = "127.0.0.1") => new Promise((resolve) => {
    const request = Object.assign(Readable.from([]), { url, method: "GET", socket: { remoteAddress }, headers: { host: "127.0.0.1:4173" } });
    handler(request, { writeHead: (code) => { request.code = code; }, end: (body) => resolve({ code: request.code, body: JSON.parse(body) }) });
  });
  const first = await call("/");
  assert.equal(first.code, 200);
  assert.deepEqual(first.body.activity.events, []);
  assert.ok(Array.isArray(first.body.projects.p0.agents));
  p.add(human("pr2", T + 2000));
  const query = `/?since=${first.body.activity.cursor}&epoch=${first.body.activity.epoch}`;
  const next = await call(query);
  assert.deepEqual(next.body.activity.events.map((event) => event.promptId), ["pr2"]);
  assert.deepEqual((await call(`/?since=0&epoch=ffffffffffff`)).body.activity.events, [], "unknown epoch: state only");
  assert.deepEqual((await call("/?since=abc")).body.activity.events, [], "malformed cursor is ignored");
  assert.equal((await call("/", "192.168.1.10")).code, 403);
});

test("receipt must carry both ids: missing or conflicting ids never deliver; enqueue gives outcome only", () => {
  const w = world();
  const p = parent(w, "proj-a", "s1");
  p.add(launch("toolu_A", T, true), ack("toolu_A", "agentA", T + 100));
  p.child("agentA", { toolUseId: "toolu_A", endTurn: true, mtime: T + 500 });
  w.poll(T + 1000);
  const cursor = w.activity.cursor(), epoch = w.activity.epoch;
  const raw = (inner, at) => ({ type: "user", isSidechain: false, promptId: "n1", timestamp: iso(at), origin: { kind: "task-notification", producer: "session-task", runId: "r" }, message: { content: `<task-notification>${inner}<status>completed</status></task-notification>` } });
  p.add(
    raw("<tool-use-id>toolu_A</tool-use-id>", T + 1100), // task-id missing
    raw("<task-id>agentA</task-id>", T + 1200), // tool-use-id missing
    raw("<task-id>agentOther</task-id><tool-use-id>toolu_A</tool-use-id>", T + 1300), // agent conflicts
    raw("<task-id>agentA</task-id><tool-use-id>toolu_Q</tool-use-id>", T + 1400), // tool use unknown
  );
  const bad = w.poll(T + 2000);
  assert.equal(find(bad, "agentA").delivery, "unknown");
  assert.equal(find(bad, "agentA").outcome, "pending", "an invalid receipt does not even set the outcome");
  p.add(enqueue("agentA", "toolu_A", "failed", T + 2100));
  const enq = w.poll(T + 3000);
  assert.equal(find(enq, "agentA").outcome, "failed");
  assert.equal(find(enq, "agentA").delivery, "unknown");
  p.add(receipt("agentA", "toolu_A", "failed", T + 3100));
  assert.equal(find(w.poll(T + 4000), "agentA").delivery, "delivered");
  assert.ok(!types(watchProjects({ roots: w.roots, claudeHome: w.home, now: T + 4100, activity: w.activity, listWorktrees: () => [], since: cursor, epoch })).some((t) => t.includes("completed")));
});

test("a foreground result whose agentId conflicts with the known child is rejected", () => {
  const w = world();
  const p = parent(w, "proj-a", "s1");
  p.add(launch("toolu_B", T, false));
  p.child("agentB", { toolUseId: "toolu_B", shape: "foreground", mtime: T + 100 });
  w.poll(T + 1000);
  p.add(fgResult("toolu_B", "agentIntruder", T + 1500), fgResult("toolu_B", "../escape", T + 1600));
  const rejected = find(w.poll(T + 2000), "agentB");
  assert.equal(rejected.state, "running");
  assert.equal(rejected.delivery, "unknown");
  p.add(fgResult("toolu_B", "agentB", T + 2500));
  const accepted = find(w.poll(T + 3000), "agentB");
  assert.equal(accepted.outcome, "completed");
  assert.equal(accepted.delivery, "delivered");
});

test("end_turn alone is stopped/pending, becomes unknown when stale, and is never success", () => {
  const w = world();
  const p = parent(w, "proj-a", "s1");
  p.add(launch("toolu_A", T, true), ack("toolu_A", "agentA", T + 100));
  p.child("agentA", { toolUseId: "toolu_A", endTurn: true, finished: true, mtime: T + 200 });
  const base = w.poll(T + 1000);
  assert.equal(find(base, "agentA").state, "stopped");
  assert.equal(find(base, "agentA").outcome, "pending");
  const stale = w.poll(T + 200 + STALE_MS + 5000);
  assert.equal(find(stale, "agentA").outcome, "unknown");
  assert.notEqual(find(stale, "agentA").outcome, "completed");
});

test("an ended child awaiting its receipt stays observed after its parent drops out of the newest five", () => {
  const w = world();
  const p = parent(w, "proj-a", "s0");
  p.add(launch("toolu_A", T, true), ack("toolu_A", "agentA", T + 100));
  p.child("agentA", { toolUseId: "toolu_A", endTurn: true, mtime: T + 200 });
  p.add(enqueue("agentA", "toolu_A", "completed", T + 300));
  utimesSync(p.file, new Date(T), new Date(T));
  w.poll(T + 1000);
  const newer = ["s1", "s2", "s3", "s4", "s5"].map((id, index) => {
    const q = parent(w, "proj-a", id);
    q.add(human(`h${index}`, T + 2000));
    utimesSync(q.file, new Date(T + 5000 + index), new Date(T + 5000 + index));
    return q;
  });
  assert.equal(newer.length, 5);
  const dropped = w.poll(T + 20000);
  assert.equal(find(dropped, "agentA").delivery, "unknown");
  p.add(receipt("agentA", "toolu_A", "completed", T + 21000));
  const delivered = w.poll(T + 22000);
  assert.equal(find(delivered, "agentA").delivery, "delivered", "receipt still read although s0 is no longer in the newest five");
});

test("events replay needs the current epoch and a cursor the buffer still covers", () => {
  const a = new AgentActivity();
  for (let i = 0; i < 250; i++) a.push("prompt_received", "p0", { sessionId: "s", promptId: `p${i}` });
  assert.deepEqual(a.eventsSince(0, a.epoch), [], "cursor older than the buffer: snapshot only");
  assert.deepEqual(a.eventsSince(49, a.epoch), []);
  assert.equal(a.eventsSince(50, a.epoch).length, 200);
  assert.deepEqual(a.eventsSince(250, a.epoch), []);
  assert.deepEqual(a.eventsSince(260, a.epoch), [], "cursor from the future");
  assert.deepEqual(a.eventsSince(100, undefined), [], "missing epoch");
  assert.deepEqual(a.eventsSince(100, "ffffffffffff"), [], "foreign epoch");
});

test("file rebases are silent: truncation and a large jump emit nothing", () => {
  const w = world();
  const p = parent(w, "proj-a", "s1");
  p.add(human("pr1", T), launch("toolu_A", T + 10, true), ack("toolu_A", "agentA", T + 20));
  p.child("agentA", { toolUseId: "toolu_A", mtime: T + 100 });
  const base = w.poll(T + 1000);
  const cursor = base.activity.cursor, epoch = base.activity.epoch;
  const delta = (at) => watchProjects({ roots: w.roots, claudeHome: w.home, now: at, activity: w.activity, listWorktrees: () => [], since: cursor, epoch });
  // Truncate and rewrite with different content: state rebuilt, no events replayed.
  writeFileSync(p.file, line(human("pr1", T)) + line(launch("toolu_A", T + 10, true)) + line(ack("toolu_A", "agentA", T + 20)));
  truncateSync(p.file, 120);
  assert.deepEqual(delta(T + 2000).activity.events, []);
  assert.ok(find(delta(T + 2100), "agentA"), "child rediscovered from its meta without a child_started event");
  assert.deepEqual(delta(T + 2200).activity.events, []);
  // Jump of more than 1 MiB: re-based on the tail, silent.
  appendFileSync(p.file, "\n" + (line({ type: "system", note: "x".repeat(1000) })).repeat(1200) + line(human("late", T + 3000)));
  assert.deepEqual(delta(T + 4000).activity.events, []);
  p.add(human("after", T + 5000));
  assert.deepEqual(types(delta(T + 6000)), ["prompt_received:after"]);
});

test("ids are validated before use; agent types are known or generic", () => {
  const w = world();
  const p = parent(w, "proj-a", "s1");
  p.add(launch("../evil", T, true), launch("toolu_A", T + 10, true), ack("toolu_A", "agentA", T + 20), launch("toolu_G", T + 30, true), ack("toolu_G", "agentG", T + 40));
  p.child("agentA", { toolUseId: "toolu_A", mtime: T + 100 });
  const dir = join(w.home, "projects", slug("proj-a"), "s1", "subagents");
  writeFileSync(join(dir, "agent-agentG.meta.json"), JSON.stringify({ agentType: "<script>alert(1)</script>", toolUseId: "toolu_G", requestShape: "background", finished: false }));
  writeFileSync(join(dir, "agent-agentG.jsonl"), line({ type: "user", isSidechain: true, timestamp: iso(T) }));
  utimesSync(join(dir, "agent-agentG.jsonl"), new Date(T + 100), new Date(T + 100));
  writeFileSync(join(dir, "agent-bad.meta.json"), JSON.stringify({ agentType: "Explore", toolUseId: "../x" }));
  writeFileSync(join(dir, "agent-bad.jsonl"), line({ type: "user", isSidechain: true, timestamp: iso(T) }));
  utimesSync(join(dir, "agent-bad.jsonl"), new Date(T + 100), new Date(T + 100));
  p.add({ type: "user", isSidechain: false, promptId: "../p", timestamp: iso(T + 50), origin: { kind: "human" }, message: { content: "PROMPT_SECRET" } });
  // A session transcript whose file name is not a safe id is not tracked at all.
  const odd = join(w.home, "projects", slug("proj-a"), "a.b.jsonl");
  writeFileSync(odd, line(human("pr9", T)));
  const base = w.poll(T + 1000);
  assert.equal(find(base, "agentA").agentType, "Explore");
  assert.equal(find(base, "agentG").agentType, "agent");
  assert.ok(agentsOf(base).every((agent) => agent.parentSessionId === "s1" && /^[A-Za-z0-9_-]+$/.test(agent.agentId)));
  assert.equal(base.projects.p0.lastPrompt, null);
  assert.ok(!JSON.stringify(base).includes("script") && !JSON.stringify(base).includes("../"));
});

test("a session file that appears after the first poll announces fresh prompts; an old one stays silent", () => {
  const w = world();
  const base = w.poll(T);
  const cursor = base.activity.cursor, epoch = base.activity.epoch;
  const fresh = parent(w, "proj-a", "s-new");
  fresh.add(human("pNew", T + 1000), launch("toolu_N", T + 1100, true), ack("toolu_N", "agentN", T + 1200));
  fresh.child("agentN", { toolUseId: "toolu_N", mtime: T + 1300 });
  const old = parent(w, "proj-a", "s-old"); // e.g. an old session reopened: its prompt is not news
  old.add(human("pOld", T - 10 * 60000));
  const delta = watchProjects({ roots: w.roots, claudeHome: w.home, now: T + 2000, activity: w.activity, listWorktrees: () => [], since: cursor, epoch });
  assert.deepEqual(types(delta), ["prompt_received:pNew", "child_started:agentN"]);
  assert.equal(find(delta, "agentN").state, "running");
});
