import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { officeSnapshot } from "../src/office-snapshot.ts";
import { roomsFor, watchKeys } from "../src/office-rooms.ts";
import { MUTED_PROJECTS_KEY, effectiveMuted, filterMutedSnapshot, saveMutedProjects, savedMutedProjects } from "../src/project-prefs.ts";
import { createProjectSwitchboard } from "../src/project-switchboard.ts";

const NOW = Date.parse("2026-12-02T08:00:00Z");
const at = (ms) => new Date(ms).toISOString();
const source = (name) => readFileSync(new URL("../src/" + name, import.meta.url), "utf8");

function withStorage(value, run) {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, ...value });
  try { run(); } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete globalThis.localStorage;
  }
}

test("muted ids are stored, validated, capped and cleared; broken storage is harmless", () => {
  const store = new Map();
  withStorage({ value: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) } }, () => {
    saveMutedProjects(["alpha", "beta", "alpha", "../x", "<b>", "", "a".repeat(65)]);
    assert.deepEqual([...savedMutedProjects()], ["alpha", "beta"]);
    saveMutedProjects(Array.from({ length: 80 }, (_, i) => "p" + i));
    assert.equal(savedMutedProjects().size, 64);
    saveMutedProjects([]);
    assert.equal(store.has(MUTED_PROJECTS_KEY), false);
    for (const bad of ["{", "\"alpha\"", "{\"a\":1}", "[1,null]"]) {
      store.set(MUTED_PROJECTS_KEY, bad);
      assert.equal(savedMutedProjects().size, 0, bad);
    }
  });
  withStorage({ get() { throw new Error("blocked"); } }, () => {
    assert.equal(savedMutedProjects().size, 0);
    assert.doesNotThrow(() => saveMutedProjects(["alpha"]));
  });
});

test("effectiveMuted applies only listed ids and always keeps one project tracked", () => {
  assert.deepEqual([...effectiveMuted(["a", "b"], new Set(["b", "gone"]))], ["b"]);
  assert.deepEqual([...effectiveMuted(["a", "b"], new Set(["a", "b"]))], ["b"]);
  assert.equal(effectiveMuted([], new Set(["a"])).size, 0);
});

const snapshot = () => officeSnapshot({
  observedAt: at(NOW),
  projects: Object.fromEntries(watchKeys.map((id) => [id, { claude: { active: false }, agents: [], delegations: [] }])),
  activity: { epoch: "0123456789ab", cursor: 2, events: ["alpha", "beta"].map((project, i) => (
    { type: "run_completed", seq: i + 1, project, lane: "codex", startedAt: at(NOW - 2000), endedAt: at(NOW - 1000) })) },
}, NOW);

test("filterMutedSnapshot removes muted rooms, desks and events without touching the input", () => {
  const input = snapshot();
  const before = structuredClone(input);
  assert.equal(filterMutedSnapshot(null, new Set(["alpha"])), null);
  assert.equal(filterMutedSnapshot(input, new Set()), input);
  assert.equal(filterMutedSnapshot(input, new Set(["gone"])), input);
  const out = filterMutedSnapshot(input, new Set(["alpha"]));
  assert.deepEqual(roomsFor(out).filter((room) => room.watchKey).map((room) => room.id), watchKeys.filter((id) => id !== "alpha"), "a built-in room stays hidden");
  assert.equal("alpha" in out.desks, false);
  assert.deepEqual(out.activity.events.map((event) => event.project), ["beta"]);
  assert.deepEqual(input, before);
  const all = filterMutedSnapshot(input, new Set(watchKeys));
  assert.deepEqual(Object.keys(all.desks), [watchKeys[0]]);
});

