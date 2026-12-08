import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { officeSnapshot } from "../src/office-snapshot.ts";
import { watchKeys } from "../src/office-rooms.ts";
import { flowMapModel, projectGateState } from "../src/flow-map-model.ts";
import { GATE_X, PILL_GAP, agentBox, createFlowMap, flowLayout, linkGeometry, watchdogReturnGeometry } from "../src/flow-map.ts";

// Synthetic payloads only.
const NOW = Date.parse("2026-12-05T01:00:00Z");
const at = (ms) => new Date(ms).toISOString();
const quietRoles = () => ({ neon: { active: false }, claude: { active: false, workers: 0 }, codex: { active: false, workers: 0 } });
const extra = (id, patch = {}) => ({
  id, name: id, short: id, role: "Dynamic model", active: true,
  activity: "Working", startedAt: at(NOW - 60_000), lastActivity: at(NOW - 1000), ...patch,
});
const payload = (patch = {}, top = {}) => {
  const ids = [...watchKeys, ...(top.catalog ?? []).map((entry) => entry.id)];
  const projects = Object.fromEntries(ids.map((id) => [id, { claude: { active: false }, agents: [], delegations: [], roles: quietRoles() }]));
  for (const [id, change] of Object.entries(patch)) Object.assign(projects[id], change);
  return { observedAt: at(NOW - 2000), projects, ...top };
};
const snap = (patch, top) => officeSnapshot(payload(patch, top), NOW);
const LIVE = {
  alpha: { claude: { active: true, lastActivity: at(NOW - 3000) }, roles: {
    neon: { active: true, lastActivity: at(NOW - 1000), startedAt: at(NOW - 5000), focus: "Coordinating", dispatch: { target: "claude", label: "Dispatch Claude", live: true } },
    claude: { active: true, workers: 1, lastActivity: at(NOW - 3000), activity: "Editing code", startedAt: at(NOW - 120_000) },
    codex: { active: false, workers: 0 },
  } },
  relay: { roles: {
    neon: { active: false, lastActivity: at(NOW - 4 * 60_000), dispatch: { target: "codex", label: "Dispatch Codex", live: true, launchedAt: at(NOW - 360_000) } },
    claude: { active: false, workers: 0 },
    codex: { active: true, workers: 1, lastActivity: at(NOW - 1000), activity: "Auditing", startedAt: at(NOW - 360_000) },
  } },
  beta: { roles: { ...quietRoles(), claude: { active: false, workers: 0, lastActivity: at(NOW - 8 * 60_000) } } },
  gamma: { sharedBrain: { status: "Waiting", updatedAt: "2026-12-04", summary: [], gates: ["Gate A", "Gate B"], nextSteps: [] } },
};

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
    activeElement: null,
    hidden: false,
    addEventListener() {},
    createElement: (tag) => make(tag),
    createElementNS: (ns, tag) => make(tag, ns),
    createTextNode: (text) => ({ nodeType: 3, textContent: String(text), parent: null }),
  };
  const find = (pred, root) => { const out = []; const walk = (n) => { if (pred(n)) out.push(n); for (const kid of n.children ?? []) walk(kid); }; walk(root); return out; };
  return { doc, created, find };
}

test("v3 step rail: 4 stages reflect live, quiet, demo, null-snapshot, partial and never claim active/Clear on unverified data", () => {
  const live = flowMapModel("connected", snap(LIVE), NOW);
  assert.deepEqual(live.stages, [
    { id: "source", index: "01", label: "Source & Brain", value: "Live", state: "ok" },
    { id: "coord", index: "02", label: "Coordinator", value: "Dispatching", state: "active" },
    { id: "exec", index: "03", label: "Parallel Execution", value: "2 lanes running", state: "active" },
    { id: "gates", index: "04", label: "Verification Gates", value: "2 pending gates · 1 5m+ alert", state: "warn" },
  ]);

  const clean = flowMapModel("connected", snap(), NOW);
  assert.deepEqual(clean.stages.map(({ id, value, state }) => [id, value, state]), [
    ["source", "Live", "ok"],
    ["coord", "Ready", "idle"],
    ["exec", "Quiet", "idle"],
    ["gates", "Clear", "ok"],
  ]);

  // P1: connected + null snapshot must NEVER claim Live, Ready, Quiet, or Clear.
  const waiting = flowMapModel("connected", null, NOW);
  assert.equal(waiting.waitingData, true);
  assert.ok(waiting.agents.every((a) => a.tone === "unknown"), "null snapshot leaves all agents unknown");
  assert.deepEqual(waiting.stages.map(({ id, value, state }) => [id, value, state]), [
    ["source", "Waiting for data", "unknown"],
    ["coord", "Unverified", "unknown"],
    ["exec", "Unverified", "unknown"],
    ["gates", "Unverified", "unknown"],
  ]);

  // P1: neon.partial === true prevents Stage 03 Quiet and Stage 04 Clear.
  const neonPartial = flowMapModel("connected", snap({ epsilon: { roles: { ...quietRoles(), neon: { active: false, partial: true } } } }), NOW);
  assert.equal(neonPartial.unverified, true);
  assert.equal(neonPartial.stages[1].state, "unknown");
  assert.equal(neonPartial.stages[2].state, "unknown");
  assert.equal(neonPartial.stages[3].state, "unknown");
  assert.notEqual(neonPartial.stages[3].value, "Clear");

  // P1: partial desk with recent activity cannot claim Clear or Diamond "clear".
  const partialRecent = flowMapModel("connected", snap({
    beta: { partial: ["agents"], roles: { ...quietRoles(), claude: { active: false, workers: 0, lastActivity: at(NOW - 60_000) } } },
  }), NOW);
  assert.equal(partialRecent.stages[3].state, "unknown");
  assert.ok(partialRecent.partialProjects?.includes("beta"));
  assert.equal(projectGateState(partialRecent.projects.find((p) => p.id === "beta"), partialRecent.links, true, { partial: true }), "unknown");

  // P1: partial desk with verified running lane still reports running, never Clear.
  const partialRunning = flowMapModel("connected", snap({
    alpha: { partial: ["agents"], roles: { ...quietRoles(), claude: { active: true, workers: 1, activity: "Editing code", startedAt: at(NOW - 30_000) } } },
  }), NOW);
  assert.equal(partialRunning.stages[2].value, "1 lane running");
  assert.equal(partialRunning.stages[3].state, "unknown");

  // P2: Stage 02 distinguishes live hub dispatch ("Dispatching") vs direct Neon work ("Exploring" / "Coordinating").
  const directSurvey = flowMapModel("connected", snap({
    relay: { roles: { ...quietRoles(), neon: { active: true, focus: "Exploring", startedAt: at(NOW - 5000) } } },
  }), NOW);
  assert.deepEqual([directSurvey.stages[1].value, directSurvey.stages[1].state], ["Exploring", "active"]);
  const directDefault = flowMapModel("connected", snap({
    relay: { roles: { ...quietRoles(), neon: { active: true, startedAt: at(NOW - 5000) } } },
  }), NOW);
  assert.deepEqual([directDefault.stages[1].value, directDefault.stages[1].state], ["Coordinating", "active"]);

  // P2: Overflow watchdogs (>5 dynamic lanes) are counted in Stage 04 and flagged on their project.
  const sixLanes = ["aa", "bb", "cc", "dd", "ee", "zz"].map((id, i) =>
    extra(id, i === 5 ? { startedAt: at(NOW - 360_000) } : { startedAt: at(NOW - 30_000) }));
  const overflowMap = flowMapModel("connected", snap({
    alpha: { roles: { ...quietRoles(), extras: sixLanes.slice(0, 5) } },
    epsilon: { roles: { ...quietRoles(), extras: [sixLanes[5]] } },
  }), NOW);
  assert.equal(overflowMap.overflowWatchdogs, 1);
  assert.deepEqual(overflowMap.overflowWatchdogProjects, ["epsilon"]);
  assert.deepEqual([overflowMap.stages[3].value, overflowMap.stages[3].state], ["1 5m+ alert", "warn"]);
  assert.equal(projectGateState(overflowMap.projects.find((p) => p.id === "epsilon"), overflowMap.links, true, { overflowWatchdog: true }), "watchdog");

  // Demo & stale/unavailable/connecting.
  const demo = flowMapModel("unavailable", null, NOW, { demo: true });
  assert.deepEqual(demo.stages.map(({ id, value, state }) => [id, value, state]), [
    ["source", "Preview", "warn"],
    ["coord", "Dispatching", "active"],
    ["exec", "3 lanes running", "active"],
    ["gates", "2 pending gates · 1 5m+ alert", "warn"],
  ]);
  for (const [connection, snapshot, sourceVal, sourceState] of [
    ["stale", snap(LIVE), "Stale data", "warn"],
    ["unavailable", snap(LIVE), "Source lost", "warn"],
    ["connecting", null, "Connecting", "unknown"],
  ]) {
    const map = flowMapModel(connection, snapshot, NOW);
    assert.deepEqual(map.stages[0], { id: "source", index: "01", label: "Source & Brain", value: sourceVal, state: sourceState }, connection);
    for (const stage of map.stages.slice(1)) {
      assert.equal(stage.state, "unknown", `${connection}:${stage.id}`);
      assert.equal(stage.value, "Unverified", `${connection}:${stage.id}`);
    }
  }
});

