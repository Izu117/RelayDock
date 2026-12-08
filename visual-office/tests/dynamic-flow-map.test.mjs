import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createEventFeed } from "../src/event-feed.ts";
import { DEMO_LANE, MAX_EXTRA_LANES, flowMapModel, linkIds } from "../src/flow-map-model.ts";
import { agentBox, createFlowMap, flowLayout } from "../src/flow-map.ts";
import { buildNeonCommand } from "../src/neon-composer.ts";
import { officeSnapshot } from "../src/office-snapshot.ts";
import { roomsFor, watchKeys } from "../src/office-rooms.ts";
import { boardRooms } from "../src/board-model.ts";
import { sessionStartPrompt, workspacePath } from "../src/project-actions.ts";
import { resolveShortcut } from "../src/shortcuts.ts";
import { tabTitle } from "../src/tab-title.ts";

// Synthetic payloads only. Dynamic lanes and discovered projects are additive: without them every older contract holds.
const NOW = Date.parse("2026-12-02T08:00:00Z");
const at = (ms) => new Date(ms).toISOString();
const quietRoles = () => ({ neon: { active: false }, claude: { active: false, workers: 0 }, codex: { active: false, workers: 0 } });
const ODE = { id: "sample-workspace", name: "Sample Workspace", brain: "Sample-Workspace", root: "G:\\Workspaces\\Projects\\Sample Workspace" };
const astra = (patch = {}) => ({ id: "model-gpt-6-2-astra", name: "Astra 6.2", short: "Astra", role: "Dynamic model", active: true, model: "gpt-6.2-astra",
  activity: "Reading code", startedAt: at(NOW - 84_000), lastActivity: at(NOW - 1000), ...patch });
const payload = (patch = {}, { catalog } = {}) => {
  const ids = [...watchKeys, ...(catalog ?? []).map((entry) => entry.id)];
  const projects = Object.fromEntries(ids.map((id) => [id, { claude: { active: false }, agents: [], delegations: [], roles: quietRoles() }]));
  for (const [id, change] of Object.entries(patch)) Object.assign(projects[id], change);
  return { observedAt: at(NOW - 2000), projects, ...(catalog ? { catalog } : {}) };
};
const snap = (patch, options) => officeSnapshot(payload(patch, options), NOW);
const withLane = (lanes, neon = { active: false }) => ({ roles: { ...quietRoles(), neon, extras: lanes } });

test("optional malformed desks are dropped independently, while all core desks are required", () => {
  const broken = { id: "broken", name: "Broken", brain: "Broken" };
  const catalog = [ODE, broken];
  const raw = payload({}, { catalog });
  for (const invalid of [null, {}, { claude: { active: true }, delegations: {} }, { claude: { active: false }, delegations: [null] }]) {
    raw.projects.broken = invalid;
    const snapshot = officeSnapshot(raw, NOW);
    assert.deepEqual(snapshot.catalog, [ODE]);
    assert.equal(snapshot.desks.broken, undefined);
  }
  for (const id of watchKeys) {
    const missing = { ...raw.projects };
    delete missing[id];
    assert.equal(officeSnapshot({ ...raw, projects: missing }, NOW), null, id);
  }
  assert.equal(officeSnapshot({ ...raw, projects: { ...raw.projects, alpha: null } }, NOW), null);
});

test("snapshot rejects prototype ids and secret-shaped models field by field", () => {
  const ids = ["constructor", "prototype", "toString", "valueOf", "hasOwnProperty", "__proto__"];
  const catalog = [ODE, ...ids.map((id) => ({ id, name: "Unsafe", brain: "Unsafe" }))];
  const roles = { ...quietRoles(), codex: { active: true, workers: 0, model: "sk-secret1234" },
    claude: { active: true, workers: 0, model: "aaaaaaa1-abcd-1234-abcd-100000000000" },
    extras: [...ids.map((id) => astra({ id })), astra({ model: "a".repeat(32) })] };
  const snapshot = snap({ alpha: { roles } }, { catalog });
  assert.deepEqual(snapshot.catalog, [ODE]);
  assert.deepEqual(snapshot.desks.alpha.roles.extras.map(({ id, model }) => [id, model]), [[astra().id, undefined]]);
  assert.equal(snapshot.desks.alpha.roles.codex.model, undefined);
  assert.equal(snapshot.desks.alpha.roles.claude.model, undefined);
  for (const id of ids) assert.equal(Object.hasOwn(snapshot.desks, id), false);
  assert.deepEqual(agentBox("constructor"), agentBox("fable"));
});

