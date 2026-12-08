import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { boardView, projectDetail } from "../src/board-model.ts";
import { createEventFeed } from "../src/event-feed.ts";
import { MAX_EXTRA_LANES, flowAgents, flowMapModel } from "../src/flow-map-model.ts";
import { createFlowMap } from "../src/flow-map.ts";
import { deskRoles, officeSnapshot } from "../src/office-snapshot.ts";
import { rooms, watchKeys } from "../src/office-rooms.ts";
import { stateLine } from "../src/studio-live.ts";
import { CLOCK_MS, POLL_MS, RECONNECT_GRACE_MS, createLocalClock, createWatchFeed } from "../src/watch-feed.ts";

// Independent expectation: reads the real local clock via Date getters, not the production helper.
const expectedClock = (ms, now) => {
  const d = new Date(ms), n = new Date(now), p = (x) => String(x).padStart(2, "0");
  const clock = `${p(d.getHours())}:${p(d.getMinutes())}`;
  if (d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate()) return clock;
  return `${d.getFullYear() === n.getFullYear() ? "" : d.getFullYear() + "-"}${p(d.getMonth() + 1)}-${p(d.getDate())} ${clock}`;
};

// Synthetic payloads only.
const NOW = Date.parse("2026-12-04T08:00:00Z");
const EPOCH = "0123456789ab";
const at = (ms) => new Date(ms).toISOString();
const room = (id) => rooms.find((item) => item.id === id);
const quietRoles = () => ({ neon: { active: false }, claude: { active: false, workers: 0 }, codex: { active: false, workers: 0 } });
const extra = (id, patch = {}) => ({ id, name: id, short: id, role: "External agent", active: true, lastActivity: at(NOW - 1000), ...patch });
const withExtras = (extras) => ({ roles: { ...quietRoles(), extras } });
const payload = (patch = {}, top = {}) => {
  const projects = Object.fromEntries(watchKeys.map((id) => [id, { claude: { active: false }, agents: [], delegations: [], roles: quietRoles() }]));
  for (const [id, change] of Object.entries(patch)) Object.assign(projects[id], change);
  return { observedAt: at(NOW), projects, ...top };
};
const snap = (patch, top) => officeSnapshot(payload(patch, top), NOW);
const running = { agents: [{ state: "running" }] };
const done = (seq, patch = {}) => ({ seq, type: "run_completed", project: "relay", lane: "codex", startedAt: at(NOW - 2000), endedAt: at(NOW - 500), ...patch });
const activity = (cursor, events = []) => ({ activity: { epoch: EPOCH, cursor, events } });
const flush = () => new Promise((resolve) => setTimeout(resolve, 5));

function harness({ sse = true, responses = [] } = {}) {
  const calls = []; const timers = []; const sources = []; const delayed = []; const handlers = [];
  let clock = NOW; let changes = 0;
  const doc = { hidden: false, addEventListener: (_type, fn) => handlers.push(fn) };
  const fetchImpl = async (url) => {
    calls.push(url);
    const next = responses.shift() ?? new Error("down");
    if (next instanceof Error) throw next;
    return { ok: true, status: 200, json: async () => next };
  };
  const eventSourceFactory = (url) => {
    const listeners = {};
    const source = { url, closed: false, onerror: null, addEventListener: (type, fn) => { listeners[type] = fn; }, close() { this.closed = true; },
      emit: (body) => listeners.snapshot({ data: JSON.stringify(body) }) };
    sources.push(source);
    return source;
  };
  const feed = createWatchFeed(() => { changes += 1; }, { fetchImpl, now: () => clock, doc, every: (run, ms) => timers.push({ run, ms }),
    reconnectGraceMs: RECONNECT_GRACE_MS, after: (run, ms) => delayed.push({ run, ms }), ...(sse ? { eventSourceFactory } : {}) });
  return { feed, doc, calls, timers, sources, delayed, handlers, changes: () => changes, advance: (ms) => { clock += ms; }, tick: () => timers[0].run() };
}