test("v3 Diamond Gate states: priority order and connection/demo signature support", () => {
  const live = flowMapModel("connected", snap(LIVE), NOW);
  const byId = (map, id) => projectGateState(map.projects.find((p) => p.id === id), map.links, map.connection, map.isDemo);
  assert.equal(byId(live, "relay"), "watchdog");
  assert.equal(byId(live, "gamma"), "pending");
  assert.equal(byId(live, "alpha"), "running");
  assert.equal(byId(live, "beta"), "clear");
  assert.equal(byId(live, "epsilon"), "quiet");

  const stale = flowMapModel("stale", snap(LIVE), NOW);
  for (const project of stale.projects) {
    assert.equal(projectGateState(project, stale.links, "stale", false), "unknown", project.id);
  }
});

test("v3 renderer: step rail titles, screen-reader/mobile watchdogs, bus, diamonds, data-hub & hover sync", () => {
  const { doc, find } = fakeDom();
  const selected = [];
  const handle = createFlowMap((id) => selected.push(id), doc);
  const [svg] = find((n) => n.tag === "svg", handle.root);
  // "Active only" off: the quiet project's node and diamond are needed below.
  find((n) => n.attrs?.class === "flow-active-filter", handle.root)[0].listeners.click();
  handle.render("connected", snap(LIVE), NOW, "alpha");

  // Step rail has title attributes carrying full label + value.
  const steps = find((n) => n.attrs?.class === "flow-stage-step", handle.root);
  assert.equal(steps.length, 4);
  assert.equal(steps[3].attrs.title, "Verification Gates: 2 pending gates · 1 5m+ alert");
  assert.equal(svg.attrs.viewBox, "0 0 1180 620");

  // P3: ALL hub links (claude, codex, and dynamic) carry data-hub="true".
  const beamGroups = svg.children.find((n) => n.attrs?.class === "flow-beams").children;
  for (const target of ["claude", "codex"]) {
    const hub = beamGroups.find((g) => g.attrs["data-from"] === "neon" && g.attrs["data-to"] === target);
    assert.equal(hub.attrs["data-hub"], "true", `neon-${target} carries data-hub`);
  }

  // P2: Watchdog visibility in project SVG node aria-label/<title> and mobile .flow-card-watchdog.
  const izuNode = find((n) => n.attrs?.class === "flow-node" && n.attrs["data-id"] === "relay", svg)[0];
  assert.match(izuNode.attrs["aria-label"], /Over 5 minutes/);
  assert.match(izuNode.children.find((n) => n.tag === "title").textContent, /Over 5 minutes/);
  const izuCard = find((n) => n.attrs?.class === "flow-card" && n.attrs["data-project"] === "relay", handle.root)[0];
  const izuCardWatchdog = find((n) => n.attrs?.class === "flow-card-watchdog", izuCard)[0];
  assert.equal("hidden" in izuCardWatchdog.attrs, false);
  assert.equal(izuCardWatchdog.textContent, "Overdue 5m+");
  const hocCard = find((n) => n.attrs?.class === "flow-card" && n.attrs["data-project"] === "alpha", handle.root)[0];
  assert.ok("hidden" in find((n) => n.attrs?.class === "flow-card-watchdog", hocCard)[0].attrs);

  // P3: Paired quiet diamond restores data-active="true" on hover/focus/selection.
  const ocrDiamond = find((n) => n.attrs?.class === "flow-diamond" && n.attrs["data-project"] === "epsilon", svg)[0];
  const ocrNode = find((n) => n.attrs?.class === "flow-node" && n.attrs["data-id"] === "epsilon", svg)[0];
  assert.equal(ocrDiamond.attrs["data-active"], undefined);
  ocrNode.listeners.pointerenter();
  assert.equal(ocrDiamond.attrs["data-active"], "true");
  ocrNode.listeners.pointerleave();
  assert.equal(ocrDiamond.attrs["data-active"], undefined);
  handle.render("connected", snap(LIVE), NOW, "epsilon");
  assert.equal(ocrDiamond.attrs["data-active"], "true", "selected quiet project keeps diamond active");

  // Square Trace & live worker activity rail preserved with children[0]=halo, children[1]=box.
  for (const node of find((n) => n.attrs?.class === "flow-node", svg)) {
    assert.equal(node.children[0].attrs.class, "flow-node-halo");
    assert.equal(node.children[1].attrs.class, "flow-node-box");
    assert.equal(find((n) => n.attrs?.class === "flow-node-trace", node).length, 1);
  }
});

