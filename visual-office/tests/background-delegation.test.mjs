import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { officeSnapshot } from "../src/office-snapshot.ts";
import * as watch from "../session-watch.mjs";

// Synthetic fixture shaped like the real records of the historical Claude -> OpenCode CLI background call
// (see runs/office-rooms/delegation-trace-receipt-2026-11-19.md): a Bash tool_use with run_in_background, a user
// tool_result whose toolUseResult carries backgroundTaskId, and later a user record with origin.kind "task-notification".
// No real transcript is used; the sentinels below must never reach a payload.
const { watchProjects, parseTranscriptTail } = watch;
const ROOTS = new Map(["alpha", "beta", "gamma", "delta", "epsilon", "relay"].map((id) => [id, id + "-project"]));
const SESSION = "20000000-0000-4000-8000-000000000002";
const COMMAND_SENTINEL = "COMMAND_SENTINEL_XYZ";
const SUMMARY_SENTINEL = "SUMMARY_SENTINEL_XYZ";
const PATH_SENTINEL = "C:\\\\fixture\\\\PATH_SENTINEL\\\\out.output";
const TASK = "bf0mxy123";
const iso = (ms) => new Date(ms).toISOString();
const T0 = Date.UTC(2026, 10, 13, 8, 28, 30);
const OPENCODE = `opencode-cli.exe run --model m --agent build --format json "${COMMAND_SENTINEL}"`;

const base = (at, extra) => ({ timestamp: iso(at), sessionId: SESSION, cwd: "C:\\fixture", version: "2.1.321", ...extra });
const launch = (id, at, { command = OPENCODE, background = true, name = "Bash" } = {}) =>
  base(at, { type: "assistant", message: { content: [{ type: "tool_use", id, name, input: { command, timeout: 600000, ...(background ? { run_in_background: true } : {}) } }] } });
const ack = (id, at, { taskId = TASK, isError = false } = {}) =>
  base(at, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: isError, content: "" }] },
    toolUseResult: { stdout: "", stderr: "", interrupted: false, isImage: false, noOutputExpected: true, ...(taskId ? { backgroundTaskId: taskId, backgroundCwdHint: "hint" } : {}) } });
const foregroundResult = (id, at) => base(at, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: false }] }, toolUseResult: { stdout: "STDOUT_SENTINEL", stderr: "", interrupted: false } });
const note = (at, { taskId = TASK, toolUseId = "tu_bg", status = "completed" } = {}) =>
  base(at, { type: "user", origin: { kind: "task-notification", producer: "session-task", runId: "r1" },
    message: { role: "user", content: `<task-notification>\n<task-id>${taskId}</task-id>\n<tool-use-id>${toolUseId}</tool-use-id>\n<output-file>${PATH_SENTINEL}</output-file>\n<status>${status}</status>\n<summary>${SUMMARY_SENTINEL}</summary>\n</task-notification>` } });
const filler = (at, n) => Array.from({ length: n }, (_, i) => base(at + i, { type: "assistant", message: { content: [{ type: "text", text: "x".repeat(180) }] } }));

function write(home, root, records, { name = "session.jsonl", mtime } = {}) {
  const dir = join(home, "projects", root.replace(/[^a-z0-9_-]/gi, "-"));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, records.map((record) => JSON.stringify(record) + "\n").join(""));
  const when = new Date(mtime ?? Date.parse(records.at(-1).timestamp));
  utimesSync(file, when, when);
}
const newLedger = (options) => watch.createDelegationLedger?.(options); // old watcher has no ledger: the tests then exercise old behaviour
// Every host source is off: no ~/.codex, Shared Brain, Antigravity home or real `git worktree list` is ever touched.
const poll = (home, now, ledger, extra = {}) =>
  watchProjects({ roots: ROOTS, claudeHome: home, now, ledger, codex: null, sharedBrain: null, antigravity: null, listWorktrees: () => [], ...extra });