test("grace: a dropped stream holds connected for 6 s while it reopens and polls with the cursor, then turns stale", async () => {
  assert.equal(RECONNECT_GRACE_MS, 6000);
  const h = harness();
  h.feed.start();
  h.sources[0].emit(payload({ alpha: running }, activity(7)));
  h.sources[0].onerror({});
  const query = `?since=7&epoch=${EPOCH}`;
  assert.equal(h.feed.connection, "connected");
  assert.equal(h.sources.length, 1, "an error never reopens synchronously");
  assert.deepEqual(h.calls, ["/__izu/watch" + query]);
  await flush();
  assert.equal(h.feed.connection, "connected", "a failed recovery poll inside the window changes nothing");
  assert.deepEqual(h.delayed.map(({ ms }) => ms), [RECONNECT_GRACE_MS]);
  h.tick(); await flush();
  assert.deepEqual(h.sources.map((source) => source.url), ["/__izu/stream", "/__izu/stream" + query], "the tick reopens with the cursor");
  h.sources[1].onerror({});
  await flush();
  assert.equal(h.sources.length, 2, "a stream that never delivered is not reopened in a loop");
  h.advance(POLL_MS); h.tick(); await flush();
  assert.equal(h.feed.connection, "connected");
  assert.equal(h.sources.length, 3, "the tick retries the stream");
  h.advance(RECONNECT_GRACE_MS - POLL_MS);
  const before = h.changes();
  h.delayed[0].run();
  assert.equal(h.feed.connection, "stale");
  assert.equal(h.changes(), before + 1);
  assert.ok(h.feed.snapshot, "the last snapshot is kept");
  const calls = h.calls.length;
  h.tick(); await flush();
  assert.ok(h.calls.length > calls, "a stale feed keeps polling while the stream is silent");
  assert.equal(h.feed.connection, "stale", "a later failure never opens a second window");
});

test("grace: a recovery inside the window never shows stale, and the old expiry timer is inert", async () => {
  const h = harness({ responses: [payload({ alpha: running }, activity(9))] });
  h.feed.start();
  h.sources[0].emit(payload({ alpha: running }, activity(7)));
  h.sources[0].onerror({});
  await flush();
  assert.equal(h.feed.connection, "connected");
  assert.equal(h.feed.snapshot.activity.cursor, 9);
  h.advance(RECONNECT_GRACE_MS * 2);
  h.delayed[0].run();
  assert.equal(h.feed.connection, "connected");
});

test("grace: poll-only hiccups are held until the window ends; with no snapshot the feed is unavailable at once", async () => {
  const none = harness({ sse: false });
  none.feed.start(); await flush();
  assert.equal(none.feed.connection, "unavailable");
  assert.equal(none.delayed.length, 0);

  const h = harness({ sse: false, responses: [payload({ alpha: running }, activity(3))] });
  h.feed.start(); await flush();
  h.advance(POLL_MS); h.tick(); await flush();
  assert.equal(h.feed.connection, "connected");
  assert.equal(h.calls[1], `/__izu/watch?since=3&epoch=${EPOCH}`);
  h.advance(RECONNECT_GRACE_MS - 1); h.tick(); await flush();
  assert.equal(h.feed.connection, "connected");
  h.advance(1); h.tick(); await flush();
  assert.equal(h.feed.connection, "stale");
});

