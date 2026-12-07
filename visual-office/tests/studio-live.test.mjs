import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { officeSnapshot } from "../src/office-snapshot.ts";
import { rooms, watchKeys } from "../src/office-rooms.ts";
import { boardView } from "../src/board-model.ts";
import { deskFacts, roomState, stateLine } from "../src/studio-live.ts";
import { POLL_MS, STALE_AFTER_MS, createWatchFeed } from "../src/watch-feed.ts";

// Independent expectation: reads the real local clock via Date getters, not the production helper.
const expectedClock = (ms, now) => {
  const d = new Date(ms), n = new Date(now), p = (x) => String(x).padStart(2, "0");
  const clock = `${p(d.getHours())}:${p(d.getMinutes())}`;
  if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) return clock;
  return `${d.getFullYear() === n.getFullYear() ? "" : d.getFullYear() + "-"}${p(d.getMonth() + 1)}-${p(d.getDate())} ${clock}`;
};

// studio-live.ts keeps the wording the work board shares (state lines, facts, handoff status); the Studio view itself is retired.
const runningRoomIds = (connection, snapshot) => boardView(connection, snapshot, 0).active.map((item) => item.id);

const room = (id) => rooms.find((item) => item.id === id);
const payload = (patch = {}) => {
  const projects = Object.fromEntries(watchKeys.map((id) => [id, { claude: { active: false }, agents: [], delegations: [] }]));
  for (const [id, change] of Object.entries(patch)) Object.assign(projects[id], change);
  return { observedAt: "2026-11-18T06:30:00Z", projects };
};
const snap = (patch) => officeSnapshot(payload(patch), 0);
const running = { agents: [{ state: "running" }] };

test("each watched room reports its own running state, two rooms at once, and the workshop never does", () => {
  const both = snap({ beta: running, delta: { delegations: [{ state: "running" }] } });
  assert.deepEqual(runningRoomIds("connected", both), ["beta", "delta"]);
  assert.deepEqual(runningRoomIds("connected", snap({})), []);
  assert.deepEqual(runningRoomIds("connected", snap({ alpha: { claude: { active: true } } })), [], "recent is not running");
  assert.equal(roomState(room("unassigned"), "connected", both), "unassigned");
});

test("Neon and Sonnet make a recent desk running without legacy workers or delegations", () => {
  const live = snap({ alpha: {
    claude: { active: true },
    roles: {
      neon: { active: true, focus: "Verifying" },
      claude: { active: true, workers: 0, model: "claude-sonnet-5-5", activity: "Running command" },
      codex: { active: false, workers: 0 },
    },
  } });
  assert.equal(live.desks.alpha.state, "recent");
  assert.deepEqual([live.desks.alpha.workers, live.desks.alpha.delegations], [0, 0]);
  assert.equal(roomState(room("alpha"), "connected", live), "running");
  assert.equal(stateLine(room("alpha"), "connected", live), "Neon · Sonnet running");
  assert.deepEqual(runningRoomIds("connected", live), ["alpha"]);
  for (const connection of ["stale", "unavailable", "connecting"]) {
    assert.equal(roomState(room("alpha"), connection, live), "unknown");
    assert.deepEqual(runningRoomIds(connection, live), []);
  }
});

test("role-only wording covers Claude workers, Codex, extras, and preserves the legacy running line", () => {
  const roles = {
    neon: { active: false },
    claude: { active: false, workers: 0 },
    codex: { active: false, workers: 0 },
  };
  const extra = { id: "reviewer", name: "Independent Reviewer", short: "Reviewer", role: "Audit", active: true };
  const label = (patch) => stateLine(room("alpha"), "connected", snap({ alpha: patch }));
  for (const [model, short] of [["claude-opus-5-5", "Opus"], ["haiku", "Haiku"], [undefined, "Claude"]]) {
    assert.equal(label({ roles: { ...roles, claude: { active: false, workers: 1, model } } }), `${short} running`);
  }
  assert.equal(label({ roles: { ...roles, codex: { active: true, workers: 0 } } }), "Codex running");
  assert.equal(label({ roles: { ...roles, extras: [extra] } }), "Reviewer running");
  const many = { ...roles, neon: { active: true }, codex: { active: true, workers: 0 }, extras: [extra] };
  assert.equal(label({ roles: many }), "3 agents running");
  assert.equal(label({ ...running, roles: many }), "1 subagent running");
  assert.equal(label({ roles }), label({}), "inactive roles preserve legacy wording");
});

