import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { officeSnapshot } from "../src/office-snapshot.ts";
import { rooms, watchKeys } from "../src/office-rooms.ts";
import { SESSION_EVENTS_MAX, boardRooms, boardTelemetry, boardView, createSessionTelemetry, matchesProject, matchesProjectFilter, projectDetail, projectStats, rememberEvents } from "../src/board-model.ts";
import { createEventFeed } from "../src/event-feed.ts";
import { flowMapModel } from "../src/flow-map-model.ts";
import { isEditableTarget, resolveShortcut } from "../src/shortcuts.ts";
import { handoffStatus, stateLine } from "../src/studio-live.ts";
import { createWatchFeed } from "../src/watch-feed.ts";

// Independent expectation: reads the real local clock via Date getters, not the production helper.
const expectedClock = (ms, now) => {
  const d = new Date(ms), n = new Date(now), p = (x) => String(x).padStart(2, "0");
  const clock = `${p(d.getHours())}:${p(d.getMinutes())}`;
  if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) return clock;
  return `${d.getFullYear() === n.getFullYear() ? "" : d.getFullYear() + "-"}${p(d.getMonth() + 1)}-${p(d.getDate())} ${clock}`;
};
const room = (id) => rooms.find((item) => item.id === id);
const NOW = Date.parse("2026-11-19T07:40:00Z");
const payload = (patch = {}) => {
  const projects = Object.fromEntries(watchKeys.map((id) => [id, { claude: { active: false }, agents: [], delegations: [] }]));
  for (const [id, change] of Object.entries(patch)) Object.assign(projects[id], change);
  return { observedAt: "2026-11-19T07:39:55Z", projects };
};
const snap = (patch) => officeSnapshot(payload(patch), NOW);
const handoff = (over = {}) => ({ caller: "claude", cli: "OpenCode CLI", mode: "background", launchedAt: "2026-11-19T07:32:00Z", live: false, outcome: "completed", reportDelivery: "unverified", ...over });
const running = { agents: [{ state: "running" }] };
const neonDispatch = (over = {}) => ({ target: "claude", label: "Dispatch Claude", live: true, launchedAt: "2026-11-19T07:33:00Z", ...over });
const liveRoles = (dispatch = neonDispatch()) => ({
  neon: { active: true, focus: "Verifying", dispatch },
  claude: { active: true, workers: 0, model: "claude-sonnet-5-5", activity: "Running command" },
  codex: { active: false, workers: 0 },
});

test("the board lists the six watched projects and never the unassigned workshop", () => {
  const six = ["alpha", "beta", "gamma", "delta", "epsilon", "relay"];
  assert.deepEqual(boardRooms().map((item) => item.id), six);
  const view = boardView("connected", snap({}), NOW);
  assert.deepEqual(view.projects.map((item) => item.id), six);
  assert.deepEqual(view.projects.map((item) => item.name), ["Alpha", "Beta", "Gamma", "Delta", "Epsilon", "RelayDock"]);
  assert.equal(view.projects.some((item) => item.name === room("unassigned").name), false);
  assert.equal(projectDetail(room("unassigned"), "connected", snap({}), NOW), null, "the workshop has no detail");
});

test("two active projects: each shows its own counts through the existing state line", () => {
  const live = snap({ alpha: { agents: [{ state: "running" }, { state: "running" }], delegations: [{ state: "running" }] }, delta: { delegations: [{ state: "running" }] } });
  const view = boardView("connected", live, NOW);
  assert.deepEqual(view.active.map((item) => item.id), ["alpha", "delta"]);
  assert.equal(view.activeSummary, "2 running");
  assert.equal(view.active[0].label, stateLine(room("alpha"), "connected", live), "same wording as the shared state line");
  assert.equal(view.active[0].label, "2 subagents · 1 delegation running");
  assert.equal(view.active[1].label, "1 delegation running");
  assert.doesNotMatch(view.active[1].label, /agent/i, "a delegation-only run is never called a worker");
  assert.equal(view.projects.find((item) => item.id === "beta").tone, "quiet");
  assert.equal(view.activeEmpty, null);
});

test("the board and detail show live roles, the Neon handoff, and its additional delegation count", () => {
  const snapshot = snap({ relay: { roles: liveRoles() } });
  const view = boardView("connected", snapshot, NOW);
  const detail = projectDetail(room("relay"), "connected", snapshot, NOW);
  assert.deepEqual(view.active.map(({ id, label }) => [id, label]), [["relay", "Neon · Sonnet running"]]);
  assert.equal(detail.label, view.active[0].label);
  assert.equal(detail.tone, "running");
  assert.deepEqual(detail.rows[0], ["Active agents", "Neon (Verifying) · Sonnet (Running command)"]);
  assert.deepEqual(view.handoffs, [{ id: "relay", name: "RelayDock", route: "Neon → Claude", launched: expectedClock(Date.parse("2026-11-19T07:33:00Z"), NOW), status: "Running", tone: "running" }]);
  assert.deepEqual(detail.handoff, view.handoffs[0]);
  assert.equal(Object.fromEntries(detail.rows)["Dispatches running"], "1");

  for (const [patch, expected] of [
    [{ partial: ["transcripts"] }, "At least 1"],
    [{ delegations: [{ state: "running" }] }, "2"],
    [{ delegations: [{ state: "running" }], partial: ["transcripts"] }, "At least 2"],
  ]) {
    const detail = projectDetail(room("relay"), "connected", snap({ relay: { ...patch, roles: liveRoles() } }), NOW);
    assert.equal(Object.fromEntries(detail.rows)["Dispatches running"], expected);
  }
});

test("inactive connections keep role activity unconfirmed and label the Neon count as last observed", () => {
  const snapshot = snap({ relay: { roles: liveRoles() } });
  for (const connection of ["stale", "unavailable", "connecting"]) {
    const view = boardView(connection, snapshot, NOW);
    const detail = projectDetail(room("relay"), connection, snapshot, NOW);
    assert.deepEqual(view.active, []);
    assert.equal(detail.tone, "unknown");
    assert.equal(Object.hasOwn(Object.fromEntries(detail.rows), "Active agents"), false);
    assert.equal(view.handoffs[0].status, "Current status unknown");
    assert.equal(view.handoffs[0].tone, "unknown");
    assert.deepEqual(detail.handoff, view.handoffs[0]);
    assert.equal(Object.fromEntries(detail.rows)["Dispatches running"], "Unknown (last seen: 1)");
  }
});

test("a live or newer Neon dispatch can take precedence over the latest Claude handoff", () => {
  const older = "2026-11-19T07:31:00Z";
  const tied = "2026-11-19T07:32:00Z";
  const legacyLive = handoff({ live: true, outcome: "pending" });
  for (const [dispatch, lastDelegation, route, tone] of [
    [neonDispatch({ launchedAt: older }), handoff(), "Neon → Claude", "running"],
    [neonDispatch({ launchedAt: older }), legacyLive, "Claude → OpenCode CLI", "running"],
    [neonDispatch({ launchedAt: tied }), legacyLive, "Claude → OpenCode CLI", "running"],
    [neonDispatch({ target: "codex", label: "Dispatch Codex", live: false }), legacyLive, "Neon → Codex", "completed"],
  ]) {
    const snapshot = snap({ relay: { roles: liveRoles(dispatch), lastDelegation } });
    const [row, ...rest] = boardView("connected", snapshot, NOW).handoffs;
    assert.deepEqual(rest, []);
    assert.equal(row.route, route);
    assert.equal(row.tone, tone);
    const detail = projectDetail(room("relay"), "connected", snapshot, NOW);
    assert.deepEqual(detail.handoff, row);
    if (tone === "completed") {
      assert.equal(row.status, "Dispatched");
      assert.equal(Object.fromEntries(detail.rows)["Dispatches running"], "0");
    }
  }
});