test("snapshot: extras, models, dynamic dispatch and catalog are validated field by field; older payloads are unchanged", () => {
  const plain = snap();
  assert.equal(plain.catalog, undefined);
  assert.equal("extras" in plain.desks.alpha.roles, false);
  const raw = payload({
    alpha: { roles: { ...quietRoles(), claude: { active: true, workers: 0, model: "claude-opus-5-5" }, codex: { active: false, workers: 0, model: "bad model" },
      neon: { active: true, dispatch: { target: "model-gpt-6-2-astra", label: "Dispatch Astra 6.2", live: true, launchedAt: at(NOW - 5000) } },
      extras: [astra(), astra(), { ...astra({ id: "fable" }), name: "<img src=x>" }, astra({ id: "claude" }), astra({ id: "x_y" }), astra({ id: "lone", activity: "PROMPT_FIXTURE", startedAt: "yesterday" }), "junk"] } },
    relay: { roles: { ...quietRoles(), neon: { active: true, dispatch: { target: "model-x", label: "Dispatch <b>", live: true } } } },
  }, { catalog: [ODE, { ...ODE }, { id: "alpha", name: "Dup", brain: "Alpha" }, { id: "evil", name: "Evil", brain: "Evil", root: "C:\\Users\\bob\\Evil" }, { id: "missing-desk", name: "Gone", brain: "Gone" }] });
  delete raw.projects["missing-desk"];
  const s = officeSnapshot(raw, NOW);
  const roles = s.desks.alpha.roles;
  assert.equal(roles.claude.model, "claude-opus-5-5");
  assert.equal("model" in roles.codex, false);
  assert.deepEqual(roles.neon.dispatch, { target: "model-gpt-6-2-astra", label: "Dispatch Astra 6.2", live: true, launchedAt: NOW - 5000 });
  assert.deepEqual(roles.extras.map((extra) => extra.id), ["model-gpt-6-2-astra", "lone"], "duplicates, markup names, core ids and bad ids are dropped");
  assert.deepEqual(roles.extras[1], { id: "lone", name: "Astra 6.2", short: "Astra", role: "Dynamic model", active: true, model: "gpt-6.2-astra", lastActivityAt: NOW - 1000 },
    "a free-text activity and a malformed time are dropped on their own");
  assert.equal("dispatch" in s.desks.relay.roles.neon, false, "a markup label is refused");
  assert.deepEqual(s.catalog, [ODE, { id: "evil", name: "Evil", brain: "Evil" }], "core ids, duplicates and projects without a desk are left out; a user-profile root is dropped");
  assert.ok(s.desks["sample-workspace"]);
});

test("catalog: an unsafe workspace path never reaches the copy action", () => {
  const s = snap({}, { catalog: [{ ...ODE, root: "C:\\Users\\bob\\Ode" }] });
  assert.deepEqual(s.catalog, [{ id: ODE.id, name: ODE.name, brain: ODE.brain }]);
  assert.equal(workspacePath(ODE.id, s.catalog), null);
  assert.equal(workspacePath("alpha", s.catalog), null);
  assert.equal(workspacePath(ODE.id, [ODE]), ODE.root);
  assert.match(sessionStartPrompt(ODE.id, [ODE], "/srv/brain-fixture"), /handoffs\/Sample-Workspace\.md/);
  assert.equal(sessionStartPrompt(ODE.id), null);
});