const home = (tag) => mkdtempSync(join(tmpdir(), `izu-bg-${tag}-`));
const bgRecords = [launch("tu_bg", T0), ack("tu_bg", T0 + 3000)];

test("BG1: historical sequence — launch, ack, quiet parent, expiry, matching notification", () => {
  const h = home("seq"); const ledger = newLedger();
  write(h, "alpha-project", bgRecords);
  // Just after the acknowledgement the child is not known to be finished: still live, completion unconfirmed.
  let alpha = poll(h, T0 + 60000, ledger).projects.alpha;
  assert.equal(alpha.delegations[0].state, "running", "a background launch ack is not a result");
  assert.equal(alpha.delegations[0].outcome, "pending");
  assert.equal(alpha.delegations[0].background, true);
  assert.equal(alpha.delegations[0].acknowledgedAt, iso(T0 + 3000));
  assert.deepEqual(alpha.lastDelegation, { caller: "claude", cli: "OpenCode CLI", mode: "background", launchedAt: iso(T0), returnedAt: iso(T0 + 3000), notifiedAt: null, live: true, outcome: "pending", reportDelivery: "unverified" });
  // The 120 s boundary is inclusive: exactly 120 s after the last parent write it is still live.
  alpha = poll(h, T0 + 3000 + 120000, ledger).projects.alpha;
  assert.equal(alpha.delegations[0].state, "running");
  // One millisecond later a quiet parent proves neither success nor continued execution: not live, outcome unknown, still listed.
  alpha = poll(h, T0 + 3000 + 120001, ledger).projects.alpha;
  assert.equal(alpha.delegations[0].state, "ended");
  assert.equal(alpha.delegations[0].outcome, "unknown");
  assert.equal("ok" in alpha.delegations[0], false);
  assert.equal(alpha.lastDelegation.live, false);
  assert.equal(alpha.lastDelegation.outcome, "unknown");
  assert.equal(alpha.lastDelegation.mode, "background");
  // The matching terminal notification, 14.5 minutes later, still resolves it.
  write(h, "alpha-project", [...bgRecords, note(T0 + 875000)]);
  alpha = poll(h, T0 + 876000, ledger).projects.alpha;
  const done = alpha.delegations[0];
  assert.equal(done.state, "ended");
  assert.equal(done.outcome, "completed");
  assert.equal(done.ok, true);
  assert.equal(done.notifiedAt, iso(T0 + 875000));
  assert.equal("endedAt" in done, false, "a notice records when the parent was told, not when the child ended");
  assert.deepEqual(alpha.lastDelegation, { caller: "claude", cli: "OpenCode CLI", mode: "background", launchedAt: iso(T0), returnedAt: iso(T0 + 3000), notifiedAt: iso(T0 + 875000), live: false, outcome: "completed", reportDelivery: "unverified" });
});

test("BG2: a foreground tool result keeps its existing behaviour exactly", () => {
  const h = home("fg"); const ledger = newLedger();
  write(h, "alpha-project", [launch("tu_fg", T0, { command: "codex exec x", background: false }), foregroundResult("tu_fg", T0 + 5000)]);
  const alpha = poll(h, T0 + 6000, ledger).projects.alpha;
  assert.deepEqual(alpha.delegations, [{ id: "tu_fg", target: "sol", label: "working", state: "ended", startedAt: iso(T0), ok: true, endedAt: iso(T0 + 5000) }]);
  assert.deepEqual(alpha.lastDelegation, { caller: "claude", cli: "Codex CLI", mode: "foreground", launchedAt: iso(T0), returnedAt: iso(T0 + 5000), notifiedAt: null, live: false, outcome: "completed", reportDelivery: "unverified" });
  // A foreground call without a result yet is still running, as before.
  write(h, "alpha-project", [launch("tu_fg", T0, { command: "agy x", background: false })]);
  const running = poll(h, T0 + 1000, ledger).projects.alpha;
  assert.equal(running.delegations[0].state, "running");
  assert.equal("outcome" in running.delegations[0], false);
  assert.equal(running.lastDelegation.cli, "Antigravity CLI");
  assert.equal(running.lastDelegation.live, true);
});

