import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { officeSnapshot } from "../src/office-snapshot.ts";
import { rooms, watchKeys } from "../src/office-rooms.ts";
import { createEventFeed, demoEvents, eventId, FEED_MAX, SEED_MAX, focusIndex, visibleEvents } from "../src/event-feed.ts";
import { brainName, gatePillEnabled, nextPendingGateProject, pendingGateProjects, sessionStartPrompt, workspacePath } from "../src/project-actions.ts";
import { resolveTheme, searchForTheme, THEME_KEY } from "../src/theme.ts";
import { BEAM_LAYERS, createFlowMap } from "../src/flow-map.ts";
import { flowMapModel } from "../src/flow-map-model.ts";
import { tabTitle } from "../src/tab-title.ts";

const NOW = Date.parse("2026-12-02T05:41:00Z");
const at = (ms) => new Date(ms).toISOString();
const quietRoles = () => ({ neon: { active: false }, claude: { active: false, workers: 0 }, codex: { active: false, workers: 0 } });
const snap = (patch = {}, observed = NOW) => {
  const projects = Object.fromEntries(watchKeys.map((id) => [id, { claude: { active: false }, agents: [], delegations: [], roles: quietRoles() }]));
  for (const [id, change] of Object.entries(patch)) Object.assign(projects[id], change);
  return officeSnapshot({ observedAt: at(observed), projects }, observed);
};
const running = (who) => ({ roles: { ...quietRoles(), [who]: who === "neon" ? { active: true } : { active: true, workers: 1 } } });
const delegation = (outcome, live, launched = NOW - 60000, cli = "Codex CLI") => ({ lastDelegation: { caller: "claude", cli, mode: "background", launchedAt: at(launched), outcome, live } });

// ---------- event-feed.ts ----------
test("event feed: the first connected snapshot is a baseline; start and finish transitions are recorded newest first", () => {
  const feed = createEventFeed();
  feed.observe("connected", snap({ alpha: running("claude") }));
  const seed = { key: "seed|claude-alpha", at: NOW, projectId: "alpha", text: "Sonnet · Alpha · running", demo: false, seed: true };
  assert.deepEqual(feed.events(), [seed]);
  feed.observe("connected", snap({ alpha: running("claude"), relay: running("codex") }, NOW + 3000));
  feed.observe("connected", snap({ relay: running("codex") }, NOW + 60000));
  const events = feed.events();
  assert.deepEqual(events.map((e) => e.text), ["Sonnet · Alpha · just finished", "Codex · RelayDock · running", seed.text]);
  assert.deepEqual(events.map((e) => e.projectId), ["alpha", "relay", "alpha"]);
  assert.deepEqual(events.map((e) => e.seed), [undefined, undefined, true]);
  assert.equal(events[0].at, NOW + 60000, "stamped with the snapshot's observed time");
  assert.ok(events.every((e) => e.demo === false));
  feed.observe("connected", snap({ relay: running("codex"), alpha: running("neon") }, NOW + 63000));
  assert.equal(feed.events()[0].text, "Neon · Alpha · running");
});

test("event feed: only the first connected poll seeds the four newest fully read running or recent routes", () => {
  const role = (active, age) => ({ active, workers: Number(active), lastActivity: at(NOW - age) });
  const live = {
    alpha: { roles: { neon: { active: true, lastActivity: at(NOW - 1000) }, claude: role(false, 3000), codex: role(true, 5000) } },
    relay: { roles: { ...quietRoles(), codex: role(true, 2000), claude: role(false, 4000) } },
    beta: { roles: { ...quietRoles(), claude: role(false, 900_001) } },
    delta: { ...running("claude"), partial: ["transcripts"] },
    epsilon: { ...running("codex"), partial: ["agents"] },
    gamma: { roles: { ...quietRoles(), neon: { active: true, partial: true }, claude: role(true, 100) } },
  };
  const feed = createEventFeed();
  for (const connection of ["connecting", "stale", "unavailable"]) feed.observe(connection, snap(live));
  assert.deepEqual(feed.events(), []);
  feed.observe("connected", snap(live));
  const seeds = feed.events();
  assert.equal(SEED_MAX, 4);
  assert.deepEqual(seeds.map(({ key, at, text, seed, demo }) => [key, at, text, seed, demo]), [
    ["seed|neon-alpha", NOW - 1000, "Neon · Alpha · running", true, false],
    ["seed|codex-relay", NOW - 2000, "Codex · RelayDock · running", true, false],
    ["seed|claude-alpha", NOW - 3000, "Sonnet · Alpha · recent activity", true, false],
    ["seed|claude-relay", NOW - 4000, "Sonnet · RelayDock · recent activity", true, false],
  ]);
  feed.observe("connected", snap(live, NOW + 3000));
  assert.deepEqual(feed.events(), seeds);

  const empty = createEventFeed();
  empty.observe("connected", snap({ ...live, alpha: {}, relay: {} }));
  assert.deepEqual(empty.events(), [], "partial sources, quiet links and activity outside the recency window never seed");
});

test("event feed: unchanged polls add nothing, and stale or unavailable reads never add events", () => {
  const feed = createEventFeed();
  feed.observe("connected", snap());
  feed.observe("connected", snap({ epsilon: running("claude") }, NOW + 3000));
  for (let i = 2; i < 6; i++) feed.observe("connected", snap({ epsilon: running("claude") }, NOW + i * 3000));
  assert.equal(feed.events().length, 1, "repeated identical polls never duplicate");
  feed.observe("stale", snap({}, NOW + 30000));
  feed.observe("unavailable", null);
  feed.observe("connecting", null);
  assert.equal(feed.events().length, 1, "no event while the data is not current");
  // Reconnecting with the state last seen adds nothing.
  feed.observe("connected", snap({ epsilon: running("claude") }, NOW + 40000));
  assert.equal(feed.events().length, 1);
});