test("v3 quiet tray focus rescue: chip becomes running, sibling changes, last chip vanishes, stale and unavailable", () => {
  const { doc, find } = fakeDom();
  const handle = createFlowMap(() => {}, doc);
  const [tray] = find((n) => n.attrs?.class === "flow-quiet-tray", handle.root);
  const [activeBtn] = find((n) => n.attrs?.class === "flow-active-filter", handle.root);
  const chips = () => find((n) => n.attrs?.class === "flow-quiet-chip", tray);
  const chip = (id) => chips().find((c) => c.attrs["data-project"] === id);

  // 1. Focused chip stays quiet while a sibling changes -> focus follows rebuilt chip with same id.
  const one = { alpha: LIVE.alpha };
  const busy = () => ({ roles: { ...quietRoles(), claude: { active: true, workers: 1 } } });
  handle.render("connected", snap(one), NOW, "alpha");
  assert.deepEqual(chips().map((c) => c.attrs["data-project"]), ["beta", "gamma", "delta", "epsilon", "relay"]);
  chip("epsilon").focus();
  handle.render("connected", snap({ ...one, delta: busy() }), NOW, "alpha");
  assert.deepEqual(chips().map((c) => c.attrs["data-project"]), ["beta", "gamma", "epsilon", "relay"]);
  assert.equal(doc.activeElement, chip("epsilon"), "focus follows the same quiet chip across rebuild");

  // 2. Focused chip becomes running -> focus moves cleanly to remaining neighbor chip.
  handle.render("connected", snap({ ...one, delta: busy(), epsilon: busy() }), NOW, "alpha");
  assert.deepEqual(chips().map((c) => c.attrs["data-project"]), ["beta", "gamma", "relay"]);
  assert.equal(doc.activeElement, chip("relay"), "focus lands on surviving neighbor");

  // 3. Last quiet chip disappears -> focus rescues to activeBtn before tray hides.
  handle.render("connected", snap(Object.fromEntries(watchKeys.map((id) => [id, { roles: { ...quietRoles(), claude: { active: true, workers: 1 } } }]))), NOW, "alpha");
  assert.ok("hidden" in tray.attrs);
  assert.equal(doc.activeElement, activeBtn, "focus rescued to toggle when last quiet chip disappears");

  // 4. Connection drops to stale -> same filtered topology, same nodes, focus stays on the chip.
  handle.render("connected", snap(one), NOW, "alpha");
  const [canvas] = find((n) => n.attrs?.class === "flow-svg", handle.root);
  const drawn = () => find((n) => n.attrs?.class === "flow-node", canvas);
  const liveNodes = drawn();
  const gamma = chip("gamma");
  gamma.focus();
  handle.render("stale", snap(one), NOW, "alpha");
  assert.equal("hidden" in tray.attrs, false);
  assert.equal(drawn().length, liveNodes.length);
  assert.ok(drawn().every((node, i) => node === liveNodes[i]), "no rebuild on stale");
  assert.equal(doc.activeElement, gamma);

  // Unavailable shows every project again -> focus rescues to activeBtn.
  handle.render("unavailable", snap(one), NOW, "alpha");
  assert.ok("hidden" in tray.attrs);
  assert.equal(doc.activeElement, activeBtn, "focus rescued when the tray hides");

  // 5. While waiting for data, the mobile cards stay available.
  handle.render("connected", null, NOW, "alpha");
  assert.ok("hidden" in tray.attrs);
  const cards = find((n) => n.attrs?.class === "flow-card", handle.root);
  assert.equal(cards.length, watchKeys.length);
  assert.ok(cards.every((card) => !("hidden" in card.attrs)));
});

test("v3 geometry: watchdogReturnGeometry clears ALL agent boxes, project cards, and ALL project/hub pills across lanes 0..5 & projects 1..4, 6..8", () => {
  assert.equal(GATE_X, 918);
  assert.equal(PILL_GAP, 54);
  const maxPillW = Math.round(28 * 8.2 + 28); // worst-case 28-char pill width (258 px)
  const pillH = 18;
  const overlaps = (points, box) => {
    const xs = points.map(([x]) => x), ys = points.map(([, y]) => y);
    return Math.max(...xs) >= box.x && Math.min(...xs) <= box.x + box.w
      && Math.max(...ys) >= box.y && Math.min(...ys) <= box.y + box.h;
  };

  for (let lanes = 0; lanes <= 5; lanes++) {
    for (const projects of [1, 2, 3, 4, 6, 7, 8]) {
      const layout = flowLayout(lanes, projects);
      const slots = new Map(Array.from({ length: lanes }, (_, s) => [`lane-${s}`, s]));
      const agents = ["neon", "claude", "codex", ...slots.keys()];
      const agentBoxes = agents.map((id) => agentBox(id, slots.get(id)));
      const projectBoxes = Array.from({ length: projects }, (_, i) => ({
        x: 956, y: layout.projectTop + i * layout.step - 38, w: 200, h: layout.cardH,
      }));
      // Build worst-case pill boxes for every agent -> every project and both core hubs.
      const pillBoxes = [];
      for (let i = 0; i < projects; i++) {
        for (const from of agents) {
          const g = linkGeometry(from, `p-${i}`, i, layout, slots);
          pillBoxes.push({ x: g.label[0] - maxPillW, y: g.label[1] - pillH / 2, w: maxPillW, h: pillH });
        }
      }
      for (const hubTo of ["claude", "codex"]) {
        const g = linkGeometry("neon", hubTo, -1, layout, slots);
        pillBoxes.push({ x: g.label[0], y: g.label[1] - pillH / 2, w: maxPillW, h: pillH });
      }
      const obstacles = [...agentBoxes, ...projectBoxes, ...pillBoxes];
      // The first corner of every agent -> project path is its vertical trunk.
      const trunks = agents.map((id) => Number(linkGeometry(id, "p-0", 0, layout, slots).d.match(/Q(\d+),/)[1]));

      for (const from of agents) {
        for (let i = 0; i < projects; i++) {
          const ret = watchdogReturnGeometry(from, i, layout, slots);
          const a = agentBox(from, slots.get(from));
          assert.ok(ret.end[0] >= a.x + a.w + 4, `lanes=${lanes} p=${projects} ${from}->${i} clears 2.5D wall`);
          if (from !== "neon") {
            const [riserX] = ret.points[3];
            const [tx, ty] = ret.end;
            assert.equal(riserX, 595, "worker riser");
            assert.equal(ret.points[4][0], riserX, "the riser is vertical");
            assert.equal(ret.points[4][1], ty, "the final approach is horizontal");
            assert.ok(riserX > tx, "the approach runs right to left");
            assert.ok(riserX > a.x + a.w + 7, "the riser clears the bevel and shadow");
            assert.ok(!trunks.includes(riserX), "the riser clears every trunk");
            assert.equal(tx, a.x + a.w + 8, "the arrow tip clears the shadow");
            assert.equal(ret.arrow, `M${tx + 5},${ty - 3.5} L${tx},${ty} L${tx + 5},${ty + 3.5}`);
          }
          // A line or quadratic bend stays within the bounds of its start, end and control points.
          for (const path of [ret.d, ret.arrow]) {
            let previous;
            for (const [, command, coords] of path.matchAll(/([MLQ])([^MLQ]+)/g)) {
              const points = [...coords.matchAll(/([\d.]+),([\d.]+)/g)].map(([, x, y]) => [Number(x), Number(y)]);
              assert.ok(points.every(([x, y]) => x >= 0 && x <= 1180 && y >= 0 && y <= layout.height));
              if (command !== "M") {
                assert.ok(!obstacles.some((box) => overlaps([previous, ...points], box)),
                  `lanes=${lanes} projects=${projects} ${from}->${i} hits a card or pill at ${command}`);
              }
              previous = points.at(-1);
            }
          }
        }
      }
    }
  }
});