test("stale or unavailable data clears every running claim", () => {
  const live = snap({ beta: running, alpha: running, delta: running });
  assert.equal(runningRoomIds("connected", live).length, 3);
  for (const connection of ["stale", "unavailable", "connecting"]) {
    assert.deepEqual(runningRoomIds(connection, live), []);
  }
  assert.equal(stateLine(room("alpha"), "stale", live), "Stale data");
  assert.equal(stateLine(room("alpha"), "unavailable", null), "Data unavailable");
  assert.equal(stateLine(room("alpha"), "connecting", null), "Waiting for data");
});

test("a delegation-only run is never called a worker, and partial counts keep the daily wording", () => {
  const delegationOnly = snap({ delta: { delegations: [{ state: "running" }] } });
  assert.equal(stateLine(room("delta"), "connected", delegationOnly), "1 delegation running");
  assert.doesNotMatch(stateLine(room("delta"), "connected", delegationOnly), /agent/i);
  assert.deepEqual(deskFacts(room("delta"), delegationOnly, 0).workers, "0");
  assert.equal(deskFacts(room("delta"), delegationOnly, 0).delegations, "1");

  const lowerBound = snap({ beta: { agents: [{ state: "running" }, { state: "running" }], partial: ["agents"] } });
  assert.equal(stateLine(room("beta"), "connected", lowerBound), "At least 2 subagents running");
  assert.equal(deskFacts(room("beta"), lowerBound, 0).workers, "At least 2");

  const unreadable = snap({ alpha: { agents: [], partial: ["agents"] } });
  assert.equal(deskFacts(room("alpha"), unreadable, 0).workers, "Unreadable");
  assert.equal(stateLine(room("alpha"), "connected", unreadable), "Incomplete data");

  const both = snap({ alpha: { agents: [{ state: "running" }], delegations: [{ state: "running" }] } });
  assert.equal(stateLine(room("alpha"), "connected", both), "1 subagent · 1 delegation running");
});

test("the shared facts keep the daily wording, and the workshop shows only its placeholder", () => {
  const live = snap({ beta: { claude: { active: true, lastActivity: "2026-11-18T06:29:00Z" } } });
  const facts = deskFacts(room("beta"), live, Date.parse("2026-11-18T06:30:00Z"));
  assert.equal(facts.claude, expectedClock(Date.parse("2026-11-18T06:29:00Z"), Date.parse("2026-11-18T06:30:00Z")));
  assert.match(facts.sync, /^Synced at \d{2}:\d{2}:\d{2}$/);
  assert.equal(deskFacts(room("alpha"), null, 0).sync, "No data yet.");
  assert.equal(deskFacts(room("unassigned"), live, 0), null);
  assert.equal(stateLine(room("unassigned"), "stale", live), "No project selected");
});

function feedHarness(responses) {
  const handlers = {}; const timers = []; const calls = [];
  let clock = 1_000;
  const doc = { hidden: false, addEventListener: (type, fn) => { handlers[type] = fn; } };
  const fetchImpl = async (url) => {
    calls.push(url);
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return { ok: next.ok ?? true, status: next.status ?? 200, json: async () => next.body };
  };
  let changes = 0;
  const feed = createWatchFeed(() => { changes += 1; }, { fetchImpl, now: () => clock, doc, every: (run, ms) => timers.push({ run, ms }) });
  return { feed, doc, handlers, timers, calls, tick: (ms) => { clock += ms; }, changes: () => changes };
}
const flush = () => new Promise((resolve) => setTimeout(resolve, 5));

test("one poller per page: 3 s cadence, hidden tabs do not poll, failures keep the last snapshot as stale", async () => {
  const h = feedHarness([{ body: payload({ alpha: running }) }, new Error("down"), { ok: false, status: 500 }]);
  h.feed.start(); await flush();
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0].ms, POLL_MS);
  assert.equal(POLL_MS, 3000);
  assert.equal(h.feed.connection, "connected");
  assert.equal(h.feed.snapshot.desks.alpha.state, "running");
  h.timers[0].run(); await flush();
  assert.equal(h.feed.connection, "stale");
  assert.ok(h.feed.snapshot, "the last snapshot is kept");
  h.doc.hidden = true; const before = h.calls.length;
  h.timers[0].run(); await flush();
  assert.equal(h.calls.length, before, "a hidden tab does not poll");
  assert.deepEqual(h.calls.every((url) => url === "/__izu/watch"), true);
});