test("event feed: delegations (new live, completed, failed) and Neon dispatches are recorded once", () => {
  const feed = createEventFeed();
  feed.observe("connected", snap());
  feed.observe("connected", snap({ beta: delegation("pending", true) }, NOW + 3000));
  feed.observe("connected", snap({ beta: delegation("pending", true) }, NOW + 6000));
  feed.observe("connected", snap({ beta: delegation("completed", false) }, NOW + 9000));
  feed.observe("connected", snap({ beta: delegation("failed", false, NOW + 8000) }, NOW + 12000));
  const dispatch = { roles: { ...quietRoles(), neon: { active: true, dispatch: { target: "claude", label: "Dispatch Claude", live: true } } } };
  feed.observe("connected", snap({ beta: delegation("failed", false, NOW + 8000), gamma: dispatch }, NOW + 15000));
  feed.observe("connected", snap({ beta: delegation("failed", false, NOW + 8000), gamma: dispatch }, NOW + 18000));
  const texts = feed.events().map((e) => e.text);
  assert.deepEqual(texts, [
    "Neon → Sonnet · Gamma · new dispatch",
    "Neon · Gamma · running",
    "Claude → Codex CLI · Beta · dispatch failed",
    "Claude → Codex CLI · Beta · dispatch completed",
    "Claude → Codex CLI · Beta · new dispatch",
  ]);
});

test("event feed: capped at 8, newest first", () => {
  const feed = createEventFeed();
  feed.observe("connected", snap());
  for (let i = 1; i <= 12; i++) feed.observe("connected", snap(i % 2 ? { delta: running("codex") } : {}, NOW + i * 3000));
  const events = feed.events();
  assert.equal(events.length, FEED_MAX);
  assert.equal(FEED_MAX, 8);
  assert.equal(events[0].at, NOW + 36000);
  assert.ok(events.every((e, i) => i === 0 || events[i - 1].at > e.at));
});

test("event feed: preview events are flagged demo, fixed, and never touch the real history", () => {
  const feed = createEventFeed();
  feed.observe("connected", snap());
  feed.observe("connected", snap({ alpha: running("claude") }, NOW + 3000));
  const before = feed.events();
  const demo = demoEvents(NOW);
  assert.ok(demo.length >= 5 && demo.length <= FEED_MAX);
  assert.ok(demo.every((e) => e.demo === true));
  assert.deepEqual(demoEvents(NOW), demo, "deterministic");
  assert.deepEqual(feed.events(), before, "the real list is unchanged by the preview");
  assert.ok(feed.events().every((e) => !e.demo));
  feed.events().push({ text: "tampered" });
  assert.deepEqual(feed.events(), before, "callers get a copy");
});

test("unallowlisted watcher labels never reach the flow map or event feed", () => {
  const feed = createEventFeed();
  const marker = "<img src=x onerror=1>";
  feed.observe("connected", snap());
  const snapshot = snap({ relay: {
    ...delegation("pending", true, NOW, marker),
    roles: {
      neon: { active: true, focus: marker, dispatch: { target: "codex", label: marker, live: true, launchedAt: at(NOW) } },
      claude: { active: true, workers: 1, activity: marker },
      codex: { active: true, workers: 1, activity: marker },
    },
  } }, NOW + 3000);
  assert.deepEqual(snapshot.desks.relay.roles, {
    neon: { active: true }, claude: { active: true, workers: 1 }, codex: { active: true, workers: 1 },
  });
  assert.equal(snapshot.desks.relay.lastDelegation, undefined);
  const map = flowMapModel("connected", snapshot, snapshot.at);
  assert.ok(map.agents.every((agent) => agent.focus === undefined));
  assert.ok(map.links.every((link) => link.label === undefined));
  feed.observe("connected", snapshot);
  assert.deepEqual(feed.events().map((event) => event.key), ["codex-relay|start", "claude-relay|start", "neon-relay|start"]);
  assert.ok(feed.events().every((event) => !JSON.stringify(event).includes(marker) && !eventId(event).includes(marker)));
});

test("event feed: a partial source keeps its last observed state, so connected -> partial -> connected adds no event", () => {
  const neonPartial = { roles: { ...quietRoles(), neon: { active: false, partial: true } } };
  const dispatch = { target: "codex", label: "Dispatch Codex", live: true, launchedAt: at(NOW) };
  const live = {
    alpha: running("claude"),
    relay: { roles: { ...quietRoles(), neon: { active: true, dispatch } } },
    beta: delegation("pending", true),
    epsilon: running("codex"),
  };
  const feed = createEventFeed();
  feed.observe("connected", snap(live));
  const seeds = feed.events();
  assert.equal(seeds.length, 3);
  // Agents unreadable for Alpha and Epsilon, transcripts for Beta, the Antigravity home for Relay: everything reads as gone.
  feed.observe("connected", snap({ alpha: { partial: ["agents"] }, epsilon: { partial: ["agents"] }, beta: { partial: ["transcripts"] }, relay: neonPartial }, NOW + 3000));
  feed.observe("connected", snap({ alpha: { partial: ["agents", "transcripts"] }, epsilon: { partial: ["agents"] }, beta: { partial: ["transcripts"] }, relay: neonPartial }, NOW + 6000));
  feed.observe("connected", snap(live, NOW + 9000));
  assert.deepEqual(feed.events(), seeds, "no spurious just finished / running / new dispatch");
  // A healthy poll that really shows the change still records it.
  feed.observe("connected", snap({ ...live, alpha: {} }, NOW + 12000));
  assert.deepEqual(feed.events().map((e) => e.text), ["Sonnet · Alpha · just finished", ...seeds.map((e) => e.text)]);
  // A positive reading under a partial source is held too, then recorded once the source is healthy.
  feed.observe("connected", snap({ ...live, alpha: { ...running("claude"), partial: ["agents"] } }, NOW + 15000));
  assert.equal(feed.events().length, seeds.length + 1);
  feed.observe("connected", snap({ ...live, alpha: running("claude") }, NOW + 18000));
  assert.equal(feed.events()[0].text, "Sonnet · Alpha · running");
});