test("v3 geometry: a project stack shorter than the canvas is centred; cards, gates and link ends follow projectTop", () => {
  const margins = (lanes, projects) => {
    const { projectTop, step, cardH, height } = flowLayout(lanes, projects);
    const top = projectTop - 38;
    return [top, height - (top + (projects - 1) * step + cardH)];
  };
  for (let lanes = 0; lanes <= 5; lanes++) {
    for (let projects = 1; projects <= 8; projects++) {
      const [top, bottom] = margins(lanes, projects);
      assert.ok(Math.abs(top - bottom) <= 1 && top >= 22 && bottom >= 21, `lanes=${lanes} projects=${projects}: ${top}/${bottom}`);
      if (projects >= 6) assert.equal(flowLayout(lanes, projects).projectTop, 60, `lanes=${lanes} projects=${projects}`);
    }
  }
  assert.equal(flowLayout(0, 6).projectTop, 60);
  assert.equal(flowLayout(0, 1).projectTop, 310);

  // Rendered: two projects and one dynamic lane.
  const { doc, find } = fakeDom();
  const handle = createFlowMap(() => {}, doc);
  const desk = (extras) => ({ claude: { active: false }, agents: [], delegations: [], roles: { ...quietRoles(), extras } });
  const snapshot = officeSnapshot({ observedAt: at(NOW - 2000), replaceCatalog: true,
    catalog: [{ id: "my-app", name: "My App" }, { id: "my-api", name: "My API" }],
    projects: { "my-app": desk([extra("aa")]), "my-api": desk([extra("aa")]) } }, NOW);
  handle.render("connected", snapshot, NOW, "my-app");
  const [svg] = find((n) => n.tag === "svg", handle.root);
  const layout = flowLayout(1, 2);
  assert.ok(layout.projectTop > 60);
  assert.equal(svg.attrs.viewBox, `0 0 1180 ${layout.height}`);
  const slots = new Map([["aa", 0]]);
  ["my-app", "my-api"].forEach((id, i) => {
    const cy = layout.projectTop + i * layout.step;
    const [node] = find((n) => n.attrs?.class === "flow-node" && n.attrs["data-id"] === id, svg);
    const [box] = find((n) => n.attrs?.class === "flow-node-box", node);
    assert.deepEqual([Number(box.attrs.y), Number(box.attrs.height)], [cy - 38, layout.cardH], `${id} card`);
    const [diamond] = find((n) => n.attrs?.class === "flow-diamond" && n.attrs["data-project"] === id, svg);
    assert.equal(Number(find((n) => n.attrs?.class === "flow-diamond-dot", diamond)[0].attrs.cy), cy, `${id} gate`);
    const links = find((n) => n.attrs?.class === "flow-link" && n.attrs["data-to"] === id, svg)
      .filter((n) => find((kid) => kid.attrs?.class === "flow-port flow-port-end", n).length);
    assert.equal(links.length, 4, `${id} has a link from every agent`);
    for (const link of links) {
      const from = link.attrs["data-from"];
      const [port] = find((n) => n.attrs?.class === "flow-port flow-port-end", link);
      assert.equal(Number(port.attrs.cy), linkGeometry(from, id, i, layout, slots).end[1], `${from}->${id} end`);
      assert.ok(Number(port.attrs.cy) > cy - 38 && Number(port.attrs.cy) < cy - 38 + layout.cardH, `${from}->${id} meets its card`);
    }
  });
});

test("v3 left edge: accent bars sit inside the rounded border and end ports dock wholly outside their target card", () => {
  const { doc, find } = fakeDom();
  const handle = createFlowMap(() => {}, doc);
  const extras = ["aa", "bb", "cc", "dd", "ee"].map((id) => extra(id));
  for (const snapshot of [snap(LIVE), snap({ alpha: { roles: { ...quietRoles(), extras } } })]) {
    handle.render("connected", snapshot, NOW, "alpha");
    const [svg] = find((n) => n.tag === "svg", handle.root);
    const nodes = find((n) => n.attrs?.class === "flow-node", svg);
    const boxOf = (node) => {
      const { x, y, width, height } = find((n) => n.attrs?.class === "flow-node-box", node)[0].attrs;
      return { x: Number(x), y: Number(y), w: Number(width), h: Number(height) };
    };
    for (const node of nodes) {
      const kind = node.attrs["data-kind"], id = node.attrs["data-id"];
      const bars = find((n) => n.attrs?.class === (kind === "project" ? "flow-node-accent" : "flow-node-bar"), node);
      assert.equal(bars.length, 1, `${kind}:${id} has one bar`);
      const box = boxOf(node);
      const [x, y, w, h] = ["x", "y", "width", "height"].map((key) => Number(bars[0].attrs[key]));
      assert.ok(x >= box.x + 2 && x + w < box.x + box.w, `${kind}:${id} bar clears the left border and Square Trace`);
      assert.ok(y >= box.y + 6 && y + h <= box.y + box.h - 6, `${kind}:${id} bar clears the rounded corners`);
    }
    const links = find((n) => n.attrs?.class === "flow-link", svg)
      .filter((n) => find((kid) => kid.attrs?.class === "flow-port flow-port-end", n).length);
    assert.ok(links.some((n) => n.attrs["data-hub"] === "true") && links.some((n) => !("data-hub" in n.attrs)), "hub and project links");
    for (const link of links) {
      const { "data-from": from, "data-to": to } = link.attrs;
      const kind = link.attrs["data-hub"] === "true" ? "agent" : "project";
      const box = boxOf(nodes.find((n) => n.attrs["data-kind"] === kind && n.attrs["data-id"] === to));
      const [port] = find((n) => n.attrs?.class === "flow-port flow-port-end", link);
      const [cx, cy, r] = ["cx", "cy", "r"].map((key) => Number(port.attrs[key]));
      // 0.75 is the outer half of the port's 1.5 px stroke.
      assert.ok(cx + r + 0.75 < box.x, `${from}->${to} end port is wholly left of its card`);
      assert.ok(cy > box.y && cy < box.y + box.h, `${from}->${to} end port meets its card`);
      if (kind === "project") assert.ok(cx - r - 0.75 > 940, `${from}->${to} end port clears the return gutter`);
    }
  }
});

