import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { officeSnapshot } from "../src/office-snapshot.ts";
import { watchKeys } from "../src/office-rooms.ts";
import { boardRooms } from "../src/board-model.ts";
import { MOTION_KEY, applyMotionOverride, resolveMotionOverride, savedMotionOverride, saveMotionOverride, searchForMotion } from "../src/motion-pref.ts";
import { SEEN_MAX, freshEventIds, demoEvents, eventId } from "../src/event-feed.ts";
import { isEditableTarget, keepFocusVisible, resolveShortcut } from "../src/shortcuts.ts";
import { MOTION_NOTE, createFlowMap } from "../src/flow-map.ts";

const NOW = Date.parse("2026-12-02T05:41:00Z");
const at = (ms) => new Date(ms).toISOString();
const quietRoles = () => ({ neon: { active: false }, claude: { active: false, workers: 0 }, codex: { active: false, workers: 0 } });
const snap = (patch = {}, observed = NOW) => {
  const projects = Object.fromEntries(watchKeys.map((id) => [id, { claude: { active: false }, agents: [], delegations: [], roles: quietRoles() }]));
  for (const [id, change] of Object.entries(patch)) Object.assign(projects[id], change);
  return officeSnapshot({ observedAt: at(observed), projects }, observed);
};
const LIVE = { alpha: { roles: { ...quietRoles(), claude: { active: true, workers: 1 } } } };
const source = (file) => readFileSync(new URL("../src/" + file, import.meta.url), "utf8").replace(/\r\n/g, "\n");

// ---------- motion-pref.ts ----------
test("motion pref: ?motion= wins, then the saved opt-in, then off", () => {
  assert.equal(MOTION_KEY, "izu-office-motion");
  assert.equal(resolveMotionOverride("", null), false);
  assert.equal(resolveMotionOverride("", undefined), false);
  assert.equal(resolveMotionOverride("", "on"), true);
  for (const junk of ["off", "true", "1", "ON", ""]) assert.equal(resolveMotionOverride("", junk), false, junk);
  assert.equal(resolveMotionOverride("?motion=on", null), true);
  assert.equal(resolveMotionOverride("?view=map&motion=off", "on"), false);
  assert.equal(resolveMotionOverride("?motion=maybe", "on"), true, "an unknown value falls back to the saved choice");
  assert.equal(searchForMotion("?view=map", true), "?view=map", "an unpinned URL is left alone");
  assert.equal(searchForMotion("?view=map&motion=off", true), "?view=map&motion=on");
  assert.equal(searchForMotion("?motion=on", false), "?motion=off");
});

test("motion pref: an opt-in is saved, turning it off removes the key, and broken storage never throws", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const restore = () => { if (original) Object.defineProperty(globalThis, "localStorage", original); else delete globalThis.localStorage; };
  try {
    const store = new Map();
    const calls = [];
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
      getItem: (key) => (store.has(key) ? store.get(key) : null),
      setItem: (key, value) => { calls.push(["set", key, value]); store.set(key, String(value)); },
      removeItem: (key) => { calls.push(["remove", key]); store.delete(key); },
    } });
    assert.equal(savedMotionOverride(), null);
    saveMotionOverride(true);
    assert.equal(savedMotionOverride(), "on");
    saveMotionOverride(false);
    assert.equal(savedMotionOverride(), null);
    assert.deepEqual(calls, [["set", MOTION_KEY, "on"], ["remove", MOTION_KEY]]);

    const boom = () => { throw new Error("denied"); };
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: boom, setItem: boom, removeItem: boom } });
    assert.equal(savedMotionOverride(), null);
    assert.doesNotThrow(() => { saveMotionOverride(true); saveMotionOverride(false); });
    Object.defineProperty(globalThis, "localStorage", { configurable: true, get: boom });
    assert.equal(savedMotionOverride(), null);
    assert.doesNotThrow(() => saveMotionOverride(true));
  } finally {
    restore();
  }
});