test("detail lists core roles before validated extras and resolves dynamic handoff names", () => {
  const extra = { id: "reviewer", name: "Independent Reviewer", short: "Reviewer", role: "Audit", active: true, activity: "Auditing" };
  const dispatch = neonDispatch({ target: "reviewer", label: "Dispatch Review", launchedAt: undefined });
  const roles = {
    neon: { active: true, focus: "<raw focus>", dispatch },
    claude: { active: true, workers: 0, activity: "<raw activity>" },
    codex: { active: true, workers: 0 },
    extras: [extra, { ...extra, id: "inactive", short: "Inactive", active: false }],
  };
  const detail = (roles) => projectDetail(room("relay"), "connected", snap({ relay: { roles } }), NOW);
  assert.deepEqual(detail(roles).rows[0], ["Active agents", "Neon · Claude · Codex · Reviewer (Auditing)"]);
  assert.equal(detail(roles).handoff.route, "Neon → Independent Reviewer");
  assert.equal(detail(roles).handoff.launched, "—");
  assert.equal(detail({ ...roles, extras: [] }).handoff.route, "Neon → Review");
});

test("at most one latest handoff per project, with the shared status wording", () => {
  const live = snap({
    beta: { lastDelegation: handoff({ cli: "Antigravity CLI", launchedAt: "2026-11-19T06:10:00Z" }) },
    alpha: { lastDelegation: handoff({ live: true, outcome: "pending" }) },
    delta: { lastDelegation: handoff({ cli: "Codex CLI", outcome: "failed" }) },
  });
  const view = boardView("connected", live, NOW);
  assert.deepEqual(view.handoffs.map((item) => item.id), ["alpha", "beta", "delta"], "one row each");
  const byId = Object.fromEntries(view.handoffs.map((item) => [item.id, item]));
  assert.equal(byId.beta.route, "Claude → Antigravity CLI");
  assert.equal(byId.beta.status, "Reported completed");
  assert.equal(byId.beta.tone, "completed");
  assert.equal(byId.alpha.status, "Running");
  assert.equal(byId.alpha.tone, "running");
  assert.equal(byId.delta.status, "Reported failed");
  assert.equal(byId.delta.tone, "failed");
  assert.match(byId.alpha.launched, /^\d{2}:\d{2}$/, "launch time in the viewer's local-time format");
  for (const item of view.handoffs) {
    assert.equal(item.status, handoffStatus(live.desks[item.id].lastDelegation, "connected"), "the row uses the shared status wording");
  }
  const dropped = boardView("connected", snap({ alpha: { lastDelegation: { caller: "claude", cli: "x", mode: "background", launchedAt: "never", outcome: "completed" } } }), NOW);
  assert.deepEqual(dropped.handoffs, [], "a malformed summary is dropped, never invents a row");
});

test("selection is independent: it is not an input to the lists, and a detail never carries another project's data", () => {
  const live = snap({
    alpha: { ...running, lastDelegation: handoff({ cli: "OpenCode CLI" }) },
    beta: { lastDelegation: handoff({ cli: "Antigravity CLI", outcome: "failed" }) },
  });
  assert.equal(boardView.length <= 4, true, "signature: connection, snapshot, now, optional list; no selected room");
  const before = JSON.stringify(boardView("connected", live, NOW));
  const alpha = projectDetail(room("alpha"), "connected", live, NOW);
  const beta = projectDetail(room("beta"), "connected", live, NOW);
  assert.equal(JSON.stringify(boardView("connected", live, NOW)), before, "reading a detail changes nothing global");
  assert.equal(alpha.handoff.route, "Claude → OpenCode CLI");
  assert.equal(beta.handoff.route, "Claude → Antigravity CLI");
  assert.equal(beta.handoff.status, "Reported failed");
  assert.doesNotMatch(JSON.stringify(beta), /OpenCode/, "Beta never shows Alpha's handoff");
  assert.doesNotMatch(JSON.stringify(alpha), /Antigravity/, "Alpha never shows Beta's handoff");
  assert.deepEqual(alpha.rows.find(([term]) => term === "Subagents running"), ["Subagents running", "1"]);
  assert.deepEqual(beta.rows.find(([term]) => term === "Subagents running"), ["Subagents running", "0"]);
  const none = projectDetail(room("delta"), "connected", live, NOW);
  assert.equal(none.handoff, null);
  assert.deepEqual(none.rows[0], ["Latest dispatch", "None"], "a project with no handoff says so, and borrows none");
});

test("empty, partial, stale and unavailable states never claim live activity", () => {
  const empty = boardView("connected", snap({}), NOW);
  assert.deepEqual([empty.active, empty.handoffs], [[], []]);
  assert.equal(empty.notice, null);
  assert.equal(empty.activeSummary, "No running projects");
  assert.equal(empty.activeEmpty, "No projects are running");
  assert.equal(empty.handoffEmpty, "No dispatches yet");

  const partial = boardView("connected", snap({ alpha: { agents: [], partial: ["agents"] } }), NOW);
  assert.equal(partial.projects.find((item) => item.id === "alpha").label, "Incomplete data");
  assert.equal(partial.projects.find((item) => item.id === "alpha").tone, "unknown", "not quiet");
  assert.match(partial.notice, /incomplete/);
  assert.match(partial.activeEmpty, /incomplete/);

  const live = snap({ alpha: { ...running, lastDelegation: handoff({ live: true, outcome: "pending" }) }, delta: running });
  assert.equal(boardView("connected", live, NOW).active.length, 2);
  const stale = boardView("stale", live, NOW);
  assert.deepEqual(stale.active, [], "no live claim on stale data");
  assert.equal(stale.projects.every((item) => item.tone !== "running"), true);
  assert.equal(stale.activeSummary, "Unverified");
  assert.match(stale.notice, /Stale data/);
  assert.equal(stale.handoffs[0].status, "Current status unknown");
  assert.equal(stale.handoffs[0].tone, "unknown");
  assert.match(stale.sync, /^Synced at /, "the last read stays labeled");
  assert.equal(projectDetail(room("alpha"), "stale", live, NOW).tone, "unknown");

  for (const connection of ["unavailable", "connecting"]) {
    const none = boardView(connection, null, NOW);
    assert.deepEqual([none.active, none.handoffs], [[], []]);
    assert.equal(none.activeSummary, "Unverified");
    assert.equal(none.handoffEmpty, "No data yet");
    assert.equal(none.sync, "No data yet.");
  }
  assert.equal(boardView("unavailable", null, NOW).activeEmpty, "Data unavailable");
});

test("a recent desk with an incomplete source is not asserted as zero activity", () => {
  // Recent (Claude wrote lately) + agents source failed + no worker seen: the desk state is "recent", not "partial".
  const recentPartial = snap({ alpha: { claude: { active: true, lastActivity: "2026-11-19T07:39:00Z" }, agents: [], partial: ["agents"] } });
  assert.equal(recentPartial.desks.alpha.state, "recent");
  const view = boardView("connected", recentPartial, NOW);
  assert.match(view.notice, /incomplete/, "the notice follows the partial flag, not the desk state");
  assert.equal(view.activeSummary, "No running projects seen");
  assert.match(view.activeEmpty, /^No running projects seen/);
  assert.deepEqual(view.active, []);
  assert.equal(view.projects.find((item) => item.id === "alpha").label, "Recent activity", "verified activity stays visible");
  assert.equal(view.projects.find((item) => item.id === "alpha").tone, "recent");

  // A transcript source that is incomplete cannot prove "no handoff".
  const transcripts = boardView("connected", snap({ delta: { claude: { active: true }, partial: ["transcripts"] } }), NOW);
  assert.equal(transcripts.handoffEmpty, "No dispatches recorded");
  assert.equal(boardView("connected", snap({ alpha: { partial: ["agents"] } }), NOW).handoffEmpty, "No dispatches yet", "an agents-only failure says nothing about handoffs");
  const visible = boardView("connected", snap({ delta: { partial: ["transcripts"] }, beta: { lastDelegation: handoff() } }), NOW);
  assert.equal(visible.handoffEmpty, null, "a visible handoff is kept");
  assert.equal(visible.handoffs.length, 1);
});