test("a first failed read is unavailable; a stale-aged snapshot is marked stale when the tab returns", async () => {
  const none = feedHarness([new Error("down")]);
  none.feed.start(); await flush();
  assert.equal(none.feed.connection, "unavailable");

  const h = feedHarness([{ body: payload({ alpha: running }) }, { body: payload({ alpha: running }) }]);
  h.feed.start(); await flush();
  h.doc.hidden = true; h.handlers.visibilitychange();
  h.tick(STALE_AFTER_MS + 1);
  h.doc.hidden = false; h.handlers.visibilitychange();
  assert.equal(h.feed.connection, "stale", "marked stale immediately on return, before the next read lands");
  await flush();
  assert.equal(h.feed.connection, "connected");
});

function sseHarness({ failStreamOnce = false } = {}) {
  const calls = []; const timers = []; const sources = []; const handlers = {};
  let clock = 1_000; let changes = 0;
  const doc = { hidden: false, addEventListener: (type, fn) => { handlers[type] = fn; } };
  const fetchImpl = async (url) => { calls.push(url); return { ok: true, status: 200, json: async () => payload({ alpha: running }) }; };
  const eventSourceFactory = (url) => {
    const listeners = {};
    const source = { url, closed: false, onerror: null, addEventListener: (type, fn) => { listeners[type] = fn; }, close() { this.closed = true; }, emit: (type, data) => listeners[type]?.({ data }) };
    sources.push(source);
    return source;
  };
  const feed = createWatchFeed(() => { changes += 1; }, { fetchImpl, now: () => clock, doc, every: (run, ms) => timers.push({ run, ms }), eventSourceFactory });
  return { feed, doc, handlers, timers, calls, sources, tick: (ms) => { clock += ms; }, changes: () => changes };
}

test("SSE is primary: snapshots arrive over /__izu/stream and the 3 s tick makes no redundant /__izu/watch call", async () => {
  const h = sseHarness();
  h.feed.start(); await flush();
  assert.deepEqual(h.sources.map((s) => s.url), ["/__izu/stream"]);
  assert.equal(h.calls.length, 0);
  h.sources[0].emit("snapshot", "{not json"); assert.equal(h.feed.snapshot, null, "malformed frames are ignored");
  h.sources[0].emit("snapshot", JSON.stringify(payload({ alpha: running })));
  assert.equal(h.feed.connection, "connected");
  assert.equal(h.feed.snapshot.desks.alpha.state, "running");
  h.tick(POLL_MS); h.timers[0].run(); await flush();
  assert.equal(h.calls.length, 0, "a fresh stream suppresses the poll");
  assert.equal(h.sources.length, 1);
});

test("SSE error falls back to /__izu/watch at once, then the next tick reopens the stream", async () => {
  const h = sseHarness();
  h.feed.start();
  h.sources[0].onerror({});
  await flush();
  assert.equal(h.sources[0].closed, true);
  assert.deepEqual(h.calls, ["/__izu/watch"]);
  assert.equal(h.feed.connection, "connected");
  h.tick(POLL_MS); h.timers[0].run(); await flush();
  assert.equal(h.sources.length, 2, "the tick retries the stream");
  assert.equal(h.calls.length, 2, "the fallback poll continues while the new stream is silent");
  h.tick(STALE_AFTER_MS + 1); h.timers[0].run(); await flush();
  assert.equal(h.sources[1].closed, true, "a stream that never delivers is dropped");
  assert.equal(h.calls.length, 3, "and the watch endpoint is polled at once");
  assert.equal(h.sources.length, 3, "while the stream is retried");
});

test("a hung stream (no snapshot, no error) polls /__izu/watch every tick while retrying, until SSE delivers", async () => {
  const h = sseHarness();
  h.feed.start();
  assert.equal(h.calls.length, 0);
  h.tick(STALE_AFTER_MS - 1); h.timers[0].run(); await flush();
  assert.equal(h.calls.length, 0, "still inside the grace window");
  h.tick(2); h.timers[0].run(); await flush();
  assert.equal(h.sources[0].closed, true);
  assert.deepEqual(h.calls, ["/__izu/watch"], "polls immediately at STALE_AFTER_MS");
  assert.equal(h.sources.length, 2, "and retries the stream");
  h.tick(POLL_MS); h.timers[0].run(); await flush();
  assert.equal(h.calls.length, 2, "keeps the 3 s cadence while the new stream is silent");
  assert.equal(h.sources.length, 2);
  h.tick(STALE_AFTER_MS); h.timers[0].run(); await flush();
  assert.equal(h.sources[1].closed, true);
  assert.equal(h.calls.length, 3);
  assert.equal(h.sources.length, 3, "every hung stream is replaced");
  h.sources[2].emit("snapshot", JSON.stringify(payload({ alpha: running })));
  h.tick(POLL_MS); h.timers[0].run(); await flush();
  assert.equal(h.calls.length, 3, "a real snapshot stops the redundant polling");
  assert.equal(h.feed.connection, "connected");
});