// ---------- shortcuts.ts ----------
const IDS = boardRooms().map((room) => room.id);
const state = (patch = {}) => ({ composerOpen: false, projectIds: IDS, ...patch });
const el = (tagName, attrs = {}, parent = null, extra = {}) => ({ tagName, parent, getAttribute: (name) => (name in attrs ? attrs[name] : null), ...extra });

test("shortcuts: N, M, G and 1–6 map to actions in board order", () => {
  assert.equal(IDS.length, 6);
  for (const key of ["n", "N"]) assert.deepEqual(resolveShortcut({ key }, state()), { kind: "composer" });
  for (const key of ["m", "M"]) assert.deepEqual(resolveShortcut({ key }, state()), { kind: "toggle-view" });
  for (const key of ["g", "G"]) assert.deepEqual(resolveShortcut({ key }, state()), { kind: "next-gate" });
  IDS.forEach((projectId, i) => assert.deepEqual(resolveShortcut({ key: String(i + 1) }, state()), { kind: "select-project", projectId }));
  for (const key of ["0", "7", "9", "x", "Enter", " ", "Escape", "F1", "12"]) assert.equal(resolveShortcut({ key }, state()), null, key);
  assert.equal(resolveShortcut({ key: "4" }, state({ projectIds: IDS.slice(0, 3) })), null, "a missing project is not selected");
  assert.equal(resolveShortcut({ key: "n", target: el("BUTTON") }, state())?.kind, "composer", "a focused button still allows shortcuts");
});

test("shortcuts: modifiers, held keys, handled events and an open composer never trigger", () => {
  for (const patch of [{ altKey: true }, { ctrlKey: true }, { metaKey: true }, { repeat: true }, { defaultPrevented: true }]) {
    for (const key of ["n", "m", "g", "1"]) assert.equal(resolveShortcut({ key, ...patch }, state()), null, JSON.stringify({ key, ...patch }));
  }
  for (const key of ["n", "m", "g", "1"]) assert.equal(resolveShortcut({ key }, state({ composerOpen: true })), null);
  assert.equal(resolveShortcut({ key: "N", shiftKey: true }, state())?.kind, "composer", "Shift alone is fine (capital letters)");
});

test("shortcuts: keys an IME is composing (Telex/VNI) never trigger", () => {
  for (const key of ["n", "N", "m", "g", "1"]) {
    assert.equal(resolveShortcut({ key, isComposing: true }, state()), null, key);
    assert.notEqual(resolveShortcut({ key, isComposing: false }, state()), null, `${key} outside composition`);
  }
  assert.equal(resolveShortcut({ key: "Process" }, state()), null);
  assert.equal(resolveShortcut({ key: "Process", isComposing: false }, state()), null, "Chromium may report Process before isComposing flips");
});

test("shortcuts: a view switch pulls focus out of the layout it is about to hide", () => {
  const box = (...inside) => ({ contains: (node) => inside.includes(node) });
  const button = () => { const calls = []; return { calls, focus: (options) => calls.push(options) }; };
  const svgNode = { id: "svg-node" };
  const target = button();
  assert.equal(keepFocusVisible(svgNode, [box(svgNode)], target), true);
  assert.deepEqual(target.calls, [{ preventScroll: true }]);
  const projectButton = { id: "project" };
  const fromNav = button();
  assert.equal(keepFocusVisible(projectButton, [box(), box(projectButton)], fromNav), true, "any outgoing container counts");
  assert.equal(fromNav.calls.length, 1);
  const untouched = button();
  assert.equal(keepFocusVisible({ id: "header" }, [box(svgNode)], untouched), false, "focus outside the hidden view stays put");
  assert.equal(keepFocusVisible(null, [box(svgNode)], untouched), false);
  assert.equal(keepFocusVisible(svgNode, [null, box(svgNode)], undefined), false);
  assert.equal(keepFocusVisible(svgNode, [null], untouched), false);
  assert.equal(untouched.calls.length, 0);

  const board = source("office-board.ts");
  const setView = board.slice(board.indexOf("function setView"), board.indexOf("for (const [id, button] of viewButtons)"));
  const rescue = setView.indexOf("keepFocusVisible(document.activeElement, layout.querySelectorAll(next === \"board\" ? \":scope > .flow-map\" : \":scope > nav, :scope > .board-center\"), viewButtons.get(next));");
  assert.ok(rescue > 0, "setView rescues focus from the outgoing containers named in flow-map.css");
  assert.ok(rescue < setView.indexOf("layout.dataset.view = next;"), "before the outgoing view is hidden");
  const css = source("flow-map.css");
  assert.ok(css.includes('.board-layout[data-view="board"] > .flow-map { display:none; }'));
  assert.ok(css.includes('.board-layout[data-view="map"] > nav, .board-layout[data-view="map"] > .board-center { display:none; }'));
});