test("event feed: transcript gaps hold worker state and the first complete read establishes a baseline for a source", () => {
  const feed = createEventFeed();
  const partial = { partial: ["transcripts"] };
  const live = { alpha: running("claude"), relay: running("codex") };
  feed.observe("connected", snap({
    alpha: { ...live.alpha, ...partial },
    relay: partial,
  }));
  feed.observe("connected", snap({ alpha: partial, relay: { ...live.relay, ...partial } }, NOW + 3000));
  feed.observe("connected", snap({ relay: live.relay }, NOW + 6000));
  assert.deepEqual(feed.events(), [], "neither a start nor a finish can be inferred across the initial gap");
  feed.observe("connected", snap(live, NOW + 9000));
  const observed = feed.events();
  assert.deepEqual(observed.map(({ key }) => key), ["claude-alpha|start"]);
  feed.observe("connected", snap({ alpha: partial, relay: partial }, NOW + 12000));
  feed.observe("connected", snap(live, NOW + 15000));
  assert.deepEqual(feed.events(), observed, "a transcript failure holds the established state through recovery");
  feed.observe("connected", snap({}, NOW + 18000));
  assert.deepEqual(feed.events().map(({ key }) => key), ["codex-relay|stop", "claude-alpha|stop", "claude-alpha|start"]);
});

test("event feed: missing or malformed roles hold Neon activity and the current dispatch until recovery", () => {
  const feed = createEventFeed();
  const live = { roles: { ...quietRoles(), neon: { active: true, dispatch: { target: "codex", label: "Dispatch Codex", live: true, launchedAt: at(NOW) } } } };
  feed.observe("connected", snap({ relay: live }));
  const baseline = feed.events();
  assert.deepEqual(baseline.map((event) => event.key), ["seed|neon-relay"]);
  const missing = { roles: undefined, partial: ["transcripts"] };
  const malformed = { roles: { ...quietRoles(), neon: { active: "unknown" } } };
  for (const [i, relay] of [missing, malformed, missing, live].entries()) {
    feed.observe("connected", snap({ relay }, NOW + (i + 1) * 3000));
    assert.deepEqual(feed.events(), baseline);
  }
  feed.observe("connected", snap({}, NOW + 15_000));
  assert.deepEqual(feed.events().map((event) => event.key), ["neon-relay|stop", "seed|neon-relay"]);
});

test("event feed: a project's first Neon reading baselines existing work after roles were missing", () => {
  const feed = createEventFeed();
  const neon = (launchedAt) => ({
    roles: { ...quietRoles(), neon: { active: true, dispatch: { target: "codex", label: "Dispatch Codex", live: true, launchedAt: at(launchedAt) } } },
  });
  feed.observe("connected", snap({ relay: { roles: undefined } }));
  feed.observe("connected", snap({ relay: neon(NOW - 1000) }, NOW + 3000));
  assert.deepEqual(feed.events(), [], "the pre-existing link and dispatch emit no events when first observed");
  feed.observe("connected", snap({}, NOW + 6000));
  feed.observe("connected", snap({ relay: neon(NOW + 9000) }, NOW + 9000));
  assert.deepEqual(feed.events().map(({ key }) => key), [
    `relay|dispatch|codex|${NOW + 9000}`, "neon-relay|start", "neon-relay|stop",
  ]);
});

test("event feed: two consecutive live Neon dispatches with different launch times are two events", () => {
  const neon = (launched) => ({ roles: { ...quietRoles(), neon: { active: true, dispatch: { target: "codex", label: "Dispatch Codex", live: true, launchedAt: at(launched) } } } });
  const feed = createEventFeed();
  feed.observe("connected", snap());
  feed.observe("connected", snap({ relay: neon(NOW) }, NOW + 3000));
  const changedLabel = snap({ relay: neon(NOW) }, NOW + 6000);
  changedLabel.desks.relay.roles.neon.dispatch.label = "fixture label changed after validation";
  feed.observe("connected", changedLabel);
  feed.observe("connected", snap({ relay: neon(NOW + 5000) }, NOW + 9000));
  const dispatches = feed.events().filter((e) => e.text === "Neon → Codex · RelayDock · new dispatch");
  assert.equal(dispatches.length, 2);
  assert.deepEqual(dispatches.map((e) => e.at), [NOW + 9000, NOW + 3000]);
  const keys = [`relay|dispatch|codex|${NOW + 5000}`, `relay|dispatch|codex|${NOW}`];
  assert.deepEqual(dispatches.map((event) => event.key), keys);
  assert.deepEqual(dispatches.map(eventId), keys);
  feed.observe("connected", snap({}, NOW + 12000));
  feed.observe("connected", snap({ relay: neon(NOW + 5000) }, NOW + 15000));
  assert.deepEqual(feed.events().filter((event) => event.key.includes("|dispatch|")).map(eventId), keys);
});

test("office snapshot: a Neon dispatch's launchedAt becomes epoch ms and a malformed one drops only the dispatch", () => {
  const withDispatch = (launchedAt) => snap({ relay: { roles: { ...quietRoles(), neon: { active: true, dispatch: { target: "codex", label: "Dispatch Codex", live: true, launchedAt } } } } });
  assert.equal(withDispatch(at(NOW)).desks.relay.roles.neon.dispatch.launchedAt, NOW);
  assert.equal("launchedAt" in withDispatch(undefined).desks.relay.roles.neon.dispatch, false, "absent stays absent");
  for (const bad of ["not a date", 42, "0", "Wed, 02 Dec 2026 09:00:00 GMT (STAMP_MARKER)"]) {
    assert.deepEqual(withDispatch(bad).desks.relay.roles.neon, { active: true }, String(bad));
  }
});