test("flow model: a running or recent lane joins the agent column with its slot; idle lanes never clutter the map", () => {
  const live = flowMapModel("connected", snap({ relay: withLane([astra()], { active: false, dispatch: { target: "model-gpt-6-2-astra", label: "Dispatch Astra 6.2", live: true, launchedAt: at(NOW - 84_000) } }) }), NOW);
  assert.deepEqual(live.agents.map((agent) => [agent.id, agent.name, agent.slot]), [
    ["neon", "Antigravity · Neon", undefined], ["claude", "Claude · Sonnet", undefined], ["codex", "Codex", undefined], ["model-gpt-6-2-astra", "Astra 6.2", 0]]);
  const lane = live.agents[3];
  assert.deepEqual([lane.tone, lane.focus, lane.elapsedMs, lane.count, lane.statusText], ["running", "Reading code", 84_000, 1, "Running · 1 project"]);
  assert.deepEqual(live.links.find((link) => link.id === "neon-model-gpt-6-2-astra"),
    { id: "neon-model-gpt-6-2-astra", from: "neon", to: "model-gpt-6-2-astra", state: "running", label: "Dispatch Astra 6.2", elapsedMs: 84_000, watchdog: false });
  assert.equal(live.links.find((link) => link.id === "model-gpt-6-2-astra:relay").state, "running");
  assert.equal(live.projects.find((project) => project.id === "relay").shortStatus, "Astra running");
  assert.deepEqual(live.links.map((link) => link.id), linkIds(undefined, live.agents).map((link) => link.id));
  assert.equal(live.links.length, 3 + 6 * 4);

  const recent = flowMapModel("connected", snap({ relay: withLane([astra({ active: false, activity: undefined, startedAt: undefined, lastActivity: at(NOW - 14 * 60_000) })]) }), NOW);
  assert.equal(recent.agents[3].tone, "recent");
  const idle = flowMapModel("connected", snap({ relay: withLane([astra({ active: false, lastActivity: at(NOW - 16 * 60_000) })]) }), NOW);
  assert.deepEqual(idle.agents.map((agent) => agent.id), ["neon", "claude", "codex"], "zero idle clutter");
  assert.equal(idle.links.length, 20);
  const stale = flowMapModel("stale", snap({ relay: withLane([astra()]) }), NOW);
  assert.equal(stale.agents[3].tone, "unknown");
  assert.ok(stale.links.every((link) => link.state !== "running"), "stale data never claims a running lane");
});

test("flow model: lanes are sorted by id and capped; core names follow the newest observed model", () => {
  const lanes = ["zeta", "alpha", "model-o5", "kryptonite", "fable", "deepseek", "beta"].map((id) => astra({ id, name: id, short: id }));
  const map = flowMapModel("connected", snap({ alpha: withLane(lanes.slice(0, 4)), epsilon: withLane(lanes.slice(3)) }), NOW);
  assert.equal(MAX_EXTRA_LANES, 5);
  assert.deepEqual(map.agents.slice(3).map((agent) => [agent.id, agent.slot]), [["alpha", 0], ["beta", 1], ["deepseek", 2], ["fable", 3], ["kryptonite", 4]]);
  const named = flowMapModel("connected", snap({
    alpha: { roles: { ...quietRoles(), claude: { active: true, workers: 0, model: "claude-sonnet-5-5", lastActivity: at(NOW - 1000) }, codex: { active: false, workers: 0, model: "gpt-6.2-sol-high" } } },
    relay: { roles: { ...quietRoles(), claude: { active: false, workers: 0, model: "claude-opus-5-5", lastActivity: at(NOW - 60_000) } } },
  }), NOW);
  assert.deepEqual(named.agents.slice(1, 3).map((agent) => agent.name), ["Claude · Sonnet 5.5", "Codex · gpt-6.2-sol-high"]);
});