test("shortcuts: N is consumed on keydown and the composer opens on keyup, so no stray \"n\" reaches its textarea", () => {
  const board = source("office-board.ts");
  const keydownAt = board.indexOf('document.addEventListener("keydown"');
  const keyupAt = board.indexOf('document.addEventListener("keyup"');
  const blurAt = board.indexOf('window.addEventListener("blur"');
  assert.ok(keydownAt > 0 && keydownAt < keyupAt && keyupAt < blurAt);
  const keydown = board.slice(keydownAt, keyupAt);
  const keyup = board.slice(keyupAt, blurAt);
  const blur = board.slice(blurAt, board.indexOf("// Live run/gate badge"));
  assert.match(board, /let pendingComposerKey: string \| null = null;/);
  const prevent = keydown.indexOf("event.preventDefault();");
  assert.ok(prevent > 0);
  assert.ok(prevent < keydown.indexOf('if (action.kind === "composer") pendingComposerKey = event.key.toLowerCase();'), "keydown only arms the composer, after consuming N");
  assert.doesNotMatch(keydown, /composer\.open\(|setTimeout/, "the composer never opens during keydown, nor on a timer");
  assert.ok(prevent < keydown.indexOf("setView("), "and before the view switch moves focus");
  assert.equal(keydown.match(/event\.preventDefault\(\)/g).length, 1);
  assert.match(keyup, /if \(pendingComposerKey === null \|\| event\.key\.toLowerCase\(\) !== pendingComposerKey\) return;\r?\n  pendingComposerKey = null;/, "only the armed key's release opens it, once");
  assert.match(keyup, /if \(document\.querySelector\("\.neon-composer\[open\]"\) === null\) composer\.open\(selected\);/);
  assert.equal(keyup.match(/composer\.open\(/g).length, 1);
  assert.match(blur, /pendingComposerKey = null;/, "losing focus mid-press drops the armed key");
  assert.doesNotMatch(blur, /composer\.open\(/);
});

test("shortcuts: typing in a field or an editable region never triggers", () => {
  for (const tag of ["INPUT", "TEXTAREA", "SELECT", "input", "textarea"]) {
    assert.equal(isEditableTarget(el(tag)), true, tag);
    assert.equal(resolveShortcut({ key: "n", target: el(tag) }, state()), null, tag);
  }
  assert.equal(isEditableTarget(el("DIV", {}, null, { isContentEditable: true })), true);
  for (const value of ["", "true", "plaintext-only", "TRUE"]) assert.equal(isEditableTarget(el("DIV", { contenteditable: value })), true, value);
  const region = el("DIV", { contenteditable: "true" });
  const nested = el("SPAN", {}, el("P", {}, region));
  assert.equal(isEditableTarget(nested), true, "inside an editable region");
  assert.equal(isEditableTarget(el("SPAN", {}, el("DIV", { contenteditable: "false" }, region))), false, "an explicit false island is not editable");
  const real = { tagName: "SPAN", getAttribute: () => null, parentElement: { tagName: "DIV", getAttribute: (n) => (n === "contenteditable" ? "" : null), parentElement: null } };
  assert.equal(isEditableTarget(real), true, "walks parentElement in a real DOM");
  for (const target of [null, undefined, "INPUT", 3, {}, el("BUTTON"), el("DIV", { contenteditable: "false" }), el("DIV", {}, null, { isContentEditable: false })]) {
    assert.equal(isEditableTarget(target), false, String(target?.tagName ?? target));
  }
  const loop = el("DIV");
  loop.parent = loop;
  assert.equal(isEditableTarget(loop), false, "a cyclic parent chain terminates");
});

// ---------- flow-map.ts: restored opt-in ----------
function fakeDom() {
  const make = (tag, ns = null) => ({
    tag, ns, attrs: {}, children: [], parent: null, listeners: {}, _text: "",
    setAttribute(name, value) { this.attrs[name] = String(value); },
    getAttribute(name) { return name in this.attrs ? this.attrs[name] : null; },
    removeAttribute(name) { delete this.attrs[name]; },
    append(...kids) { for (const kid of kids) { kid.parent = this; this.children.push(kid); } },
    addEventListener(type, fn) { this.listeners[type] = fn; },
    get textContent() { return this.children.length ? this.children.map((kid) => kid.textContent).join("") : this._text; },
    set textContent(value) { this.children = []; this._text = String(value); },
    set innerHTML(_) { throw new Error("markup assignment"); },
  });
  const query = { matches: true, listeners: [], addEventListener(type, fn) { if (type === "change") this.listeners.push(fn); } };
  const doc = {
    hidden: false,
    listeners: {},
    defaultView: { matchMedia: () => query },
    addEventListener(type, fn) { this.listeners[type] = fn; },
    createElement: (tag) => make(tag),
    createElementNS: (ns, tag) => make(tag, ns),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text), parent: null }),
  };
  const find = (pred, root) => { const out = []; const walk = (n) => { if (pred(n)) out.push(n); for (const kid of n.children ?? []) walk(kid); }; walk(root); return out; };
  return { doc, query, find };
}
const parts = (map, find) => ({
  svg: find((n) => n.tag === "svg", map.root)[0],
  toggle: find((n) => n.attrs?.class === "flow-motion-toggle", map.root)[0],
  note: find((n) => n.attrs?.class === "flow-motion-note", map.root)[0],
  controls: find((n) => n.attrs?.class === "flow-motion-controls", map.root)[0],
});