test("tab title counts real running projects before gates, and falls back to the current view", () => {
  const view = "Signal Flow Map";
  const note = (gates) => ({ sharedBrain: { status: "Waiting", gates } });
  const gates = { alpha: note(["A", "B"]), relay: note(["C"]) };
  const live = snap({
    alpha: { ...gates.alpha, roles: { ...quietRoles(), claude: { active: true, workers: 3 }, codex: { active: true, workers: 1 } } },
    relay: { ...gates.relay, ...running("neon") },
  });
  const title = (connection, snapshot, viewTitle = view) => tabTitle(connection, snapshot, NOW, viewTitle);
  assert.equal(title("connected", live), "● 2 running · RelayDock");
  assert.equal(title("connected", snap(gates)), "▲ 3 gates · RelayDock");
  assert.equal(title("connected", snap(), "Work Board"), "RelayDock · Work Board");
  for (const connection of ["stale", "unavailable", "connecting"]) assert.equal(title(connection, live), `RelayDock · ${view}`);
  assert.equal(title("connected", null), `RelayDock · ${view}`);
  const preview = flowMapModel("connected", snap(), NOW, { demo: true });
  assert.ok(preview.projects.some((project) => project.tone === "running" || project.gateCount));
  assert.equal(title("connected", snap()), `RelayDock · ${view}`);
  const board = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8");
  assert.match(board, /tabTitle\(feed\.connection, feed\.snapshot, Date\.now\(\), VIEW_TITLES\[view\]\)/);
  assert.equal((board.match(/\bpaintTitle\(\);/g) ?? []).length, 2, "changing views and receiving a poll both refresh the title");
});

test("event feed: the preview list shows only on the map with the preview on; focus follows the same event", () => {
  const real = [{ key: "r", at: NOW, projectId: "alpha", text: "x", demo: false }];
  assert.deepEqual(visibleEvents("board", true, real, NOW), real, "board view always shows the real session");
  assert.deepEqual(visibleEvents("board", false, real, NOW), real);
  assert.deepEqual(visibleEvents("map", false, real, NOW), real);
  assert.deepEqual(visibleEvents("map", true, real, NOW), demoEvents(NOW));
  const source = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8");
  const setView = source.slice(source.indexOf("function setView"), source.indexOf("function paintMap"));
  assert.match(setView, /paintEvents\(\);/, "switching view repaints the event list at once");

  assert.equal(eventId(real[0]), `r@${NOW}`);
  assert.equal(focusIndex(["a", "b", "c"], "b", 1), 1, "unchanged");
  assert.equal(focusIndex(["n", "a", "b", "c"], "b", 1), 2, "a new event on top: focus stays on the same event");
  assert.equal(focusIndex(["a", "c"], "b", 1), 1, "removed: the row now in its place");
  assert.equal(focusIndex(["a"], "c", 2), 0, "removed from the end: the last row");
  assert.equal(focusIndex([], "a", 0), -1, "empty list");
  const paint = source.slice(source.indexOf("function paintEvents"), source.indexOf("// One page, two layouts"));
  assert.match(paint, /document\.activeElement/);
  assert.match(paint, /eventId: row\.id/);
  assert.match(paint, /\.focus\(\{ preventScroll: true \}\)/);
});

// ---------- project-actions.ts ----------
const EXPECTED = {
  alpha: ["G:\\Workspaces\\Projects\\Alpha", "Alpha"],
  beta: ["G:\\Workspaces\\Projects\\Beta", "Beta"],
  gamma: ["G:\\Workspaces\\LocalAI\\Gamma", "Gamma"],
  delta: ["G:\\Workspaces\\Projects\\Delta", "Delta"],
  epsilon: ["G:\\Workspaces\\Projects\\Epsilon", "Epsilon"],
  relay: ["G:\\Workspaces\\RelayDock", "RelayDock"],
};

test("project actions: exact three-line session prompt and workspace path for all six projects", () => {
  const catalog = Object.entries(EXPECTED).map(([id, [root, brain]]) => ({ id, root, brain }));
  const brainRoot = "G:\\Workspaces\\brain-fixture";
  for (const [id, [root, brain]] of Object.entries(EXPECTED)) {
    assert.equal(workspacePath(id, catalog), root, id);
    assert.equal(brainName(id, catalog), brain, id);
    assert.equal(sessionStartPrompt(id, catalog, brainRoot), [
      "Read G:\\Workspaces\\brain-fixture\\BRAIN_INDEX.md, then GLOBAL_RULES.md if needed.",
      `Open only handoffs/${brain}.md and projects/${brain}.md for the current workspace.`,
      "Keep the Owner gates and update the project snapshot per HANDOVER_PROTOCOL.md.",
    ].join("\n"), id);
    assert.equal(sessionStartPrompt(id, catalog, brainRoot).split("\n").length, 3);
  }
  assert.equal(workspacePath("unassigned"), null);
  assert.equal(sessionStartPrompt("nope"), null);
  assert.equal(sessionStartPrompt("alpha", catalog), null);
  assert.equal(workspacePath("alpha"), null);
});

test("project actions: nextPendingGateProject cycles through projects with gates and handles none", () => {
  const note = (gates) => ({ sharedBrain: { status: "x", updatedAt: "2026-12-01", summary: [], gates, nextSteps: [] } });
  const snapshot = snap({ beta: note(["A"]), epsilon: note(["B", "C"]), delta: note([]) });
  assert.deepEqual(pendingGateProjects(rooms, snapshot), ["beta", "epsilon"]);
  assert.equal(nextPendingGateProject(rooms, snapshot, "alpha"), "beta");
  assert.equal(nextPendingGateProject(rooms, snapshot, "beta"), "epsilon");
  assert.equal(nextPendingGateProject(rooms, snapshot, "epsilon"), "beta", "wraps around");
  assert.equal(nextPendingGateProject(rooms, snapshot, "relay"), "beta");
  assert.equal(nextPendingGateProject(rooms, snap({ epsilon: note(["B"]) }), "epsilon"), "epsilon", "a single pending project stays selected");
  assert.equal(nextPendingGateProject(rooms, snap(), "alpha"), null, "no gates anywhere");
  assert.equal(nextPendingGateProject(rooms, null, "alpha"), null, "no snapshot");
  assert.deepEqual(pendingGateProjects(rooms, null), []);
});