test("a slow in-flight poll that lands after a newer SSE snapshot does not overwrite it", async () => {
  const timers = []; const sources = []; let release; let clock = 1_000;
  const doc = { hidden: false, addEventListener() {} };
  const fetchImpl = () => new Promise((resolve) => { release = (ok) => resolve({ ok, status: ok ? 200 : 500, json: async () => payload({ alpha: running }) }); });
  const eventSourceFactory = () => {
    const listeners = {};
    const source = { onerror: null, closed: false, addEventListener: (type, fn) => { listeners[type] = fn; }, close() { this.closed = true; }, emit: (type, data) => listeners[type]?.({ data }) };
    sources.push(source);
    return source;
  };
  const feed = createWatchFeed(() => {}, { fetchImpl, now: () => clock, doc, every: (run, ms) => timers.push({ run, ms }), eventSourceFactory });
  feed.start();
  clock += STALE_AFTER_MS + 1; timers[0].run();
  assert.equal(sources.length, 2);
  sources[1].emit("snapshot", JSON.stringify(payload({ beta: running })));
  const fromSse = feed.snapshot;
  assert.equal(feed.connection, "connected");
  release(false); await flush();
  assert.equal(feed.connection, "connected", "a failing late poll does not mark the fresh stream stale");
  assert.equal(feed.snapshot, fromSse);
  clock += POLL_MS; timers[0].run();
  sources[1].emit("snapshot", JSON.stringify(payload({ delta: running })));
  const newer = feed.snapshot;
  release(true); await flush();
  assert.equal(feed.snapshot, newer, "a succeeding late poll does not replace the SSE snapshot");
});

test("a hidden tab closes the stream and a returning tab reopens it", async () => {
  const h = sseHarness();
  h.feed.start();
  h.sources[0].emit("snapshot", JSON.stringify(payload({ alpha: running })));
  h.doc.hidden = true; h.handlers.visibilitychange();
  assert.equal(h.sources[0].closed, true);
  h.timers[0].run(); await flush();
  assert.equal(h.sources.length, 1); assert.equal(h.calls.length, 0, "no stream or poll while hidden");
  h.tick(STALE_AFTER_MS + 1);
  h.doc.hidden = false; h.handlers.visibilitychange();
  assert.equal(h.feed.connection, "stale");
  assert.equal(h.sources.length, 2);
  h.sources[1].emit("snapshot", JSON.stringify(payload({ alpha: running })));
  assert.equal(h.feed.connection, "connected");
});

