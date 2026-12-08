import assert from "node:assert/strict";
import test from "node:test";
import { boardTelemetry } from "../src/board-model.ts";
import { createEventFeed } from "../src/event-feed.ts";
import { MAX_EXTRA_LANES, flowMapModel } from "../src/flow-map-model.ts";
import { GATE_X, createFlowMap } from "../src/flow-map.ts";
import { officeSnapshot } from "../src/office-snapshot.ts";
import { watchKeys } from "../src/office-rooms.ts";

// Synthetic payloads only.
const NOW = Date.parse("2026-12-08T08:00:00Z");
const at = (ms) => new Date(ms).toISOString();
const quietRoles = () => ({ neon: { active: false }, claude: { active: false, workers: 0 }, codex: { active: false, workers: 0 } });
const snap = (patch = {}) => {
  const projects = Object.fromEntries(watchKeys.map((id) => [id, { claude: { active: false }, agents: [], delegations: [], roles: quietRoles() }]));
  for (const [id, change] of Object.entries(patch)) Object.assign(projects[id], change);
  return officeSnapshot({ observedAt: at(NOW - 2000), projects }, NOW);
};
const lane = (id, name, short, patch = {}) => ({ id, name, short, role: "Dynamic model", active: true, activity: "Reading code",
  startedAt: at(NOW - 72_000), lastActivity: at(NOW - 1000), ...patch });
const withLanes = (extras, patch = {}) => ({ roles: { ...quietRoles(), ...patch, extras } });
const claude = (model, effort, ago, patch = {}) => ({ roles: { ...quietRoles(),
  claude: { active: true, workers: 0, model, effort, activity: "Editing code", startedAt: at(NOW - ago), lastActivity: at(NOW - 1000), ...patch } } });
const hydrogen = (workers) => lane("model-gemini-4-hydrogen-high", "Hydrogen 4 (High)", "Hydrogen", { workers, effort: "high" });

function fakeDom() {
  const make = (tag) => ({
    tag, attrs: {}, children: [], listeners: {}, _text: "",
    setAttribute(name, value) { this.attrs[name] = String(value); },
    getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; },
    removeAttribute(name) { delete this.attrs[name]; },
    append(...kids) { this.children.push(...kids); },
    addEventListener(type, fn) { this.listeners[type] = fn; },
    focus() {},
    get textContent() { return this.children.length ? this.children.map((kid) => kid.textContent).join("") : this._text; },
    set textContent(value) { this.children = []; this._text = String(value); },
    set innerHTML(_) { throw new Error("markup assignment"); },
  });
  const doc = { activeElement: null, addEventListener() {}, createElement: make, createElementNS: (_, tag) => make(tag), createTextNode: (text) => ({ textContent: String(text) }) };
  const find = (pred, root) => { const out = []; const walk = (n) => { if (n.attrs && pred(n)) out.push(n); for (const kid of n.children ?? []) walk(kid); }; walk(root); return out; };
  return { doc, find };
}
function mount() {
  const { doc, find } = fakeDom();
  const map = createFlowMap(() => {}, doc);
  const one = (pred, root = map.root) => find(pred, root)[0];
  const node = (id) => one((n) => n.attrs.class === "flow-node" && n.attrs["data-id"] === id);
  const part = (id, name) => one((n) => n.attrs.class === name, node(id));
  const pill = (from, to) => one((n) => n.attrs.class === "flow-pill" && n.attrs["data-from"] === from && n.attrs["data-to"] === to);
  const chip = (id) => one((n) => n.attrs.class === "flow-chip" && n.attrs["data-agent"] === id);
  return { map, node, part, pill, chip };
}
/** The header pill stays inside its card and is wide enough for its text. */
function assertBadgeFits({ node }, id, badge) {
  const card = node(id).children[1].attrs;
  const [rect, text] = badge.children;
  assert.ok(Number(rect.attrs.x) > Number(card.x));
  assert.equal(Number(rect.attrs.x) + Number(rect.attrs.width), Number(card.x) + Number(card.width) - 10);
  assert.ok(Number(rect.attrs.width) >= text.textContent.length * 7);
}