test("v3 polish: unnumbered column heads; green fill is reserved for live work, steady health stays calm", () => {
  const { doc, find } = fakeDom();
  const handle = createFlowMap(() => {}, doc);
  assert.deepEqual(find((n) => n.attrs?.class === "flow-col-hdr", handle.root).map((n) => n.textContent), ["COORDINATOR", "EXECUTION LANES", "GATES", "PROJECTS"]);
  assert.deepEqual(find((n) => n.attrs?.class === "flow-stage-idx", handle.root).map((n) => n.textContent), ["01", "02", "03", "04"]);
  const states = () => find((n) => n.attrs?.class === "flow-stage-step", handle.root).map((n) => n.attrs["data-stage-state"]);
  handle.render("connected", snap(), NOW, "alpha");
  assert.deepEqual(states(), ["ok", "idle", "idle", "ok"]);
  handle.render("connected", snap(LIVE), NOW, "alpha");
  assert.deepEqual(states(), ["ok", "active", "active", "warn"]);
  const css = readFileSync(new URL("../src/flow-map.css", import.meta.url), "utf8");
  assert.match(css, /\.flow-stage-step\[data-stage-state="ok"\] \{ border-left-color:var\(--claude-hi\); \}/);
  assert.doesNotMatch(css, /\.flow-stage-step\[data-stage-state="ok"\][^{]*\{[^}]*background/, "no fill on a steady stage");
});

test("v3 polish: under \"Active only\" every project left off the canvas stays reachable in the tray", () => {
  const { doc, find } = fakeDom();
  const selected = [];
  const handle = createFlowMap((id) => selected.push(id), doc);
  const [tray] = find((n) => n.attrs?.class === "flow-quiet-tray", handle.root);
  const [label] = find((n) => n.attrs?.class === "flow-quiet-label", handle.root);
  const chips = () => find((n) => n.attrs?.class === "flow-quiet-chip", tray);
  const hiddenCards = () => find((n) => n.attrs?.class === "flow-card" && "hidden" in n.attrs, handle.root).map((n) => n.attrs["data-project"]);
  handle.render("connected", snap(LIVE), NOW, "alpha");
  assert.deepEqual(chips().map((c) => c.attrs["data-project"]), hiddenCards());
  assert.deepEqual(hiddenCards(), ["delta", "epsilon"], "the recent and gated projects stay on the map");
  assert.deepEqual([label.textContent, tray.attrs["aria-label"]], ["Quiet projects (2):", "Quiet projects"]);
  chips().find((c) => c.attrs["data-project"] === "delta").listeners.click();
  assert.deepEqual(selected, ["delta"], "an off-canvas project is selectable");

  const alpha = { roles: { ...quietRoles(), claude: { active: true, workers: 1 } } };
  handle.render("connected", snap({ alpha, epsilon: { roles: { ...quietRoles(), neon: { active: false, partial: true } } } }), NOW, "alpha");
  assert.equal(find((n) => n.attrs?.class === "flow-node" && n.attrs["data-id"] === "neon", handle.root)[0].attrs["data-tone"], "unknown");
  assert.deepEqual([label.textContent, tray.attrs["aria-label"]], ["Inactive projects (5):", "Inactive projects"]);

  handle.render("connected", snap({ alpha, epsilon: { partial: ["agents"] } }), NOW, "alpha");
  assert.equal(find((n) => n.attrs?.class === "flow-card" && n.attrs["data-project"] === "epsilon", handle.root)[0].attrs["data-tone"], "unknown");
  assert.ok(chips().some((c) => c.attrs["data-project"] === "epsilon"), "a partly read project is listed");
  assert.equal(label.textContent, "Inactive projects (5):");
});

test("v3 polish: the bus spine ends at the Codex hub even when dynamic lanes are drawn", () => {
  const { doc, find } = fakeDom();
  const handle = createFlowMap(() => {}, doc);
  const extras = ["aa", "bb", "cc", "dd", "ee"].map((id) => extra(id));
  handle.render("connected", snap({ alpha: { roles: { ...quietRoles(), extras } } }), NOW, "alpha");
  const codex = agentBox("codex");
  const bottom = codex.y + codex.h / 2;
  assert.equal(find((n) => n.attrs?.class === "flow-node" && n.attrs["data-slot"] === "4", handle.root).length, 1);
  assert.equal(find((n) => n.attrs?.class === "flow-bus-spine", handle.root)[0].attrs.y2, String(bottom));
  assert.ok(find((n) => n.attrs?.class === "flow-bus-pulse", handle.root)[0].attrs.d.endsWith(`,${bottom}`));
});

test("v3 bus spine stays quiet with a dynamic-only dispatch", () => {
  const { doc, find } = fakeDom();
  const handle = createFlowMap(() => {}, doc);
  handle.render("connected", snap({ alpha: { roles: {
    ...quietRoles(),
    neon: { active: true, dispatch: { target: "astra", label: "Dispatch Astra", live: true } },
    extras: [extra("astra")],
  } } }), NOW, "alpha");
  const hubs = find((n) => n.attrs?.class === "flow-link" && n.attrs["data-hub"] === "true", handle.root);
  assert.equal(hubs.find((n) => n.attrs["data-to"] === "astra").attrs["data-state"], "running");
  assert.equal(find((n) => "data-bus-state" in (n.attrs ?? {}), handle.root)[0].attrs["data-bus-state"], "quiet");
});

test("v3 polish: opt-in parity for lamps and the turning ring, drawn copy tick, real switch thumb", () => {
  const { doc, find } = fakeDom();
  const handle = createFlowMap(() => {}, doc);
  const [track] = find((n) => n.attrs?.class === "flow-switch", handle.root);
  assert.deepEqual(track.children.map((n) => [n.attrs.class, n.attrs["aria-hidden"]]), [["flow-switch-thumb", "true"]]);

  const source = (name) => readFileSync(new URL("../src/" + name, import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\r\n/g, "\n");
  const boardCss = source("office-board.css");
  const flowCss = source("flow-map.css");
  const motionCss = source("motion-craft.css");

  const open = boardCss.indexOf("@media (prefers-reduced-motion: no-preference) {");
  const close = boardCss.indexOf("\n}\n", open);
  assert.ok(open > 0 && close > open);
  const gated = boardCss.slice(open, close);
  const outside = boardCss.slice(0, open) + boardCss.slice(close);
  const spin = "animation-name:board-conn-spin; animation-duration:1.6s; animation-timing-function:linear; animation-iteration-count:infinite;";
  const pulse = "animation-name:board-lamp; animation-duration:3.6s; animation-timing-function:ease-in-out; animation-iteration-count:infinite;";
  assert.ok(gated.includes(".board-lamp, .board-live-sheen { animation:board-lamp 3.6s ease-in-out infinite; }"));
  assert.ok(gated.includes(`.board-connection[data-state="connecting"] .board-conn-ring, .board-connection[data-state="stale"] .board-conn-ring { ${spin} }`));
  assert.ok(outside.includes(`:root[data-motion-override="true"] :is(.board-lamp, .board-live-sheen) { ${pulse} }`));
  assert.ok(outside.includes(`:root[data-motion-override="true"] .board-connection[data-state="connecting"] .board-conn-ring, :root[data-motion-override="true"] .board-connection[data-state="stale"] .board-conn-ring { ${spin} }`));
  // Outside the system-preference gate, only the opt-in may start an animation.
  const ungated = [...outside.matchAll(/^([^{}@\n]+)\{[^}]*animation-name:[^}]*\}/gm)];
  assert.equal(ungated.length, 2);
  for (const [, selectors] of ungated) assert.ok(selectors.startsWith(':root[data-motion-override="true"]'), selectors);
  assert.match(boardCss, /@keyframes board-conn-spin \{ from \{ transform:rotate\(0deg\); \} to \{ transform:rotate\(360deg\); \} \}/);

  assert.match(boardCss, /\.board-copy-check path \{ stroke-dasharray:18; stroke-dashoffset:18; \}/);
  assert.match(boardCss, /\.board-copy\[data-copy-state="done"\] \.board-copy-check path \{ stroke-dashoffset:0; \}/);
  assert.match(boardCss, /\.flow-active-filter\[aria-pressed="true"\] \.flow-switch-thumb \{ transform:translateX\(10px\); \}/);
  assert.match(flowCss, /\.flow-switch-thumb \{[^}]*left:1px;[^}]*background:currentColor;/);
  assert.match(flowCss, /@media \(forced-colors: active\) \{\s*\.flow-switch-thumb \{ background:CanvasText; \}/);
  assert.doesNotMatch(flowCss, /radial-gradient/);
  assert.match(flowCss, /\.flow-link \{ opacity:\.055; \}/);
  assert.doesNotMatch(motionCss, /\.board-conn-ring circle/);
  for (const needle of [".board-copy-check path,", ".flow-switch-thumb,", "stroke-dashoffset 180ms cubic-bezier(0.22, 1, 0.36, 1)"]) {
    assert.equal(motionCss.split(needle).length - 1, 2, `${needle} is mirrored in both motion gates`);
  }
});