test("project actions: the gate pill navigates only on connected data; the copy result is dropped after a project switch", () => {
  assert.equal(gatePillEnabled("connected", 2), true);
  assert.equal(gatePillEnabled("connected", 0), false);
  for (const connection of ["stale", "unavailable", "connecting"]) assert.equal(gatePillEnabled(connection, 2), false, connection);
  const source = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8");
  assert.match(source, /gatesPill\.disabled = !gatePillEnabled\(feed\.connection, count\);/);
  // The pill click and the G shortcut share gotoNextGate().
  const click = source.slice(source.indexOf("function gotoNextGate"), source.indexOf("// Copy helpers"));
  assert.match(click, /if \(!gatePillEnabled\(feed\.connection, [^)]*\)\.length\)\) return false;/, "a click on stale data is ignored");
  assert.match(click, /gatesPill\.addEventListener\("click", gotoNextGate\);/);
  const copy = source.slice(source.indexOf("for (const button of copyButtons) button.addEventListener"), source.indexOf("// Recent events"));
  assert.ok(copy.indexOf("const project = selected;") < copy.indexOf("await writeClipboard"), "the project is captured before the write");
  assert.ok(copy.indexOf("if (project !== selected) return;") > copy.indexOf("await writeClipboard"), "and checked after it resolves");
  assert.ok(copy.indexOf("if (project !== selected) return;") < copy.indexOf('button.dataset.copyState = done'));
  assert.match(source, /function select\(id: string\): void \{\r?\n  if \(id !== selected\) for \(const button of copyButtons\) resetCopy\(button\);/, "a switch clears Copied at once");
});

// ---------- theme.ts ----------
test("theme: ?theme= wins, then the saved choice, then light", () => {
  assert.equal(resolveTheme("?theme=dark", "light"), "dark");
  assert.equal(resolveTheme("?theme=light", "dark"), "light");
  assert.equal(resolveTheme("?view=map&theme=dark", null), "dark");
  assert.equal(resolveTheme("", "dark"), "dark");
  assert.equal(resolveTheme("?theme=purple", "dark"), "dark", "an unknown value falls through");
  assert.equal(resolveTheme("", null), "light");
  assert.equal(resolveTheme("", "neon"), "light");
  assert.equal(THEME_KEY, "izu-office-theme");
  assert.equal(searchForTheme("?view=map", "dark"), "?view=map", "a URL without an override is left alone");
  assert.equal(searchForTheme("?theme=dark&view=map", "light"), "?theme=light&view=map");
});

test("theme: the dark palette is the approved forest-slate set, and every hard-coded light colour became a token", () => {
  const board = readFileSync(new URL("../src/office-board.css", import.meta.url), "utf8");
  const map = readFileSync(new URL("../src/flow-map.css", import.meta.url), "utf8");
  const dark = board.match(/:root\[data-theme="dark"\] body\.office-board \{([^}]*)\}/)[1];
  for (const pair of ["--paper:#0c1211", "--surface:#121a18", "--ink:#e7f0eb", "--quiet:#8da097", "--rule:#24332f", "--active:#172b24",
    "--amber:#f3c96b", "--stale:#d4a34a", "--blue:#7cc0ff", "--green:#34d399", "--grid-line:#1a2623", "--grid-dot:#283a35",
    "--warn-bg:#221c10", "--warn-rule:#5e471b", "--hover:#182420"]) assert.ok(dark.includes(pair), pair);
  const darkMap = map.match(/:root\[data-theme="dark"\] \.office-board \{([^}]*)\}/)[1];
  for (const pair of ["--neon:#d49a2a", "--neon-hi:#f5b841", "--claude:#2d8a64", "--claude-hi:#34d399", "--codex:#4b7da8", "--codex-hi:#60a5fa", "--halo:.24"]) assert.ok(darkMap.includes(pair), pair);
  // Outside the token blocks (and the fixed connection lamps), no rule carries a literal colour.
  const rules = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/[^{}]*\{[^{}]*--[a-z-]+:[^{}]*\}/g, "").replace(/\.board-connection\[[^}]*\}/g, "");
  for (const css of [board, map]) assert.doesNotMatch(rules(css), /#[0-9a-f]{3,6}\b/i);
  for (const css of [board, map]) assert.doesNotMatch(css.replace(/\/\*[\s\S]*?\*\//g, ""), /purple|violet|#a855f7|#8b5cf6|#ec4899/i);
});

// ---------- flow-map.ts ----------
function fakeDom() {
  const created = [];
  const make = (tag, ns = null) => {
    const node = {
      tag, ns, attrs: {}, children: [], parent: null, listeners: {}, _text: "",
      setAttribute(name, value) { this.attrs[name] = String(value); },
      getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; },
      removeAttribute(name) { delete this.attrs[name]; },
      append(...kids) { for (const kid of kids) { kid.parent = this; this.children.push(kid); } },
      remove() { if (this.parent) this.parent.children = this.parent.children.filter((kid) => kid !== this); this.parent = null; },
      addEventListener(type, fn) { this.listeners[type] = fn; },
      get textContent() { return this.children.length ? this.children.map((kid) => kid.textContent).join("") : this._text; },
      set textContent(value) { this.children = []; this._text = String(value); },
      set innerHTML(_) { throw new Error("markup assignment"); },
      set outerHTML(_) { throw new Error("markup assignment"); },
      insertAdjacentHTML() { throw new Error("markup assignment"); },
    };
    created.push(node);
    return node;
  };
  const doc = {
    hidden: false,
    listeners: {},
    addEventListener(type, fn) { this.listeners[type] = fn; },
    createElement: (tag) => make(tag),
    createElementNS: (ns, tag) => make(tag, ns),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text), parent: null }),
  };
  const find = (pred, root) => { const out = []; const walk = (n) => { if (pred(n)) out.push(n); for (const kid of n.children ?? []) walk(kid); }; walk(root); return out; };
  return { doc, created, find };
}
const LIVE = { alpha: running("claude"), relay: running("codex") };