test("flow model: an active room's model beats recent ones, and a stale idle room never names the agent", () => {
  const claudeRoles = (claude) => ({ roles: { ...quietRoles(), claude: { workers: 0, ...claude } } });
  const names = (patch) => flowMapModel("connected", snap(patch), NOW).agents[1];
  const stale = names({ alpha: claudeRoles({ active: false, model: "claude-opus-5-5", lastActivity: at(NOW - 2 * 3600_000) }), relay: claudeRoles({ active: true }) });
  assert.deepEqual([stale.name, stale.short], ["Claude · Sonnet", "Sonnet"]);
  const activeWins = names({ alpha: claudeRoles({ active: true, model: "claude-sonnet-5-5", lastActivity: at(NOW - 1000) }), relay: claudeRoles({ active: false, model: "claude-opus-5-5", lastActivity: at(NOW - 60_000) }) });
  assert.equal(activeWins.name, "Claude · Sonnet 5.5");
  const recent = names({ alpha: claudeRoles({ active: true }), relay: claudeRoles({ active: false, model: "claude-opus-5-5", lastActivity: at(NOW - 60_000) }) });
  assert.equal(recent.name, "Claude · Opus 5.5");
});

test("discovered projects: appended after the fixed six on the board, map, title and number keys (fixed keys keep 1–6)", () => {
  const s = snap({ "sample-workspace": { claude: { active: true }, roles: { ...quietRoles(), claude: { active: true, workers: 1 } }, agents: [{ agentId: "a1", parentSessionId: "s", agentType: "x", mode: "thread", state: "running", outcome: null, label: null, startedAt: null, lastActivityAt: null, endedAt: null, delivery: "unknown", deliveredAt: null }] } }, { catalog: [ODE] });
  const list = boardRooms(roomsFor(s));
  assert.deepEqual(list.map((room) => room.id), ["alpha", "beta", "gamma", "delta", "epsilon", "relay", "sample-workspace"]);
  assert.equal(roomsFor(s).at(-1).id, "unassigned", "the workshop stays last");
  assert.equal(roomsFor(snap()), roomsFor(null), "no catalog: the fixed rooms themselves");
  const map = flowMapModel("connected", s, NOW);
  assert.deepEqual(map.projects.at(-1), { id: "sample-workspace", name: "Sample Workspace", tone: "running", activeAgents: ["claude"], gateCount: 0, shortStatus: "Sonnet running" });
  assert.equal(tabTitle("connected", s, NOW, "Signal Flow Map"), "● 1 running · RelayDock");
  const ids = list.map((room) => room.id);
  assert.deepEqual(resolveShortcut({ key: "7" }, { composerOpen: false, projectIds: ids }), { kind: "select-project", projectId: "sample-workspace" });
  assert.deepEqual(resolveShortcut({ key: "1" }, { composerOpen: false, projectIds: ids }), { kind: "select-project", projectId: "alpha" });
  assert.equal(resolveShortcut({ key: "8" }, { composerOpen: false, projectIds: ids }), null);
  assert.equal(flowMapModel("connected", s, NOW, { demo: true }).projects.length, 6, "the preview never reads the catalog");
  assert.equal(buildNeonCommand({ projectId: ODE.id, preset: "survey", instruction: "", snapshot: s, connection: "connected" }).split("\n")[0],
    "[Project: Sample Workspace · G:\\Workspaces\\Projects\\Sample Workspace]");
  assert.equal(buildNeonCommand({ projectId: ODE.id, preset: "survey", instruction: "", snapshot: null, connection: "connecting" }), null);
});

test("event feed: dynamic lanes and discovered projects get readable lines, never id fragments", () => {
  const feed = createEventFeed();
  feed.observe("connected", snap({}, { catalog: [ODE] }));
  const dispatch = { target: "model-gpt-6-2-astra", label: "Dispatch Astra 6.2", live: true, launchedAt: at(NOW - 3000) };
  feed.observe("connected", snap({ "sample-workspace": withLane([astra()], { active: false, dispatch }) }, { catalog: [ODE] }));
  assert.deepEqual(feed.events().map((event) => event.text).sort(), ["Astra · Sample Workspace · running", "Neon → Astra · Sample Workspace · new dispatch"]);
  feed.observe("connected", snap({}, { catalog: [ODE] }));
  assert.equal(feed.events()[0].text, "Astra · Sample Workspace · just finished", "a lane that left the map still gets its finish line");
});