test("v3 security & colliding ids: credential-shaped catalog names rejected; colliding lane/project ids stay isolated", () => {
  const secretCatalog = [
    { id: "secret-a", name: "sk-proj-abc12345", brain: "SecretA" },
    { id: "secret-b", name: "AKIAABCDEFGHIJKLMNOP", brain: "SecretB" },
    { id: "fable", name: "Fable Studio", brain: "Fable" },
  ];
  const s = snap({
    fable: { roles: { ...quietRoles(), extras: [extra("fable", { startedAt: at(NOW - 360_000) })] } },
    alpha: { roles: { ...quietRoles(), extras: [extra("fable", { startedAt: at(NOW - 360_000) })] } },
  }, { catalog: secretCatalog });
  assert.deepEqual(s.catalog.map((c) => c.id), ["fable"], "credential-shaped catalog names dropped");

  const { doc, find } = fakeDom();
  const handle = createFlowMap(() => {}, doc);
  handle.render("connected", s, NOW, "alpha");
  assert.doesNotMatch(handle.root.textContent, /sk-proj-|AKIA/);
  const [svg] = find((n) => n.tag === "svg", handle.root);
  const fableDiamond = find((n) => n.attrs?.class === "flow-diamond" && n.attrs["data-project"] === "fable", svg)[0];
  assert.equal(fableDiamond.attrs["data-gate-state"], "watchdog");
  const visibleReturns = find((n) => n.attrs?.class === "flow-return" && !("hidden" in n.attrs), svg);
  assert.deepEqual(visibleReturns.map((r) => `${r.attrs["data-from"]}:${r.attrs["data-to"]}`).sort(), ["fable:alpha", "fable:fable"]);

  // When fable project goes quiet while fable lane is still active on alpha, fable project appears cleanly in quiet tray.
  const s2 = snap({
    alpha: { roles: { ...quietRoles(), extras: [extra("fable", { startedAt: at(NOW - 60_000) })] } },
  }, { catalog: [secretCatalog[2]] });
  handle.render("connected", s2, NOW, "alpha");
  const quietIds = find((n) => n.attrs?.class === "flow-quiet-chip", handle.root).map((c) => c.attrs["data-project"]);
  assert.ok(quietIds.includes("fable"), "discovered project with colliding lane id works in quiet tray");
});

test("replaceCatalog: custom projects replace the six defaults, need no brain, and fail closed when none is valid", async () => {
  const { roomsFor } = await import("../src/office-rooms.ts");
  const desk = () => ({ claude: { active: false }, agents: [], delegations: [], roles: quietRoles() });
  const catalog = [{ id: "my-app", name: "My App" }, { id: "my-api", name: "My API" }];
  const raw = { observedAt: at(NOW - 2000), replaceCatalog: true, catalog, projects: { "my-app": desk(), "my-api": desk() } };
  const snapshot = officeSnapshot(raw, NOW);
  assert.ok(snapshot, "accepted without the six default keys or a brain field");
  assert.equal(snapshot.replaceCatalog, true);
  assert.deepEqual(Object.keys(snapshot.desks).sort(), ["my-api", "my-app"]);
  assert.deepEqual(roomsFor(snapshot).map((room) => room.id), ["my-app", "my-api", "unassigned"]);
  assert.deepEqual(flowMapModel("connected", snapshot, NOW).projects.map((project) => project.id), ["my-app", "my-api"]);

  const { doc, find } = fakeDom();
  const handle = createFlowMap(() => {}, doc);
  handle.render("connected", snapshot, NOW, "my-app");
  assert.equal(find((n) => n.attrs?.class === "flow-node" && n.attrs["data-kind"] === "project", handle.root).length, 2);

  // Invalid or empty replacement fails closed; a bad brain is still rejected; without the flag the defaults stay required.
  assert.equal(officeSnapshot({ ...raw, catalog: [] }, NOW), null);
  assert.equal(officeSnapshot({ ...raw, catalog: [{ id: "ghost", name: "Ghost" }] }, NOW), null);
  assert.equal(officeSnapshot({ ...raw, catalog: [{ id: "my-app", name: "My App", brain: "../x" }] }, NOW), null);
  assert.equal(officeSnapshot({ ...raw, replaceCatalog: undefined }, NOW), null);
  assert.equal(officeSnapshot(payload(), NOW).replaceCatalog, undefined);
});

