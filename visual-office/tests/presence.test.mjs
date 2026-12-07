import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { desiredStates, feedRows, isWatchPayload } from "../src/presence.ts";

const rooms = [{ id: "beta", sol: "sol-lab" }, { id: "alpha", sol: "sol-web" }, { id: "delta", sol: "sol-game" }];
const workers = ["deepseek-01", "deepseek-02"];
const empty = () => ({ projects: { beta: { claude: { active: false }, delegations: [] },
  alpha: { claude: { active: false }, delegations: [] }, delta: { claude: { active: false }, delegations: [] } } });
const item = (over) => ({ id: "t1", target: "sol", label: "x", state: "running", startedAt: "2026-11-11T03:00:00Z", ...over });

test("with no activity every character goes to the lounge", () => {
  const desired = desiredStates(empty(), rooms, workers);
  assert.ok(Object.values(desired).every((state) => state === "idle"));
  assert.deepEqual(Object.keys(desired).sort(), ["claude", "deepseek-01", "deepseek-02", "gemini", "sol-game", "sol-lab", "sol-web"]);
});

test("Claude works while any project is active; Sol works only in the room that delegates to it", () => {
  const payload = empty();
  payload.projects.alpha.claude.active = true;
  payload.projects.alpha.delegations = [item()];
  const desired = desiredStates(payload, rooms, workers);
  assert.equal(desired.claude, "working");
  assert.equal(desired["sol-web"], "working");
  assert.equal(desired["sol-lab"], "idle");
  assert.equal(desired["sol-game"], "idle");
});

test("an ended delegation leaves its target idle; gemini and DeepSeek workers follow running counts", () => {
  const payload = empty();
  payload.projects.beta.delegations = [item({ state: "ended", ok: true, endedAt: "2026-11-11T03:01:00Z" }),
    item({ id: "g", target: "gemini" }), item({ id: "d1", target: "deepseek" })];
  payload.projects.delta.delegations = [item({ id: "d2", target: "deepseek" }), item({ id: "d3", target: "deepseek" })];
  const desired = desiredStates(payload, rooms, workers);
  assert.equal(desired["sol-lab"], "idle");
  assert.equal(desired.gemini, "working");
  assert.equal(desired["deepseek-01"], "working");
  assert.equal(desired["deepseek-02"], "working");
  payload.projects.delta.delegations = [];
  assert.equal(desiredStates(payload, rooms, workers)["deepseek-02"], "idle");
});

test("two simultaneous projects give two independent feed rows, newest first, with honest outcomes", () => {
  const payload = empty();
  payload.projects.beta.delegations = [item({ id: "a", startedAt: "2026-11-11T03:00:00Z" })];
  payload.projects.delta.delegations = [item({ id: "b", target: "deepseek", state: "ended", ok: false,
    startedAt: "2026-11-11T03:01:00Z", endedAt: "2026-11-11T03:02:00Z" }),
  item({ id: "c", target: "gemini", state: "ended", startedAt: "2026-11-11T02:00:00Z", endedAt: "2026-11-11T02:05:00Z" })];
  const rows = feedRows(payload);
  assert.deepEqual(rows.map((row) => [row.id, row.project, row.outcome]), [["b", "delta", "failed"], ["a", "beta", "running"], ["c", "delta", "ended"]]);
  assert.equal(feedRows(payload, 1).length, 1);
  assert.deepEqual(Object.keys(rows[0]).sort(), ["at", "id", "label", "outcome", "project", "target"]);
});

test("payload guard rejects anything that is not the watch shape", () => {
  assert.equal(isWatchPayload(empty()), true);
  for (const bad of [null, {}, { projects: null }, { projects: { beta: {} } }, { projects: { beta: { claude: { active: 1 }, delegations: [] } } }, "x"]) {
    assert.equal(isWatchPayload(bad), false);
  }
});