test("flow map: every conduit bed paints below every luminous path, including shared segments", () => {
  const { doc, created, find } = fakeDom();
  const map = createFlowMap(() => {}, doc);
  const [svg] = find((n) => n.tag === "svg", map.root);
  const [conduits, beams] = ["flow-conduits", "flow-beams"].map((name) => svg.children.find((n) => n.attrs?.class === name));
  assert.ok(svg.children.indexOf(beams) > svg.children.indexOf(conduits));
  assert.deepEqual(svg.children.filter((n) => n.tag === "g").map((n) => n.attrs.class),
    ["flow-conduits", "flow-beams", "flow-nodes", "flow-labels"], "pills paint above glow and nodes");
  assert.equal(conduits.children.length, 20);
  assert.equal(beams.children.length, 20);
  for (const [i, conduit] of conduits.children.entries()) {
    const beam = beams.children[i];
    assert.deepEqual(conduit.attrs, beam.attrs);
    assert.deepEqual(conduit.children.map((kid) => kid.attrs.class), ["flow-bed", "flow-trace"]);
    assert.equal(beam.children[0].attrs.class, "flow-halo");
    assert.equal(beam.children[0].attrs.d, conduit.children[1].attrs.d);
    assert.ok(beam.children.every((kid) => !["flow-bed", "flow-trace"].includes(kid.attrs.class)));
  }
  assert.equal(created.some((n) => /filter|feGaussianBlur/i.test(n.tag)), false);
  const css = readFileSync(new URL("../src/flow-map.css", import.meta.url), "utf8");
  assert.match(css, /\.flow-halo \{[^}]*stroke-width:8;[^}]*stroke-linecap:round/);
  assert.doesNotMatch(css + readFileSync(new URL("../src/flow-map.ts", import.meta.url), "utf8"), /feGaussianBlur|filter\s*:|blur\(/);
  assert.match(css, /--halo:\.15/);
});

test("flow map: every trace has a fixed three-layer CSS beam and exact endpoint ports", () => {
  const { doc, created, find } = fakeDom();
  const map = createFlowMap(() => {}, doc);
  // "Active only" off: this test asserts on quiet projects drawn in the SVG.
  find((n) => n.attrs?.class === "flow-active-filter", map.root)[0].listeners.click();
  const [svg] = find((n) => n.tag === "svg", map.root);
  const groups = svg.children.find((n) => n.attrs?.class === "flow-beams").children;
  const group = (id) => groups.find((n) => n.attrs["data-from"] + "-" + n.attrs["data-to"] === id);
  assert.deepEqual(BEAM_LAYERS, ["flow-beam-glow", "flow-beam-mid", "flow-beam-core"]);
  const layers = groups.map(({ children }) => children.slice(1));
  groups.forEach(({ children }, i) => {
    const trace = children[0].attrs.d;
    const [glow, mid, core, start, end] = layers[i];
    assert.equal(layers[i].length, 5);
    assert.deepEqual([glow, mid, core].map(({ tag, attrs }) => [tag, attrs.class, attrs.pathLength, attrs.d]),
      BEAM_LAYERS.map((layer) => ["path", "flow-beam " + layer, "100", trace]));
    assert.deepEqual([start.tag, start.attrs.class, start.attrs.cx + "," + start.attrs.cy], ["circle", "flow-port flow-port-start", trace.match(/^M([^ ]+)/)[1]]);
    assert.deepEqual([end.tag, end.attrs.class, end.attrs.cx + "," + end.attrs.cy], ["circle", "flow-port flow-port-end", trace.match(/ L([^ ]+)$/)[1]]);
  });
  assert.equal(created.some((n) => /^(animate.*|mpath|feGaussianBlur)$/i.test(n.tag)), false);

  map.render("connected", snap(LIVE), NOW, "alpha");
  assert.equal(group("claude-alpha").attrs["data-state"], "running");
  assert.equal(group("claude-epsilon").attrs["data-state"], "quiet");
  map.render("connected", snap(LIVE), NOW + 3000, "alpha");
  for (const connection of ["stale", "unavailable"]) {
    map.render(connection, snap(LIVE), NOW, "alpha");
    assert.equal(svg.attrs["data-connection"], connection);
    assert.ok(groups.every((n) => n.attrs["data-state"] !== "running"));
  }
  groups.forEach(({ children }, i) => {
    assert.equal(children.length, 6);
    layers[i].forEach((layer, j) => assert.equal(children[1 + j], layer, "polls keep beam and port nodes by identity"));
  });
  const css = readFileSync(new URL("../src/flow-map.css", import.meta.url), "utf8");
  assert.match(css, /\.flow-beam \{[^}]*stroke-dasharray:18 200;[^}]*display:none/);
  assert.match(css, /\.flow-svg\[data-motion="on"\]\[data-connection="connected"\] \.flow-link\[data-state="running"\] \.flow-beam,\s*\.flow-svg\[data-motion="on"\]\[data-connection="demo"\] \.flow-link\[data-state="running"\] \.flow-beam \{ display:inline; \}/);
  assert.match(css, /\.flow-svg\[data-connection="connected"\] \.flow-link\[data-state="running"\] \.flow-port,\s*\.flow-svg\[data-connection="demo"\] \.flow-link\[data-state="running"\] \.flow-port \{ display:inline; \}/);
  assert.match(css, /@keyframes flow-beam \{ from \{ stroke-dashoffset:20; \} to \{ stroke-dashoffset:-102; \} \}/);
  assert.match(css, /\.flow-svg\[data-motion="on"\] \.flow-link\[data-state="running"\] \.flow-beam \{ animation:flow-beam [^}]+linear infinite; \}/);
});