test("v3 project card: title leaves room for the gate badge and refits when gateCount toggles", () => {
  const { doc, find } = fakeDom();
  const handle = createFlowMap(() => {}, doc);
  const catalog = [{ id: "sample-workspace", name: "Sample Workspace", brain: "ODE.md" }];
  const gated = { "sample-workspace": { sharedBrain: { status: "Waiting", updatedAt: "2026-12-04", summary: [], gates: ["A", "B"], nextSteps: [] } } };
  const titleLength = () => {
    const [node] = find((n) => n.attrs?.class === "flow-node" && n.attrs["data-id"] === "sample-workspace", handle.root);
    return Number(find((n) => n.tag === "text" && n.textContent === "Sample Workspace", node)[0].attrs.textLength);
  };
  handle.render("connected", snap({}, { catalog }), NOW, "sample-workspace");
  const without = titleLength();
  handle.render("connected", snap(gated, { catalog }), NOW, "sample-workspace");
  const withGates = titleLength();
  assert.ok(withGates < without, `${withGates} < ${without}`);
  handle.render("connected", snap({}, { catalog }), NOW, "sample-workspace");
  assert.equal(titleLength(), without);
});

test("QA P1-2: github_pat_, glpat- and npm_ token shapes are rejected in catalog names and brains", () => {
  const catalog = [
    { id: "tok-a", name: "github_pat_ABCDEF123456", brain: "Ok" },
    { id: "tok-b", name: "glpat-abcdef123456", brain: "Ok" },
    { id: "tok-c", name: "npm_abcdef123456", brain: "Ok" },
    { id: "tok-d", name: "Fine Name", brain: "npm_abcdef123456" },
    { id: "tok-e", name: "Fine Name", brain: "Fine-Brain" },
  ];
  const s = snap({}, { catalog });
  assert.deepEqual(s.catalog.map((entry) => entry.id), ["tok-e"]);
});

test("QA P1-4: with replaceCatalog, helpers never fall back to the default checkout paths or brain names", async () => {
  const { brainName, workspacePath, compactPrompt, sessionStartPrompt } = await import("../src/project-actions.ts");
  const { buildNeonCommand } = await import("../src/neon-composer.ts");
  const desk = () => ({ claude: { active: false }, agents: [], delegations: [], roles: quietRoles() });
  const raw = { observedAt: at(NOW - 2000), replaceCatalog: true, catalog: [{ id: "alpha", name: "My Alpha" }, { id: "relay", name: "Mine", brain: "Mine-Brain", root: "D:\\Work\\Mine" }],
    projects: { alpha: desk(), relay: desk() } };
  const snapshot = officeSnapshot(raw, NOW);
  assert.equal(workspacePath("alpha", snapshot.catalog), null);
  assert.equal(brainName("alpha", snapshot.catalog), null);
  assert.equal(compactPrompt("alpha", snapshot.catalog), null);
  assert.equal(sessionStartPrompt("alpha", snapshot.catalog), null);
  assert.equal(workspacePath("relay", snapshot.catalog), "D:\\Work\\Mine");
  assert.equal(brainName("relay", snapshot.catalog), "Mine-Brain");
  assert.equal(buildNeonCommand({ projectId: "alpha", preset: "custom", instruction: "x", snapshot, connection: "connected" }), null);
  const mine = buildNeonCommand({ projectId: "relay", preset: "custom", instruction: "x", snapshot, connection: "connected" });
  assert.match(mine, /D:\\Work\\Mine/);
  assert.doesNotMatch(mine, /RelayDock|Workspaces/);
  assert.equal(brainName("alpha"), null);
  assert.equal(workspacePath("relay"), null);
});

test("QA P2-1: board syncProjects renames a reused button when the id list is unchanged", async () => {
  const { runInNewContext } = await import("node:vm");
  const { default: ts } = await import("typescript");
  const { boardRooms } = await import("../src/board-model.ts");
  const { roomsFor } = await import("../src/office-rooms.ts");
  const { focusIndex } = await import("../src/event-feed.ts");
  const board = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8");
  const start = board.indexOf("function syncProjects()");
  const { outputText } = ts.transpileModule(board.slice(start, board.indexOf("\nfunction select(", start)), { compilerOptions: { target: ts.ScriptTarget.ESNext } });
  const label = (text) => ({ textContent: text });
  const makeButton = (room) => { const l = label(room.name); return { label: l, children: [], remove() {}, querySelector: () => l }; };
  const roomsBox = { children: [], insertBefore() {} };
  const navButtons = new Map();
  const addNavButton = (room) => { const b = makeButton(room); navButtons.set(room.id, b); roomsBox.children.push(b); };
  const feed = { snapshot: null };
  const desk = () => ({ claude: { active: false }, agents: [], delegations: [], roles: quietRoles() });
  const mk = (name) => officeSnapshot({ observedAt: at(NOW - 2000), replaceCatalog: true, catalog: [{ id: "app", name }, { id: "api", name: "API" }], projects: { app: desk(), api: desk() } }, NOW);
  feed.snapshot = mk("App One");
  const projects = boardRooms(roomsFor(feed.snapshot));
  projects.forEach(addNavButton);
  const sync = runInNewContext(outputText + "\nsyncProjects", { boardRooms, roomsFor, focusIndex, feed, projects, projectIds: projects.map((r) => r.id), selected: "app",
    document: { activeElement: null }, addNavButton, navButtons, roomsBox, select() {} });
  const before = navButtons.get("app");
  feed.snapshot = mk("App Renamed");
  sync();
  assert.equal(navButtons.get("app"), before, "button reused");
  assert.equal(before.label.textContent, "App Renamed");
  assert.equal(navButtons.get("api").label.textContent, "API");
});