test("BG3: unrelated, mismatched, non-terminal and other-session notifications are ignored", () => {
  const h = home("ids"); const ledger = newLedger();
  write(h, "alpha-project", [...bgRecords, note(T0 + 10000, { taskId: "othertask" }), note(T0 + 20000, { toolUseId: "tu_other" }), note(T0 + 30000, { status: "running" })]);
  write(h, "alpha-project", [note(T0 + 40000)], { name: "other-session.jsonl" });   // same task id, different parent session
  const alpha = poll(h, T0 + 45000, ledger).projects.alpha;
  const bg = alpha.delegations.find((d) => d.id === "tu_bg");
  assert.equal(bg.state, "running");
  assert.equal(bg.outcome, "pending");
  assert.equal("notifiedAt" in bg, false);
  assert.equal(alpha.delegations.length, 1, "a stray notification never invents a delegation");
});

test("BG4: duplicate notifications are harmless; the first terminal notice wins", () => {
  const h = home("dup"); const ledger = newLedger();
  write(h, "alpha-project", [...bgRecords, note(T0 + 60000), note(T0 + 61000), note(T0 + 62000, { status: "failed" })]);
  const alpha = poll(h, T0 + 63000, ledger).projects.alpha;
  assert.equal(alpha.delegations.length, 1);
  assert.equal(alpha.delegations[0].outcome, "completed");
  assert.equal(alpha.delegations[0].notifiedAt, iso(T0 + 60000));
  const failed = home("failed");
  write(failed, "alpha-project", [...bgRecords, note(T0 + 60000, { status: "failed" })]);
  assert.equal(poll(failed, T0 + 61000, newLedger()).projects.alpha.delegations[0].ok, false);
  const killed = home("killed");
  write(killed, "alpha-project", [...bgRecords, note(T0 + 60000, { status: "killed" })]);
  assert.equal(poll(killed, T0 + 61000, newLedger()).projects.alpha.delegations[0].outcome, "killed");
});

test("BG5: a launch seen on an earlier poll resolves after it falls out of the transcript tail; a restarted watcher cannot correlate it", () => {
  const h = home("tail"); const ledger = newLedger();
  write(h, "alpha-project", bgRecords);
  assert.equal(poll(h, T0 + 60000, ledger).projects.alpha.delegations[0].state, "running");   // observed on this poll
  const later = [...bgRecords, ...filler(T0 + 100000, 120), note(T0 + 900000)];              // ~25 KiB between launch and notice
  write(h, "alpha-project", later);
  assert.ok(!parseTranscriptTail(later.slice(-8).map((r) => JSON.stringify(r)).join("\n")).delegations.some((d) => d.id === "tu_bg"));
  const resolved = poll(h, T0 + 901000, ledger, { readBytes: 4096 }).projects.alpha;
  assert.equal(resolved.delegations[0].id, "tu_bg");
  assert.equal(resolved.delegations[0].outcome, "completed");
  assert.equal(resolved.lastDelegation.outcome, "completed");
  // Restart: the in-memory record is gone and the launch is outside the tail, so nothing is fabricated.
  const restarted = poll(h, T0 + 901000, newLedger(), { readBytes: 4096 }).projects.alpha;
  assert.equal(restarted.delegations.length, 0);
  assert.equal("lastDelegation" in restarted, false);
  // Restart with the launch still inside the tail: the whole sequence is re-derived from the transcript alone.
  const rederived = poll(h, T0 + 901000, newLedger()).projects.alpha;
  assert.equal(rederived.delegations[0].outcome, "completed");
});

