import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { readAntigravityActivity } from "../antigravity-activity.mjs";
import { officeSnapshot } from "../src/office-snapshot.ts";
import { watchKeys } from "../src/office-rooms.ts";
import { DEMO_BANNER, WATCHDOG_MS, flowMapModel, formatElapsed, linkIds } from "../src/flow-map-model.ts";
import { MOTION_NOTE, createFlowMap, flowLayout } from "../src/flow-map.ts";
import { routeFor, searchForView } from "../src/route.ts";

const NOW = Date.parse("2026-12-02T08:00:00Z");
const at = (ms) => new Date(ms).toISOString();
const quietRoles = () => ({ neon: { active: false }, claude: { active: false, workers: 0 }, codex: { active: false, workers: 0 } });
const payload = (patch = {}) => {
  const projects = Object.fromEntries(watchKeys.map((id) => [id, { claude: { active: false }, agents: [], delegations: [], roles: quietRoles() }]));
  for (const [id, change] of Object.entries(patch)) Object.assign(projects[id], change);
  return { observedAt: at(NOW - 2000), projects };
};
const snap = (patch) => officeSnapshot(payload(patch), NOW);
// Neon dispatches Opus into Alpha and Codex into RelayDock; both workers are live.
const LIVE = {
  alpha: { claude: { active: true, lastActivity: at(NOW - 3000) }, roles: {
    neon: { active: true, lastActivity: at(NOW - 1000), startedAt: at(NOW - 5000), focus: "Coordinating", dispatch: { target: "claude", label: "Dispatch Claude", live: true } },
    claude: { active: true, workers: 1, lastActivity: at(NOW - 3000), activity: "Editing code", startedAt: at(NOW - 299_999) }, codex: { active: false, workers: 0 } } },
  relay: { roles: {
    neon: { active: false, lastActivity: at(NOW - 5 * 60000), dispatch: { target: "codex", label: "Dispatch Codex", live: true, launchedAt: at(NOW - 300_000) } },
    claude: { active: false, workers: 0 }, codex: { active: true, workers: 1, lastActivity: at(NOW - 1000), activity: "Auditing", startedAt: at(NOW - 300_000) } } },
  beta: { roles: { ...quietRoles(), claude: { active: false, workers: 0, lastActivity: at(NOW - 10 * 60000) } } },
};
const link = (map, id) => map.links.find((item) => item.id === id);
const project = (map, id) => map.projects.find((item) => item.id === id);
const agent = (map, id) => map.agents.find((item) => item.id === id);

test("live routing: Neon → Opus 5.5 → Alpha and Neon → Codex → RelayDock run, with their labels", () => {
  const map = flowMapModel("connected", snap(LIVE), NOW);
  assert.equal(map.isDemo, false);
  assert.deepEqual(map.agents.map((item) => [item.id, item.name, item.role]), [
    ["neon", "Antigravity · Neon", "Coordinator"], ["claude", "Claude · Sonnet", "Lead Coder"], ["codex", "Codex", "Backend & Audit"]]);
  assert.deepEqual(map.projects.map((item) => item.id), ["alpha", "beta", "gamma", "delta", "epsilon", "relay"]);
  assert.deepEqual(link(map, "neon-claude"), { id: "neon-claude", from: "neon", to: "claude", state: "running", label: "Dispatch Claude" });
  assert.deepEqual(link(map, "neon-codex"), { id: "neon-codex", from: "neon", to: "codex", state: "running", label: "Dispatch Codex", elapsedMs: 300_000, watchdog: true });
  assert.equal(link(map, "claude-alpha").state, "running");
  assert.equal(link(map, "neon-alpha").state, "running");
  assert.equal(link(map, "codex-relay").state, "running");
  assert.equal(link(map, "neon-relay").state, "recent", "Neon touched RelayDock 5 minutes ago");
  assert.equal(link(map, "claude-beta").state, "recent");
  assert.equal(link(map, "claude-epsilon").state, "quiet");
  assert.deepEqual(project(map, "alpha").activeAgents, ["neon", "claude"]);
  assert.equal(project(map, "alpha").shortStatus, "Neon · Sonnet running");
  assert.deepEqual(project(map, "relay").activeAgents, ["codex"]);
  assert.equal(project(map, "beta").tone, "recent");
  assert.equal(project(map, "epsilon").tone, "quiet");
  assert.deepEqual(map.agents.map((item) => item.tone), ["running", "running", "running"]);
  assert.equal(agent(map, "claude").count, 1);
  assert.equal(agent(map, "neon").focus, "Coordinating", "project focus takes precedence over a longer hub dispatch");
  assert.equal(agent(map, "neon").elapsedMs, 5000);
  assert.equal(agent(map, "claude").focus, "Editing code");
  assert.equal(agent(map, "codex").focus, "Auditing");
  assert.equal(agent(flowMapModel("stale", snap(LIVE), NOW), "neon").focus, undefined, "no live focus claim on stale data");
  assert.equal(map.summary, "2 projects with running flows");
  assert.deepEqual(map.links.map((item) => item.id), linkIds().map((item) => item.id), "the link set is fixed for the renderer");
  assert.equal(map.links.length, 20);
});

test("stale and unavailable never claim live: no agent, project or link is running", () => {
  for (const [connection, snapshot] of [["stale", snap(LIVE)], ["unavailable", snap(LIVE)], ["unavailable", null], ["connecting", null]]) {
    const map = flowMapModel(connection, snapshot, NOW);
    assert.equal(map.links.some((item) => item.state === "running"), false, connection);
    assert.equal(map.agents.some((item) => item.tone === "running"), false, connection);
    assert.equal(map.projects.some((item) => item.tone === "running" || item.activeAgents.length), false, connection);
    assert.ok(map.links.every((item) => !("label" in item || "elapsedMs" in item || "watchdog" in item)));
    assert.ok(map.agents.every((item) => !("focus" in item || "elapsedMs" in item || "watchdog" in item)));
  }
  const stale = flowMapModel("stale", snap(LIVE), NOW);
  assert.equal(link(stale, "claude-alpha").state, "recent", "last observed activity stays visible as calm, not live");
  assert.match(stale.summary, /no running flow is confirmed/);
  assert.equal(project(stale, "alpha").tone, "unknown");
  assert.equal(flowMapModel("unavailable", null, NOW).summary, "Data unavailable");
});