test("flow map caps after prioritizing running lanes, and Event Feed tracks running lanes beyond its cap", () => {
  const lane = (id, active = true) => astra({ id, name: id, short: id, model: undefined, active });
  const late = lane("zz-live");
  const early = ["aa", "bb", "cc", "dd", "ee", "ff"];
  const snapshot = (ids, active = true) => snap({ alpha: withLane(ids.map((id) => lane(id, active))), epsilon: withLane([late]) });
  assert.ok(flowMapModel("connected", snapshot(early, false), NOW).agents.some(({ id }) => id === late.id));
  const feed = createEventFeed();
  feed.observe("connected", snapshot(early.slice(0, 4)));
  const crowded = snapshot(early);
  assert.ok(!flowMapModel("connected", crowded, NOW).agents.some(({ id }) => id === late.id));
  feed.observe("connected", crowded);
  assert.ok(feed.events().every(({ text }) => !text.includes("just finished")));
  late.active = false;
  feed.observe("connected", snapshot(early));
  assert.equal(feed.events()[0].text, "zz-live · Epsilon · just finished");
});

// Minimal fake DOM (same contract as tests/flow-map.test.mjs): any markup assignment throws.
function fakeDom() {
  const created = [];
  const make = (tag, ns = null) => {
    const node = {
      tag, ns, attrs: {}, children: [], parent: null, listeners: {}, _text: "",
      setAttribute(name, value) { this.attrs[name] = String(value); },
      getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; },
      removeAttribute(name) { delete this.attrs[name]; },
      append(...kids) { for (const kid of kids) { kid.parent = this; this.children.push(kid); } },
      addEventListener(type, fn) { this.listeners[type] = fn; },
      focus() { doc.activeElement = this; this.listeners.focus?.(); },
      get textContent() { return this.children.length ? this.children.map((kid) => kid.textContent).join("") : this._text; },
      set textContent(value) { this.children = []; this._text = String(value); },
      set innerHTML(_) { throw new Error("markup assignment"); },
      insertAdjacentHTML() { throw new Error("markup assignment"); },
    };
    created.push(node);
    return node;
  };
  const doc = { activeElement: null, addEventListener() {}, createElement: (tag) => make(tag), createElementNS: (ns, tag) => make(tag, ns), createTextNode: (text) => ({ nodeType: 3, textContent: String(text), parent: null }) };
  const find = (pred, root) => { const out = []; const walk = (n) => { if (pred(n)) out.push(n); for (const kid of n.children ?? []) walk(kid); }; walk(root); return out; };
  return { doc, created, find };
}

test("colliding agent/project ids keep distinct nodes, links, full labels and focus across topology changes", () => {
  const { doc, find } = fakeDom();
  const selected = [];
  const map = createFlowMap((id) => selected.push(id), doc);
  // "Active only" off: this test asserts on quiet projects drawn in the SVG.
  find((n) => n.attrs?.class === "flow-active-filter", map.root)[0].listeners.click();
  const long = "W".repeat(32);
  const fable = { id: "fable", name: long, brain: "Fable" };
  const dispatch = { target: "fable", label: "Dispatch Fable", live: true };
  const patch = { alpha: withLane([astra({ id: "fable", name: long, model: undefined })], { active: false, dispatch }) };
  const render = (catalog) => map.render("connected", snap(patch, { catalog }), NOW, "alpha");
  render([fable, ODE]);
  const node = (kind, id) => find((n) => n.attrs?.["data-kind"] === kind && n.attrs["data-id"] === id, map.root)[0];
  const agent = node("agent", "fable");
  const project = node("project", "fable");
  for (const [item, limit] of [[agent, 22], [project, 20]]) {
    const name = item.children.find((n) => n.attrs.class === "flow-node-name");
    assert.equal(name.textContent, "W".repeat(limit - 1) + "…");
    assert.ok(Number(name.attrs.textLength) <= 184);
    assert.ok(item.children.find((n) => n.tag === "title").textContent.includes(long));
    assert.ok(item.attrs["aria-label"].includes(long));
  }
  const [beams] = find((n) => n.attrs?.class === "flow-beams", map.root);
  const toFable = beams.children.filter(({ attrs }) => attrs["data-from"] === "neon" && attrs["data-to"] === "fable");
  assert.deepEqual(toFable.map(({ attrs }) => [attrs["data-hub"], attrs["data-state"]]), [["true", "running"], [undefined, "quiet"]]);
  assert.notEqual(toFable[0].children[0].attrs.d, toFable[1].children[0].attrs.d);
  project.listeners.click();
  assert.deepEqual(selected, ["fable"]);
  project.focus();
  render([ODE, fable]);
  assert.notEqual(doc.activeElement, project);
  assert.equal(doc.activeElement, node("project", "fable"));
  render([ODE]);
  assert.equal(doc.activeElement, node("project", ODE.id));
});