test("polish: the stage frame wraps header and canvas, carries --flow-aspect, and pills get a calmer size", () => {
  const { doc, find } = fakeDom();
  // fakeDom nodes have no .style: the renderer must tolerate that.
  const handle = createFlowMap(() => {}, doc);
  const [stage] = find((n) => n.attrs?.class === "flow-stage", handle.root);
  assert.deepEqual(stage.children.map((n) => n.attrs.class), ["flow-stage-frame"]);
  const [frame] = stage.children;
  assert.deepEqual(frame.children.map((n) => n.attrs.class ?? n.tag), ["flow-stage-head", "flow-svg"]);

  // With a style object the aspect is W / viewBox height: 1180 / 620 for six projects, 1180 / 820 for eight.
  const styled = fakeDom();
  const set = [];
  const original = styled.doc.createElement;
  styled.doc.createElement = (tag) => { const node = original(tag); node.style = { setProperty: (name, value) => set.push([name, value]) }; return node; };
  const catalog = ["a", "b"].map((id) => ({ id: "extra-" + id, name: "Extra " + id, brain: "X-" + id }));
  const eight = createFlowMap(() => {}, styled.doc);
  assert.deepEqual(set.at(-1), ["--flow-aspect", (1180 / 620).toFixed(4)]);
  eight.render("connected", snap({}, { catalog }), NOW, "alpha");
  const [canvas] = styled.find((n) => n.tag === "svg" && n.attrs?.class === "flow-svg", eight.root);
  const height = Number(canvas.attrs.viewBox.split(" ")[3]);
  assert.equal(height, flowLayout(0, 8).height);
  assert.equal(height, 820);
  assert.deepEqual(set.at(-1), ["--flow-aspect", (1180 / 820).toFixed(4)]);

  // Pill label sits 3.8 below its anchor, and geometry constants are unchanged.
  const [pillGroup] = find((n) => n.attrs?.class === "flow-pill", handle.root);
  const [pillBox, pillText] = pillGroup.children;
  assert.ok(Math.abs(Number(pillText.attrs.y) - (Number(pillBox.attrs.y) + 9 + 3.8)) < 1e-9, "text baseline is anchor + 3.8 (box centre + 3.8)");
  assert.equal(pillBox.attrs.height, "18");
  assert.equal(GATE_X, 918);
  assert.equal(PILL_GAP, 54);

  const css = readFileSync(new URL("../src/flow-map.css", import.meta.url), "utf8").replace(/\r\n/g, "\n").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(css, /\.flow-pill text \{ fill:var\(--ink\); font-size:11\.5px;/);
  assert.match(css, /\.flow-summary \{[^}]*padding:4px 13px;/);
  assert.match(css, /\.flow-quiet-chip \{[^}]*padding:3px 10px;/);
  assert.match(css, /\.board-layout\[data-view="map"\] \{ margin-top:10px; padding-top:10px; \}/);
  assert.match(css, /\.flow-map h2 \{ margin-bottom:6px; \}/);
  assert.match(css, /\.flow-toolbar \{[^}]*margin-bottom:7px;/);
  assert.match(css, /\.flow-step-rail \{[^}]*gap:7px; margin:0 0 7px;/);
  assert.match(css, /\.flow-stage-step \{[^}]*padding:4px 9px;/);
  assert.match(css, /\.flow-stage \{ padding:6px 8px;/);
  assert.match(css, /\.flow-stage-head \{[^}]*padding:0 0 4px;/);
  assert.match(css, /@media \(min-width:761px\) \{\s*\.flow-stage-frame \{ width:100%; max-width:max\(min\(100%, 840px\), min\(100%, calc\(\(100vh - 270px\) \* var\(--flow-aspect, 1\.903\)\)\)\); margin-inline:auto; \}/);
  // At 1440 × 900 compact maps fit the 630 px of height; taller ones hold the 840 px floor and scroll instead.
  for (const [lanes, projects, width, fits] of [[0, 6, 994, true], [0, 8, 907, true], [4, 8, 840, false], [5, 10, 840, false]]) {
    const { height } = flowLayout(lanes, projects);
    const column = 1440 - 52 - 372 - 22; // main padding, detail panel and gap leave the map column
    const frameWidth = Math.max(Math.min(column, 840), Math.min(column, (900 - 270) * (1180 / height)));
    assert.equal(Math.round(frameWidth), width, `${projects} projects + ${lanes} lanes width`);
    assert.equal(frameWidth * (height / 1180) <= 630.0001, fits, `${projects} projects + ${lanes} lanes height`);
  }
  assert.equal(flowLayout(4, 8).height, 1588);
  assert.doesNotMatch(css, /(?<!text-)transform|transition|purple|violet|blur\(|radial-gradient/);
  assert.ok(css.indexOf("@media (prefers-reduced-motion: reduce)") > css.indexOf("animation:flow-diamond-pulse"), "the reduced-motion guard stays after every animation");
});

test("v3 CSS & micro-interaction regressions: reduced-motion cascade order, no ::before in :is(), contrast & period", () => {
  const boardTs = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8");
  assert.equal(boardTs.match(/\.innerHTML\s*=/g).length, 1);
  assert.equal((boardTs.match(/class="board-theme-ico"/g) ?? []).length, 2);
  assert.equal((boardTs.match(/class="board-copy-check"/g) ?? []).length, 3);
  assert.equal((boardTs.match(/class="board-copy-slot"/g) ?? []).length, 3);
  assert.equal((boardTs.match(/class="board-conn-ring"/g) ?? []).length, 1);
  assert.ok(boardTs.includes('class: "board-live-sheen"'));

  const boardCss = readFileSync(new URL("../src/office-board.css", import.meta.url), "utf8");
  assert.match(boardCss, /\.board-copy-slot \{ display:inline-grid; width:13px; height:13px;/);
  assert.match(boardCss, /\.board-live-sheen \{/);
  assert.match(boardCss, /\.board-conn-ring \{/);
  assert.match(boardCss, /\.board-theme-ico \{ order:-1;/);
  assert.doesNotMatch(boardCss, /blur\(|backdrop-filter/);

  const flowCss = readFileSync(new URL("../src/flow-map.css", import.meta.url), "utf8").replace(/\r\n/g, "\n").replace(/\/\*[\s\S]*?\*\//g, "");
  assert.match(flowCss, /\.flow-switch \{/);
  assert.match(flowCss, /\.flow-node-trace \{[^}]*stroke-dasharray:22 78/);
  assert.match(flowCss, /@keyframes flow-rail-sweep \{ from \{ stroke-dashoffset:34; \} to \{ stroke-dashoffset:-100; \} \}/);
  assert.match(flowCss, /\.flow-diamond-shape \{[^}]*stroke:var\(--dot\)/);
  assert.match(flowCss, /\.flow-diamond-dot \{[^}]*fill:var\(--claude-ink\)/);
  assert.match(flowCss, /\.flow-svg\[data-motion="on"\] \.flow-link\[data-hub="true"\] \.flow-beam \{ animation-duration:1\.5s; \}/);
  assert.doesNotMatch(flowCss, /purple|violet|blur\(|feGaussianBlur|(?<!text-)transform|transition/);

  // P1: @media (prefers-reduced-motion: reduce) MUST come AFTER all v3 animation rules and guard all v3 animations.
  const guardAt = flowCss.indexOf("@media (prefers-reduced-motion: reduce)");
  for (const anim of ["animation:flow-node-trace", "animation:flow-bus-pulse", "animation:flow-rail-sweep", "animation:flow-return-dash", "animation:flow-diamond-pulse"]) {
    const pos = flowCss.indexOf(anim);
    assert.ok(pos > 0 && pos < guardAt, `${anim} appears before @media (prefers-reduced-motion: reduce)`);
  }
  const guardBlock = flowCss.slice(guardAt, flowCss.indexOf("\n}\n", guardAt) + 2);
  for (const sel of [".flow-node-trace", ".flow-bus-pulse", ".flow-node-rail-fill", ".flow-return-path", ".flow-diamond-dot"]) {
    assert.ok(guardBlock.includes(sel), `reduced-motion guard covers ${sel}`);
  }

  // P2: motion-craft.css must NEVER place ::before or ::after inside :is(...).
  const motionCss = readFileSync(new URL("../src/motion-craft.css", import.meta.url), "utf8");
  for (const [, inner] of motionCss.matchAll(/:is\(([^)]*)\)/g)) {
    assert.doesNotMatch(inner, /::(?:before|after)/, `invalid pseudo-element inside :is(${inner})`);
  }
  for (const needle of [".board-copy-check,", ".board-theme-ico,", ".board-conn-ring,", ".flow-switch,", ".board-live-sheen,"]) {
    assert.equal(motionCss.split(needle).length - 1, 2, `${needle} is mirrored in both motion gates`);
  }
});