test("demo mode is a fixed, clearly flagged preview that never reads the snapshot", () => {
  const a = flowMapModel("unavailable", null, NOW, { demo: true });
  const b = flowMapModel("connected", snap(LIVE), NOW + 99999, { demo: true });
  assert.equal(a.isDemo, true);
  assert.deepEqual({ ...a, connection: null }, { ...b, connection: null }, "deterministic and independent of real data");
  assert.equal(link(a, "neon-claude").label, "Dispatch Claude");
  assert.deepEqual(link(a, "claude-alpha"), { id: "claude-alpha", from: "claude", to: "alpha", state: "running", label: "Editing code", elapsedMs: 105_000, watchdog: false });
  assert.deepEqual(link(a, "codex-relay"), { id: "codex-relay", from: "codex", to: "relay", state: "running", label: "Auditing", elapsedMs: 372_000, watchdog: true });
  assert.equal(agent(a, "neon").focus, "Dispatch Codex", "without a running project, the longest hub wins");
  assert.equal(project(a, "gamma").gateCount, 2);
  assert.match(a.summary, /^Preview/);
  assert.match(DEMO_BANNER, /not live telemetry/);
  assert.equal(flowMapModel("connected", snap(LIVE), NOW).isDemo, false, "demo is off by default");
});

test("running timers clamp future starts, preserve unknown starts and use the longest project for focus", () => {
  const map = flowMapModel("connected", snap({ ...LIVE, epsilon: { roles: {
    neon: { active: true, focus: "Exploring", dispatch: { target: "claude", label: "Dispatch Claude", live: true, launchedAt: at(NOW + 1) } },
    claude: { active: true, workers: 0, activity: "Reading code", startedAt: at(NOW - 400_000) },
    codex: { active: true, workers: 1, activity: "Working" },
  } } }), NOW);
  assert.equal(WATCHDOG_MS, 300_000);
  assert.deepEqual([link(map, "claude-alpha").elapsedMs, link(map, "claude-alpha").watchdog], [299_999, false]);
  assert.deepEqual([link(map, "codex-relay").elapsedMs, link(map, "codex-relay").watchdog], [300_000, true]);
  assert.deepEqual([link(map, "neon-epsilon").elapsedMs, link(map, "neon-epsilon").watchdog], [0, false], "live launch supplies the Neon fallback");
  assert.deepEqual(link(map, "codex-epsilon"), { id: "codex-epsilon", from: "codex", to: "epsilon", state: "running", label: "Working" });
  assert.deepEqual([agent(map, "claude").focus, agent(map, "claude").elapsedMs, agent(map, "claude").watchdog], ["Reading code", 400_000, true]);
  assert.deepEqual([-1, 0, 299_999, 300_000, 3_599_999, 3_600_000].map(formatElapsed), ["00:00", "00:00", "04:59", "05:00", "59:59", "60m+"]);
});

test("malformed roles are dropped on their own; the snapshot and the other projects stay valid", () => {
  const bad = [
    { neon: { active: "yes" }, claude: { active: false, workers: 0 }, codex: { active: false, workers: 0 } },
    { ...quietRoles(), claude: { active: true, workers: -1 } },
    { ...quietRoles(), codex: { active: true, workers: 1, lastActivity: "yesterday" } },
    "roles", [], null,
  ];
  for (const roles of bad) {
    const snapshot = snap({ ...LIVE, epsilon: { roles } });
    assert.ok(snapshot, JSON.stringify(roles) + " never invalidates the snapshot");
    assert.equal("roles" in snapshot.desks.epsilon, false, JSON.stringify(roles));
    assert.ok(snapshot.desks.alpha.roles, "other desks keep theirs");
    assert.equal(link(flowMapModel("connected", snapshot, NOW), "claude-alpha").state, "running");
  }
  // An older watcher without roles: Claude falls back to the desk's own activity, Neon and Codex stay quiet.
  const legacy = officeSnapshot({ observedAt: at(NOW), projects: Object.fromEntries(watchKeys.map((id) => [id, { claude: { active: id === "delta" }, agents: [], delegations: [] }])) }, NOW);
  const map = flowMapModel("connected", legacy, NOW);
  assert.equal(link(map, "claude-delta").state, "running");
  assert.equal(link(map, "neon-delta").state, "quiet");
});

test("snapshot validates optional role fields independently and accepts exactly the worker activity enum", () => {
  const labels = ["Reading code", "Editing code", "Running command", "Calling subagent", "Auditing", "Working"];
  for (const activity of labels) {
    const roles = snap({ relay: { roles: {
      neon: { active: true, startedAt: at(NOW - 1000) },
      claude: { active: true, workers: 0, activity, startedAt: at(NOW - 2000) },
      codex: { active: true, workers: 1, activity, startedAt: at(NOW - 3000) },
    } } }).desks.relay.roles;
    assert.deepEqual(roles, {
      neon: { active: true, startedAt: NOW - 1000 },
      claude: { active: true, workers: 0, activity, startedAt: NOW - 2000 },
      codex: { active: true, workers: 1, activity, startedAt: NOW - 3000 },
    });
  }
  for (const bad of [undefined, null, 42, {}, "yesterday", "0", "Wed, 02 Dec 2026 09:00:00 GMT (STAMP_MARKER)", "2026-12-02T08:00:00.123456789012345678901Z", "2026-02-30T08:00:00Z"]) {
    const snapshot = snap({ relay: { roles: {
      neon: { active: true, startedAt: bad, focus: "Exploring" },
      claude: { active: true, workers: 0, activity: "Editing code", startedAt: bad },
      codex: { active: true, workers: 1, activity: bad, startedAt: at(NOW) },
    } } });
    assert.deepEqual(snapshot.desks.relay.roles, {
      neon: { active: true, focus: "Exploring" },
      claude: { active: true, workers: 0, activity: "Editing code" },
      codex: { active: true, workers: 1, startedAt: NOW },
    });
    for (const id of ["neon-relay", "claude-relay"]) {
      const route = link(flowMapModel("connected", snapshot, NOW), id);
      assert.equal(route.elapsedMs, undefined);
      assert.equal(route.watchdog, undefined);
    }
  }
});

test("gate count comes from the Shared Brain note; a partial desk with nothing seen is unknown, not quiet", () => {
  const note = { status: "Waiting", updatedAt: "2026-12-01", summary: [], gates: ["Gate A", "Gate B"], nextSteps: [] };
  const map = flowMapModel("connected", snap({ gamma: { sharedBrain: note }, delta: { partial: ["agents"] } }), NOW);
  assert.equal(project(map, "gamma").gateCount, 2);
  assert.equal(project(map, "alpha").gateCount, 0);
  assert.equal(project(map, "delta").tone, "unknown");
  assert.equal(project(map, "delta").shortStatus, "Incomplete data");
});