test("local clock: 1 s, only while visible and live, at once on return, and it reads nothing", () => {
  const timers = []; const handlers = [];
  const doc = { hidden: false, addEventListener: (_type, fn) => handlers.push(fn) };
  let live = true; let ticks = 0;
  createLocalClock(() => ticks++, () => live, { doc, every: (run, ms) => timers.push({ run, ms }) }).start();
  assert.equal(CLOCK_MS, 1000);
  assert.deepEqual(timers.map(({ ms }) => ms), [1000]);
  timers[0].run();
  doc.hidden = true; timers[0].run(); handlers[0]();
  assert.equal(ticks, 1);
  doc.hidden = false; handlers[0]();
  assert.equal(ticks, 2);
  live = false; timers[0].run();
  assert.equal(ticks, 2);
  const board = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8");
  const timed = board.slice(board.indexOf("function paintTimed"), board.indexOf("function render()"));
  for (const call of ["paintView(", "paintDetail()", "paintMap()", "paintEvents()", "paintTitle()"]) assert.ok(timed.includes(call), call);
  assert.doesNotMatch(timed, /observe|syncProjects|fetch/);
  assert.match(board, /createWatchFeed\(render, \{ reconnectGraceMs: RECONNECT_GRACE_MS \}\)/);
  assert.match(board, /createLocalClock\(paintTimed, \(\) => feed\.connection === "connected" \|\| \(view === "map" && flowMap\.demo\)\)\.start\(\);/);
});

/** The detail panel's real source, run against a minimal DOM. */
function detailPanel() {
  const make = (tag) => ({
    tag, className: "", dataset: {}, attrs: {}, children: [], _text: "",
    get textContent() { return this.children.length ? this.children.map((kid) => kid.textContent).join("") : this._text; },
    set textContent(value) { this.children = []; this._text = String(value); },
    setAttribute(name, value) { this.attrs[name] = value; },
    append(...kids) { this.children.push(...kids); },
    replaceChildren(...kids) { this.children = kids; },
    querySelectorAll(selector) {
      const matches = (node, part) => (part.startsWith(".") ? node.className === part.slice(1) : node.tag === part);
      let found = [this];
      for (const part of selector.split(" ")) {
        const next = [];
        const walk = (node) => { for (const kid of node.children) { if (matches(kid, part)) next.push(kid); walk(kid); } };
        found.forEach(walk);
        found = next;
      }
      return found;
    },
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; },
  });
  const board = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8");
  const between = (from, to) => board.slice(board.indexOf(from), board.indexOf(to));
  const source = `${between("function el<", "// Selection belongs")}\nlet lastDetail = "";\n${between("function paintDetail", "/** Everything whose wording")}\nglobalThis.paint = paintDetail;`;
  // The mounted tree, in the shell's order: head, then the three copy buttons, then the body that rebuilds.
  const named = (tag, className) => Object.assign(make(tag), { className });
  const detailName = named("h3", "board-detail-name");
  const detailStatus = named("p", "board-status");
  const detailHead = named("div", "board-detail-head");
  detailHead.append(detailName, detailStatus);
  const detailActions = named("div", "board-actions");
  detailActions.append(...["prompt", "path", "compact"].map(() => named("button", "board-copy")));
  const detailBox = named("div", "board-detail-body");
  const detailSection = named("section", "board-detail");
  detailSection.append(detailHead, detailActions, detailBox);
  const ui = { document: { createElement: make }, detailSection, detailBox, detailHead, detailName, detailStatus, projects: [room("alpha"), room("beta")], selected: "alpha", now: NOW,
    feed: { connection: "connected", snapshot: null } };
  ui.Date = { now: () => ui.now };
  ui.projectDetail = projectDetail;
  runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, ui);
  return ui;
}

