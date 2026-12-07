import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AgentActivity } from "../agent-activity.mjs";
import { CodexActivity } from "../codex-activity.mjs";
import { watchProjects } from "../session-watch.mjs";
import { officeSnapshot } from "../src/office-snapshot.ts";

// Failures are injected at the OS boundary only: openSync fails with EACCES for chosen paths, so the real
// adapters (session-watch, agent-activity, codex-activity) run their own catch blocks. No observe() is mocked.
const realOpen = fs.openSync;
function lock(...needles) {
  fs.openSync = (path, ...rest) => {
    if (needles.some((needle) => String(path).includes(needle))) throw Object.assign(new Error("EACCES: " + path), { code: "EACCES" });
    return realOpen(path, ...rest);
  };
  syncBuiltinESMExports();
}
const realStat = fs.statSync;
function denyStat(...needles) {
  fs.statSync = (path, ...rest) => {
    if (needles.some((needle) => String(path).includes(needle))) throw Object.assign(new Error("EACCES: " + path), { code: "EACCES" });
    return realStat(path, ...rest);
  };
  syncBuiltinESMExports();
}
function unlock() { fs.openSync = realOpen; fs.statSync = realStat; syncBuiltinESMExports(); }
test.afterEach(unlock);

const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const line = (record) => JSON.stringify(record) + "\n";
const slug = (root) => root.replace(/[^a-z0-9_-]/gi, "-");
const touch = (file, at) => utimesSync(file, new Date(at), new Date(at));
const KEYS = ["beta", "alpha", "delta"];
const ROOTS = new Map([["beta", "beta-project"], ["alpha", "alpha-project"], ["delta", "delta-project"]]);
const SESSION = "20000000-0000-4000-8000-000000000001";
const CODEX_ID = "0a1b2c3d-0000-4000-8000-0000000000aa";