test("an unreadable Antigravity source makes a quiet Neon unknown (Unverified), never Quiet", () => {
  const partialRoles = (roles = quietRoles()) => ({ ...roles, neon: { ...roles.neon, partial: true } });
  const snapshot = snap({ epsilon: { roles: partialRoles() } });
  assert.equal(snapshot.desks.epsilon.roles.neon.partial, true);
  assert.equal("partial" in snapshot.desks.epsilon, false, "the desk SOURCES marker is untouched");
  const neon = agent(flowMapModel("connected", snapshot, NOW), "neon");
  assert.deepEqual([neon.tone, neon.statusText], ["unknown", "Unverified"]);
  assert.equal(agent(flowMapModel("connected", snap(), NOW), "neon").statusText, "Quiet", "a fully read quiet Neon is quiet");
  const running = agent(flowMapModel("connected", snap({ ...LIVE, epsilon: { roles: partialRoles() } }), NOW), "neon");
  assert.equal(running.tone, "running", "positive evidence still wins over a partial read");
});

test("?view=map routing: runner flags still win, legacy notices still apply, other parameters survive a switch", () => {
  assert.equal(routeFor("?view=map").view, "map");
  assert.deepEqual(routeFor("?view=map"), { page: "board", legacy: null, view: "map" });
  for (const search of ["", "?view=board", "?view=MAP", "?scene=board", "?view="]) assert.equal(routeFor(search).view, "board", search);
  assert.deepEqual(routeFor("?scene=v2&view=map"), { page: "board", legacy: "v2", view: "map" });
  assert.equal(routeFor("?view=map&phase4a-runner").page, "runner");
  assert.equal(routeFor("?phase4a-smoke&view=map").page, "runner");
  assert.equal(searchForView("", "map"), "?view=map");
  assert.equal(searchForView("?view=map", "board"), "");
  assert.equal(searchForView("?scene=v2&view=map", "board"), "?scene=v2");
});

// Minimal fake DOM: elements record their tag, attributes, children and text; any markup assignment throws.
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
      focus(options) { doc.activeElement = this; this.focusOptions = options; },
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
    addEventListener() {},
    createElement: (tag) => make(tag),
    createElementNS: (ns, tag) => make(tag, ns),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text), parent: null }),
  };
  const find = (pred, root) => { const out = []; const walk = (n) => { if (pred(n)) out.push(n); for (const kid of n.children ?? []) walk(kid); }; walk(root); return out; };
  return { doc, created, find };
}

test("raw worker prompt, command and path values cannot populate activity, focus or pills", () => {
  const canaries = ["PROMPT_FIXTURE_7", "echo COMMAND_FIXTURE_7", "C:\\fixture\\PATH_FIXTURE_7.txt", "Auditing COMMAND_FIXTURE_7"];
  const { doc, find } = fakeDom();
  const handle = createFlowMap(() => {}, doc);
  const pills = () => find((n) => n.attrs?.class === "flow-pill" && !("hidden" in n.attrs), handle.root);
  const focusLines = () => find((n) => n.attrs?.class === "flow-node-focus", handle.root).map((n) => n.textContent);
  handle.render("connected", snap(LIVE), NOW, "relay");
  assert.ok(pills().some((n) => n.textContent === "Auditing · 05:00"));
  assert.ok(focusLines().includes("Auditing · 05:00"));

  for (const activity of canaries) {
    const snapshot = snap({ relay: { roles: {
      ...quietRoles(),
      claude: { active: true, workers: 1, activity, startedAt: at(NOW) },
      codex: { active: true, workers: 1, activity, startedAt: at(NOW) },
    } } });
    const { claude, codex } = snapshot.desks.relay.roles;
    assert.equal("activity" in claude || "activity" in codex, false);
    const map = flowMapModel("connected", snapshot, NOW);
    assert.deepEqual(project(map, "relay").activeAgents, ["claude", "codex"]);
    assert.ok(map.agents.every((n) => !("focus" in n)));
    assert.ok(map.links.every((n) => !("label" in n)));
    handle.render("connected", snapshot, NOW, "relay");
    assert.deepEqual(pills(), []);
    assert.deepEqual(focusLines(), ["", "", ""]);
  }
});

test("Neon transcript text never reaches rendered focus or dispatch pills", () => {
  const root = "C:\\fixture\\PATH_NEON_FIXTURE";
  const text = JSON.stringify({
    type: "PLANNER_RESPONSE",
    created_at: at(NOW - 5000),
    content: "PROMPT_NEON_FIXTURE",
    tool_calls: [{
      name: "run_command",
      args: { Cwd: root, CommandLine: 'codex exec "TASK: COMMAND_NEON_FIXTURE"', toolSummary: "PROMPT_NEON_FIXTURE" },
    }],
  }) + "\n";
  const { projects: { relay: neon } } = readAntigravityActivity({
    roots: new Map([["relay", root]]),
    root: "fixture-home",
    now: NOW,
    io: {
      readdir: () => [{ name: "fixture", isDirectory: () => true }],
      stat: () => ({ mtimeMs: NOW - 5000, size: text.length }),
      readTail: () => ({ text, fromStart: true }),
    },
  });
  assert.deepEqual(neon, {
    active: true, lastActivity: at(NOW - 5000), startedAt: at(NOW - 5000), focus: "Coordinating",
    dispatch: { target: "codex", label: "Dispatch Codex", live: true, launchedAt: at(NOW - 5000) },
  });
  const { doc, find } = fakeDom();
  const handle = createFlowMap(() => {}, doc);
  handle.render("connected", snap({ relay: { roles: { ...quietRoles(), neon } } }), NOW, "relay");
  const pills = find((n) => n.attrs?.class === "flow-pill" && !("hidden" in n.attrs), handle.root);
  assert.deepEqual(pills.map((n) => n.textContent), ["Dispatch Codex · 00:05", "Coordinating · 00:05"]);
  const focusLines = find((n) => n.attrs?.class === "flow-node-focus", handle.root);
  assert.deepEqual(focusLines.map((n) => n.textContent), ["Coordinating · 00:05", "", ""]);
  assert.doesNotMatch(handle.root.textContent, /PROMPT_NEON_FIXTURE|COMMAND_NEON_FIXTURE|PATH_NEON_FIXTURE|codex exec/);
});