test("five parallel runs on one project: counted on the agent, link, header pill, link pill, title and narrow list", () => {
  const id = hydrogen(5).id;
  const model = flowMapModel("connected", snap({ relay: withLanes([hydrogen(5)]) }), NOW);
  assert.equal(model.agents.find((agent) => agent.id === id).workers, 5);
  assert.equal(model.links.find((link) => link.id === `${id}:relay`).workers, 5);
  assert.equal(model.stages[2].value, "1 lane · 5 running");
  const ui = mount();
  ui.map.render("connected", snap({ relay: withLanes([hydrogen(5)]) }), NOW, "relay");
  const badge = ui.part(id, "flow-agent-count");
  assert.equal(badge.textContent, "×5");
  assertBadgeFits(ui, id, badge);
  assert.match(ui.node(id).attrs["aria-label"], /Running · 1 project · ×5/);
  assert.match(ui.chip(id).textContent, /×5/);
  const [box, text] = ui.pill(id, "relay").children;
  assert.equal(text.textContent, "×5 · Reading code · 01:12");
  assert.ok(Number(box.attrs.width) >= text.textContent.length * 8.2);
  assert.ok(Number(box.attrs.x) + Number(box.attrs.width) < GATE_X - 9, "clear of the Diamond Gate");
  ui.map.render("connected", snap({ relay: withLanes([hydrogen(999)]) }), NOW, "relay");
  assertBadgeFits(ui, id, ui.part(id, "flow-agent-count"));
  assert.ok(ui.pill(id, "relay").children[1].textContent.length <= 28);
  const stale = flowMapModel("stale", snap({ relay: withLanes([hydrogen(5)]) }), NOW);
  assert.ok([...stale.agents, ...stale.links].every((item) => item.workers === undefined), "stale data never counts runs");
});

test("Codex model and effort variants across projects keep their own lanes and wiring, with overflow past the cap", () => {
  const codex = [["sol-high", "Sol 6.2 (High)", "alpha"], ["sol-medium", "Sol 6.2 (Medium)", "beta"], ["luna-high", "Luna 6 (High)", "gamma"],
    ["luna-max", "Luna 6 (Max)", "gamma"], ["astra", "Astra 6.2", "delta"]].map(([key, name, project]) => ({ project, extra: lane(`model-gpt-${key}`, name, name.split(" ")[0]) }));
  const patch = (items) => {
    const byProject = {};
    for (const { project, extra } of items) (byProject[project] ??= []).push(extra);
    return Object.fromEntries(Object.entries(byProject).map(([project, extras]) => [project, withLanes(extras)]));
  };
  const model = flowMapModel("connected", snap(patch(codex)), NOW);
  assert.equal(model.agents.length, 3 + MAX_EXTRA_LANES);
  assert.equal(new Set(model.agents.map((agent) => agent.name)).size, model.agents.length);
  for (const { project, extra } of codex) {
    assert.deepEqual(model.links.filter((link) => link.from === extra.id && link.state === "running").map((link) => link.to), [project]);
  }
  assert.equal(model.overflowLanes, undefined);
  const over = flowMapModel("connected", snap(patch([...codex, { project: "epsilon", extra: lane("model-gpt-zz", "Zz", "Zz", { workers: 3 }) }])), NOW);
  assert.equal(over.overflowLanes.count, 1);
  assert.match(over.overflowLanes.summary, /^\+1 more lane off the map/);
  assert.equal(over.stages[2].value, "6 lanes · 8 running");
});

test("different Claude variants across projects get separate lanes; the primary does not flip between polls", () => {
  const patch = (recent) => ({
    alpha: claude("claude-sonnet-5-5", "high", 300_000, { lastActivity: at(NOW - (recent === "alpha" ? 100 : 9000)) }),
    beta: claude("claude-opus-5-5", "low", 200_000, { lastActivity: at(NOW - (recent === "beta" ? 100 : 5000)) }),
    gamma: claude("claude-opus-5-5", "medium", 100_000),
  });
  for (const recent of ["alpha", "beta"]) {
    const model = flowMapModel("connected", snap(patch(recent)), NOW);
    assert.deepEqual(model.agents.filter((agent) => agent.id !== "neon" && agent.id !== "codex").map((agent) => [agent.id, agent.name]), [
      ["claude", "Claude · Sonnet 5.5 (High)"], ["model-claude-opus-low", "Claude · Opus (Low)"], ["model-claude-opus-medium", "Claude · Opus (Medium)"]]);
    for (const [from, to] of [["claude", "alpha"], ["model-claude-opus-low", "beta"], ["model-claude-opus-medium", "gamma"]]) {
      assert.deepEqual(model.links.filter((link) => link.from === from && link.state === "running").map((link) => link.to), [to], from);
    }
  }
  const ui = mount();
  ui.map.render("connected", snap(patch("alpha")), NOW, "alpha");
  const name = ui.part("claude", "flow-node-name");
  assert.deepEqual([name.textContent, name.attrs["data-long"]], ["Claude · Sonnet 5.5 (High)", "true"], "the effort is not cut off");
});