test("flow map: without options the reduced-motion default stays static and the toggle reports nothing", () => {
  const { doc, find } = fakeDom();
  const map = createFlowMap(() => {}, doc);
  const { svg, toggle, note, controls } = parts(map, find);
  map.render("connected", snap(LIVE), NOW, "alpha");
  assert.equal(svg.attrs["data-motion"], "off");
  assert.equal(svg.attrs["data-motion-override"], undefined);
  assert.equal(toggle.attrs["aria-pressed"], "false");
  assert.equal(toggle.textContent, "Turn beams on");
  assert.equal(note.textContent, MOTION_NOTE);
  assert.equal(controls.attrs.hidden, undefined);
  assert.doesNotThrow(() => toggle.listeners.click());
  assert.equal(svg.attrs["data-motion"], "on");
});

test("flow map: a restored opt-in starts lit, and each toggle reports its new value", () => {
  const { doc, find } = fakeDom();
  const changes = [];
  const map = createFlowMap(() => {}, doc, undefined, undefined, { initialMotionOverride: true, onMotionOverrideChange: (on) => changes.push(on) });
  const { svg, toggle, note } = parts(map, find);
  assert.equal(toggle.attrs["aria-pressed"], "true");
  assert.equal(toggle.textContent, "Turn beams off");
  assert.equal(note.textContent, "Beams enabled for this page");
  assert.equal(svg.attrs["data-motion"], "off", "nothing moves before the first connected render");
  map.render("connected", snap(LIVE), NOW, "alpha");
  assert.equal(svg.attrs["data-motion"], "on");
  assert.equal(svg.attrs["data-motion-override"], "true");
  assert.deepEqual(changes, [], "restoring is not a change");
  toggle.listeners.click();
  assert.deepEqual(changes, [false]);
  assert.equal(svg.attrs["data-motion"], "off");
  assert.equal(svg.attrs["data-motion-override"], undefined);
  assert.equal(toggle.textContent, "Turn beams on");
  assert.equal(note.textContent, MOTION_NOTE);
  toggle.listeners.click();
  assert.deepEqual(changes, [false, true]);
  assert.equal(svg.attrs["data-motion"], "on");
});