test("the renderer writes payload text through textContent and preserves project and agent interactions", () => {
  const { doc, created, find } = fakeDom();
  const selected = [];
  const map = createFlowMap((id) => selected.push(id), doc);
  const hostile = "<img src=x onerror=alert(12345)>";
  const xss = { ...LIVE, alpha: { ...LIVE.alpha, roles: { ...LIVE.alpha.roles, neon: { ...LIVE.alpha.roles.neon, dispatch: { target: "claude", label: hostile, live: true } } } } };
  map.render("connected", snap(xss), NOW, "alpha");
  assert.equal(created.some((node) => node.tag === "img" || node.tag === "script"), false, "no element is ever parsed out of data");
  const pill = find((n) => n.attrs?.class === "flow-pill" && n.attrs["data-from"] === "neon" && !("hidden" in n.attrs), map.root);
  assert.ok(pill.every((n) => !n.textContent.includes("onerror")), "the injected label is dropped");
  assert.equal(pill.some((n) => n.attrs["data-to"] === "claude"), false);
  const svg = find((n) => n.tag === "svg", map.root)[0];
  assert.equal(svg.ns, "http://www.w3.org/2000/svg");
  const linkGroup = (id) => find((n) => n.attrs?.class === "flow-link" && n.attrs["data-from"] + "-" + n.attrs["data-to"] === id, svg)[0];
  map.render("stale", snap(xss), NOW, "alpha");
  assert.equal(svg.attrs["data-connection"], "stale");
  assert.equal(linkGroup("claude-alpha").attrs["data-state"], "recent");

  const node = (id) => find((n) => n.attrs?.class === "flow-node" && n.attrs["data-id"] === id, svg)[0];
  assert.equal(node("alpha").attrs["aria-pressed"], "true");
  node("relay").listeners.click();
  assert.deepEqual(selected, ["relay"], "clicking a project selects it");
  node("codex").listeners.click();
  assert.equal(svg.attrs["data-focus"], "codex");
  assert.equal(linkGroup("codex-relay").attrs["data-lit"], "true");
  assert.equal(linkGroup("claude-alpha").attrs["data-lit"], undefined);
  node("codex").listeners.click();
  assert.equal(svg.attrs["data-focus"], undefined, "a second click clears the agent focus");
  node("alpha").listeners.pointerenter();
  assert.equal(linkGroup("neon-alpha").attrs["data-hot"], "true");
  node("alpha").listeners.pointerleave();
  assert.equal(linkGroup("neon-alpha").attrs["data-hot"], undefined);

  const demo = find((n) => n.attrs?.class === "flow-demo", map.root)[0];
  const banner = find((n) => n.attrs?.class === "flow-banner", map.root)[0];
  assert.equal(demo.attrs["aria-pressed"], "false");
  assert.ok("hidden" in banner.attrs);
  demo.listeners.click();
  assert.equal(demo.attrs["aria-pressed"], "true");
  assert.equal("hidden" in banner.attrs, false);
  assert.equal(banner.textContent, DEMO_BANNER);
  assert.equal(svg.attrs["data-connection"], "demo");
  assert.equal(linkGroup("codex-relay").attrs["data-state"], "running", "preview uses its own state even on stale data");
});

test("reduced motion: the toolbar offers a page-only opt-in and the system preference is respected by default", () => {
  const { doc, find } = fakeDom();
  const query = { matches: true, listeners: [], addEventListener(type, fn) { if (type === "change") this.listeners.push(fn); } };
  doc.defaultView = { matchMedia: (text) => { assert.equal(text, "(prefers-reduced-motion: reduce)"); return query; } };
  const map = createFlowMap(() => {}, doc);
  map.render("connected", snap(LIVE), NOW, "alpha");
  const [svg] = find((n) => n.tag === "svg", map.root);
  const [note] = find((n) => n.attrs?.class === "flow-motion-note", map.root);
  const [toggle] = find((n) => n.attrs?.class === "flow-motion-toggle", map.root);
  const controls = toggle.parent;
  assert.equal(controls.parent.attrs.class, "flow-toolbar");
  assert.equal(note.parent, controls);
  assert.equal(svg.attrs["data-motion"], "off");
  assert.equal(svg.attrs["data-motion-override"], undefined);
  assert.equal(note.attrs.role, "note");
  assert.equal(note.textContent, MOTION_NOTE);
  assert.equal("hidden" in controls.attrs, false);
  assert.equal(toggle.tag, "button");
  assert.equal(toggle.attrs.type, "button");
  assert.equal(toggle.attrs["aria-pressed"], "false");
  assert.equal(toggle.textContent, "Turn beams on");
  toggle.listeners.click();
  assert.equal(svg.attrs["data-motion"], "on");
  assert.equal(svg.attrs["data-motion-override"], "true");
  assert.equal(toggle.attrs["aria-pressed"], "true");
  assert.equal(toggle.textContent, "Turn beams off");
  assert.equal(note.textContent, "Beams enabled for this page");
  toggle.listeners.click();
  assert.equal(svg.attrs["data-motion"], "off");
  assert.equal(svg.attrs["data-motion-override"], undefined);
  assert.equal(toggle.attrs["aria-pressed"], "false");
  assert.equal(toggle.textContent, "Turn beams on");
  assert.equal(note.textContent, MOTION_NOTE);
  for (const fn of query.listeners) fn({ matches: false });
  assert.equal(svg.attrs["data-motion"], "on");
  assert.ok("hidden" in controls.attrs);
  for (const fn of query.listeners) fn({ matches: true });
  map.render("connected", snap(LIVE), NOW + 3000, "alpha");
  assert.equal(svg.attrs["data-motion"], "off", "a poll respects the current preference");
  assert.equal("hidden" in controls.attrs, false);
});

test("pills and desktop focus show elapsed time and watchdog, with capped labels and a fixed right edge for projects", () => {
  const { doc, find } = fakeDom();
  const map = createFlowMap(() => {}, doc);
  const snapshot = snap(LIVE);
  const visiblePills = () => find((n) => n.attrs?.class === "flow-pill" && !("hidden" in n.attrs), map.root);
  const byText = (text) => visiblePills().find((pill) => pill.textContent === text);
  const right = (box) => Number(box.attrs.x) + Number(box.attrs.width);
  map.render("connected", snapshot, NOW, "alpha");
  assert.equal(visiblePills().length, 5);
  for (const pill of visiblePills()) {
    const [box, text] = pill.children;
    assert.ok(text.textContent.length <= 28, text.textContent);
    assert.equal(Number(box.attrs.width), Math.round(text.textContent.length * 8.2 + 28));
    assert.equal(Number(text.attrs.x) - Number(box.attrs.x), 14, "text starts half the padding inside the box");
  }
  const neon = byText("Coordinating · 00:05");
  assert.ok(neon.textContent.length <= 28);
  assert.equal(byText("Editing code · 04:59").attrs["data-watchdog"], "false");
  assert.equal(byText("Auditing · 05:00").attrs["data-watchdog"], "true");
  const [projectNode] = find((n) => n.attrs?.class === "flow-node" && n.attrs["data-id"] === "relay", map.root);
  const [projectBox] = find((n) => n.attrs?.class === "flow-node-box", projectNode);
  const fixedRight = Number(projectBox.attrs.x) - 54;
  assert.equal(right(neon.children[0]), fixedRight);
  assert.equal(right(byText("Auditing · 05:00").children[0]), fixedRight);
  const [codexNode] = find((n) => n.attrs?.class === "flow-node" && n.attrs["data-id"] === "codex", map.root);
  const [focus] = find((n) => n.attrs?.class === "flow-node-focus", codexNode);
  assert.equal(focus.ns, "http://www.w3.org/2000/svg");
  assert.equal(focus.textContent, "Auditing · 05:00");
  assert.equal(codexNode.attrs["data-watchdog"], "true");
  assert.match(codexNode.attrs["aria-label"], /Auditing · 05:00/);
  map.render("connected", snapshot, NOW + 1, "alpha");
  assert.equal(byText("Editing code · 05:00").attrs["data-watchdog"], "true");
  map.render("connected", snapshot, NOW + 3_600_000, "alpha");
  assert.equal(right(byText("Auditing · 60m+").children[0]), fixedRight, "a shorter timer changes only the left edge");
  map.render("stale", snapshot, NOW, "alpha");
  assert.equal(visiblePills().length, 0);
  // Projects ageing into quiet rebuild the SVG, so read the mounted node, not the one captured above.
  const [liveCodex] = find((n) => n.attrs?.class === "flow-node" && n.attrs["data-id"] === "codex", map.root);
  const [liveFocus] = find((n) => n.attrs?.class === "flow-node-focus", liveCodex);
  assert.equal(liveFocus.textContent, "");
  assert.equal(liveCodex.attrs["data-watchdog"], "false");
});