test("detail panel: moving values are written in place; only a layout or project change rebuilds the nodes", () => {
  const ui = detailPanel();
  const note = (patch = {}) => ({ status: "In progress", updatedAt: at(NOW - 3600_000), summary: [], gates: ["Gate A"], nextSteps: [], ...patch });
  const set = (alpha, top) => { ui.feed.snapshot = snap({ alpha }, top); ui.paint(); };
  set({ sharedBrain: note() });
  // The head (name and status) sits above the copy buttons and is written in place; the body below is what rebuilds.
  // Queried from the mounted section, not from the references handed to the painter: identity must hold in the live tree.
  const head = () => [ui.detailSection.querySelector(".board-detail-name"), ui.detailSection.querySelector(".board-status"), ...ui.detailSection.querySelectorAll(".board-copy")];
  const nodes = () => [ui.detailBox.querySelector(".board-detail-signals"), ...ui.detailBox.querySelectorAll("dd"), ui.detailBox.querySelector(".board-brain-head time")];
  const firstHead = head();
  const first = nodes();
  assert.equal(firstHead.length, 5, "name, status and three copy buttons");
  assert.ok(firstHead.every(Boolean));
  assert.deepEqual(ui.detailSection.children.map((child) => child.className), ["board-detail-head", "board-actions", "board-detail-body"], "head above the buttons, body below");
  assert.ok(ui.detailSection.querySelectorAll(".board-detail-signals").length === 1 && ui.detailSection.querySelectorAll("dd").length > 0, "the body is part of the mounted tree");
  assert.equal(ui.detailHead.hidden, false);
  assert.equal(ui.detailName.textContent, "Alpha");
  const sync = () => ui.detailBox.querySelectorAll("dd").at(-1).textContent;
  const label = sync();
  set({ claude: { active: true }, sharedBrain: note({ updatedAt: at(NOW - 60_000) }) }, { observedAt: at(NOW + 3000) });
  assert.ok(nodes().every((node, i) => node === first[i]), "same nodes, so a selection survives");
  assert.ok(head().every((node, i) => node === firstHead[i]), "the head nodes are never rebuilt");
  assert.notEqual(sync(), label);
  assert.equal(ui.detailStatus.textContent, "Recent activity");
  assert.equal(ui.detailStatus.dataset.state, "recent");
  assert.equal(first.at(-1).textContent, "Updated " + expectedClock(NOW - 60_000, ui.now));
  ui.now += 24 * 3600_000; ui.paint();
  assert.equal(first.at(-1).textContent, "Updated " + expectedClock(NOW - 60_000, ui.now), "the clock alone refreshes a relative time");
  assert.equal(nodes().at(-1), first.at(-1));
  set({ sharedBrain: note({ gates: ["Gate B"] }) });
  assert.notEqual(nodes()[0], first[0], "changed Shared Brain content rebuilds the body");
  assert.ok(head().every((node, i) => node === firstHead[i]), "a body rebuild leaves the head nodes alone");
  const rebuilt = nodes()[0];
  ui.selected = "beta"; ui.paint();
  assert.notEqual(nodes()[0], rebuilt, "a project switch rebuilds the body");
  assert.ok(head().every((node, i) => node === firstHead[i]), "a project switch rewrites the head in place");
  assert.equal(ui.detailSection.querySelector(".board-detail-name").textContent, "Beta");
  assert.equal(ui.detailSection.querySelector(".board-detail-signals"), nodes()[0], "the live tree holds the rebuilt body");
  ui.feed.connection = "stale"; ui.paint();
  assert.equal(ui.detailBox.dataset.stale, "true");
});

test("activity: the cursor and only well-formed run_completed events reach the snapshot", () => {
  const bad = [done(2, { type: "prompt_received" }), done(99), done(3, { project: "nope" }), done(4, { lane: "__proto__" }),
    done(5, { lane: "<b>" }), done(6, { endedAt: "later" }), done(7, { endedAt: at(NOW - 9000) }), null];
  assert.deepEqual(snap({}, activity(10, [done(1), ...bad])).activity,
    { epoch: EPOCH, cursor: 10, events: [{ seq: 1, project: "relay", lane: "codex", startedAt: NOW - 2000, endedAt: NOW - 500 }] });
  for (const value of [undefined, null, { epoch: "x", cursor: 1, events: [] }, { epoch: EPOCH, cursor: -1, events: [] }, { epoch: EPOCH, cursor: 1 }]) {
    assert.equal(snap({}, { activity: value }).activity, undefined);
  }
});