test("flow map: a restored opt-in still parks on stopMotion, a hidden tab and stale or unavailable data", () => {
  const { doc, query, find } = fakeDom();
  const changes = [];
  const map = createFlowMap(() => {}, doc, undefined, undefined, { initialMotionOverride: true, onMotionOverrideChange: (on) => changes.push(on) });
  const { svg } = parts(map, find);
  map.render("connected", snap(LIVE), NOW, "alpha");
  assert.equal(svg.attrs["data-motion"], "on");
  map.stopMotion();
  assert.equal(svg.attrs["data-motion"], "off");
  assert.equal(svg.attrs["data-motion-override"], "true", "parking keeps the choice");
  for (const fn of query.listeners) fn({ matches: true });
  assert.equal(svg.attrs["data-motion"], "off");
  map.render("connected", snap(LIVE), NOW + 3000, "alpha");
  assert.equal(svg.attrs["data-motion"], "on");
  doc.hidden = true;
  doc.listeners.visibilitychange();
  assert.equal(svg.attrs["data-motion"], "off");
  doc.hidden = false;
  doc.listeners.visibilitychange();
  assert.equal(svg.attrs["data-motion"], "on");
  for (const connection of ["stale", "unavailable"]) {
    map.render(connection, snap(LIVE), NOW + 6000, "alpha");
    assert.equal(svg.attrs["data-motion"], "off", connection);
    assert.equal(svg.attrs["data-motion-override"], "true");
  }
  const [demo] = find((n) => n.attrs?.class === "flow-demo", map.root);
  demo.listeners.click();
  assert.equal(svg.attrs["data-motion"], "on", "the preview is current data");
  assert.deepEqual(changes, [], "parking never rewrites the saved choice");
});