function fakeDom() {
  const doc = { activeElement: null };
  const make = (tag) => ({
    tag, attrs: {}, children: [], parent: null, listeners: {}, _text: "",
    setAttribute(name, value) { this.attrs[name] = String(value); },
    getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; },
    removeAttribute(name) { delete this.attrs[name]; },
    append(...kids) { for (const kid of kids) { kid.parent = this; this.children.push(kid); } },
    remove() { if (this.parent) this.parent.children = this.parent.children.filter((kid) => kid !== this); this.parent = null; },
    addEventListener(type, fn) { this.listeners[type] = fn; },
    focus() { doc.activeElement = this; },
    get textContent() { return this.children.length ? this.children.map((kid) => kid.textContent).join("") : this._text; },
    set textContent(value) { this.children = []; this._text = String(value); },
    set innerHTML(_) { throw new Error("markup assignment"); },
  });
  doc.createElement = make;
  doc.body = make("body");
  const find = (pred, root) => [...(pred(root) ? [root] : []), ...root.children.flatMap((kid) => find(pred, kid))];
  return { doc, make, find };
}

const item = (id, patch = {}) => ({ id, name: id.toUpperCase(), tone: "quiet", statusText: "Quiet", gateCount: 0, tracked: true, ...patch });

function mount() {
  const { doc, make, find } = fakeDom();
  const calls = [];
  const host = Object.assign(make("section"), { dataset: { drawer: "detail" } });
  const detailPane = Object.assign(make("div"), { inert: false });
  const trigger = make("button");
  const board = createProjectSwitchboard({
    doc, host, detailPane, trigger, onToggle: (id, tracked) => calls.push(["toggle", id, tracked]), onSetAll: () => calls.push(["all"]), onOnlyActive: () => calls.push(["active"]),
  });
  const all = (name) => find((n) => n.attrs.class === name, board.panel);
  const switches = () => all("ps-switch");
  const action = (name) => all("ps-action").find((n) => n.attrs["data-action"] === name);
  return { doc, make, board, calls, all, switches, action, host, detailPane, trigger };
}

test("every project gets a labelled switch; toggles report the new state and the last one is locked", () => {
  const { board, calls, all, switches } = mount();
  board.update([item("alpha"), item("beta", { tracked: false, gateCount: 2 }), item("gamma")], { live: true });
  assert.deepEqual(switches().map((n) => [n.attrs.role, n.attrs["aria-checked"], n.attrs["aria-label"]]),
    [["switch", "true", "Track ALPHA"], ["switch", "false", "Track BETA"], ["switch", "true", "Track GAMMA"]]);
  assert.equal(all("ps-count")[0].textContent, "2 of 3 tracked");
  assert.equal(all("ps-status")[1].textContent, "Hidden · Quiet");
  assert.equal(all("ps-gate")[1].textContent, "2 gates");
  assert.ok("hidden" in all("ps-note")[0].attrs);
  switches()[0].listeners.click();
  switches()[1].listeners.click();
  assert.deepEqual(calls, [["toggle", "alpha", false], ["toggle", "beta", true]]);

  const first = switches()[0];
  board.update([item("alpha"), item("beta", { tracked: false }), item("gamma", { tracked: false })], { live: true });
  assert.equal(switches()[0], first, "rows are updated in place");
  assert.ok("disabled" in first.attrs);
  assert.equal(first.attrs.title, "Keep at least one project tracked");
  assert.equal("hidden" in all("ps-note")[0].attrs, false);
  first.listeners.click();
  assert.equal(calls.length, 2);
});

test("All on and Active only act only when they would change something", () => {
  const { board, calls, action } = mount();
  board.update([item("alpha", { tone: "running" }), item("beta")], { live: true });
  assert.ok("disabled" in action("all").attrs);
  assert.equal("disabled" in action("active").attrs, false);
  action("active").listeners.click();
  board.update([item("alpha", { tone: "running" }), item("beta", { tracked: false })], { live: true });
  assert.ok("disabled" in action("active").attrs, "already matches");
  action("all").listeners.click();
  assert.deepEqual(calls, [["active"], ["all"]]);
  board.update([item("alpha"), item("beta")], { live: true });
  assert.ok("disabled" in action("active").attrs, "nothing is active");
  board.update([item("alpha", { gateCount: 1 }), item("beta")], { live: false });
  assert.ok("disabled" in action("active").attrs, "not current data");
});