test("sources: no markup sinks in the map, motion respects reduced motion, and the switcher is accessible", () => {
  const renderer = readFileSync(new URL("../src/flow-map.ts", import.meta.url), "utf8");
  for (const sink of ["innerHTML", "outerHTML", "insertAdjacentHTML", "requestAnimationFrame", "setInterval", "fetch("]) assert.equal(renderer.includes(sink), false, sink);
  const css = readFileSync(new URL("../src/flow-map.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const guard = css.match(/@media \(prefers-reduced-motion: reduce\)\s*\{((?:[^{}]*\{[^}]*\})*)\s*\}/)?.[1];
  assert.ok(guard);
  assert.match(guard, /\.flow-svg\[data-motion="on"\]:not\(\[data-motion-override="true"\]\) \.flow-link\[data-state="running"\] \.flow-beam \{ display:none; \}/);
  assert.match(guard, /\.flow-svg\[data-motion="on"\]:not\(\[data-motion-override="true"\]\)[^{]*:is\(\.flow-beam, \.flow-port-end, \.flow-node-halo\) \{ animation:none; \}/);
  for (const rule of css.matchAll(/([^{}]+)\{\s*animation:flow-(beam|port|halo)\b/g)) {
    assert.match(rule[1], /\.flow-svg\[data-motion="on"\]/, `flow-${rule[2]} requires active motion`);
  }
  assert.equal([...css.matchAll(/animation:flow-(?:beam|port|halo)\b/g)].length, 3);
  assert.match(css, /\.flow-pill\[data-watchdog="true"\] rect \{[^}]*stroke:var\(--amber\)/);
  assert.match(css, /\.flow-node\[data-watchdog="true"\] \.flow-node-focus \{ fill:var\(--amber\)/);
  assert.doesNotMatch(css, /(?<!text-)transform|transition/, "nothing is moved or tweened");
  for (const rule of css.match(/[^}]*:hover[^{]*\{[^}]*\}/g)) assert.doesNotMatch(rule, /width|height|padding|margin|stroke-width|font-weight|border-width/, "hover never resizes: " + rule.trim());
  const board = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8");
  assert.match(board, /<nav class="board-views" aria-label="Views">/);
  assert.match(board, /data-view="board" aria-pressed="true">Work Board</);
  assert.match(board, /data-view="map" aria-pressed="false">Signal Flow Map</);
  assert.match(board, /history\.replaceState\(/);
  assert.equal(board.match(/createWatchFeed\(/g).length, 1, "both views share one poller");
});

test("Claude label: Sonnet by default, and the model the transcript actually ran (full id or CLI alias) overrides name and short", () => {
  const withModel = (model) => snap({ alpha: { roles: { ...quietRoles(), claude: { active: true, workers: 0, lastActivity: at(NOW - 1000), ...(model ? { model } : {}) } } } });
  const claude = (model) => agent(flowMapModel("connected", withModel(model), NOW), "claude");
  const cases = [
    [undefined, "Claude · Sonnet", "Sonnet"], ["claude-opus-5-5", "Claude · Opus 5.5", "Opus"], ["opus", "Claude · Opus", "Opus"],
    ["claude-sonnet-5-5", "Claude · Sonnet 5.5", "Sonnet"], ["sonnet", "Claude · Sonnet", "Sonnet"],
    ["claude-haiku-4-5", "Claude · Haiku 4.5", "Haiku"], ["haiku", "Claude · Haiku", "Haiku"], ["my-model", "Claude · my-model", "Claude"],
  ];
  for (const [model, name, short] of cases) assert.deepEqual([claude(model).name, claude(model).short], [name, short], String(model));
  const map = flowMapModel("connected", withModel("claude-opus-5-5"), NOW);
  assert.equal(project(map, "alpha").shortStatus, "Opus running");
});

const OPEN_CURSOR = { open: true, ides: [{ id: "cursor", name: "Cursor", label: "IDE open" }] };

test("an open IDE never lights a beam, counts an agent or changes the summary; stale data hides it", () => {
  const snapshot = snap({ relay: { ide: OPEN_CURSOR } });
  const map = flowMapModel("connected", snapshot, NOW);
  assert.equal(project(map, "relay").ideLabel, "IDE open · Cursor");
  assert.equal(project(map, "relay").tone, "quiet");
  assert.deepEqual(project(map, "relay").activeAgents, []);
  assert.equal(map.links.some((item) => item.state !== "quiet"), false);
  assert.deepEqual({ ...map, projects: map.projects.map(({ ideLabel, ...rest }) => rest) }, flowMapModel("connected", snap({}), NOW), "nothing else changes");
  for (const connection of ["stale", "unavailable", "connecting"]) {
    assert.equal(flowMapModel(connection, snapshot, NOW).projects.some((item) => "ideLabel" in item), false, connection);
  }
  assert.equal(flowMapModel("connected", snapshot, NOW, { demo: true }).projects.some((item) => "ideLabel" in item), false);

  const { doc, find } = fakeDom();
  const handle = createFlowMap(() => {}, doc);
  const node = () => find((n) => n.attrs?.class === "flow-node" && n.attrs["data-id"] === "relay", handle.root)[0];
  const chips = () => find((n) => n.attrs?.class === "flow-card-ide" && !("hidden" in n.attrs), handle.root);
  const title = () => node().children.find((n) => n.tag === "title").textContent;
  const drawn = () => node().children.find((n) => n.attrs?.class === "flow-project-ide");
  const shown = () => [!("hidden" in drawn().attrs), drawn().textContent];
  handle.render("connected", snapshot, NOW, "relay");
  assert.deepEqual([drawn().tag, drawn().ns], ["text", "http://www.w3.org/2000/svg"]);
  assert.deepEqual(shown(), [true, "IDE open · Cursor"]);
  assert.match(title(), /IDE open · Cursor$/);
  assert.equal(node().attrs["aria-label"], title());
  assert.equal(node().attrs["data-tone"], "quiet");
  assert.deepEqual(chips().map((n) => n.textContent), ["IDE open · Cursor"]);
  handle.render("stale", snapshot, NOW, "relay");
  assert.doesNotMatch(title(), /IDE open/);
  assert.deepEqual(chips(), []);
  assert.deepEqual(shown(), [false, ""]);
  handle.render("connected", snapshot, NOW, "relay");
  handle.render("unavailable", snapshot, NOW, "relay");
  assert.deepEqual(shown(), [false, ""]);
  handle.render("connected", snapshot, NOW, "relay");
  handle.render("connected", snap({}), NOW, "relay");
  assert.deepEqual(shown(), [false, ""], "a closed IDE clears the line");

  const many = { open: true, ides: [...OPEN_CURSOR.ides, { id: "vscode", name: "VS Code", label: "IDE open" }, { id: "antigravity", name: "Antigravity", label: "IDE open" }] };
  handle.render("connected", snap({ relay: { ide: many } }), NOW, "relay");
  const full = project(flowMapModel("connected", snap({ relay: { ide: many } }), NOW), "relay").ideLabel;
  assert.ok(full.length > 24 && drawn().textContent.length <= 24, full);
  assert.match(drawn().textContent, /^IDE open · .*…$/);
  assert.ok(title().endsWith(full) && node().attrs["aria-label"].endsWith(full), "the full label stays accessible");
});

test("a running Cursor lane is drawn as a live dynamic lane", () => {
  const snapshot = snap({ relay: { ide: OPEN_CURSOR, lanes: [{ id: "cursor", kind: "ide", provider: "cursor", name: "Cursor · Agent", short: "Cursor", role: "IDE Agent",
    status: "running", active: true, activity: "Editing code", startedAt: at(NOW - 60_000), lastActivity: at(NOW - 1000) }] } });
  const map = flowMapModel("connected", snapshot, NOW);
  assert.deepEqual([agent(map, "cursor").name, agent(map, "cursor").role, agent(map, "cursor").tone], ["Cursor · Agent", "IDE Agent", "running"]);
  assert.deepEqual(link(map, "cursor:relay"), { id: "cursor:relay", from: "cursor", to: "relay", state: "running", label: "Editing code", elapsedMs: 60_000, watchdog: false });
  assert.deepEqual(project(map, "relay").activeAgents, ["cursor"]);
  assert.equal(project(map, "relay").shortStatus, "Cursor running");
});

test("\"Active only\": on by default, a page-only toggle marks the map and the cards, and survives polls and rebuilds", () => {
  const { doc, find } = fakeDom();
  const handle = createFlowMap(() => {}, doc);
  const one = (name) => find((n) => n.attrs?.class === name, handle.root)[0];
  const [toggle, svg, cards] = ["flow-active-filter", "flow-svg", "flow-cards"].map(one);
  assert.deepEqual([toggle.tag, toggle.attrs.type, toggle.textContent, toggle.attrs["aria-pressed"]], ["button", "button", "Active only", "true"]);
  assert.equal(toggle.parent.attrs.class, "flow-toolbar");
  assert.equal(toggle.parent.children.indexOf(toggle) + 1, toggle.parent.children.indexOf(one("flow-demo")), "beside the preview button");
  const marks = () => [toggle.attrs["aria-pressed"], svg.attrs["data-active-only"], cards.attrs["data-active-only"]];
  assert.deepEqual(marks(), ["true", "true", "true"]);
  toggle.listeners.click();
  assert.deepEqual(marks(), ["false", undefined, undefined]);
  handle.render("connected", snap(LIVE), NOW, "alpha");
  const lane = { id: "cursor", kind: "ide", provider: "cursor", name: "Cursor · Agent", short: "Cursor", role: "IDE Agent", status: "running", active: true };
  handle.render("connected", snap({ relay: { lanes: [lane] } }), NOW, "alpha");
  assert.deepEqual(marks(), ["false", undefined, undefined], "a new topology keeps the choice");
  toggle.listeners.click();
  assert.deepEqual(marks(), ["true", "true", "true"]);
  const css = readFileSync(new URL("../src/flow-map.css", import.meta.url), "utf8");
  assert.match(css, /\.flow-svg\[data-active-only="true"\] \.flow-link\[data-state="quiet"\] \{ opacity:0; pointer-events:none; \}/);
  assert.doesNotMatch(css, /\.flow-card\[data-tone="quiet"\] \{ display:none/, "CSS never hides cards by tone: gated and all-quiet cards stay");
});

test("overdue links carry data-watchdog only from five minutes on live or preview data", () => {
  const { doc, find } = fakeDom();
  const handle = createFlowMap(() => {}, doc);
  const flags = (from, to) => find((n) => n.attrs?.class === "flow-link" && n.attrs["data-from"] === from && n.attrs["data-to"] === to, handle.root)
    .map((n) => n.attrs["data-watchdog"]);
  handle.render("connected", snap(LIVE), NOW, "alpha");
  assert.deepEqual(flags("codex", "relay"), ["true", "true"], "conduit and beam");
  assert.deepEqual(flags("claude", "alpha"), [undefined, undefined], "299.999 s is not overdue");
  handle.render("connected", snap(LIVE), NOW + 1, "alpha");
  assert.deepEqual(flags("claude", "alpha"), ["true", "true"]);
  for (const connection of ["stale", "unavailable"]) {
    handle.render("connected", snap(LIVE), NOW + 1, "alpha");
    handle.render(connection, snap(LIVE), NOW + 1, "alpha");
    assert.equal(find((n) => n.attrs?.class === "flow-link" && "data-watchdog" in n.attrs, handle.root).length, 0, connection);
  }
  find((n) => n.attrs?.class === "flow-demo", handle.root)[0].listeners.click();
  assert.deepEqual(flags("codex", "relay"), ["true", "true"], "the preview's overdue audit");
});

test("project accent bars, running-agent dots and agent counts follow each render without changing the layer structure", () => {
  const { doc, find } = fakeDom();
  const handle = createFlowMap(() => {}, doc);
  const [svg] = find((n) => n.tag === "svg", handle.root);
  const node = (id) => find((n) => n.attrs?.class === "flow-node" && n.attrs["data-id"] === id, svg)[0];
  const part = (id, name) => find((n) => n.attrs?.class === name, node(id))[0];
  const dots = (id) => part(id, "flow-project-dots").children;
  // Every project stays drawn, so node identity can be compared across connections.
  find((n) => n.attrs?.class === "flow-active-filter", handle.root)[0].listeners.click();
  const count = (id) => [!("hidden" in part(id, "flow-agent-count").attrs), part(id, "flow-agent-count").textContent];
  const structure = () => {
    assert.deepEqual(svg.children.filter((n) => n.tag === "g").map((n) => n.attrs.class), ["flow-conduits", "flow-beams", "flow-nodes", "flow-labels"]);
    assert.ok(svg.children.find((n) => n.attrs?.class === "flow-beams").children.every((n) => n.children.length === 6));
  };
  const live = { ...LIVE, relay: { ...LIVE.relay, ide: OPEN_CURSOR } };
  handle.render("connected", snap(live), NOW, "alpha");
  structure();
  const box = part("alpha", "flow-node-box").attrs;
  const accent = part("alpha", "flow-node-accent");
  assert.deepEqual(["x", "y", "width", "height", "rx"].map((key) => accent.attrs[key]), [String(Number(box.x) + 3), String(Number(box.y) + 8), "3", String(Number(box.height) - 16), "1.5"]);
  assert.deepEqual(dots("alpha").map((n) => [n.attrs["data-agent"], n.attrs.r, Number(n.attrs.cx)]),
    [["neon", "3", Number(box.x) + Number(box.width) - 14], ["claude", "3", Number(box.x) + Number(box.width) - 24]]);
  assert.equal(Number(dots("alpha")[0].attrs.cy), Number(box.y) + Number(box.height) - 12);
  assert.deepEqual(dots("relay").map((n) => n.attrs["data-agent"]), ["codex"]);
  assert.deepEqual(dots("epsilon"), []);
  const ide = part("relay", "flow-project-ide");
  assert.ok(Number(ide.attrs.x) + ide.textContent.length * 6.5 < Number(dots("relay")[0].attrs.cx) - 3, "the IDE line stays left of the dots");
  assert.deepEqual([count("neon"), count("claude"), count("codex")], [[true, "1"], [true, "1"], [true, "1"]]);
  const first = dots("alpha")[0];
  handle.render("connected", snap(live), NOW + 1000, "alpha");
  assert.equal(dots("alpha")[0], first, "an unchanged set is not redrawn");
  handle.render("stale", snap(live), NOW, "alpha");
  structure();
  assert.deepEqual([dots("alpha"), dots("relay")], [[], []]);
  assert.deepEqual(count("claude"), [false, ""]);
  assert.equal(node("alpha").attrs["data-tone"], "unknown");
  assert.equal(part("alpha", "flow-node-accent"), accent, "the bar is built once and coloured by the node's tone");
});

// A mounted flow map plus the mobile pieces the "Active only" tests read.
function mobileCards(onSelect = () => {}) {
  const { doc, find } = fakeDom();
  const handle = createFlowMap(onSelect, doc);
  const all = (name) => find((n) => n.attrs?.class === name, handle.root);
  const card = (id) => all("flow-card").find((n) => n.attrs["data-project"] === id);
  const shown = () => all("flow-card").filter((n) => !("hidden" in n.attrs)).map((n) => n.attrs["data-project"]);
  const [toggle] = all("flow-active-filter");
  const chip = (id) => all("flow-quiet-chip").find((n) => n.attrs["data-project"] === id);
  const node = (id) => all("flow-node").find((n) => n.attrs["data-id"] === id);
  const drawn = () => all("flow-node").filter((n) => n.attrs["data-kind"] === "project").map((n) => n.attrs["data-id"]);
  return { doc, handle, all, card, shown, toggle, chip, node, drawn };
}
const EVERY_CARD = ["alpha", "beta", "gamma", "delta", "epsilon", "relay"];
const recentRoles = () => ({ roles: { ...quietRoles(), claude: { active: false, workers: 0, lastActivity: at(NOW - 10 * 60000) } } });

test("\"Active only\" on mobile: cards match the canvas, nothing is hidden when all are quiet or data is not current", () => {
  const { handle, all, shown, toggle, drawn } = mobileCards();
  handle.render("connected", snap(LIVE), NOW, "alpha");
  assert.deepEqual([shown(), drawn()], [["alpha", "beta", "relay"], ["alpha", "beta", "relay"]], "running and recent stay");
  toggle.listeners.click();
  assert.deepEqual([shown(), drawn()], [EVERY_CARD, EVERY_CARD]);
  toggle.listeners.click();

  handle.render("connected", snap({ beta: LIVE.beta }), NOW, "alpha");
  assert.deepEqual(shown(), ["beta"]);
  // A brief disconnect keeps the last live layout; with no usable data every project comes back.
  for (const [connection, expected] of [["stale", ["beta"]], ["unavailable", EVERY_CARD]]) {
    handle.render(connection, snap(LIVE), NOW, "alpha");
    assert.ok(all("flow-card").every((n) => n.attrs["data-tone"] === "unknown"), connection);
    assert.deepEqual([shown(), drawn()], [expected, expected], connection);
  }
  handle.render("connected", snap({}), NOW, "alpha");
  assert.deepEqual([shown(), drawn()], [EVERY_CARD, EVERY_CARD], "never a blank map");
  assert.ok("hidden" in all("flow-quiet-tray")[0].attrs);

  all("flow-demo")[0].listeners.click();
  assert.deepEqual(shown(), ["alpha", "beta", "gamma", "epsilon", "relay"], "the preview is filtered too");

  const css = readFileSync(new URL("../src/flow-map.css", import.meta.url), "utf8");
  assert.match(css, /\.flow-card\[hidden\] \{ display:none; \}/);
});

test("\"Active only\" never drops focus: a project leaving the canvas hands it to its own chip", () => {
  const selected = [];
  const { doc, handle, card, chip, node, toggle } = mobileCards((id) => selected.push(id));
  const both = snap(LIVE);
  handle.render("connected", both, NOW, "alpha");
  toggle.listeners.click();
  card("epsilon").focus();
  toggle.listeners.click();
  assert.equal(doc.activeElement, chip("epsilon"), "turning the filter on rescues a quiet card");
  assert.deepEqual(doc.activeElement.focusOptions, { preventScroll: true });
  chip("epsilon").listeners.click();
  assert.deepEqual(selected, ["epsilon"], "an off-canvas project is still selectable");

  card("relay").focus();
  handle.render("connected", snap({ ...LIVE, relay: recentRoles() }), NOW, "alpha");
  assert.equal(doc.activeElement, card("relay"), "a recent project does not vanish");

  node("alpha").focus();
  handle.render("connected", snap({ relay: LIVE.relay }), NOW, "alpha");
  assert.equal(node("alpha"), undefined);
  assert.equal(doc.activeElement, chip("alpha"), "a poll moving a focused node to the tray");

  handle.render("connected", snap({}), NOW, "alpha");
  assert.equal(doc.activeElement, toggle, "the tray is gone");

  const elsewhere = { tag: "elsewhere" };
  doc.activeElement = elsewhere;
  handle.render("connected", both, NOW, "alpha");
  handle.render("connected", snap({}), NOW, "alpha");
  assert.equal(doc.activeElement, elsewhere, "focus outside the projects is left alone");
});

test("\"Active only\" compacts nine projects to the three active ones, and the toggle restores all nine", () => {
  const catalog = ["one", "two", "three"].map((id) => ({ id: "extra-" + id, name: "Extra " + id, brain: "X-" + id }));
  const lanes = ["aa", "bb"].map((id) => ({ id, name: id, short: id, role: "Dynamic model", active: true, lastActivity: at(NOW - 1000) }));
  const nine = (patch) => {
    const raw = payload(patch);
    for (const { id } of catalog) raw.projects[id] = { claude: { active: false }, agents: [], delegations: [], roles: quietRoles() };
    return officeSnapshot({ ...raw, catalog }, NOW);
  };
  const { handle, all, toggle, drawn } = mobileCards();
  const height = () => Number(all("flow-svg")[0].attrs.viewBox.split(" ")[3]);
  const chips = () => all("flow-quiet-chip").map((n) => n.attrs["data-project"]);
  const active = { ...LIVE, alpha: { ...LIVE.alpha, roles: { ...LIVE.alpha.roles, extras: lanes } } };
  handle.render("connected", nine(active), NOW, "alpha");
  assert.deepEqual(drawn(), ["alpha", "beta", "relay"]);
  assert.deepEqual(chips(), ["gamma", "delta", "epsilon", "extra-one", "extra-two", "extra-three"]);
  assert.equal(all("flow-quiet-label")[0].textContent, "Quiet projects (6):");
  assert.equal(height(), flowLayout(2, 3).height);
  assert.ok(height() >= 620 && height() <= 850, String(height()));

  toggle.listeners.click();
  assert.equal(drawn().length, 9);
  assert.equal(height(), flowLayout(2, 9).height);
  assert.ok("hidden" in all("flow-quiet-tray")[0].attrs);

  toggle.listeners.click();
  const note = { status: "Waiting", updatedAt: "2026-12-01", summary: [], gates: ["Gate A"], nextSteps: [] };
  handle.render("connected", nine({ ...active, gamma: { sharedBrain: note } }), NOW, "alpha");
  assert.deepEqual(drawn(), ["alpha", "beta", "gamma", "relay"], "a pending gate keeps its project on the map");

  handle.render("connected", nine({}), NOW, "alpha");
  assert.equal(drawn().length, 9, "nothing active: every project stays");
  assert.deepEqual([toggle.attrs["aria-pressed"], "hidden" in all("flow-quiet-tray")[0].attrs], ["true", true]);
});

test("contrast sources: a quiet project fades its chrome only, brass status deepens on light, and the motion opt-in has an amber border", () => {
  const css = readFileSync(new URL("../src/flow-map.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const quiet = '.flow-svg[data-active-only="true"] .flow-node[data-kind="project"][data-tone="quiet"]';
  const lit = ':is(:hover, :focus-visible, [aria-pressed="true"])';
  const chrome = " :is(.flow-node-box, .flow-node-accent, .flow-node-lamp)";
  for (const rule of [`${quiet}${chrome} { opacity:.42; }`, `${quiet} .flow-node-name { fill:var(--quiet); }`,
    `${quiet}${lit}${chrome} { opacity:1; }`, `${quiet}${lit} .flow-node-name { fill:var(--ink); }`,
    ':root:not([data-theme="dark"]) .flow-node[data-id="neon"][data-tone="running"] .flow-node-status { fill:var(--amber); }']) {
    assert.ok(css.includes(rule), rule);
  }
  assert.equal(css.includes(`${quiet} {`) || css.includes(`${quiet}${lit} {`), false, "the whole node is never faded");
  assert.match(css, /\.flow-motion-controls:not\(\[hidden\]\) \.flow-motion-toggle\[aria-pressed="false"\] \{ border-color:var\(--amber\);/);
});

test("2.5D extruded node slabs and agent glyphs stay inside viewBox and keep hover geometry locked", () => {
  const { doc, find } = fakeDom();
  const map = createFlowMap(() => {}, doc);
  map.render("connected", snap(LIVE), NOW, "alpha");
  const [svg] = find((n) => n.tag === "svg", map.root);
  for (const id of ["neon", "claude", "codex", "alpha", "relay"]) {
    const node = find((n) => n.attrs?.class === "flow-node" && n.attrs["data-id"] === id, svg)[0];
    assert.equal(node.children[0].attrs.class, "flow-node-halo");
    assert.equal(node.children[1].attrs.class, "flow-node-box");
    for (const part of ["flow-node-drop", "flow-node-depth-b", "flow-node-depth-r", "flow-node-bevel"]) {
      const found = find((n) => n.attrs?.class === part, node);
      assert.equal(found.length, 1, `${id} has ${part}`);
    }
    if (["neon", "claude", "codex"].includes(id)) {
      assert.equal(find((n) => n.attrs?.class === "flow-node-icon", node).length, 1, `${id} has icon`);
    }
  }
  const izuNode = find((n) => n.attrs?.class === "flow-node" && n.attrs["data-id"] === "relay", svg)[0];
  const izuDepthR = find((n) => n.attrs?.class === "flow-node-depth-r", izuNode)[0];
  const izuBox = find((n) => n.attrs?.class === "flow-node-box", izuNode)[0];
  const xs = [...izuDepthR.attrs.d.matchAll(/(\d+(?:\.\d+)?),/g)].map((m) => Number(m[1]));
  assert.ok(Math.max(...xs) < 1180, "extrusion stays within 1180 viewBox");
  assert.ok(Math.max(...xs) < Number(izuBox.attrs.x) + Number(izuBox.attrs.width) + 3, "slab clears inner edge of 4px halo");
  const claudeBox = find((n) => n.attrs?.class === "flow-node-box",
    find((n) => n.attrs?.class === "flow-node" && n.attrs["data-id"] === "claude", svg)[0])[0];
  const claudeStart = find((n) => n.attrs?.class === "flow-port flow-port-start",
    find((n) => n.attrs?.class === "flow-link" && n.attrs["data-from"] === "claude" && n.attrs["data-to"] === "alpha", svg)[1])[0];
  assert.ok(Number(claudeStart.attrs.cx) >= Number(claudeBox.attrs.x) + Number(claudeBox.attrs.width) + 2.5, "start port sits clear of 2.5D side-wall");
  const css = readFileSync(new URL("../src/flow-map.css", import.meta.url), "utf8");
  for (const part of ["--iso-front:", "--iso-side:", "--iso-bevel:", "--iso-stage-shadow:"]) {
    assert.ok(css.includes(part), part);
  }
});