test("renderer: a lane or project set change rebuilds and resizes the SVG; ordinary polls keep every beam node", () => {
  const { doc, find } = fakeDom();
  const map = createFlowMap(() => {}, doc);
  // "Active only" off: this test asserts on quiet projects drawn in the SVG.
  find((n) => n.attrs?.class === "flow-active-filter", map.root)[0].listeners.click();
  const [svg] = find((n) => n.tag === "svg", map.root);
  const beams = () => svg.children.find((n) => n.attrs?.class === "flow-beams").children;
  assert.equal(svg.attrs.viewBox, "0 0 1180 620");
  const lane = snap({ relay: withLane([astra()]) }, { catalog: [ODE] });
  map.render("connected", lane, NOW, "alpha");
  const [node] = find((n) => n.attrs?.class === "flow-node" && n.attrs["data-id"] === "model-gpt-6-2-astra", svg);
  assert.equal(node.attrs["data-slot"], "0");
  assert.equal(node.attrs["aria-label"], "Astra 6.2, Dynamic model: Running · 1 project. Reading code · 01:24");
  const layout = flowLayout(1, 7);
  assert.equal(svg.attrs.viewBox, `0 0 1180 ${layout.height}`);
  assert.ok(layout.height > 620);
  assert.equal(svg.attrs["aria-label"], "Signal flow map: 4 agents and 7 projects");
  assert.equal(beams().length, 3 + 7 * 4);
  const first = beams().map((group) => group.children[1]);
  map.render("connected", lane, NOW + 3000, "alpha");
  assert.ok(beams().every((group, i) => group.children[1] === first[i]), "same ids: attribute updates only, beams never restart");
  const laneGroup = beams().find((group) => group.attrs["data-from"] === "model-gpt-6-2-astra" && group.attrs["data-to"] === "relay");
  assert.deepEqual([laneGroup.attrs["data-slot"], laneGroup.attrs["data-state"]], ["0", "running"]);
  const hub = beams().find((group) => group.attrs["data-to"] === "model-gpt-6-2-astra");
  assert.equal(hub.attrs["data-hub"], "true");
  map.render("connected", snap(), NOW + 6000, "alpha");
  assert.equal(svg.attrs.viewBox, "0 0 1180 620", "back to the core map when the lane goes idle");
  assert.equal(beams().length, 20);
});