test("the watch feed has one poller endpoint, and the retired Studio files and art are gone", () => {
  const feed = readFileSync(new URL("../src/watch-feed.ts", import.meta.url), "utf8");
  assert.equal(feed.match(/fetchImpl\("\/__izu\/watch"/g).length, 1);
  for (const gone of ["src/office-studio.ts", "src/office-studio.css", "src/studio-layout.ts", "src/studio/scene.webp", "src/studio/desk-working.png", "src/office-2d.ts", "src/desk-cursor.ts"]) {
    assert.equal(existsSync(new URL("../" + gone, import.meta.url)), false, gone + " stays removed");
  }
  assert.equal(existsSync(new URL("../src/office-2d.css", import.meta.url)), true, "the runner page still uses office-2d.css");
});

// --- "Latest dispatch": the merged lastDelegation contract (main d45bf73), fixture payloads shaped like the watcher's output ---
const NOW = Date.parse("2026-11-18T08:30:00Z");
const LAUNCHED = expectedClock(Date.parse("2026-11-18T08:28:30Z"), NOW);
const last = (patch) => ({ caller: "claude", cli: "OpenCode CLI", mode: "background", launchedAt: "2026-11-18T08:28:30Z", returnedAt: "2026-11-18T08:28:33Z", notifiedAt: null, live: true, outcome: "pending", reportDelivery: "unverified", ...patch });
// The board's handoff row, joined in the old line format so the status wording cases below stay comparable.
const line = (id, connection, snapshot) => {
  const row = boardView(connection, snapshot, NOW).handoffs.find((item) => item.id === id);
  return row ? `Latest dispatch · ${row.route} · ${row.launched} · ${row.status}` : null;
};

test("Alpha background task: ack is not completion, lost evidence is unknown, and the late notice updates Alpha only", async () => {
  const ack = { alpha: { claude: { active: true }, delegations: [{ state: "running" }], lastDelegation: last({}) } };
  const quiet = { alpha: { claude: { active: false }, delegations: [{ state: "ended" }], lastDelegation: last({ live: false, outcome: "unknown" }) } };
  const noticed = { alpha: { claude: { active: false }, delegations: [{ state: "ended" }], lastDelegation: last({ live: false, outcome: "completed", notifiedAt: "2026-11-18T08:43:05Z" }) } };
  const h = feedHarness([{ body: payload(ack) }, new Error("down"), { body: payload(quiet) }, { body: payload(noticed) }]);
  const seen = [];
  const read = () => seen.push(line("alpha", h.feed.connection, h.feed.snapshot));
  h.feed.start(); await flush(); read();                                   // 1 acknowledgement
  h.timers[0].run(); await flush(); read();                                // 2 poll fails: stale data
  h.timers[0].run(); await flush(); read();                                // 3 evidence lost
  h.timers[0].run(); await flush(); read();                                // 4 matching completion notice
  assert.deepEqual(seen, [
    `Latest dispatch · Claude → OpenCode CLI · ${LAUNCHED} · Running`,
    `Latest dispatch · Claude → OpenCode CLI · ${LAUNCHED} · Current status unknown`,
    `Latest dispatch · Claude → OpenCode CLI · ${LAUNCHED} · Outcome unknown`,
    `Latest dispatch · Claude → OpenCode CLI · ${LAUNCHED} · Reported completed`,
  ]);
  assert.equal(seen[0].includes("completed"), false, "the acknowledgement never shows completion");
  // Selecting Beta or the workshop never shows Alpha's handoff, and the data is still there for Alpha.
  for (const id of ["beta", "delta", "unassigned"]) assert.equal(line(id, "connected", h.feed.snapshot), null, id);
  assert.ok(line("alpha", "connected", h.feed.snapshot));
});

test("the handoff line: each outcome is distinct, stale never claims live, badges and counts keep their own sources", () => {
  const text = (patch, connection = "connected") => line("alpha", connection, snap({ alpha: { lastDelegation: last(patch) } }));
  const tail = (patch, connection) => text(patch, connection).split(" · ").at(-1);
  assert.equal(tail({}), "Running");
  assert.equal(tail({}, "stale"), "Current status unknown");
  assert.equal(tail({ live: false, outcome: "completed" }), "Reported completed");
  assert.equal(tail({ live: false, outcome: "completed", mode: "foreground" }), "Completed");
  assert.equal(tail({ live: false, outcome: "failed" }), "Reported failed");
  assert.equal(tail({ live: false, outcome: "killed" }), "Reported stopped");
  assert.equal(tail({ live: false, outcome: "unknown" }), "Outcome unknown");
  assert.equal(new Set(["completed", "failed", "killed", "unknown"].map((outcome) => tail({ live: false, outcome }))).size, 4);
  assert.equal(tail({ live: true, outcome: "completed" }), "Reported completed", "live is only a pending task");
  assert.match(text({ cli: "Codex CLI" }), new RegExp("Claude → Codex CLI · " + LAUNCHED), "the CLI name comes from the backend");
  // Absent, malformed or workshop: no line, and the snapshot stays valid.
  assert.equal(line("alpha", "connected", snap({})), null);
  for (const bad of [last({ cli: "" }), last({ launchedAt: "nope" }), last({ outcome: "done" }), last({ caller: "other" }), last({ mode: "x" }), "text"]) {
    const s = snap({ alpha: { lastDelegation: bad } });
    assert.ok(s, "a malformed summary does not invalidate the snapshot");
    assert.equal(line("alpha", "connected", s), null);
  }
  assert.equal(line("unassigned", "connected", snap({ alpha: { lastDelegation: last({}) } })), null);
  assert.equal(line("alpha", "connected", null), null);
  // Badges, state line and counts do not read lastDelegation.
  const withSummary = snap({ alpha: { delegations: [{ state: "ended" }], lastDelegation: last({}) } });
  assert.deepEqual(runningRoomIds("connected", withSummary), []);
  assert.equal(stateLine(room("alpha"), "connected", withSummary), stateLine(room("alpha"), "connected", snap({ alpha: { delegations: [{ state: "ended" }] } })));
});