test("flow map: all project and hub pills clear their horizontal beams and adjacent project pills", () => {
  const { doc, find } = fakeDom();
  const map = createFlowMap(() => {}, doc);
  const projects = Object.fromEntries(watchKeys.map((id, i) => {
    const target = i ? "codex" : "claude";
    return [id, { roles: {
      neon: { active: true, focus: "Coordinating", dispatch: { target, label: i ? "Dispatch Codex" : "Dispatch Claude", live: true, launchedAt: at(NOW) } },
      claude: { active: true, workers: 1, activity: "Running command", startedAt: at(NOW) },
      codex: { active: true, workers: 1, activity: "Editing code", startedAt: at(NOW) },
    } }];
  }));
  map.render("connected", snap(projects), NOW, "alpha");
  const [beamLayer] = find((n) => n.attrs?.class === "flow-beams", map.root);
  const pills = find((n) => n.attrs?.class === "flow-pill" && !("hidden" in n.attrs), map.root);
  assert.equal(pills.length, 20);
  const bounds = new Map();
  for (const pill of pills) {
    const { "data-from": from, "data-to": to } = pill.attrs;
    const [box] = pill.children;
    const [x, y, height] = ["x", "y", "height"].map((attr) => Number(box.attrs[attr]));
    const bottom = y + height;
    const group = beamLayer.children.find(({ attrs }) => attrs["data-from"] === from && attrs["data-to"] === to);
    const [start, end] = group.children.slice(-2);
    const railY = Number(end.attrs.cy);
    assert.equal(height, 18);
    assert.ok(railY < y || railY > bottom, `${from} → ${to} clears its destination rail`);
    if (to === "claude" || to === "codex") {
      const startY = Number(start.attrs.cy);
      assert.ok(startY < y || startY > bottom, `hub ${to} clears its departure rail`);
      assert.ok(x >= 282, `hub ${to} clears the bend at x=270`);
    } else {
      assert.equal(y, from === "codex" ? railY + 4 : railY - 22);
      bounds.set(`${from}-${to}`, [y, bottom]);
    }
  }
  assert.deepEqual(["neon-alpha", "claude-alpha", "codex-alpha", "neon-beta"].map((id) => bounds.get(id)), [[14, 32], [38, 56], [88, 106], [114, 132]]);
  const ordered = [...bounds.values()].sort(([a], [b]) => a - b);
  assert.ok(ordered.every(([y], i) => !i || ordered[i - 1][1] < y));
});

test("flow map: parked views, hidden tabs and stale data stop opted-in beams", () => {
  const { doc, find } = fakeDom();
  const query = { matches: true, listeners: [], addEventListener(type, fn) { if (type === "change") this.listeners.push(fn); } };
  doc.defaultView = { matchMedia: () => query };
  const map = createFlowMap(() => {}, doc);
  const [svg] = find((n) => n.tag === "svg", map.root);
  const [toggle] = find((n) => n.attrs?.class === "flow-motion-toggle", map.root);
  map.render("connected", snap(LIVE), NOW, "alpha");
  toggle.listeners.click();
  assert.equal(svg.attrs["data-motion"], "on");
  map.stopMotion();
  assert.equal(svg.attrs["data-motion"], "off");
  assert.equal(svg.attrs["data-motion-override"], "true");
  for (const matches of [false, true]) {
    for (const fn of query.listeners) fn({ matches });
    assert.equal(svg.attrs["data-motion"], "off", "a preference change while parked never restarts motion");
  }
  map.render("connected", snap(LIVE), NOW + 3000, "alpha");
  assert.equal(svg.attrs["data-motion"], "on");
  doc.hidden = true;
  doc.listeners.visibilitychange();
  assert.equal(svg.attrs["data-motion"], "off");
  map.render("connected", snap(LIVE), NOW + 6000, "alpha");
  assert.equal(svg.attrs["data-motion"], "off", "a hidden tab stays static across polls");
  doc.hidden = false;
  doc.listeners.visibilitychange();
  assert.equal(svg.attrs["data-motion"], "on");
  for (const connection of ["stale", "unavailable"]) {
    map.render(connection, snap(LIVE), NOW + 9000, "alpha");
    assert.equal(svg.attrs["data-motion"], "off");
    assert.equal(svg.attrs["data-motion-override"], "true");
  }
  const [demo] = find((n) => n.attrs?.class === "flow-demo", map.root);
  demo.listeners.click();
  assert.equal(svg.attrs["data-motion"], "on", "preview has its own current data");
  demo.listeners.click();
  assert.equal(svg.attrs["data-motion"], "off");
  const source = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8");
  assert.match(source, /if \(view === "map"\) flowMap\.render\(.*\);\r?\n  else flowMap\.stopMotion\(\);/);
  const renderer = readFileSync(new URL("../src/flow-map.ts", import.meta.url), "utf8");
  assert.doesNotMatch(renderer, /localStorage|sessionStorage/);
});

test("package declares no PixiJS dependencies", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    assert.equal(Object.hasOwn(pkg[field] ?? {}, "pixi.js"), false, field);
  }
});

test("theme: dark completed text keeps >= 4.5:1 on paper and surface, even faded for stale data", () => {
  const board = readFileSync(new URL("../src/office-board.css", import.meta.url), "utf8");
  const dark = board.match(/:root\[data-theme="dark"\] body\.office-board \{([^}]*)\}/)[1];
  const token = (name) => dark.match(new RegExp(`--${name}:(#[0-9a-f]{6})`))[1];
  const rgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  const lum = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const fade = Number(board.match(/:root\[data-theme="dark"\] main\[data-connection="stale"\] \.board-latest, :root\[data-theme="dark"\] main\[data-connection="stale"\] \.board-detail-body \{ opacity:([.\d]+); \}/)[1]);
  assert.ok(fade >= 0.9, "dark stale fade " + fade);
  assert.equal(token("blue"), "#7cc0ff");
  for (const bg of [token("paper"), token("surface"), token("active")]) {
    const back = rgb(bg);
    const faded = rgb(token("blue")).map((v, i) => v * fade + back[i] * (1 - fade));
    assert.ok(ratio(faded, back) >= 4.5, `completed on ${bg}: ${ratio(faded, back).toFixed(2)}`);
    assert.ok(ratio(rgb(token("blue")), back) > 5, bg);
  }
});