test("event feed: a buffered short run is listed once, and never repeats a finish the diff already showed", () => {
  const feed = createEventFeed();
  feed.observe("connected", snap({}, activity(1, [done(1)])));
  assert.deepEqual(feed.events(), [], "the first reading is a baseline");
  const burst = snap({}, activity(3, [done(1), done(2), done(3, { lane: "claude", project: "alpha" })]));
  feed.observe("connected", burst);
  feed.observe("connected", burst);
  assert.deepEqual(feed.events().map((event) => [event.text, event.at]), [["Sonnet · Alpha · just finished", NOW - 500], ["Codex · RelayDock · just finished", NOW - 500]]);

  const seen = createEventFeed();
  seen.observe("connected", snap({}, activity(1)));
  const busy = { roles: { ...quietRoles(), codex: { active: true, workers: 1 } } };
  seen.observe("connected", snap({ relay: busy }, activity(1)));
  seen.observe("connected", snap({}, activity(2, [done(2)])));
  assert.deepEqual(seen.events().map((event) => event.text), ["Codex · RelayDock · just finished", "Codex · RelayDock · running"]);
});

test("overflow: five lanes are drawn, the rest are counted, and an undrawn running lane never leaves its project quiet", () => {
  const ids = ["alpha", "beta", "gamma", "delta", "epsilon"];
  const snapshot = snap({ alpha: withExtras(ids.map((id) => extra(id))), epsilon: withExtras([extra("zeta"), extra("theta", { active: false })]) });
  const map = flowMapModel("connected", snapshot, NOW);
  assert.equal(map.agents.length, 3 + MAX_EXTRA_LANES);
  assert.deepEqual(map.overflowLanes, { count: 2, running: 1, names: ["zeta", "theta"], summary: "+2 more lanes off the map (1 running): zeta, theta" });
  const epsilon = map.projects.find((project) => project.id === "epsilon");
  assert.deepEqual([epsilon.tone, epsilon.shortStatus], ["running", "+1 other lane running"]);
  const stale = flowMapModel("stale", snapshot, NOW);
  assert.equal(stale.overflowLanes.running, 0);
  assert.equal(stale.projects.find((project) => project.id === "epsilon").tone, "unknown");
  assert.equal(flowMapModel("connected", snap(), NOW).overflowLanes, undefined);
});

test("slots: a drawn lane keeps its slot as others join and leave; stateless calls stay sorted", () => {
  const slots = new Map();
  const read = (ids, map = slots) => flowAgents(snap({ alpha: withExtras(ids.map((id) => extra(id))) }), NOW, undefined, map).slice(3).map(({ id, slot }) => `${id}:${slot}`);
  assert.deepEqual(read(["beta", "delta"]), ["beta:0", "delta:1"]);
  assert.deepEqual(read(["alpha", "beta", "delta"]), ["beta:0", "delta:1", "alpha:2"]);
  assert.deepEqual(read(["alpha", "delta"]), ["delta:1", "alpha:2"]);
  assert.deepEqual(read(["alpha", "delta", "zeta"]), ["zeta:0", "delta:1", "alpha:2"]);
  assert.deepEqual(read(["alpha", "delta", "zeta"], undefined), ["zeta:0", "delta:1", "alpha:2"]);
  assert.deepEqual(flowAgents(snap({ alpha: withExtras([extra("zeta"), extra("alpha")]) }), NOW).slice(3).map(({ id, slot }) => [id, slot]), [["alpha", 0], ["zeta", 1]]);
  const full = new Map();
  read(["b", "c", "d", "e", "f"].map((id) => "lane-" + id), full);
  const crowded = read(["a", "b", "c", "d", "e", "f"].map((id) => "lane-" + id), full);
  assert.deepEqual(crowded, ["lane-b:0", "lane-c:1", "lane-d:2", "lane-e:3", "lane-f:4"], "an equal newcomer never displaces a holder");
});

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
  const doc = { activeElement: null, addEventListener() {}, createElement: make, createElementNS: (_ns, tag) => make(tag), createTextNode: (text) => ({ textContent: String(text) }) };
  const find = (pred, root) => { const out = []; const walk = (node) => { if (pred(node)) out.push(node); for (const kid of node.children ?? []) walk(kid); }; walk(root); return out; };
  return { doc, find };
}