test("BG6: failed or uncorrelatable launches never count as live", () => {
  const failed = home("ackerr"); const ledger = newLedger();
  write(failed, "alpha-project", [launch("tu_bg", T0), ack("tu_bg", T0 + 2000, { isError: true, taskId: null })]);
  const alpha = poll(failed, T0 + 3000, ledger).projects.alpha;
  assert.equal(alpha.delegations[0].state, "ended");
  assert.equal(alpha.delegations[0].ok, false);
  const noId = home("noid");
  write(noId, "alpha-project", [launch("tu_bg", T0), ack("tu_bg", T0 + 2000, { taskId: null })]);
  const unknown = poll(noId, T0 + 3000, newLedger()).projects.alpha;
  assert.equal(unknown.delegations[0].state, "ended", "without a task id it can never be matched, so it is not live");
  assert.equal(unknown.delegations[0].outcome, "unknown");
});

test("BG7: the summary carries no command, prompt, output, path, task id or model; delegations never expose the task id", () => {
  const h = home("privacy");
  write(h, "alpha-project", [...bgRecords, note(T0 + 60000)]);
  const observed = poll(h, T0 + 61000, newLedger());
  const text = JSON.stringify(observed);
  for (const secret of [COMMAND_SENTINEL, SUMMARY_SENTINEL, "PATH_SENTINEL", TASK, "STDOUT_SENTINEL"]) assert.equal(text.includes(secret), false, secret);
  const summary = observed.projects.alpha.lastDelegation;
  assert.deepEqual(Object.keys(summary).sort(), ["caller", "cli", "launchedAt", "live", "mode", "notifiedAt", "outcome", "reportDelivery", "returnedAt"]);
  assert.equal(/model|flash|deepseek|opencode-go|path|command/i.test(JSON.stringify(summary)), false);
  assert.equal(summary.reportDelivery, "unverified");
  assert.equal("lastDelegation" in observed.projects.beta, false, "optional: absent when the project has no delegation");
});

test("BG8: existing consumers stay compatible and a pending background call counts only while live", () => {
  const h = home("compat"); const ledger = newLedger();
  write(h, "alpha-project", bgRecords);
  const live = officeSnapshot(poll(h, T0 + 60000, ledger), 0);
  assert.equal(live.desks.alpha.state, "running");
  assert.equal(live.desks.alpha.delegations, 1);
  const expired = officeSnapshot(poll(h, T0 + 3000 + 120001, ledger), 0);
  assert.notEqual(expired, null, "the added fields and states keep the payload valid");
  assert.equal(expired.desks.alpha.delegations, 0, "an expired background launch is no longer live");
  assert.equal(expired.desks.alpha.state === "running", false);
});

test("BG9: the ledger is bounded in count and age", () => {
  const h = home("bound"); const ledger = newLedger({ max: 2, ttlMs: 3600000 });
  const records = [];
  for (let i = 0; i < 3; i += 1) records.push(launch(`tu_${i}`, T0 + i * 1000), ack(`tu_${i}`, T0 + i * 1000 + 500, { taskId: `task${i}aaaa` }));
  write(h, "alpha-project", records);
  poll(h, T0 + 10000, ledger);
  assert.equal(ledger.size, 2, "oldest launch evicted beyond the cap");
  // The launches leave the tail (still re-derivable while they are inside it); only the memory keeps them now.
  write(h, "alpha-project", [...records, ...filler(T0 + 20000, 120)]);
  poll(h, T0 + 30000, ledger, { readBytes: 4096 });
  assert.equal(ledger.size, 2, "kept while inside the retention window");
  poll(h, T0 + 10000 + 3600000 + 1, ledger, { readBytes: 4096 });
  assert.equal(ledger.size, 0, "entries older than the retention window are dropped");
});

// --- Freshness belongs to the task, and the newest observed delegation is retained (review round 2) ---
const chatter = (at) => filler(at, 1)[0]; // an unrelated parent write: assistant text, no tool call