test("flow map: running nodes have a fixed halo ring; hover spotlights connected traces and dims the rest by attribute only", () => {
  const { doc, find } = fakeDom();
  const changes = [];
  const map = createFlowMap(() => {}, doc, (demo) => changes.push(demo));
  map.render("connected", snap(LIVE), NOW, "alpha");
  const svg = find((n) => n.tag === "svg", map.root)[0];
  const node = (id) => find((n) => n.attrs?.class === "flow-node" && n.attrs["data-id"] === id, svg)[0];
  const groups = (id) => find((n) => n.attrs?.class === "flow-link" && n.attrs["data-from"] + "-" + n.attrs["data-to"] === id, svg);
  for (const id of ["neon", "claude", "codex", "alpha", "relay"]) {
    const [halo, box] = node(id).children;
    assert.equal(halo.attrs.class, "flow-node-halo");
    assert.equal(box.attrs.class, "flow-node-box");
    assert.equal(Number(halo.attrs.width), Number(box.attrs.width) + 8, "the ring is always there, so the box never grows");
  }
  const before = JSON.stringify(find((n) => n.attrs?.class === "flow-node", svg).map((n) => n.children.map((kid) => [kid.attrs.x, kid.attrs.y, kid.attrs.width, kid.attrs.height])));
  node("relay").listeners.pointerenter();
  assert.equal(svg.attrs["data-focus"], "relay");
  assert.deepEqual(groups("codex-relay").map(({ attrs: a }) => [a["data-state"], a["data-lit"], a["data-hot"]]), [["running", "true", "true"], ["running", "true", "true"]]);
  assert.deepEqual(groups("claude-alpha").map(({ attrs: a }) => [a["data-state"], a["data-lit"], a["data-hot"]]), [["running", undefined, undefined], ["running", undefined, undefined]]);
  const after = JSON.stringify(find((n) => n.attrs?.class === "flow-node", svg).map((n) => n.children.map((kid) => [kid.attrs.x, kid.attrs.y, kid.attrs.width, kid.attrs.height])));
  assert.equal(after, before, "hover changes no geometry");
  node("relay").listeners.pointerleave();
  assert.equal(svg.attrs["data-focus"], undefined);
  assert.ok(groups("codex-relay").every(({ attrs }) => attrs["data-lit"] === undefined && attrs["data-hot"] === undefined));
  node("claude").listeners.focus();
  assert.equal(svg.attrs["data-focus"], "claude", "keyboard focus spotlights too");
  node("claude").listeners.blur();
  node("codex").listeners.click();
  node("alpha").listeners.pointerenter();
  assert.equal(svg.attrs["data-focus"], "alpha", "hover wins while it lasts");
  node("alpha").listeners.pointerleave();
  assert.equal(svg.attrs["data-focus"], "codex", "then the clicked agent focus returns");

  const css = readFileSync(new URL("../src/flow-map.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(css, /\.flow-svg\[data-focus\] \.flow-link \{ opacity:\.14; \}/);
  assert.match(css, /@keyframes flow-halo \{ 50% \{ opacity:[.\d]+; \} \}/);
  assert.doesNotMatch(css, /scale\(/);

  const demo = find((n) => n.attrs?.class === "flow-demo", map.root)[0];
  assert.equal(map.demo, false);
  demo.listeners.click();
  assert.equal(map.demo, true);
  demo.listeners.click();
  assert.deepEqual(changes, [true, false], "the page hears every preview toggle");
});

test("board page: events, gate pill and copy actions render through textContent, with no new stored state", () => {
  const source = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8");
  assert.equal(source.match(/\.innerHTML\s*=/g).length, 1, "still only the static shell");
  const events = source.slice(source.indexOf("function paintEvents"), source.indexOf("// One page, two layouts"));
  assert.match(events, /el\("span", \{ class: "board-event-text", text: row\.text \}\)/);
  assert.match(events, /row\.seed \? \[el\("span", \{ class: "board-event-tag", data: \{ kind: "seed" \}, text: "Recent" \}\)\]/);
  assert.doesNotMatch(events, /innerHTML|insertAdjacentHTML/);
  assert.match(source, /setText\(gatesPill,/);
  assert.match(source, /navigator\.clipboard\.writeText\(text\)/);
  assert.match(source, /No new state changes recorded this session\./);
  assert.match(source, /Copy zero-token clean resume pack/);
  assert.match(source, /Copy folder path/);
  assert.match(source, /data-theme-choice="light" aria-pressed="true">Light</);
  assert.match(source, /data-theme-choice="dark" aria-pressed="false">Dark</);
  const feed = readFileSync(new URL("../src/event-feed.ts", import.meta.url), "utf8");
  for (const sink of ["localStorage", "sessionStorage", "fetch(", "document", "innerHTML"]) assert.equal(feed.includes(sink), false, sink);
  const actions = readFileSync(new URL("../src/project-actions.ts", import.meta.url), "utf8");
  for (const sink of ["localStorage", "fetch(", "document.", "innerHTML", "navigator"]) assert.equal(actions.includes(sink), false, sink);
});

test("event feed: Claude events read Sonnet by default and Opus when the transcript runs Opus", () => {
  const roles = (model) => ({ roles: { ...quietRoles(), claude: { active: true, workers: 1, ...(model ? { model } : {}) } } });
  const texts = (model) => {
    const feed = createEventFeed();
    feed.observe("connected", snap());
    feed.observe("connected", snap({ alpha: roles(model) }));
    return feed.events().map((e) => e.text);
  };
  assert.deepEqual(texts(), ["Sonnet · Alpha · running"]);
  assert.deepEqual(texts("claude-opus-5-5"), ["Opus · Alpha · running"]);
  assert.deepEqual(texts("sonnet"), ["Sonnet · Alpha · running"]);
});