// ---------- source hygiene ----------
test("sources: storage stays in theme.ts / motion-pref.ts, and the page wires both features once", () => {
  const board = source("office-board.ts");
  const map = source("flow-map.ts");
  const shortcuts = source("shortcuts.ts");
  for (const text of [board, map, shortcuts]) assert.doesNotMatch(text, /localStorage|sessionStorage/);
  assert.equal(board.match(/\.innerHTML\s*=/g).length, 1);
  assert.doesNotMatch(map + shortcuts, /innerHTML|insertAdjacentHTML|outerHTML/);
  assert.doesNotMatch(shortcuts, /document\.|window\.|addEventListener/, "the resolver is pure");
  assert.match(source("motion-pref.ts"), /removeItem\(MOTION_KEY\)/);
  assert.equal(board.match(/document\.addEventListener\("keydown"/g)?.length, 1, "one global keydown handler");
  assert.match(board, /const initialMotionOverride = resolveMotionOverride\(location\.search, savedMotionOverride\(\)\);\r?\napplyMotionOverride\(initialMotionOverride\);/);
  assert.match(board, /\n  initialMotionOverride,\r?\n/);
  assert.match(board, /saveMotionOverride\(on\)/);
  assert.match(board, /resolveShortcut\(event, \{ composerOpen, projectIds \}\)/);
  assert.match(board, /if \(action\.kind === "next-gate" && !gotoNextGate\(\)\) return;/, "an inert G is not consumed");
  assert.match(board, /function gotoNextGate\(\): boolean \{\r?\n  if \(!gatePillEnabled\(feed\.connection, pendingGateProjects\(projects, feed\.snapshot\)\.length\)\) return false;/);
  for (const hint of ['title="Neon Composer (N)"', 'title="Switch Board / Map (M)"', 'title="Jump to a project with pending gates (G)"']) assert.ok(board.includes(hint), hint);
  const css = source("office-board.css");
  assert.equal(css.includes("transition"), false);
  assert.equal(css.match(/animation\s*:/g).length, 1);
});

// ---------- motion-craft: root opt-in, fresh event highlight, CSS gating ----------
test("motion override: mirrors the opt-in on the root, like applyTheme", () => {
  const root = { dataset: {} };
  applyMotionOverride(true, root);
  assert.deepEqual(root.dataset, { motionOverride: "true" });
  applyMotionOverride(true, root);
  assert.deepEqual(root.dataset, { motionOverride: "true" }, "idempotent");
  applyMotionOverride(false, root);
  assert.deepEqual(root.dataset, {}, "turning it off removes the attribute, not sets false");
  applyMotionOverride(false, root);
  assert.deepEqual(root.dataset, {});
  const board = source("office-board.ts");
  const change = board.slice(board.indexOf("onMotionOverrideChange: (on) => {"), board.indexOf("$(\".flow-map\").append(flowMap.root);"));
  assert.match(change, /applyMotionOverride\(on\);/, "the toggle updates the root too");
  assert.ok(change.indexOf("clearFreshEvents();") > 0 && change.indexOf("clearFreshEvents();") < change.indexOf("applyMotionOverride(on);"), "turning motion on never burst-flashes rows that arrived while it was off");
  assert.equal(board.match(/applyMotionOverride\(/g).length, 2, "once on boot, once per toggle");
});

const real = (key, at = NOW) => ({ key, at, projectId: "alpha", text: key, demo: false });
test("fresh events: only a first sighting of a real event is fresh; seed, preview and repeats never are", () => {
  const seed = { ...real("seed|claude-alpha"), seed: true };
  let { fresh, seen } = freshEventIds(new Set(), [seed]);
  assert.equal(fresh.size, 0, "the baseline seed never flashes");
  assert.ok(seen.has(eventId(seed)));

  const first = real("claude-alpha|stop", NOW + 3000);
  ({ fresh, seen } = freshEventIds(seen, [first, seed]));
  assert.deepEqual([...fresh], [eventId(first)]);
  ({ fresh, seen } = freshEventIds(seen, [first, seed]));
  assert.equal(fresh.size, 0, "a 3s poll never re-flashes an existing row");

  const second = real("codex-relay|start", NOW + 6000);
  const third = real("relay|dispatch|codex|123", NOW + 6000);
  ({ fresh, seen } = freshEventIds(seen, [third, second, first, seed]));
  assert.deepEqual([...fresh].sort(), [eventId(second), eventId(third)].sort(), "several new events in one poll all flash once");

  const demo = demoEvents(NOW);
  assert.equal(freshEventIds(new Set(), demo).fresh.size, 0, "preview events never flash");
  assert.equal(freshEventIds(new Set(), [{ ...real("x"), demo: true }]).fresh.size, 0);
  const again = real("claude-alpha|stop", NOW + 9000);
  assert.deepEqual([...freshEventIds(seen, [again]).fresh], [eventId(again)], "the same change at a later poll is a new event");
});

test("fresh events: the seen set is bounded and always keeps every listed id", () => {
  let seen = new Set();
  for (let i = 0; i < 200; i++) {
    const listed = Array.from({ length: 8 }, (_, k) => real(`k${i - k}`, NOW + (i - k) * 3000));
    const result = freshEventIds(seen, listed);
    if (i > 0) assert.deepEqual([...result.fresh], [eventId(listed[0])], `poll ${i}: only the newest is fresh`);
    seen = result.seen;
    assert.ok(seen.size <= SEEN_MAX);
    for (const event of listed) assert.ok(seen.has(eventId(event)));
  }
  assert.equal(SEEN_MAX, 32);
  const input = new Set(["a"]);
  freshEventIds(input, [real("b")]);
  assert.deepEqual([...input], ["a"], "the input set is never mutated");
});

test("fresh events: the page marks only fresh real rows and drops the mark once played", () => {
  const board = source("office-board.ts");
  const paint = board.slice(board.indexOf("function paintEvents"), board.indexOf("const composerTrigger"));
  assert.match(paint, /const tracked = freshEventIds\(seenEvents, events\.events\(\)\);\r?\n  seenEvents = tracked\.seen;/);
  assert.ok(paint.indexOf("freshEventIds(") < paint.indexOf("if (key === lastEvents) return;"), "tracked even when the visible list is unchanged (preview on)");
  assert.match(paint, /\.\.\.\(tracked\.fresh\.has\(row\.id\) && !row\.demo \? \{ fresh: "true" \} : \{\}\)/);
  assert.match(paint, /eventList\.addEventListener\("animationend", \(event\) => \{\r?\n  if \(event\.animationName === "board-event-flash"\) delete \(event\.target as HTMLElement\)\.dataset\.fresh;/);
  assert.match(paint, /function clearFreshEvents\(\): void \{\r?\n  for \(const node of eventList\.querySelectorAll<HTMLElement>\("\[data-fresh\]"\)\) delete node\.dataset\.fresh;/);
  const setView = board.slice(board.indexOf("function setView"), board.indexOf("for (const [id, button] of viewButtons)"));
  assert.ok(setView.indexOf("clearFreshEvents();") > 0 && setView.indexOf("clearFreshEvents();") < setView.indexOf(".append(eventsPanel);"), "switching views mid-flash never replays it");
  assert.doesNotMatch(board, /setInterval/);
});

test("motion-craft.css: imported once, gated by reduced motion or the opt-in, no blur and no hover transforms", () => {
  const board = source("office-board.ts");
  assert.equal(board.match(/import "\.\/motion-craft\.css";/g)?.length, 1);
  const css = source("motion-craft.css").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.doesNotMatch(css, /blur|backdrop-filter|filter\s*:/);
  assert.doesNotMatch(css, /:hover/, "nothing moves on hover");
  assert.doesNotMatch(css, /prefers-reduced-motion:\s*reduce/);
  assert.doesNotMatch(css, /infinite|will-change/);
  assert.equal(css.match(/@media/g).length, 1);
  const open = css.indexOf("@media (prefers-reduced-motion: no-preference) {");
  assert.ok(open > 0);
  const close = css.indexOf("\n}\n", open);
  const gated = css.slice(open, close);
  const override = css.slice(close + 3);
  const head = css.slice(0, open);
  assert.doesNotMatch(head, /animation\s*:|transition\s*:|transform\s*:\s*scale/, "nothing moves outside the two gates");
  const rules = (text, prefix) => [...text.matchAll(/^\s*(:root[^{]*)\{([^}]*)\}/gm)].map(([, sel, body]) => {
    assert.ok(sel.startsWith(prefix), sel);
    return sel.slice(prefix.length).trim() + "{" + body.replace(/\s+/g, " ").trim() + "}";
  });
  const a = rules(gated, ":root ");
  const b = rules(override, ':root[data-motion-override="true"] ');
  assert.equal(a.length, 7);
  assert.deepEqual(b, a, "the opt-in block mirrors the system-preference block exactly");
  for (const rule of b) assert.match(rule, /^(?:\.neon-composer\[open\]|:is\(|\.board-event-list)/);
  for (const needle of [
    "neon-composer-in 160ms cubic-bezier(0.22, 1, 0.36, 1)", "neon-composer-backdrop-in 140ms ease-out",
    "translateY(6px) scale(0.975)", "transform:scale(0.97)", "transform:scale(0.98)", ":active:not(:disabled)",
    "board-event-flash 450ms ease-out 1", "background-color 150ms cubic-bezier(0.22, 1, 0.36, 1)", "background-color 120ms ease-out",
    ':root[data-theme="dark"] { --event-flash:',
  ]) assert.ok(css.includes(needle), needle);
  for (const selector of [".neon-composer-trigger", ".board-copy", ".board-gates", ".flow-demo", ".flow-motion-toggle", ".neon-composer-chip", ".neon-composer button", ".board-views, .board-theme"]) {
    assert.ok(gated.includes(selector), selector);
  }
  assert.doesNotMatch(css, /board-rooms|board-layout|board-active|tbody/, "project switching and poll layout never animate");
});