test("a running desk with an incomplete source keeps its live card and shows the notice", () => {
  const live = snap({ alpha: { agents: [{ state: "running" }], delegations: [], partial: ["transcripts"] } });
  assert.equal(live.desks.alpha.state, "running");
  const view = boardView("connected", live, NOW);
  assert.deepEqual(view.active.map((item) => item.id), ["alpha"], "verified activity stays");
  assert.equal(view.activeSummary, "1 running");
  assert.equal(view.active[0].label, "1 subagent running");
  assert.equal(view.projects.find((item) => item.id === "alpha").tone, "running");
  assert.match(view.notice, /incomplete/);
  assert.equal(view.activeEmpty, null);
  assert.equal(view.handoffEmpty, "No dispatches recorded");
  assert.equal(boardView("stale", live, NOW).notice.startsWith("Stale data"), true, "stale still wins over partial");
});

test("fixture sequence through the real feed: two active, a completed handoff, then stale", async () => {
  const bodies = [
    payload({ alpha: running, delta: { delegations: [{ state: "running" }] }, beta: { lastDelegation: handoff() } }),
    new Error("down"),
  ];
  let changes = 0; const timers = [];
  const feed = createWatchFeed(() => { changes += 1; }, {
    fetchImpl: async () => { const next = bodies.shift(); if (next instanceof Error) throw next; return { ok: true, status: 200, json: async () => next }; },
    now: () => NOW, doc: { hidden: false, addEventListener() {} }, every: (run) => timers.push(run),
  });
  feed.start(); await new Promise((resolve) => setTimeout(resolve, 5));
  const live = boardView(feed.connection, feed.snapshot, NOW);
  assert.equal(feed.connection, "connected");
  assert.deepEqual(live.active.map((item) => item.id), ["alpha", "delta"]);
  assert.equal(live.handoffs[0].name, "Beta");
  assert.equal(live.handoffs[0].status, "Reported completed");
  timers[0](); await new Promise((resolve) => setTimeout(resolve, 5));
  const stale = boardView(feed.connection, feed.snapshot, NOW);
  assert.equal(feed.connection, "stale");
  assert.deepEqual(stale.active, []);
  assert.equal(stale.handoffs[0].status, "Reported completed", "a settled outcome stays as last observed");
});

const note = (over = {}) => ({ status: "In progress", updatedAt: "2026-11-19", summary: ["Summary"], gates: ["Gate A"], nextSteps: ["Step 1"], ...over });

test("Shared Brain notes flow watcher payload → snapshot → detail, each project only its own, a malformed one dropped alone", () => {
  const live = snap({
    alpha: { sharedBrain: note({ status: "<b>Alpha</b> & <script>x</script>", gates: ["[link](http://x) <i>raw</i>"] }) },
    beta: { sharedBrain: note({ gates: "junk" }) },
    delta: { sharedBrain: note({ updatedAt: "yesterday" }) },
    epsilon: { sharedBrain: note({ status: null, updatedAt: null, summary: [], gates: null, nextSteps: null }) },
    relay: { sharedBrain: note({ status: "Router only", updatedAt: null, summary: [], gates: null, nextSteps: null }) },
  });
  assert.ok(live, "a malformed note never invalidates the snapshot");
  const alpha = projectDetail(room("alpha"), "connected", live, NOW).brain;
  assert.equal(alpha.status, "<b>Alpha</b> & <script>x</script>", "markup stays plain text, unparsed");
  assert.deepEqual(alpha.gates, ["[link](http://x) <i>raw</i>"]);
  assert.equal(alpha.updated, "2026-11-19");
  for (const id of ["beta", "delta", "epsilon"]) assert.equal(projectDetail(room(id), "connected", live, NOW).brain, null, id + " has no valid note");
  assert.equal(projectDetail(room("gamma"), "connected", live, NOW).brain, null);
  const relay = projectDetail(room("relay"), "connected", live, NOW).brain;
  assert.deepEqual(relay, { status: "Router only", updated: null, gates: null, nextSteps: null }, "no handoff: lists unknown, router status kept");
  assert.deepEqual(projectDetail(room("alpha"), "connected", snap({ alpha: { sharedBrain: note({ gates: [] }) } }), NOW).brain.gates, [], "a verified empty list stays []");
  assert.doesNotMatch(JSON.stringify(projectDetail(room("relay"), "connected", live, NOW)), /Alpha|Gate A/, "RelayDock never shows Alpha's note");
  assert.equal(JSON.stringify(boardView("connected", live, NOW)).includes("Gate A"), false, "notes never reach the global lists");
});

test("poll-time updates: the selected project's detail follows its own rows as they change or disappear", async () => {
  const bodies = [
    payload({ alpha: { ...running, lastDelegation: handoff(), sharedBrain: note() }, beta: { sharedBrain: note({ status: "Beta" }) } }),
    payload({ alpha: { sharedBrain: note({ status: "Completed", gates: [] }) }, beta: { sharedBrain: note({ status: "Beta" }) } }),
    payload({ beta: { sharedBrain: note({ status: "Beta" }) } }),
  ];
  const timers = [];
  const feed = createWatchFeed(() => {}, {
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => bodies.shift() }),
    now: () => NOW, doc: { hidden: false, addEventListener() {} }, every: (run) => timers.push(run),
  });
  const detail = () => projectDetail(room("alpha"), feed.connection, feed.snapshot, NOW);
  feed.start(); await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(detail().handoff.route, "Claude → OpenCode CLI");
  assert.deepEqual(detail().brain.gates, ["Gate A"]);
  timers[0](); await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(detail().id, "alpha", "the selection survives the poll");
  assert.equal(detail().handoff, null, "a vanished row is not kept from the previous poll");
  assert.deepEqual([detail().brain.status, detail().brain.gates], ["Completed", []]);
  timers[0](); await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(detail().brain, null, "a vanished note is not carried over");
  assert.equal(projectDetail(room("beta"), feed.connection, feed.snapshot, NOW).brain.status, "Beta");
});