test("the drawer swaps with the detail pane; Done, Escape and toggle close it and restore focus", () => {
  const { doc, board, all, switches, host, detailPane, trigger } = mount();
  board.update([item("alpha"), item("beta", { tracked: false })], { live: true });
  assert.deepEqual([board.panel.tag, board.panel.attrs.id, board.panel.attrs["aria-hidden"]], ["section", "project-switchboard", "true"]);
  const state = () => [host.dataset.drawer, board.panel.attrs["aria-hidden"], detailPane.attrs["aria-hidden"], detailPane.inert, trigger.attrs["aria-expanded"]];
  const escape = () => board.panel.listeners.keydown({ key: "Escape", preventDefault() {} });
  for (const dismiss of [() => all("ps-close")[0].listeners.click(), escape, () => board.toggle(trigger)]) {
    doc.activeElement = null;
    board.toggle(trigger);
    assert.equal(board.isOpen(), true);
    assert.deepEqual(state(), ["tracked", "false", "true", true, "true"]);
    assert.equal(doc.activeElement, switches()[1], "the first enabled switch; the last tracked one is locked");
    dismiss();
    assert.equal(board.isOpen(), false);
    assert.deepEqual(state(), ["detail", "true", "false", false, "false"]);
    assert.equal(doc.activeElement, trigger);
  }
  board.open();
  doc.activeElement = null;
  board.panel.listeners.keydown({ key: "Escape", isComposing: true, preventDefault() {} });
  assert.equal(board.isOpen(), true, "an IME keeps its Escape");
  board.close(false);
  assert.equal(board.isOpen(), false);
  assert.equal(doc.activeElement, null, "close(false) leaves focus where the user put it");
});

test("the page closes the drawer only for projects the user picks", () => {
  const page = source("office-board.ts");
  const sync = page.slice(page.indexOf("function syncProjects()"), page.indexOf("function select("));
  assert.match(sync, /select\(projects\[0\]\.id\)/);
  assert.doesNotMatch(sync, /pick\(|switchboard/);
  assert.match(page, /function pick\(id: string\): void \{\r?\n  switchboard\.close\(false\);\r?\n  select\(id\);/);
  assert.match(page, /createFlowMap\(pick, /);
  assert.match(page, /class="ps-trigger" aria-expanded="false" aria-controls="project-switchboard"/);
});

test("sources: no markup, network or storage sinks; the stylesheet covers both themes and reduced motion", () => {
  assert.doesNotMatch(source("project-switchboard.ts"), /innerHTML|outerHTML|insertAdjacentHTML|\bfetch\b|localStorage|sessionStorage/);
  const css = source("project-switchboard.css");
  assert.match(css, /\.ps-switch\[aria-checked="true"\] \{ background:#34c759; \}/);
  assert.match(css, /:root\[data-theme="dark"\] \.office-board \.ps-switch\[aria-checked="true"\] \{ background:#30d158; \}/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{\s*:root:not\(\[data-motion-override="true"\]\)/);
  for (const name of ["board-detail-pane", "ps-drawer", "ps-thumb"]) assert.match(css, new RegExp(`:root:not\\(\\[data-motion-override="true"\\]\\)[^{]*\\.${name} \\{ transition:none; \\}`));
  assert.match(css, /\.board-detail\[data-drawer="tracked"\] \.board-detail-pane \{[^}]*translate3d\(0, -28px, 0\)[^}]*clip-path:inset\([^)]*100%/);
  assert.match(css, /\n\.ps-drawer \{[^}]*translate3d\(0, -18px, 0\)[^}]*clip-path:inset\([^)]*100%/);
  assert.match(css, /\.board-detail\[data-drawer="tracked"\] \.ps-drawer \{[^}]*translate3d\(0, 0, 0\)/);
  assert.doesNotMatch(css, /filter\s*:|transition:[^;]*\b(top|height)\b|::backdrop/);
});