test("renderer: lane pills sit under their own rail, clear the next rail, and never overlap another pill of the same project", () => {
  const { doc, find } = fakeDom();
  const map = createFlowMap(() => {}, doc);
  const lanes = ["alpha", "beta", "gamma", "delta", "epsilon"].map((id) => astra({ id, name: id, short: id, activity: "Running command", startedAt: at(NOW) }));
  const busy = { neon: { active: true, focus: "Coordinating", startedAt: at(NOW) },
    claude: { active: true, workers: 1, activity: "Editing code", startedAt: at(NOW) }, codex: { active: true, workers: 1, activity: "Auditing", startedAt: at(NOW) } };
  map.render("connected", snap(Object.fromEntries(watchKeys.map((id) => [id, { roles: { ...busy, extras: lanes } }]))), NOW, "alpha");
  const [svg] = find((n) => n.tag === "svg", map.root);
  const beamLayer = svg.children.find((n) => n.attrs?.class === "flow-beams");
  const pills = find((n) => n.attrs?.class === "flow-pill" && !("hidden" in n.attrs), map.root);
  assert.equal(pills.length, 6 * 8, "every agent → project pill shows; lane hubs carry no pill");
  const byProject = new Map();
  for (const pill of pills) {
    const [box] = pill.children;
    const y = Number(box.attrs.y), bottom = y + Number(box.attrs.height);
    const group = beamLayer.children.find(({ attrs }) => attrs["data-from"] === pill.attrs["data-from"] && attrs["data-to"] === pill.attrs["data-to"]);
    const rail = Number(group.children.at(-1).attrs.cy);
    assert.ok(rail < y || rail > bottom, `${pill.attrs["data-from"]} → ${pill.attrs["data-to"]} clears its rail`);
    const list = byProject.get(pill.attrs["data-to"]) ?? [];
    list.push([y, bottom, rail]);
    byProject.set(pill.attrs["data-to"], list);
  }
  for (const [project, list] of byProject) {
    const rails = list.map(([, , rail]) => rail);
    for (const [y, bottom] of list) for (const rail of rails) assert.ok(rail < y || rail > bottom, `${project}: no pill covers any rail`);
    const sorted = list.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < sorted.length; i++) assert.ok(sorted[i][0] >= sorted[i - 1][1], `${project}: pills do not overlap`);
  }
  // Lane boxes sit below Codex and inside the canvas.
  const height = Number(svg.attrs.viewBox.split(" ")[3]);
  for (const node of find((n) => n.attrs?.class === "flow-node", svg)) {
    const box = node.children[1];
    assert.ok(Number(box.attrs.y) + Number(box.attrs.height) <= height, node.attrs["data-id"] + " fits");
  }
});

test("preview: a fourth, clearly labelled Astra lane on Epsilon; Neon's focus is still the longest hub", () => {
  const demo = flowMapModel("unavailable", null, NOW, { demo: true });
  assert.deepEqual(demo.agents.map((agent) => agent.id), ["neon", "claude", "codex", DEMO_LANE.id]);
  assert.deepEqual(demo.links.find((link) => link.id === `${DEMO_LANE.id}:epsilon`), { id: `${DEMO_LANE.id}:epsilon`, from: DEMO_LANE.id, to: "epsilon", state: "running", label: "Reading code", elapsedMs: 48_000, watchdog: false });
  assert.equal(demo.agents[0].focus, "Dispatch Codex");
  assert.equal(demo.summary, "Preview · 3 projects with running flows");
});

test("sources: lane hues are tokens, never purple; no new animation, blur, transform or markup sink", () => {
  const css = readFileSync(new URL("../src/flow-map.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  for (let slot = 0; slot < 5; slot++) assert.match(css, new RegExp(`\\[data-slot="${slot}"\\] \\{ --lane:var\\(--[a-z]+\\);`));
  assert.match(css, /\.flow-link\[data-slot\], \.flow-pill\[data-slot\] \{ --hue:var\(--lane\); --hue-hi:var\(--lane-hi\); --core:var\(--lane-core\); \}/);
  assert.doesNotMatch(css, /purple|violet|blur\(|feGaussianBlur|(?<!text-)transform|transition/);
  const renderer = readFileSync(new URL("../src/flow-map.ts", import.meta.url), "utf8");
  for (const sink of ["innerHTML", "outerHTML", "insertAdjacentHTML", "requestAnimationFrame", "setInterval", "fetch(", "localStorage"]) assert.equal(renderer.includes(sink), false, sink);
  const board = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8");
  assert.equal(board.match(/\.innerHTML\s*=/g).length, 1);
  assert.doesNotMatch(board, /localStorage/);
});