test("renderer: the +N badge and chip appear only on overflow, and a lane keeps its hue with a gap below it", () => {
  const { doc, find } = fakeDom();
  const map = createFlowMap(() => {}, doc);
  const render = (ids) => map.render("connected", snap({ alpha: withExtras(ids.map((id) => extra(id))) }), NOW, "alpha");
  const byClass = (name) => find((node) => node.attrs?.class === name, map.root);
  const node = (id) => find((item) => item.attrs?.["data-id"] === id, map.root)[0];
  const height = () => Number(byClass("flow-svg")[0].attrs.viewBox.split(" ")[3]);
  const fits = (item) => Number(item.attrs.y) + Number(item.attrs.height) <= height();
  render(["la", "lb", "lc", "ld", "le", "lf", "lg"]);
  const [chip] = byClass("flow-overflow");
  const [badge] = byClass("flow-overflow-badge");
  assert.equal(chip.textContent, "+2 more lanes");
  assert.equal(chip.attrs.title, "+2 more lanes off the map (2 running): lf, lg");
  assert.equal("hidden" in badge.attrs, false);
  assert.ok(fits(badge.children[1]));
  assert.equal(node("le").attrs["data-slot"], "4");
  render(["le"]);
  assert.ok("hidden" in chip.attrs && "hidden" in badge.attrs);
  assert.equal("title" in chip.attrs, false);
  assert.equal(node("le").attrs["data-slot"], "4");
  assert.ok(fits(node("le").children[1]), "the canvas still fits the highest slot");
});

test("NFC: decomposed catalog, Shared Brain, lane and dispatch strings read and deduplicate like composed ones", () => {
  const nfd = (text) => text.normalize("NFD");
  const raw = payload({ alpha: {
    sharedBrain: { status: nfd("Coördination"), updatedAt: null, summary: [], gates: [nfd("Café gate")], nextSteps: [] },
    roles: { ...quietRoles(), claude: { active: true, workers: 0, activity: nfd("Editing code") },
      neon: { active: true, focus: nfd("Coordinating"), dispatch: { target: "claude", label: nfd("Dispatch Claude"), live: true } },
      extras: [extra("tong-hop", { name: nfd("Synthèse"), short: nfd("Café"), role: nfd("Réviseur") })] },
  } }, { catalog: [{ id: "extra-one", name: nfd("Coördinator"), brain: "Extra" }] });
  raw.projects["extra-one"] = { claude: { active: false }, agents: [], delegations: [] };
  const snapshot = officeSnapshot(raw, NOW);
  const { roles, sharedBrain } = snapshot.desks.alpha;
  assert.equal(snapshot.catalog[0].name, "Coördinator");
  assert.deepEqual([sharedBrain.status, sharedBrain.gates[0]], ["Coördination", "Café gate"]);
  assert.deepEqual([roles.claude.activity, roles.neon.focus, roles.neon.dispatch.label], ["Editing code", "Coordinating", "Dispatch Claude"]);
  assert.deepEqual([roles.extras[0].name, roles.extras[0].short, roles.extras[0].role], ["Synthèse", "Café", "Réviseur"]);
});

test("reconnect: a server that drops after every frame is retried only by the tick", async () => {
  const h = harness();
  h.feed.start();
  for (let i = 0; i < 3; i++) {
    h.sources[i].emit(payload());
    h.sources[i].onerror({});
    await flush();
    assert.equal(h.sources.length, i + 1);
    h.advance(POLL_MS); h.tick(); await flush();
    assert.equal(h.sources.length, i + 2);
  }
});