test("BG10: unrelated parent writes neither extend a background task's live window nor revive it once unknown", () => {
  const h = home("fresh"); const ledger = newLedger();
  write(h, "alpha-project", [...bgRecords, chatter(T0 + 90000)]);
  let alpha = poll(h, T0 + 95000, ledger).projects.alpha;
  assert.equal(alpha.delegations[0].state, "running", "92 s after the ack: still inside the task's own window");
  // The parent keeps writing, but nothing belongs to the task: 122 s after the ack it is unknown.
  write(h, "alpha-project", [...bgRecords, chatter(T0 + 90000), chatter(T0 + 124000)]);
  alpha = poll(h, T0 + 125000, ledger).projects.alpha;
  assert.equal(alpha.claude.active, true, "the parent itself is active");
  assert.equal(alpha.delegations[0].state, "ended");
  assert.equal(alpha.delegations[0].outcome, "unknown");
  assert.equal(alpha.lastDelegation.live, false);
  assert.equal(officeSnapshot(poll(h, T0 + 125000, ledger), 0).desks.alpha.delegations, 0);
  // More unrelated writes do not bring it back.
  write(h, "alpha-project", [...bgRecords, chatter(T0 + 90000), chatter(T0 + 124000), chatter(T0 + 200000)]);
  alpha = poll(h, T0 + 201000, ledger).projects.alpha;
  assert.equal(alpha.delegations[0].state, "ended");
  assert.equal(alpha.delegations[0].outcome, "unknown");
  assert.equal(alpha.lastDelegation.live, false);
  // Still eligible for its matched terminal notification.
  write(h, "alpha-project", [...bgRecords, chatter(T0 + 90000), chatter(T0 + 124000), chatter(T0 + 200000), note(T0 + 300000)]);
  alpha = poll(h, T0 + 301000, ledger).projects.alpha;
  assert.equal(alpha.delegations[0].outcome, "completed");
  assert.equal(alpha.delegations[0].notifiedAt, iso(T0 + 300000));
  assert.equal(alpha.lastDelegation.outcome, "completed");
  // Evidence that does belong to the task (a matched non-terminal notice) does extend the window.
  const own = home("own"); const ownLedger = newLedger();
  write(own, "alpha-project", [...bgRecords, note(T0 + 100000, { status: "running" })]);
  assert.equal(poll(own, T0 + 200000, ownLedger).projects.alpha.delegations[0].state, "running");
  assert.equal(poll(own, T0 + 220001, ownLedger).projects.alpha.delegations[0].state, "ended");
});

// A foreground call B is the newest launch; an older call A sits in a session that stays inside the newest five.
function droppedScenario(h, bRecords) {
  write(h, "alpha-project", [launch("tu_a", T0, { command: "agy x", background: false }), foregroundResult("tu_a", T0 + 4000)], { name: "a.jsonl", mtime: T0 + 300000 });
  write(h, "alpha-project", bRecords, { name: "b.jsonl" });
}
const pushOutB = (h) => { for (let i = 1; i <= 4; i += 1) write(h, "alpha-project", [chatter(T0 + 400000 + i)], { name: `c${i}.jsonl` }); };