test("one shared Claude variant stays on the core hub; a Claude dispatch follows a moved run", () => {
  const shared = flowMapModel("connected", snap({ alpha: claude("claude-opus-4-6", "medium", 5000), beta: claude("claude-opus-4-6", "medium", 3000) }), NOW);
  assert.deepEqual(shared.agents.map((agent) => agent.id), ["neon", "claude", "codex"]);
  assert.equal(shared.agents[1].name, "Claude · Opus 4.6 (Medium)");
  assert.ok(shared.agents.every((agent) => agent.workers === undefined), "one run on each of two projects is not a ×2");
  assert.equal(shared.stages[2].value, "1 lane running");
  const beta = claude("claude-opus-5-5", "low", 1000);
  beta.roles.neon = { active: false, dispatch: { target: "claude", label: "Dispatch Claude", live: true } };
  const moved = flowMapModel("connected", snap({ alpha: claude("claude-sonnet-5-5", "high", 5000), beta }), NOW);
  assert.deepEqual(moved.links.filter((link) => link.from === "neon" && link.state === "running").map((link) => link.to), ["model-claude-opus-low"]);
});

test("a watcher lane for the primary variant folds onto the core hub instead of repeating its label", () => {
  const beta = claude("claude-opus-5-5", "low", 1000);
  beta.roles.extras = [lane("model-claude-sonnet-high", "Claude · Sonnet (High)", "Sonnet", { provider: "claude", effort: "high", workers: 2 })];
  const model = flowMapModel("connected", snap({ alpha: claude("claude-sonnet-5-5", "high", 300_000), beta }), NOW);
  assert.deepEqual(model.agents.slice(3).map((agent) => agent.id), ["model-claude-opus-low"]);
  assert.equal(model.links.find((link) => link.id === "claude-beta").workers, 2);
  assert.equal(model.agents[1].workers, 3);
});

test("the event feed never reads a lane move as a finish", () => {
  const feed = createEventFeed();
  const beta = claude("claude-opus-5-5", "low", 100_000);
  feed.observe("connected", snap({ beta }));
  feed.observe("connected", snap({ alpha: claude("claude-sonnet-5-5", "high", 300_000), beta }));
  assert.ok(feed.events().every((event) => !event.text.includes("just finished")));
});

test("Cursor, an external CLI and parallel Claude sessions show ×N on the map and the Board", () => {
  const cursor = { id: "cursor", name: "Cursor · Agent", short: "Cursor", role: "IDE Agent", active: true, workers: 2, activity: "Running command" };
  const deepseek = lane("deepseek", "DeepSeek", "DeepSeek", { role: "External agent", workers: 12 });
  const snapshot = snap({ alpha: withLanes([cursor, deepseek], { claude: { active: true, workers: 3, claudeWorkers: 0, model: "claude-sonnet-5-5", effort: "xhigh" } }) });
  const ui = mount();
  ui.map.render("connected", snapshot, NOW, "alpha");
  for (const [id, badge] of [["cursor", "×2"], ["deepseek", "×12"], ["claude", "×3"]]) {
    assert.equal(ui.part(id, "flow-agent-count").textContent, badge);
    assertBadgeFits(ui, id, ui.part(id, "flow-agent-count"));
  }
  assert.match(ui.pill("deepseek", "alpha").children[1].textContent, /^×12 · /);
  const [card] = boardTelemetry("connected", snapshot, NOW).activeCards;
  assert.deepEqual(card.lanes.map((item) => [item.short, item.detail]), [["Sonnet", "XHigh ×3"], ["Cursor", "×2"], ["DeepSeek", "×12"]]);
});

test("single runs carry no count anywhere", () => {
  const snapshot = snap({ alpha: withLanes([lane("deepseek", "DeepSeek", "DeepSeek")], { claude: { active: true, workers: 1 } }) });
  const model = flowMapModel("connected", snapshot, NOW);
  assert.ok([...model.agents, ...model.links].every((item) => !("workers" in item)));
  assert.equal(model.stages[2].value, "2 lanes running");
  const ui = mount();
  ui.map.render("connected", snapshot, NOW, "alpha");
  assert.equal(ui.part("deepseek", "flow-agent-count").textContent, "1");
  assert.doesNotMatch(ui.map.root.textContent, /×/);
  assert.ok(boardTelemetry("connected", snapshot, NOW).activeCards[0].lanes.every((item) => !("detail" in item)));
});