test("reconnect: polling continues until the reopened stream delivers, and a silent stream is replaced without false stale", async () => {
  const body = (n) => payload({}, { observedAt: at(NOW + n) });
  const h = harness({ responses: [1, 2, 3, 4, 5].map(body) });
  h.feed.start();
  h.sources[0].emit(body(0));
  h.sources[0].onerror({});
  await flush();
  for (let i = 0; i < 3; i++) { h.advance(POLL_MS); h.tick(); await flush(); assert.equal(h.feed.connection, "connected"); }
  assert.equal(h.calls.length, 4);
  assert.equal(h.sources.length, 2);
  h.advance(POLL_MS); h.tick(); await flush();
  assert.equal(h.sources[1].closed, true);
  assert.equal(h.sources.length, 3);
  assert.equal(h.feed.connection, "connected");
  h.sources[2].emit(body(9));
  h.advance(POLL_MS); h.tick(); await flush();
  assert.equal(h.calls.length, 5, "a delivering stream ends the fallback polls");
});

test("ordering: an older SSE or poll frame never moves the snapshot or cursor backwards", async () => {
  const older = payload({}, { observedAt: at(NOW + 9000), ...activity(5) });
  const h = harness({ responses: [older] });
  h.feed.start();
  h.sources[0].emit(payload({}, activity(8)));
  const held = h.feed.snapshot;
  h.sources[0].emit(older);
  h.sources[0].emit(payload({}, { observedAt: at(NOW - 1000), ...activity(8) }));
  h.sources[0].emit(payload({}, { observedAt: at(NOW - 1000) }));
  assert.equal(h.feed.snapshot, held);
  h.sources[0].onerror({});
  await flush();
  assert.equal(h.feed.snapshot, held);
  assert.equal(h.calls[0], `/__izu/watch?since=8&epoch=${EPOCH}`);
  h.advance(POLL_MS); h.tick(); await flush();
  assert.equal(h.sources[1].url, `/__izu/stream?since=8&epoch=${EPOCH}`);
  h.sources[1].emit(payload({}, activity(9)));
  assert.equal(h.feed.snapshot.activity.cursor, 9);
});

const coreLane = (id, provider, role, patch = {}) => ({ id, kind: "core", provider, name: id, short: id, role, status: "quiet", active: false, ...patch });
const dynamicLane = (id, patch = {}) => ({ id, kind: "external", provider: "external", name: id, short: id, role: "External agent", status: "quiet", active: false, ...patch });

test("lanes: losing a lane's evidence is neither a finish nor verified quiet", () => {
  for (const loss of [{ status: "unknown" }, { partial: true }]) {
    const desk = (patch) => snap({ relay: { lanes: [coreLane("claude", "claude", "Lead Coder", patch), coreLane("codex", "codex", "Backend & Audit", patch), dynamicLane("fable", patch)] } });
    const feed = createEventFeed();
    feed.observe("connected", desk());
    feed.observe("connected", desk({ status: "running", active: true }));
    const started = feed.events().length;
    assert.equal(started, 3);
    feed.observe("connected", desk(loss));
    assert.equal(feed.events().length, started);
    const map = flowMapModel("connected", desk(loss), NOW);
    const relay = map.projects.find((project) => project.id === "relay");
    assert.deepEqual([relay.tone, relay.shortStatus], ["unknown", "Incomplete data"]);
    assert.deepEqual(map.agents.filter((agent) => agent.id === "claude" || agent.id === "codex").map((agent) => agent.tone), ["unknown", "unknown"]);
    feed.observe("connected", desk());
    assert.equal(feed.events().length, started + 3, "a verified quiet read then reports the finish");
  }
});

test("event feed: one diffed finish stands for one buffered run only", () => {
  const feed = createEventFeed();
  feed.observe("connected", snap({}, activity(1)));
  feed.observe("connected", snap({ relay: { roles: { ...quietRoles(), codex: { active: true, workers: 1 } } } }, activity(1)));
  const runs = [done(2, { startedAt: at(NOW - 9000), endedAt: at(NOW - 8000) }), done(3)];
  feed.observe("connected", snap({}, activity(3, runs)));
  assert.deepEqual(feed.events().filter((event) => event.text.endsWith("just finished")).map((event) => event.at), [NOW, NOW - 8000]);
});