function world() {
  const claudeHome = mkdtempSync(join(tmpdir(), "izu-partial-claude-"));
  const codexHome = mkdtempSync(join(tmpdir(), "izu-partial-codex-"));
  const activity = new AgentActivity();
  const codex = new CodexActivity(activity, { home: codexHome });
  const day = new Date(NOW);
  const codexDir = join(codexHome, "sessions", String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
  mkdirSync(codexDir, { recursive: true });
  return { claudeHome, codexHome, activity, codex, codexDir, poll: () => watchProjects({ roots: ROOTS, claudeHome, now: NOW, activity, codex, listWorktrees: () => [] }) };
}

// A Claude session of beta with subagent files; `agentId` children are running (fresh, no end signal).
function claude(w, root = "beta-project") {
  const dir = join(w.claudeHome, "projects", slug(root));
  mkdirSync(join(dir, SESSION, "subagents"), { recursive: true });
  const parent = join(dir, `${SESSION}.jsonl`);
  writeFileSync(parent, line({ type: "user", timestamp: iso(NOW), origin: { kind: "human" }, promptId: "p1", message: { content: "x" } }));
  touch(parent, NOW);
  const sub = join(dir, SESSION, "subagents");
  return {
    dir, parent,
    child(agentId) {
      const base = join(sub, `agent-${agentId}`);
      writeFileSync(`${base}.meta.json`, JSON.stringify({ agentType: "Explore", toolUseId: `toolu_${agentId}`, requestShape: "background", finished: false }));
      writeFileSync(`${base}.jsonl`, line({ type: "assistant", isSidechain: true, timestamp: iso(NOW), message: { stop_reason: "tool_use" } }));
      touch(`${base}.jsonl`, NOW);
    },
  };
}

const beta = (payload) => officeSnapshot(payload, 0, KEYS).desks.beta;

test("P1: an unreadable subagent identity file hides a worker: partial, not a verified zero", () => {
  const w = world();
  const session = claude(w);
  session.child("agentB");
  touch(session.parent, NOW - 600000); // an idle session, so only the worker count can make the room busy
  lock("agent-agentB.meta.json"); // the identity file cannot be read
  const payload = w.poll();
  assert.deepEqual(payload.projects.beta.agents, [], "the hidden worker is not listed");
  assert.deepEqual(payload.projects.beta.partial, ["agents"]);
  const desk = beta(payload);
  assert.equal(desk.state, "partial");
  assert.equal(desk.workers, null, "unknown, not 0");
  assert.equal(desk.atLeast, undefined);
  assert.equal(JSON.stringify(payload).includes(w.claudeHome), false, "no path or raw error text in the payload");
  assert.equal(JSON.stringify(payload).includes("EISDIR"), false);
});

test("P2: one readable running worker plus one unreadable one is a lower bound, not an exact count", () => {
  const w = world();
  const session = claude(w);
  session.child("agentA");
  session.child("agentB");
  lock("agent-agentB.meta.json");
  const payload = w.poll();
  assert.equal(payload.projects.beta.agents.filter((agent) => agent.state === "running").length, 1);
  assert.deepEqual(payload.projects.beta.partial, ["agents"]);
  const desk = beta(payload);
  assert.equal(desk.state, "running", "positive activity is proven");
  assert.equal(desk.workers, 1);
  assert.deepEqual(desk.atLeast, { workers: true, delegations: false });
  for (const id of ["alpha", "delta"]) assert.equal("partial" in payload.projects[id], false, id + " keeps updating");
});

test("P3: the same world with every file readable is an exact count and carries no marker", () => {
  const w = world();
  const session = claude(w);
  session.child("agentA");
  session.child("agentB");
  const payload = w.poll();
  assert.equal("partial" in payload.projects.beta, false);
  const desk = beta(payload);
  assert.equal(desk.workers, 2);
  assert.equal(desk.atLeast, undefined);
});

test("P4: an unreadable Codex rollout makes the worker count incomplete next to a healthy Claude worker", () => {
  const w = world();
  claude(w).child("agentA");
  writeFileSync(join(w.codexDir, `rollout-2026-11-15T17-00-00-${CODEX_ID}.jsonl`), line({ type: "session_meta" }));
  lock(CODEX_ID); // a rollout whose first line cannot be read
  const payload = w.poll();
  assert.deepEqual(payload.projects.beta.partial, ["agents"]);
  const desk = beta(payload);
  assert.equal(desk.state, "running");
  assert.deepEqual(desk.atLeast, { workers: true, delegations: false });
  // Codex rollouts carry no project until read, so every room's agent count is incomplete, never a verified zero.
  assert.equal(officeSnapshot(payload, 0, KEYS).desks.alpha.workers, null);
  assert.equal(officeSnapshot(payload, 0, KEYS).desks.alpha.state, "partial");
});

test("P5: a Codex home that was never used, or whose day folder is missing, is normal", () => {
  const w = world();
  const never = new CodexActivity(w.activity, { home: join(w.codexHome, "does-not-exist") });
  const payload = watchProjects({ roots: ROOTS, claudeHome: w.claudeHome, now: NOW, activity: w.activity, codex: never, listWorktrees: () => [] });
  for (const id of KEYS) assert.equal("partial" in payload.projects[id], false, id);
  const quietRoles = { neon: { active: false }, claude: { active: false, workers: 0 }, codex: { active: false, workers: 0 } };
  const { lanes, ...desk } = officeSnapshot(payload, 0, KEYS).desks.alpha;
  assert.deepEqual(lanes.map(({ id, kind, status }) => ({ id, kind, status })), [
    { id: "neon", kind: "core", status: "quiet" },
    { id: "claude", kind: "core", status: "quiet" },
    { id: "codex", kind: "core", status: "quiet" },
  ]);
  assert.deepEqual(desk, { state: "quiet", recent: false, workers: 0, delegations: 0, roles: quietRoles });
});

test("P6: a failure heals: once the unreadable path is gone the marker goes away", () => {
  const w = world();
  const bad = join(w.codexDir, `rollout-2026-11-15T17-00-00-${CODEX_ID}.jsonl`);
  writeFileSync(bad, line({ type: "session_meta" }));
  lock(CODEX_ID);
  assert.equal("partial" in w.poll().projects.alpha, true);
  rmSync(bad);
  w.codex.scanAt = -Infinity; // skip the scan cache
  assert.equal("partial" in w.poll().projects.alpha, false);
});

test("P7: a healthy running delegation plus an unreadable transcript is a delegation lower bound", () => {
  const w = world();
  const dir = join(w.claudeHome, "projects", slug("beta-project"));
  mkdirSync(dir, { recursive: true });
  const live = join(dir, "live.jsonl");
  writeFileSync(live, line({ type: "assistant", timestamp: iso(NOW), cwd: "C:\\fixture", sessionId: SESSION, message: { content: [{ type: "tool_use", id: "d1", name: "Bash", input: { command: "codex exec \"\nTASK: build\nbody\"", description: "delegate" } }] } }));
  touch(live, NOW);
  writeFileSync(join(dir, "broken.jsonl"), "{}" + String.fromCharCode(10));
  touch(join(dir, "broken.jsonl"), NOW - 1000);
  lock("broken.jsonl"); // listed as a transcript, unreadable as one
  const payload = w.poll();
  assert.ok(payload.projects.beta.partial.includes("transcripts"));
  const desk = beta(payload);
  assert.equal(desk.state, "running");
  assert.equal(desk.delegations, 1);
  assert.equal(desk.atLeast.delegations, true);
});

// Codex scan bookkeeping: each poll re-lists today's folder, so the scan cache is reset between polls.
function codexPoll(w) { w.codex.scanAt = -Infinity; return w.poll(); }
const rolloutPath = (w, id = CODEX_ID) => join(w.codexDir, `rollout-2026-11-15T17-00-00-${id}.jsonl`);
const codexMeta = (id = CODEX_ID) => line({ timestamp: iso(NOW), type: "session_meta", payload: { id, cwd: "alpha-project", originator: "Codex Desktop", source: "vscode", thread_source: "user" } });

test("P8: an indexed rollout that becomes unstattable is partial on that very poll, and recovers", () => {
  const w = world();
  writeFileSync(rolloutPath(w), codexMeta());
  assert.equal("partial" in codexPoll(w).projects.alpha, false, "healthy and indexed");
  denyStat(CODEX_ID); // listed by readdir, but stat is denied
  assert.deepEqual(codexPoll(w).projects.alpha.partial, ["agents"], "partial on the poll where stat fails");
  assert.deepEqual(codexPoll(w).projects.alpha.partial, ["agents"], "and stays partial while it fails");
  unlock();
  assert.equal("partial" in codexPoll(w).projects.alpha, false, "recovers once stat works again");
});

test("P9: a rollout unstattable on first discovery clears once a successful listing no longer shows it", () => {
  const w = world();
  writeFileSync(rolloutPath(w), codexMeta());
  denyStat(CODEX_ID); // never enters the index
  assert.deepEqual(codexPoll(w).projects.alpha.partial, ["agents"]);
  rmSync(rolloutPath(w));
  assert.equal("partial" in codexPoll(w).projects.alpha, false, "same adapter, access still denied, file gone");
});

test("P10: a failed day-folder listing is not proof that its rollouts disappeared", () => {
  const w = world();
  writeFileSync(rolloutPath(w), codexMeta());
  codexPoll(w);
  assert.equal(w.codex.index.size, 1);
  lock(); // no file reads blocked
  fs.readdirSync = ((real) => { const fake = (path, ...rest) => { if (String(path) === w.codexDir) throw Object.assign(new Error("EACCES"), { code: "EACCES" }); return real(path, ...rest); }; fake.real = real; return fake; })(fs.readdirSync);
  syncBuiltinESMExports();
  try {
    const payload = codexPoll(w);
    assert.deepEqual(payload.projects.alpha.partial, ["agents"]);
    assert.equal(w.codex.index.size, 1, "the indexed rollout is kept");
  } finally { fs.readdirSync = fs.readdirSync.real; syncBuiltinESMExports(); }
});