test("the board polls the watch endpoint through the shared feed with GET only", () => {
  const feed = readFileSync(new URL("../src/watch-feed.ts", import.meta.url), "utf8");
  assert.match(feed, /fetchImpl\("\/__izu\/watch"/);
  assert.doesNotMatch(feed, /method:\s*"(POST|PUT|DELETE)"/);
  assert.match(feed, /officeSnapshot/);
  const board = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8");
  assert.doesNotMatch(board, /method:\s*"(POST|PUT|DELETE)"/);
});

test("the RelayDock root (hub room) makes Claude work but never wakes a project Sol or Gemini", () => {
  const payload = empty();
  payload.projects.relay = { claude: { active: true }, delegations: [item(), item({ id: "g", target: "gemini" }), item({ id: "d", target: "deepseek" })] };
  assert.equal(isWatchPayload(payload), true);
  const desired = desiredStates(payload, rooms, workers);
  assert.equal(desired.claude, "working");
  assert.deepEqual(["sol-lab", "sol-web", "sol-game", "gemini"].map((id) => desired[id]), ["idle", "idle", "idle", "idle"]);
  assert.equal(desired["deepseek-01"], "working");
  assert.equal(feedRows(payload)[0].project, "relay");
});

test("per-project Claude is present only for the project with an active session", async () => {
  const { claudePresence } = await import("../src/presence.ts");
  const payload = empty();
  payload.projects.alpha.claude.active = true;
  payload.projects.relay = { claude: { active: true }, delegations: [] };
  assert.deepEqual(claudePresence(payload, rooms), { "claude-beta": false, "claude-alpha": true, "claude-delta": false });
});

import { ActivityCues, agentBoard } from "../src/presence.ts";

const agent = (over) => ({ agentId: "a1", parentSessionId: "s1", agentType: "Explore", mode: "background", state: "running", outcome: null,
  label: null, startedAt: "2026-11-15T10:00:00Z", lastActivityAt: null, endedAt: null, delivery: "unknown", deliveredAt: null, ...over });
const withAgents = (agents, activity) => {
  const payload = empty();
  payload.observedAt = "2026-11-15T10:00:30Z";
  payload.projects.alpha.agents = agents;
  if (activity) payload.activity = activity;
  return payload;
};
const ids = ["beta", "alpha", "delta"];

test("agent board: 3 per room with +N, active first, grouped by parent session, pending is not success", () => {
  const agents = [
    agent({ agentId: "a1", startedAt: "2026-11-15T10:00:01Z" }),
    agent({ agentId: "a2", startedAt: "2026-11-15T10:00:02Z", state: "stopped", outcome: "pending" }),
    agent({ agentId: "a3", startedAt: "2026-11-15T10:00:03Z", parentSessionId: "s0" }),
    agent({ agentId: "a4", startedAt: "2026-11-15T10:00:04Z", state: "ended", outcome: "completed", delivery: "delivered" }),
    agent({ agentId: "a5", startedAt: "2026-11-15T10:00:05Z", state: "ended", outcome: "killed" }),
  ];
  const [beta, alpha] = agentBoard(withAgents(agents), rooms);
  assert.deepEqual(beta.workers, []);
  assert.equal(alpha.workers.length, 3);
  assert.equal(alpha.overflow, 2);
  assert.deepEqual(alpha.workers.map((w) => w.agentId), ["a3", "a1", "a2"]); // active only, session s0 before s1
  const pending = alpha.workers.find((w) => w.agentId === "a2");
  assert.equal(pending.status, "pending");
  assert.equal(pending.text, "Pending");
  assert.notEqual(pending.status, "completed");
  assert.equal(agentBoard(withAgents([agent({ state: "ended", outcome: "killed" })]), rooms)[1].workers[0].text, "Killed");
});

test("cues: nothing on first load or a new epoch; handoff once per fresh prompt; report only for a verified delivery", () => {
  const tracker = new ActivityCues();
  const prompt = { seq: 1, type: "prompt_received", project: "alpha", sessionId: "s1", promptId: "p1", at: "2026-11-15T10:00:29Z" };
  const first = withAgents([agent()], { epoch: "e1", cursor: 1, events: [prompt] });
  assert.deepEqual(tracker.accept(first, ids), [], "first load: baseline only, even if events are present");
  assert.equal(tracker.query(), "?since=1&epoch=e1");
  const stopped = withAgents([agent({ state: "stopped", outcome: "pending" })], { epoch: "e1", cursor: 2, events: [{ seq: 2, type: "child_stopped", project: "alpha", sessionId: "s1", agentId: "a1", at: "2026-11-15T10:00:29Z" }] });
  assert.deepEqual(tracker.accept(stopped, ids), [], "stop is not a report-back");
  const fresh = withAgents([agent()], { epoch: "e1", cursor: 3, events: [{ seq: 3, type: "prompt_received", project: "alpha", sessionId: "s1", promptId: "p2", at: "2026-11-15T10:00:29Z" }] });
  assert.deepEqual(tracker.accept(fresh, ids).map((cue) => cue.kind), ["handoff"]);
  assert.deepEqual(tracker.accept(fresh, ids), [], "the same event is never played twice");
  const mismatch = withAgents([agent({ delivery: "unknown" })], { epoch: "e1", cursor: 4, events: [{ seq: 4, type: "child_delivered", project: "alpha", sessionId: "s1", agentId: "a1", at: "2026-11-15T10:00:29Z" }] });
  assert.deepEqual(tracker.accept(mismatch, ids), [], "delivery not present in the snapshot: no cue");
  const delivered = withAgents([agent({ delivery: "delivered", state: "ended", outcome: "completed" })], { epoch: "e1", cursor: 5, events: [{ seq: 5, type: "child_delivered", project: "alpha", sessionId: "s1", agentId: "a1", at: "2026-11-15T10:00:29Z" }] });
  assert.deepEqual(tracker.accept(delivered, ids).map((cue) => [cue.kind, cue.room]), [["report", "alpha"]]);
  const restarted = withAgents([agent()], { epoch: "e2", cursor: 0, events: [] });
  assert.deepEqual(tracker.accept(restarted, ids), []);
  assert.equal(tracker.query(), "?since=0&epoch=e2");
  const old = withAgents([agent()], { epoch: "e2", cursor: 1, events: [{ seq: 1, type: "prompt_received", project: "alpha", sessionId: "s1", promptId: "p3", at: "2026-11-15T09:00:00Z" }] });
  assert.deepEqual(tracker.accept(old, ids), [], "an event older than 20 s is stale and is not replayed as a cue");
  assert.deepEqual(new ActivityCues().accept(empty(), ids), [], "a server without activity data is ignored");
});

test("handoff cues carry the parent session and prompt id so visits can be keyed per prompt", () => {
  const tracker = new ActivityCues();
  const at = "2026-11-15T10:00:29Z";
  tracker.accept(withAgents([], { epoch: "e1", cursor: 0, events: [] }), ids);
  const two = withAgents([], { epoch: "e1", cursor: 2, events: [
    { seq: 1, type: "prompt_received", project: "alpha", sessionId: "s1", promptId: "p1", at },
    { seq: 2, type: "prompt_received", project: "alpha", sessionId: "s2", promptId: "p2", at },
  ] });
  assert.deepEqual(tracker.accept(two, ids).map((cue) => [cue.room, cue.sessionId, cue.promptId]), [["alpha", "s1", "p1"], ["alpha", "s2", "p2"]]);
});