test("lane text: credential-shaped names are rejected, whole or as a token", () => {
  const bad = ["AKIAABCDEFGHIJKLMNOP", "key ASIAABCDEFGHIJKL", "sk-proj-abc123", "bot (ghp-abc123)", "xoxb-123-456",
    "123e4567-e89b-12d3-a456-426614174000", "id " + "0123456789abcdef".repeat(2)];
  for (const name of bad) assert.equal(snap({ relay: { lanes: [dynamicLane("fable", { name })] } }).desks.relay.lanes.length, 0, name);
  assert.equal(snap({ relay: { lanes: [dynamicLane("fable", { name: "Skipper 6.2 (beta)" })] } }).desks.relay.lanes.length, 1);
});

test("lanes: a malformed dynamic lane falls back to its legacy extra, canonical ones first and capped", () => {
  const desk = snap({ relay: { ...withExtras([extra("fable"), extra("lane-0")]), lanes: [dynamicLane("fable", { status: "bad" }), dynamicLane("lane-0")] } }).desks.relay;
  assert.deepEqual(deskRoles(desk).extras.map((item) => [item.id, item.active]), [["lane-0", false], ["fable", true]]);
  const ids = Array.from({ length: 12 }, (_, i) => "lane-" + i);
  const full = snap({ relay: { ...withExtras([extra("fable")]), lanes: ids.map((id) => dynamicLane(id)) } }).desks.relay;
  assert.deepEqual(deskRoles(full).extras.map((item) => item.id), ids);
});

test("renderer: a long project status is squeezed into its card and kept whole in the label", () => {
  const { doc, find } = fakeDom();
  const map = createFlowMap(() => {}, doc);
  map.render("connected", snap({ alpha: withExtras(["la", "lb", "lc", "ld", "le", "lf"].map((id) => extra(id))) }), NOW, "alpha");
  const card = () => {
    const node = find((item) => item.attrs?.["data-id"] === "alpha", map.root)[0];
    return { node, status: find((item) => item.attrs?.class === "flow-node-status", node)[0] };
  };
  const long = card();
  assert.equal(long.status.attrs.textLength, "158");
  assert.ok(long.node.attrs["aria-label"].includes(long.status.textContent));
  map.render("connected", snap(), NOW, "alpha");
  assert.equal("textLength" in card().status.attrs, false);
});

test("lanes: every view reads canonical lanes over legacy roles, and falls back without them", () => {
  const lane = (id, provider, role, patch = {}) => ({ id, kind: "core", provider, name: id, short: id, role, status: "quiet", active: false, ...patch });
  const lanes = [
    lane("neon", "antigravity", "Coordinator"),
    lane("claude", "claude", "Lead Coder"),
    lane("codex", "codex", "Backend & Audit", { status: "running", active: true, activity: "Auditing", startedAt: at(NOW - 5000) }),
  ];
  const snapshot = snap({ relay: { lanes } });
  assert.equal(deskRoles(snapshot.desks.relay).codex.active, true);
  assert.equal(stateLine(room("relay"), "connected", snapshot), "Codex running");
  assert.deepEqual(boardView("connected", snapshot, NOW).active.map((item) => item.id), ["relay"]);
  assert.equal(projectDetail(room("relay"), "connected", snapshot, NOW).rows[0][1], "Codex (Auditing)");
  const link = flowMapModel("connected", snapshot, NOW).links.find((item) => item.id === "codex-relay");
  assert.deepEqual([link.state, link.label, link.elapsedMs], ["running", "Auditing", 5000]);
  const feed = createEventFeed();
  feed.observe("connected", snap());
  feed.observe("connected", snapshot);
  assert.equal(feed.events()[0].text, "Codex · RelayDock · running");
  const legacy = snap({ relay: { roles: { ...quietRoles(), codex: { active: true, workers: 0 } } } });
  assert.equal(deskRoles(legacy.desks.relay), legacy.desks.relay.roles);
});