test("BG11: the newest foreground launch survives dropping out of scan coverage and is not replaced by an older visible one", () => {
  const h = home("drop"); const ledger = newLedger();
  droppedScenario(h, [launch("tu_b", T0 + 50000, { command: "codex exec x", background: false }), foregroundResult("tu_b", T0 + 55000)]);
  assert.equal(poll(h, T0 + 60000, ledger).projects.alpha.lastDelegation.cli, "Codex CLI");
  pushOutB(h); // b.jsonl is now the sixth newest transcript and is not read
  const alpha = poll(h, T0 + 410000, ledger).projects.alpha;
  assert.ok(alpha.delegations.some((d) => d.id === "tu_a"), "the older call stays visible");
  assert.equal(alpha.delegations.some((d) => d.id === "tu_b"), false);
  assert.deepEqual(alpha.lastDelegation, { caller: "claude", cli: "Codex CLI", mode: "foreground", launchedAt: iso(T0 + 50000), returnedAt: iso(T0 + 55000), notifiedAt: null, live: false, outcome: "completed", reportDelivery: "unverified" });
  // A running call that can no longer be observed is not claimed to be live or finished.
  const r = home("dropr"); const rLedger = newLedger();
  droppedScenario(r, [launch("tu_b", T0 + 50000, { command: "codex exec x", background: false })]);
  assert.equal(poll(r, T0 + 60000, rLedger).projects.alpha.lastDelegation.live, true);
  pushOutB(r);
  const unseen = poll(r, T0 + 410000, rLedger).projects.alpha.lastDelegation;
  assert.equal(unseen.cli, "Codex CLI");
  assert.equal(unseen.live, false);
  assert.equal(unseen.outcome, "unknown");
  // Its launch leaving the readable tail of the only session does not erase it either.
  const t = home("droptail"); const tLedger = newLedger();
  const fg = [launch("tu_b", T0, { command: "codex exec x", background: false }), foregroundResult("tu_b", T0 + 5000)];
  write(t, "alpha-project", fg);
  poll(t, T0 + 6000, tLedger);
  write(t, "alpha-project", [...fg, ...filler(T0 + 10000, 120)]);
  const tail = poll(t, T0 + 20000, tLedger, { readBytes: 4096 }).projects.alpha;
  assert.equal(tail.delegations.length, 0);
  assert.equal(tail.lastDelegation.cli, "Codex CLI");
  assert.equal(tail.lastDelegation.outcome, "completed");
});

test("BG13: an expired launch is not reinserted by a transcript that stays in the scan window", () => {
  const TTL = 600000;
  const fg = [launch("tu_old", T0, { command: "codex exec x", background: false }), foregroundResult("tu_old", T0 + 5000)];
  const h = home("expiry"); const ledger = newLedger({ ttlMs: TTL });
  write(h, "alpha-project", fg);
  assert.equal(poll(h, T0 + 6000, ledger).projects.alpha.lastDelegation.launchedAt, iso(T0), "appears before expiry");
  assert.equal(poll(h, T0 + TTL, ledger).projects.alpha.lastDelegation.launchedAt, iso(T0), "the cutoff is exclusive: still present at exactly the TTL");
  for (const now of [T0 + TTL + 1, T0 + TTL + 2]) {
    const alpha = poll(h, now, ledger).projects.alpha;
    assert.equal(alpha.claude.sessions, 1, "the same transcript is still inside the scan window");
    assert.equal("lastDelegation" in alpha, false, "age is measured from launch, so the visible launch is not reinserted");
  }
  // A genuinely newer launch appears.
  write(h, "alpha-project", [...fg, launch("tu_new", T0 + TTL + 10000, { command: "agy x", background: false }), foregroundResult("tu_new", T0 + TTL + 12000)]);
  assert.equal(poll(h, T0 + TTL + 15000, ledger).projects.alpha.lastDelegation.cli, "Antigravity CLI");
  // A fresh ledger first seeing the already-expired launch returns no summary.
  const fresh = home("expiry-fresh");
  write(fresh, "alpha-project", fg);
  assert.equal("lastDelegation" in poll(fresh, T0 + TTL + 1, newLedger({ ttlMs: TTL })).projects.alpha, false);
});