test("the board is the only view, read-only, one poller, and the pulse respects reduced motion", () => {
  const entry = readFileSync(new URL("../src/entry.ts", import.meta.url), "utf8");
  assert.match(entry, /routeFor\(location\.search\)\.page === "runner"[\s\S]*import\("\.\/runner-page"\)[\s\S]*import\("\.\/office-board"\)/);
  assert.doesNotMatch(entry, /office-2d|office-studio/, "no retired view is routed");

  const source = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8");
  for (const bad of ["__proto", "/@fs/", "simulat", "fixture", "setInterval", "fetch(", "method:", "POST", "innerHTML +=", "localStorage"]) assert.equal(source.includes(bad), false, bad);
  assert.equal(source.match(/createWatchFeed\(/g).length, 1);
  assert.equal(source.match(/\.innerHTML\s*=/g).length, 1, "only the static shell uses innerHTML; payload text goes through textContent");

  const header = source.match(/<header\b[^>]*>[\s\S]*?<\/header>/)?.[0];
  assert.ok(header, "the board has a header");
  assert.doesNotMatch(header, /<a\b[^>]*href=["'][^"']*[?&]scene=(?:2d|v1|v2|studio)\b/, "the header links to no retired view");
  assert.doesNotMatch(header, /2D Office|Studio/);
  assert.match(source, /mountLegacyNotice\(main, routeFor\(location\.search\)\.legacy/, "the notice is mounted once at load");
  const paint = source.slice(source.indexOf("function paintView"), source.indexOf("function paintDetail"));
  assert.doesNotMatch(paint, /legacy|Notice\(/i, "a poll never touches the legacy notice");
  assert.match(source, /focused[\s\S]*\.focus\(\{ preventScroll: true \}\)/, "a rebuilt table gives focus back to the same project");

  const css = readFileSync(new URL("../src/office-board.css", import.meta.url), "utf8");
  const animations = [...css.matchAll(/animation\s*:/g)];
  assert.equal(animations.length, 1, "one animation: the pulse");
  const guarded = css.match(/@media \(prefers-reduced-motion: no-preference\)\s*\{[^}]*animation\s*:[^}]*\}/);
  assert.ok(guarded, "the pulse is declared only where motion is allowed");
  assert.equal(css.includes("transition"), false);
});

const openIde = (...ids) => ({ open: true, ides: ids.map((id) => ({ id, name: { cursor: "Cursor", vscode: "VS Code" }[id], label: "IDE open" })) });
const cursorLane = { id: "cursor", kind: "ide", provider: "cursor", name: "Cursor · Agent", short: "Cursor", role: "IDE Agent",
  status: "running", active: true, activity: "Editing code", startedAt: "2026-11-19T07:39:00Z", lastActivity: "2026-11-19T07:39:50Z" };

test("an open IDE on a quiet project is shown as presence only, never as running", () => {
  const snapshot = snap({ relay: { ide: openIde("cursor", "vscode") } });
  const view = boardView("connected", snapshot, NOW);
  const relay = view.projects.find((item) => item.id === "relay");
  assert.equal(relay.ideLabel, "IDE open · Cursor, VS Code");
  assert.equal(relay.tone, "quiet");
  assert.deepEqual(view.active, []);
  assert.equal(view.activeSummary, "No running projects");
  assert.deepEqual({ ...view, projects: view.projects.map(({ ideLabel, ...rest }) => rest) }, boardView("connected", snap({}), NOW), "nothing else changes");
  const detail = projectDetail(room("relay"), "connected", snapshot, NOW);
  assert.equal(Object.fromEntries(detail.rows)["Open IDEs"], "Cursor · VS Code");
  assert.equal(detail.tone, "quiet");
  assert.equal(Object.hasOwn(Object.fromEntries(detail.rows), "Active agents"), false);
  assert.equal(view.projects.filter((item) => "ideLabel" in item).length, 1, "no other project borrows it");
});

test("data that is not current hides the open IDE", () => {
  const snapshot = snap({ relay: { ide: openIde("cursor") } });
  for (const connection of ["stale", "unavailable", "connecting"]) {
    assert.equal(boardView(connection, snapshot, NOW).projects.some((item) => "ideLabel" in item), false, connection);
    assert.equal(projectDetail(room("relay"), connection, snapshot, NOW).rows.some(([term]) => term === "Open IDEs"), false, connection);
  }
});

test("a running Cursor lane makes the project active on the board", () => {
  const view = boardView("connected", snap({ relay: { lanes: [cursorLane], ide: openIde("cursor") } }), NOW);
  assert.deepEqual(view.active.map(({ id, label }) => [id, label]), [["relay", "Cursor running"]]);
  assert.equal(view.projects.find((item) => item.id === "relay").tone, "running");
});

test("the IDE pill is static, neutral and written as text", () => {
  const source = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8");
  assert.match(source, /setText\(ide, project\.ideLabel \?\? ""\)/);
  const css = readFileSync(new URL("../src/office-board.css", import.meta.url), "utf8");
  const rules = css.match(/\.board-ide-pill[^{]*\{[^}]*\}/g);
  assert.ok(rules.some((rule) => /\[hidden\][^{]*\{ display:none; \}/.test(rule)));
  assert.doesNotMatch(rules.join(""), /green|amber|shadow|animation/);
});

const ago = (seconds) => new Date(NOW - seconds * 1000).toISOString();
const timedRoles = (claudeSeconds, codexSeconds) => ({
  neon: { active: false },
  claude: { active: claudeSeconds !== undefined, workers: 0, model: "claude-sonnet-5-5", activity: "Editing code", ...(claudeSeconds !== undefined ? { startedAt: ago(claudeSeconds) } : {}) },
  codex: { active: codexSeconds !== undefined, workers: 0, ...(codexSeconds !== undefined ? { startedAt: ago(codexSeconds) } : {}) },
});
const event = (key, secondsAgo, over = {}) => ({ key, at: NOW - secondsAgo * 1000, projectId: "relay", text: "x", demo: false, ...over });
const finished = [
  event("claude-relay|run|0123456789ab|1", 30),
  event("codex-relay|stop", 90),
  event("relay|delegation|2026-11-19T07:30:00Z|completed", 200),
  event("relay|delegation|2026-11-19T07:31:00Z|completed", 90, { text: "Claude → Codex CLI · RelayDock · dispatch completed" }),
  event("relay|delegation|2026-11-19T07:32:00Z|failed", 300),
  event("claude-relay|start", 310),
  event("seed|claude-relay", 320, { seed: true }),
  event("demo|0", 40, { demo: true }),
  event("claude-alpha|stop", 50, { projectId: "alpha" }),
];

test("telemetry: counts running projects and lanes, and flags a run from exactly five minutes", () => {
  const snapshot = snap({ alpha: { roles: timedRoles(299) }, relay: { roles: timedRoles(60, 300) }, delta: running });
  const { kpis, activeCards } = boardTelemetry("connected", snapshot, NOW);
  assert.deepEqual(activeCards.map((card) => card.id), ["relay", "alpha", "delta"], "overdue first, then the longest run, then untimed");
  assert.deepEqual([...activeCards.map((card) => card.id)].sort(), boardView("connected", snapshot, NOW).active.map((item) => item.id).sort());
  assert.deepEqual([kpis.runningProjects, kpis.totalProjects, kpis.runningLanes, kpis.watchdogCount, kpis.overdueProjectId], [3, 6, 3, 1, "relay"]);
  assert.deepEqual(kpis.providerBreakdown, [{ hueKey: "claude", short: "Sonnet", count: 2 }, { hueKey: "codex", short: "Codex", count: 1 }]);
  const [relay, alpha, delta] = activeCards;
  assert.deepEqual([relay.maxElapsedMs, relay.watchdog, relay.watchdogPct], [300_000, true, 100]);
  assert.deepEqual(relay.lanes.map((lane) => [lane.short, lane.elapsedText, lane.watchdog]), [["Sonnet", "01:00", false], ["Codex", "05:00", true]]);
  assert.deepEqual([alpha.maxElapsedMs, alpha.watchdog, alpha.watchdogPct], [299_000, false, 100], "the rail may round up; only 300 s is overdue");
  assert.deepEqual(delta, { id: "delta", name: "Delta", label: "1 subagent running", watchdog: false, watchdogPct: 0, lanes: [] }, "no role summary: no invented lane or timer");
  assert.equal(boardTelemetry("connected", snapshot, NOW + 1000).kpis.watchdogCount, 2);
});

test("telemetry: Neon runs are timed by the same watchdog rule as the flow map", () => {
  const roles = { ...timedRoles(), neon: { active: true, focus: "Verifying", startedAt: ago(400) } };
  const snapshot = snap({ relay: { roles } });
  assert.equal(boardTelemetry("connected", snapshot, NOW).activeCards[0].lanes[0].watchdog, true);
  assert.equal(flowMapModel("connected", snapshot, NOW).links.find((link) => link.id === "neon-relay").watchdog, true);
});

test("telemetry: data that is not current clears every live number, and keeps the session count", () => {
  const snapshot = snap({ relay: { roles: timedRoles(600, 600) } });
  for (const [connection, data] of [["stale", snapshot], ["unavailable", snapshot], ["connecting", snapshot], ["unavailable", null], ["connected", null]]) {
    const { kpis, activeCards } = boardTelemetry(connection, data, NOW, rooms, finished);
    assert.deepEqual(activeCards, [], connection);
    assert.deepEqual(kpis, { runningProjects: 0, totalProjects: 6, runningLanes: 0, watchdogCount: 0, overdueProjectId: null, sessionCompleted: 4, providerBreakdown: [] });
  }
});

test("session history: finishes from the real feed survive its short list, once each and never from the preview", () => {
  const feed = createEventFeed();
  let history = [];
  for (let i = 0; i < 24; i++) {
    const at = NOW + i * 3000;
    feed.observe("connected", officeSnapshot({ ...payload(i % 2 ? { relay: { roles: timedRoles(10) } } : { relay: { roles: timedRoles() } }), observedAt: new Date(at).toISOString() }, at));
    history = rememberEvents(history, feed.events());
  }
  const count = (events) => boardTelemetry("connected", null, NOW, rooms, events).kpis.sessionCompleted;
  assert.equal(count(history), 11, "every stop seen");
  assert.ok(count(feed.events()) < 11, "the listed feed alone forgets older finishes");
  assert.deepEqual(rememberEvents(history, feed.events()), history, "a repeated poll adds nothing");
  assert.deepEqual(rememberEvents([], [event("demo|0", 1, { demo: true })]), []);
  assert.equal(rememberEvents(history, [], 5).length, 5, "bounded");
});

test("session history: evicting a finish from the sparkline leaves both completion totals monotonic", () => {
  const session = createSessionTelemetry();
  const stop = event("codex-relay|stop", 600);
  const count = () => [
    boardTelemetry("stale", null, NOW, rooms, session).kpis.sessionCompleted,
    projectStats(room("relay"), "stale", null, NOW, session).sessionRuns,
  ];
  session.observe([stop, stop, event("claude-relay|stop", 601, { demo: true }), event("claude-relay|stop", 602, { seed: true })]);
  assert.deepEqual(count(), [1, 1]);
  session.observe(Array.from({ length: SESSION_EVENTS_MAX }, (_, i) => event("codex-relay|start", i)));
  assert.equal(session.events.length, SESSION_EVENTS_MAX);
  assert.ok(!session.events.includes(stop));
  session.observe([stop]);
  assert.deepEqual(count(), [1, 1], "replaying an evicted finish does not increment either counter");
  session.observe([event("codex-relay|stop", 0)]);
  assert.deepEqual(count(), [2, 2]);
});

test("session history: finish identities and unmatched groups evict oldest entries", () => {
  const stops = Array.from({ length: 1001 }, (_, i) => event("codex-relay|stop", 1000 - i));
  const oldest = stops[0];
  const newest = stops.at(-1);

  const identities = createSessionTelemetry();
  identities.observe(stops);
  identities.observe([newest]);
  assert.equal(identities.completed(), 1001, "a recent replay is deduplicated");
  identities.observe([oldest]);
  assert.equal(identities.completed(), 1002, "a replay past the FIFO window has a fresh identity");
  assert.equal(identities.completed("relay"), 1002);

  const pairs = createSessionTelemetry();
  pairs.observe(stops);
  const delegation = (stop, id) => ({
    ...stop, key: `relay|delegation|${id}|completed`, text: "Claude → Codex CLI · RelayDock · dispatch completed",
  });
  pairs.observe([delegation(newest, "recent")]);
  assert.equal(pairs.completed(), 1001, "a recent unmatched finish still pairs");
  pairs.observe([delegation(oldest, "expired")]);
  assert.equal(pairs.completed(), 1002, "the oldest unmatched group was evicted");
});

test("session history: each lane or delegation matches at most one same-target finish", () => {
  const codex = event("codex-relay|stop", 90);
  const claude = event("claude-relay|stop", 90);
  const first = finished[3];
  const second = { ...first, key: "relay|delegation|2026-11-19T07:32:00Z|completed" };
  const other = { ...first, key: "relay|delegation|2026-11-19T07:33:00Z|completed", text: "Claude → OpenCode CLI · RelayDock · dispatch completed" };
  const count = (history) => boardTelemetry("connected", null, NOW, rooms, history).kpis.sessionCompleted;
  assert.equal(count([codex, claude]), 2, "two lanes at one timestamp");
  assert.equal(count([first, second]), 2, "two delegations to one target at one timestamp");
  assert.equal(count([claude, first]), 2, "a same-project finish on another lane is separate");
  assert.equal(count([codex, claude, first, second, other]), 4);

  const session = createSessionTelemetry();
  const buffered = event("codex-relay|run|0123456789ab|2", 90);
  session.observe([first]);
  assert.equal(count(session), 1);
  session.observe([buffered]);
  assert.equal(count(session), 1, "a matching buffered finish can arrive on a later poll");
  session.observe([second, other, claude, buffered]);
  assert.equal(count(session), 4);

  const feed = createEventFeed();
  feed.observe("connected", snap({ relay: { roles: timedRoles(undefined, 90), lastDelegation: handoff({ cli: "Codex CLI", live: true, outcome: "pending" }) } }));
  feed.observe("connected", officeSnapshot({
    ...payload({ relay: { roles: timedRoles(), lastDelegation: handoff({ cli: "Codex CLI" }) } }),
    observedAt: new Date(NOW).toISOString(),
  }, NOW));
  assert.ok(feed.events().some((event) => event.key === "codex-relay|stop"));
  assert.ok(feed.events().some((event) => event.key.endsWith("|completed")));
  assert.equal(count(feed.events()), 1, "the real feed emits both reports for the same Codex finish");
});

test("project stats: running, recent and quiet lanes including the Hydrogen model lane and Cursor", () => {
  const lane = (id, kind, provider, short, role, over) => ({ id, kind, provider, name: short, short, role, status: "quiet", active: false, ...over });
  const hydrogen = lane("model-gemini-4-hydrogen-xhigh", "model", "antigravity", "Hydrogen", "Dynamic model",
    { status: "running", active: true, model: "gemini-4-hydrogen-xhigh", activity: "Working", startedAt: ago(125) });
  const lanes = [
    lane("neon", "core", "antigravity", "Neon", "Coordinator", { status: "recent", lastActivity: ago(120) }),
    lane("claude", "core", "claude", "Claude", "Lead Coder", { lastActivity: ago(3600) }),
    lane("codex", "core", "codex", "Codex", "Backend & Audit", { status: "unknown", partial: true }),
    hydrogen,
    { ...cursorLane, startedAt: ago(30) },
  ];
  const snapshot = snap({ relay: { lanes } });
  const stats = projectStats(room("relay"), "connected", snapshot, NOW);
  assert.deepEqual(stats.lanes.map((item) => [item.short, item.hueKey, item.status]), [
    ["Neon", "neon", "recent"], ["Claude", "claude", "quiet"], ["Codex", "codex", "unknown"], ["Hydrogen", "extra", "running"], ["Cursor", "extra", "running"]]);
  assert.deepEqual([stats.runningCount, stats.recentCount], [2, 1]);
  const found = stats.lanes.find((item) => item.short === "Hydrogen");
  assert.deepEqual([found.model, found.activity, found.elapsedText, found.watchdog], ["gemini-4-hydrogen-xhigh", "Working", "02:05", false]);

  for (const connection of ["stale", "unavailable", "connecting"]) {
    const old = projectStats(room("relay"), connection, snapshot, NOW);
    assert.deepEqual([old.runningCount, old.recentCount, old.sparkBuckets.reduce((a, b) => a + b)], [0, 0, 0], connection);
    assert.ok(old.lanes.every((item) => item.status === "unknown" && !item.elapsedText && !item.activity && !item.watchdog));
  }
  assert.equal(projectStats(room("unassigned"), "connected", snapshot, NOW), null);
  assert.deepEqual(projectStats(room("relay"), "connected", null, NOW).lanes, []);
});

test("project stats: fifteen one-minute buckets from this project's real events plus its live runs", () => {
  const events = [event("a|start", 0), event("b|stop", 59), event("c|stop", 60), event("d|stop", 14 * 60 + 59),
    event("e|stop", 15 * 60), event("future|start", -5), event("f|stop", 0, { projectId: "alpha" }), event("demo|1", 0, { demo: true })];
  const quiet = projectStats(room("relay"), "connected", snap({}), NOW, events);
  assert.deepEqual(quiet.sparkBuckets, [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 3]);
  assert.deepEqual([quiet.sparkMax, quiet.sessionRuns], [3, 4]);
  const snapshot = snap({ relay: { roles: timedRoles(150, 3600) } });
  assert.deepEqual(projectStats(room("relay"), "connected", snapshot, NOW).sparkBuckets, [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2]);
  assert.deepEqual(projectStats(room("relay"), "stale", snapshot, NOW, events).sparkBuckets, quiet.sparkBuckets, "stale data adds no live run");
  assert.deepEqual(projectStats(room("relay"), "connected", snap({}), NOW).sparkMax, 1);
});

test("project stats: disconnected sparkbars keep history and Board timers share the one-minute clock tolerance", () => {
  const snapshot = snap({ relay: { roles: timedRoles(-60, -86_400) } });
  const events = [event("slight|start", -60), event("future|start", -61)];
  const live = projectStats(room("relay"), "connected", snapshot, NOW, events);
  assert.equal(live.live, true);
  assert.deepEqual(live.sparkBuckets, [...Array(14).fill(0), 2]);
  assert.deepEqual(live.lanes.filter((lane) => lane.status === "running").map((lane) => lane.elapsedText), ["00:00", undefined]);
  const [card] = boardTelemetry("connected", snapshot, NOW).activeCards;
  assert.deepEqual(card.lanes.map((lane) => [lane.elapsedText, lane.watchdog]), [["00:00", false], [undefined, false]]);
  for (const connection of ["stale", "unavailable", "connecting"]) {
    const history = projectStats(room("relay"), connection, snapshot, NOW, events);
    assert.equal(history.live, false, connection);
    assert.deepEqual(history.sparkBuckets, [...Array(14).fill(0), 1], connection);
  }
  const source = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8");
  assert.match(source, /setData\(bar, "active", String\(count > 0 && stats\.live\)\)/);
  assert.match(source, /setData\(bar, "history", String\(count > 0 && !stats\.live\)\)/);
});

test("the project filter ignores case and diacritics; its / shortcut never steals typing", () => {
  assert.equal(matchesProject("Café List", " cafe "), true);
  assert.equal(matchesProject("Café Déjà", "cafe deja"), true);
  assert.equal(matchesProject("Beta", ""), true);
  assert.equal(matchesProject("Beta", "relay"), false);
  const state = { composerOpen: false, projectIds: ["alpha", "beta"] };
  assert.deepEqual(resolveShortcut({ key: "/" }, state), { kind: "focus-filter" });
  assert.equal(resolveShortcut({ key: "/" }, { ...state, composerOpen: true }), null);
  const input = { tagName: "INPUT" };
  assert.equal(isEditableTarget(input), true);
  for (const key of ["/", "1", "2", "n"]) assert.equal(resolveShortcut({ key, target: input }, state), null, key);
  for (const patch of [{ ctrlKey: true }, { repeat: true }, { isComposing: true }]) assert.equal(resolveShortcut({ key: "/", ...patch }, state), null);
  assert.deepEqual(resolveShortcut({ key: "2" }, state), { kind: "select-project", projectId: "beta" });
});

test("the / shortcut defers filter focus until keyup", () => {
  const source = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8");
  const shortcuts = source.slice(source.indexOf("// Single-key shortcuts"), source.indexOf("// Live run/gate badge"));
  const keyupStart = shortcuts.indexOf('document.addEventListener("keyup"');
  const keydown = shortcuts.slice(0, keyupStart);
  const keyup = shortcuts.slice(keyupStart);
  assert.doesNotMatch(keydown, /filterInput\.focus\(/);
  assert.match(keydown, /event\.preventDefault\(\);[\s\S]*?action\.kind === "focus-filter"\) pendingFilterKey = true;/);
  assert.match(keyup, /if \(pendingFilterKey && event\.key === "\/"\) \{\s*pendingFilterKey = false;\s*if \(document\.querySelector\("\.neon-composer\[open\]"\) === null && view !== "map"\) \{\s*filterInput\.focus\(\{ preventScroll: true \}\);/);
});

test("keyboard and card selection recover visible sidebar buttons through the filter", () => {
  const source = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8");
  assert.match(source, /if \(navButtons\.get\(id\)\?\.hidden\) clearFilter\(\);[\s\S]*?selected = id;/);
  assert.match(source, /event\.key !== "Escape"[^\n]*\n\s*event\.preventDefault\(\);\s*clearFilter\(\);\s*roomButtonForFocus\(selected\)\?\.focus\(\);/);
  assert.match(source, /if \(button && !button\.hidden\) return button;[\s\S]*?\.find\(\(roomButton\) => roomButton && !roomButton\.hidden\)/);
  const cards = source.slice(source.indexOf("function paintCards"), source.indexOf("function paintDots"));
  assert.match(cards, /\?\? roomButtonForFocus\(focused\) \?\? activeBox\.querySelector<HTMLButtonElement>\("\.board-live-open"\) \?\? filterInput/);
});

test("board styles keep stale light text and both themes' filter and history marks readable", () => {
  const css = readFileSync(new URL("../src/office-board.css", import.meta.url), "utf8");
  assert.doesNotMatch(css, /^main\[data-connection="stale"\][^{]*\{[^}]*opacity:\s*0?\.\d+/m);
  assert.match(css, /\.board-filter-input \{[^}]*border:1px solid var\(--dot\)/);
  assert.match(css, /\.board-stat-lane\[data-status="unknown"\] \.board-stat-pill \{ color:var\(--amber\);/);
  assert.match(css, /\.board-spark-bar\[data-history="true"\] \{ background:var\(--recent\); border:1px solid var\(--recent-rule\);/);
  const luminance = (hex) => {
    const [r, g, b] = hex.match(/../g).map((byte) => {
      const s = parseInt(byte, 16) / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [light, dark] = [...css.matchAll(/body\.office-board \{([^}]*)\}/g)].map((match) => match[1]);
  const contrast = (palette, foreground, background) => {
    const color = (name) => luminance(palette.match(new RegExp(`--${name}:#([0-9a-f]{6})`))[1]);
    const [lower, higher] = [color(foreground), color(background)].sort((a, b) => a - b);
    return (higher + 0.05) / (lower + 0.05);
  };
  for (const palette of [light, dark]) {
    assert.ok(contrast(palette, "dot", "surface") >= 3);
    assert.ok(contrast(palette, "recent-rule", "paper") >= 3);
  }
  assert.ok(contrast(light, "quiet", "surface") >= 4.5);
  assert.ok(contrast(light, "amber", "surface") >= 4.5);
});

test("board styles stack the KPI tiles and let long labels wrap on narrow screens", () => {
  const css = readFileSync(new URL("../src/office-board.css", import.meta.url), "utf8");
  assert.match(css, /@media \(max-width:480px\) \{\s*\.board-kpi-strip \{ grid-template-columns:minmax\(0, 1fr\); \}/);
  for (const selector of ["board-kpi-value", "board-kpi-note", "board-agent-pill", "board-live strong", "board-lane-chip", "board-room-name"]) {
    assert.match(css, new RegExp(`\\.${selector} \\{[^}]*min-width:0;[^}]*overflow-wrap:anywhere;`));
  }
  assert.match(css, /\.board-live-top \{[^}]*flex-wrap:wrap/);
  assert.match(css, /\.board-live-open \{[^}]*min-width:0;[^}]*max-width:100%/);
  assert.match(css, /\.board-rooms button \{ width:auto; max-width:100%;/);
  assert.match(css, /\.board-detail h3 \{[^}]*overflow-wrap:anywhere;/);
});

test("telemetry transitions live only in motion-craft.css, mirrored for the opt-in", () => {
  const css = readFileSync(new URL("../src/motion-craft.css", import.meta.url), "utf8");
  for (const selector of [".board-kpi-tile", ".board-live", ".board-lane-chip", ".board-live-rail > span", ".board-spark-bar"]) {
    assert.equal(css.split(selector + ",").length + css.split(selector + ")").length - 2, 2, selector);
  }
  const source = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8");
  assert.match(source, /if \(action\.kind === "focus-filter" && view === "map"\) return;/, "an invisible filter does not consume the key");
});

test("compact 2.5D board shell: 3-icon copy toolbar, collapsible tech drawer, and horizontal agent deck", () => {
  const source = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8");
  for (const needle of [
    'title="Copy zero-token clean resume pack for a fresh chat"',
    'title="Copy folder path"',
    'title="Copy compact-all command"',
    "<span>Resume</span>",
    "<span>Folder</span>",
    "<span>Compact</span>",
    'class="board-sr-only" role="status" aria-live="polite"',
    'class: "board-tech-drawer"',
    'class: "board-detail-signals"',
    'class: "board-brain-more"',
    "agentGlyph(",
    "sameProject",
  ]) {
    assert.ok(source.includes(needle), needle);
  }
  const writeStatsFn = source.slice(source.indexOf("function writeStats"), source.indexOf("/**\n * Runs after paintDetail"));
  assert.doesNotMatch(writeStatsFn, /new RegExp\(/, "lane.short must never be compiled into a RegExp");
  const css = readFileSync(new URL("../src/office-board.css", import.meta.url), "utf8");
  assert.match(css, /\.board-actions \{ display:grid; grid-template-columns:repeat\(3, minmax\(0, 1fr\)\);/);
  assert.match(css, /\.board-stats-lanes \{ display:grid; grid-template-columns:repeat\(3, minmax\(0, 1fr\)\);/);
  assert.match(css, /--shadow-deck:/);
});

// ---------- Polish pack: Work Board ----------
const dirtyHygiene = (dirtyCount) => ({ status: "dirty", label: "Uncommitted", issues: ["dirty"], handoffLines: 20, headSha: "abc1234", dirtyCount, aheadCount: 0 });
const brainNote = (patch = {}) => ({ status: "In progress", updatedAt: "2026-11-19", summary: [], gates: [], nextSteps: [], ...patch });
const polishLive = { agents: [{ state: "running" }] };

test("polish: an active card's context follows gates, then the next step, then uncommitted files, from its own desk only", () => {
  const ctx = (patch) => boardTelemetry("connected", snap({ alpha: { ...polishLive, ...patch } }), NOW).activeCards[0];
  assert.equal(ctx({ sharedBrain: brainNote({ gates: ["Owner approval pending"], nextSteps: ["Task B"] }) }).context, "1 pending gate · Owner approval pending");
  assert.equal(ctx({ sharedBrain: brainNote({ gates: ["A", "B"], nextSteps: ["Task B"] }), brainHygiene: dirtyHygiene(3) }).context, "2 pending gates · A", "a lower signal is never appended to a gate");
  assert.equal(ctx({ sharedBrain: brainNote({ nextSteps: ["Task B", "Task C"] }) }).context, "Next: Task B");
  assert.equal(ctx({ sharedBrain: brainNote({ nextSteps: ["Task B"] }), brainHygiene: dirtyHygiene(2) }).context, "Next: Task B", "nor to a next step");
  assert.equal(ctx({ brainHygiene: dirtyHygiene(4) }).context, "+4 uncommitted");
  const none = ctx({});
  assert.equal(Object.hasOwn(none, "context"), false, "no context key when there is nothing to say");
  assert.equal(none.label, "1 subagent running", "the label stays for backward compatibility");
  // Another project's gate never reaches this card.
  const other = boardTelemetry("connected", snap({ alpha: polishLive, relay: { sharedBrain: brainNote({ gates: ["Relay only"] }) } }), NOW).activeCards;
  assert.equal(other.length, 1);
  assert.equal(Object.hasOwn(other[0], "context"), false);
});

test("polish: boardView attaches gateCount and dirtyCount only above zero and never carries gate text", () => {
  const plain = boardView("connected", snap({}), NOW);
  assert.ok(plain.projects.every((item) => !("gateCount" in item) && !("dirtyCount" in item)));
  const view = boardView("connected", snap({
    alpha: { sharedBrain: brainNote({ gates: ["Gate A", "Gate B"] }), brainHygiene: dirtyHygiene(5) },
    relay: { sharedBrain: brainNote({ gates: [] }) },
  }), NOW);
  const alpha = view.projects.find((item) => item.id === "alpha");
  assert.equal(alpha.gateCount, 2);
  assert.equal(alpha.dirtyCount, 5);
  assert.equal("gateCount" in view.projects.find((item) => item.id === "relay"), false, "an empty gate list adds no field");
  assert.doesNotMatch(JSON.stringify(view), /Gate A/);
});

test("polish: counts are claims about the present, so stale, unavailable and connecting views omit them", () => {
  const snapshot = snap({ alpha: { sharedBrain: brainNote({ gates: ["Gate A"] }), brainHygiene: dirtyHygiene(2) } });
  assert.equal(boardView("connected", snapshot, NOW).projects.find((item) => item.id === "alpha").gateCount, 1);
  for (const connection of ["stale", "unavailable", "connecting"]) {
    const projects = boardView(connection, snapshot, NOW).projects;
    assert.ok(projects.every((item) => !("gateCount" in item) && !("dirtyCount" in item)), connection);
    assert.equal(projects.filter((item) => matchesProjectFilter(item, "gates") || matchesProjectFilter(item, "dirty")).length, 0, connection);
  }
});

test("polish: a sanitized handoff gate reaches the active card without its token", async () => {
  const { parseHandoff } = await import("../shared-brain-reader.mjs");
  const gitlab = ["glpat", "abcdef1234567890"].join("-");
  const npm = ["npm", "abcdef1234567890"].join("_");
  const parsed = parseHandoff(["# Relay", "", "Updated: 2026-11-19", "", "## Pending gates", "", `- Rotate ${gitlab} and ${npm} before handoff.`, ""].join("\n"));
  assert.ok(parsed.gates.length > 0);
  const { activeCards } = boardTelemetry("connected", snap({ alpha: { ...polishLive, sharedBrain: brainNote({ gates: parsed.gates }) } }), NOW);
  assert.match(activeCards[0].context, /\[redacted\]/);
  assert.doesNotMatch(activeCards[0].context, /glpat-|npm_/);
});

test("polish: live filtering moves focus off a button it hides, and says when it is waiting for data", async () => {
  const { runInNewContext } = await import("node:vm");
  const { default: ts } = await import("typescript");
  const board = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const code = board.slice(board.indexOf("function roomButtonForFocus"), board.indexOf("/** Keep the navigation"))
    + board.slice(board.indexOf("let quickFilter"), board.indexOf("function clearFilter"))
    + "\nglobalThis.run = (filter, id) => { quickFilter = filter; selected = id; applyFilter(); };"
    + "\nglobalThis.seed = (entries) => { for (const [id, fact] of entries) projectFacts.set(id, fact); };";
  const { outputText } = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
  class Btn { constructor(name) { this.name = name; this.hidden = false; this.dataset = {}; } focus() { env.document.activeElement = this; } setAttribute() {} }
  const filterInput = new Btn("input"); filterInput.value = "";
  const quick = ["all", "gates", "dirty"].map((filter) => Object.assign(new Btn(filter), { dataset: { filter } }));
  const rooms2 = [{ id: "a", name: "Alpha" }, { id: "b", name: "Beta" }];
  const navButtons = new Map(rooms2.map((item) => [item.id, new Btn(item.id)]));
  const env = {
    document: { activeElement: null }, HTMLButtonElement: Btn, projects: rooms2, navButtons, selected: "a", matchesProject, matchesProjectFilter,
    roomsBox: { contains: (node) => navButtons.has(node.name) }, quickButtons: quick, filterInput, filterClear: new Btn("clear"), filterNone: new Btn("none"),
    feed: { connection: "connected" }, setText: (node, text) => { node.text = text; },
  };
  runInNewContext(outputText, env);
  env.seed([["a", { id: "a", name: "Alpha", label: "", tone: "quiet", gateCount: 1 }], ["b", { id: "b", name: "Beta", label: "", tone: "quiet" }]]);
  // Path 1: the focused button is hidden; focus goes to the (visible) selected project's button.
  env.document.activeElement = navButtons.get("b");
  env.run("gates", "a");
  assert.equal(navButtons.get("b").hidden, true);
  assert.equal(env.document.activeElement, navButtons.get("a"));
  assert.equal(env.filterNone.text, "No matching projects");
  // Path 2: nothing is visible; focus lands on the active quick-filter button, and a disconnected feed says it is waiting.
  env.feed.connection = "stale";
  env.document.activeElement = navButtons.get("a");
  env.run("dirty", "a");
  assert.ok([...navButtons.values()].every((button) => button.hidden));
  assert.equal(env.document.activeElement, quick[2]);
  assert.equal(env.filterNone.text, "Waiting for live data to filter");
  // Focus that was never on a hidden sidebar button is left alone.
  env.document.activeElement = filterInput;
  env.run("dirty", "a");
  assert.equal(env.document.activeElement, filterInput);
  // Back to "all": everything is visible again and the message is the plain one.
  env.run("all", "a");
  assert.ok([...navButtons.values()].every((button) => !button.hidden));
  assert.equal(env.filterNone.text, "No matching projects");
});

test("polish: matchesProjectFilter covers all four quick filters", () => {
  const base = { id: "p", name: "P", label: "", tone: "quiet" };
  const projects = {
    quiet: base, running: { ...base, tone: "running" }, gated: { ...base, gateCount: 1 }, dirty: { ...base, dirtyCount: 2 }, zero: { ...base, gateCount: 0, dirtyCount: 0 },
  };
  const pick = (filter) => Object.entries(projects).filter(([, project]) => matchesProjectFilter(project, filter)).map(([name]) => name);
  assert.deepEqual(pick("all"), ["quiet", "running", "gated", "dirty", "zero"]);
  assert.deepEqual(pick("running"), ["running"]);
  assert.deepEqual(pick("gates"), ["gated"]);
  assert.deepEqual(pick("dirty"), ["dirty"]);
});

test("polish: board shell wiring - empty handoff collapse, context label, quick filter, Claude time, quiet KPIs, detail head order", () => {
  const source = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const css = readFileSync(new URL("../src/office-board.css", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  // P1-1
  assert.match(source, /handoffTable\.hidden = view\.handoffs\.length === 0;\s*setData\(latestBox, "empty", String\(view\.handoffs\.length === 0\)\)/);
  assert.match(css, /\.board-latest\[data-empty="true"\] \{[^}]*display:flex/);
  assert.match(css, /\.board-latest\[data-empty="true"\] \.board-secondary \{ display:none; \}/);
  // P1-2
  assert.match(source, /card\.context \?\? \(card\.lanes\.length === 0 \? card\.label : undefined\)/);
  assert.match(css, /\.board-live-label \{[^}]*overflow:hidden; text-overflow:ellipsis; white-space:nowrap;/);
  // P1-3
  assert.match(source, /class="board-quick-filters" role="group" aria-label="Quick project filters"/);
  for (const filter of ["all", "running", "gates", "dirty"]) assert.ok(source.includes(`data-filter="${filter}"`), filter);
  assert.ok(source.includes('data-filter="gates" aria-pressed="false" title="Has pending gates"'));
  assert.match(source, /matchesProject\(room\.name, query\) && \(quickFilter === "all" \|\|/);
  assert.match(source, /function clearFilter\(\): void \{\s*filterInput\.value = "";\s*quickFilter = "all";\s*applyFilter\(\);/);
  const paint = source.slice(source.indexOf("function paintView"), source.indexOf("function paintDetail"));
  assert.ok(paint.includes("applyFilter();"), "a live update re-evaluates the quick filter");
  assert.match(css, /\.board-quick-filters \{ display:grid; grid-template-columns:repeat\(2, minmax\(0, 1fr\)\);/);
  assert.match(css, /\.board-room-gates \{[^}]*white-space:nowrap;/);
  // P1-4
  assert.ok(source.includes("`Claude at ${claudeRow}`"));
  assert.doesNotMatch(source, /`Claude · /);
  for (const placeholder of ['"—"', '"Not recorded"', '"Unreadable"', '"Not seen"', '"Unverified"']) assert.ok(source.includes(placeholder), placeholder);
  assert.ok(source.includes('setData(watchdog, "quiet", String(watchdogQuiet))'));
  assert.ok(source.includes("const watchdogQuiet = live && kpis.watchdogCount === 0;"));
  assert.ok(source.includes('setData(kpiStrip, "compactTail", String(watchdogQuiet && completedQuiet))'));
  assert.match(css, /@media \(min-width:981px\) \{\s*\.board-kpi-strip\[data-compact-tail="true"\] \{ grid-template-columns:minmax\(0, 1\.3fr\) minmax\(0, 1\.7fr\) minmax\(0, 0\.85fr\) minmax\(0, 0\.85fr\); \}/);
  assert.match(css, /\.board-kpi-tile\[data-quiet="true"\] \.board-kpi-value strong \{ color:var\(--quiet\); font-size:17px; \}/);
  // P2-5: the name and status sit above the copy buttons; the body below holds the rest.
  const from = source.indexOf('<section class="board-detail"');
  const shell = source.slice(from, source.indexOf("</section>", from));
  assert.ok(shell.indexOf('class="board-detail-head"') > 0);
  assert.ok(shell.indexOf('class="board-detail-head"') < shell.indexOf('class="board-actions"'));
  assert.ok(shell.indexOf('class="board-actions"') < shell.indexOf('class="board-detail-body"'));
  assert.doesNotMatch(source.slice(source.indexOf("detailBox.replaceChildren(\n      signalsBox")), /board-detail-head/);
  // P2-7: softer dark accents; the alert keeps amber.
  assert.match(css, /:root\[data-theme="dark"\] \.office-board \.board-kpi-tile \{ border-top-color:var\(--kpi-edge-projects\); \}/);
  assert.match(css, /--kpi-edge-projects:#2b6b53; --kpi-edge-lanes:#385f82;/);
  assert.match(css, /:root\[data-theme="dark"\] \.office-board \.board-kpi-tile\[data-kpi="watchdog"\]\[data-alert="true"\] \{ border-top-color:var\(--amber\); \}/);
  // QA P1-3: a quick filter that finds nothing on non-current data says it is waiting.
  assert.ok(source.includes('quickFilter !== "all" && feed.connection !== "connected" && shown === 0 ? "Waiting for live data to filter" : "No matching projects"'));
  // QA P1-4: focus leaves a button that live filtering hides, and a vanished handoff row never lands on a hidden sidebar button.
  const apply = source.slice(source.indexOf("function applyFilter"), source.indexOf("function clearFilter"));
  assert.ok(apply.indexOf("const active = document.activeElement;") < apply.indexOf("hidden = !match"), "focus is read before anything is hidden");
  assert.match(apply, /active instanceof HTMLButtonElement && roomsBox\.contains\(active\) && active\.hidden\) \{\s*\(roomButtonForFocus\(selected\) \?\? quickButtons\.find\(\(button\) => button\.dataset\.filter === quickFilter\) \?\? filterInput\)\.focus\(\{ preventScroll: true \}\);/);
  assert.match(paint, /tbody\.querySelector<HTMLElement>\(`button\[data-room="\$\{focused\}"\]`\) \?\? tbody\.querySelector<HTMLElement>\("button\[data-room\]"\)\s*\?\? roomButtonForFocus\(focused\) \?\? filterInput\)\.focus\(\{ preventScroll: true \}\)/);
  assert.doesNotMatch(paint, /navButtons\.get\(focused\)/, "a hidden sidebar button is never a focus target");
  // QA P2-2: the full context reaches hover (title on the covering button) and keyboard / screen readers (aria-describedby).
  assert.ok(source.includes("attrs: { id: `board-live-ctx-${card.id}` }"));
  assert.match(source, /open\.title !== labelTitle\) open\.title = labelTitle;\s*if \(labelText\) open\.setAttribute\("aria-describedby", label\.id\);\s*else open\.removeAttribute\("aria-describedby"\);/);
  // Hygiene invariants of the board stylesheet.
  assert.equal(css.includes("transition"), false);
  assert.doesNotMatch(css, /blur\(|backdrop-filter/);
  assert.equal([...css.matchAll(/animation\s*:/g)].length, 1);
});