test("BG14: lastDelegation requires a valid launch timestamp; undated launches never form the summary", () => {
  const undated = (id, command) => { const r = launch(id, T0, { command, background: false }); delete r.timestamp; return r; };
  const malformed = (id, command) => ({ ...launch(id, T0, { command, background: false }), timestamp: "not-a-date" });
  const dirty = [undated("tu_u", "codex exec x"), malformed("tu_m", "agy x")];
  const h = home("undated"); const ledger = newLedger();
  write(h, "alpha-project", dirty, { mtime: T0 });
  for (const now of [T0 + 1000, T0 + 2000, T0 + 3000]) {
    const alpha = poll(h, now, ledger).projects.alpha;
    assert.equal(alpha.delegations.length, 2, "project.delegations is unchanged: undated launches are still listed");
    assert.equal("lastDelegation" in alpha, false, "only undated launches: no summary, on every poll");
  }
  // A valid launch alongside them stays the summary, poll after poll.
  write(h, "alpha-project", [...dirty, launch("tu_ok", T0 + 5000, { command: "opencode-cli.exe run x", background: false }), foregroundResult("tu_ok", T0 + 6000)]);
  for (const now of [T0 + 7000, T0 + 8000]) {
    const summary = poll(h, now, ledger).projects.alpha.lastDelegation;
    assert.equal(summary.cli, "OpenCode CLI");
    assert.equal(summary.launchedAt, iso(T0 + 5000));
  }
});

test("BG12: an older task completing after a newer launch never displaces the newer summary; the latest launch's own notice updates it", () => {
  const two = (more) => [launch("tu_a", T0), ack("tu_a", T0 + 3000, { taskId: "taska1" }), launch("tu_b", T0 + 10000), ack("tu_b", T0 + 13000, { taskId: "taskb1" }), ...more];
  const noteA = note(T0 + 50000, { taskId: "taska1", toolUseId: "tu_a" });
  const h = home("older"); const ledger = newLedger();
  write(h, "alpha-project", two([]));
  assert.equal(poll(h, T0 + 20000, ledger).projects.alpha.lastDelegation.launchedAt, iso(T0 + 10000));
  write(h, "alpha-project", two([noteA]));
  let alpha = poll(h, T0 + 55000, ledger).projects.alpha;
  assert.equal(alpha.delegations.find((d) => d.id === "tu_a").outcome, "completed");
  assert.equal(alpha.lastDelegation.launchedAt, iso(T0 + 10000));
  assert.equal(alpha.lastDelegation.outcome, "pending");
  assert.equal(alpha.lastDelegation.notifiedAt, null);
  write(h, "alpha-project", two([noteA, note(T0 + 70000, { taskId: "taskb1", toolUseId: "tu_b" })]));
  alpha = poll(h, T0 + 75000, ledger).projects.alpha;
  assert.equal(alpha.lastDelegation.outcome, "completed");
  assert.equal(alpha.lastDelegation.notifiedAt, iso(T0 + 70000));
  // Across sessions: the newer launch's parent falls out of the newest five while the older task completes.
  const x = home("older2"); const xLedger = newLedger();
  const aLaunch = [launch("tu_a", T0), ack("tu_a", T0 + 3000, { taskId: "taska1" })];
  write(x, "alpha-project", aLaunch, { name: "a.jsonl", mtime: T0 + 30000 });
  write(x, "alpha-project", [launch("tu_b", T0 + 10000), ack("tu_b", T0 + 13000, { taskId: "taskb1" })], { name: "b.jsonl" });
  assert.equal(poll(x, T0 + 20000, xLedger).projects.alpha.lastDelegation.launchedAt, iso(T0 + 10000));
  write(x, "alpha-project", [...aLaunch, note(T0 + 40000, { taskId: "taska1", toolUseId: "tu_a" })], { name: "a.jsonl" });
  for (let i = 1; i <= 4; i += 1) write(x, "alpha-project", [chatter(T0 + 40000 + i)], { name: `c${i}.jsonl` });
  const after = poll(x, T0 + 60000, xLedger).projects.alpha;
  assert.equal(after.delegations.find((d) => d.id === "tu_a").outcome, "completed");
  assert.equal(after.lastDelegation.launchedAt, iso(T0 + 10000), "the newer launch is still the latest");
  assert.equal(after.lastDelegation.outcome, "pending");
  assert.equal(after.lastDelegation.live, true);
});
