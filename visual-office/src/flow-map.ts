import { AGENTS, DEMO_BANNER, flowMapModel, isProjectLink, linkIds, projectGateState, timedText, formatElapsed, type AgentId, type AgentSpec, type FlowMap, type FlowProject, type FlowStageId, type SlotMap } from "./flow-map-model.ts";
import { boardRooms } from "./board-model.ts";
import { focusIndex } from "./event-feed.ts";
import type { Connection, OfficeSnapshot } from "./office-snapshot.ts";

/**
 * The signal flow map (/?view=map): one SVG whose topology (agent lanes, projects, links) is built once per set of agent and
 * project ids, then updated by attribute only, so a 3-second poll never restarts a running beam. A new dynamic lane or a
 * newly discovered project rebuilds the topology and resizes the viewBox. Motion is pure CSS: three stacked copies of each
 * trace (glow, body, core, pathLength 100) carry one travelling dash from A to B; no SMIL, no per-frame script. They move
 * only while the link runs on connected (or preview) data, the map is shown (`data-motion="on"`) and motion is allowed by
 * system preference or explicit opt-in. Glow is optical only: wide translucent strokes, never an SVG blur filter.
 * Every dynamic string goes through textContent; this module never assigns markup. A narrow screen gets the same data as
 * a stacked HTML list (flow-map.css switches between the two).
 */
const SVG = "http://www.w3.org/2000/svg";
const W = 1180, H = 620;
type Box = { x: number; y: number; w: number; h: number };
type Point = [number, number];
const AGENT_BOX: Record<string, Box> = {
  neon: { x: 24, y: 262, w: 200, h: 112 },
  claude: { x: 330, y: 124, w: 220, h: 112 },
  codex: { x: 330, y: 384, w: 220, h: 112 },
};
// Trunks sit well left of the project column, so every agent → project link ends in a long straight run (~300 px) that
// holds its pill; the three agents enter a project 24 px apart, one pill height plus a gap.
const PROJECT = { x: 956, w: 200, h: 76, top: 60, step: 100 };
/** Diamond Gate column between the signal runway and the project column. */
export const GATE_X = 918;
const GATE_R = 9;
const TRUNK: Record<string, number> = { neon: 660, claude: 600, codex: 630 };
const ENTRY: Record<string, number> = { neon: -24, claude: 0, codex: 24 };
const HUB_X = 270;
/** Traces end this far left of the target card, so the whole end port (r 3.5 plus its stroke) docks outside the border. */
const PORT_DOCK = 5;
// Dynamic lanes stack under Codex in the agent column. Neon reaches them from its bottom edge, the lowest lane on the
// leftmost riser, so no riser crosses another lane's run. Their project trunks sit between the agent column and the core
// trunks (left of every project pill), and they enter a project below Codex, 24 px apart, with the pill under the rail.
const LANE = { x: 330, w: 220, h: 112, top: 524, step: 136 };
const LANE_RISER = (slot: number) => 140 - 24 * slot;
const LANE_TRUNK = (slot: number) => 558 + 8 * slot;
const LANE_ENTRY = (slot: number) => 48 + 24 * slot;
const LANE_GAP = 24;
/** The "+N more lanes" badge under the last drawn lane. */
const OVERFLOW = { gap: 12, h: 28 };
// Pill sizing for Segoe UI Semibold: a generous per-character width plus padding, so the text always fits its box.
const MAX_PILL = 28;
const PILL_CHAR = 8.2;
const PILL_PAD = 28;
const PILL_H = 18;
const PILL_RAIL_GAP = 4;
/** Project pills end this far before the project card (at x = 902, clearing the Diamond Gate at x = 909 by 7 px). */
export const PILL_GAP = 54;
const MAX_FOCUS = 26;
// Per-character width estimates for card text that cannot be measured (16 px name, 13 px status).
const NAME_CHAR = 16;
const STATUS_CHAR = 7;
// The open-IDE line under the project status (11.5 px): capped with an ellipsis; the title and aria-label keep it whole.
const IDE_CHAR = 6.5;
const MAX_IDE = 24;
// Running-agent dots sit in a project card's bottom-right corner. A card this short shares that row with the open-IDE
// line, so the line is capped shorter while dots are drawn (three core agents at most: lanes make cards taller).
const DOT_STEP = 10;
const SHORT_CARD = PROJECT.h + LANE_GAP;
const MAX_IDE_BESIDE_DOTS = 18;
// Agent header: the role is capped beside its icon so it never reaches the running-count pill on the right.
const MAX_ROLE = 16;
const COUNT = { w: 24, h: 18, right: 10, top: 13 };
/** Per-character width and side padding of a "×N" header pill, which widens for 2–3 digit counts. */
const COUNT_CHAR = 8;
const COUNT_PAD = 12;
// A name carrying an effort suffix may run longer (set smaller by flow-map.css), so the effort is never cut off.
const EFFORT_SUFFIX = / \((?:XLow|Low|Medium|High|XHigh|Max)\)$/;
const MAX_NAME = 22;
const MAX_EFFORT_NAME = 30;
const AGENT_GLYPH: Record<string, (x: number, y: number) => string> = {
  neon: (x, y) => `M${x + 6},${y} L${x + 7.7},${y + 4.3} L${x + 12},${y + 6} L${x + 7.7},${y + 7.7} L${x + 6},${y + 12} L${x + 4.3},${y + 7.7} L${x},${y + 6} L${x + 4.3},${y + 4.3} Z`,
  claude: (x, y) => `M${x + 6},${y + 0.5} L${x + 11.5},${y + 6} L${x + 6},${y + 11.5} L${x + 0.5},${y + 6} Z M${x + 6},${y + 3.4} L${x + 3.4},${y + 6} L${x + 6},${y + 8.6} L${x + 8.6},${y + 6} Z`,
  codex: (x, y) => `M${x + 6},${y + 0.5} L${x + 11},${y + 3.3} L${x + 11},${y + 8.7} L${x + 6},${y + 11.5} L${x + 1},${y + 8.7} L${x + 1},${y + 3.3} Z M${x + 6},${y + 0.5} L${x + 6},${y + 6} M${x + 11},${y + 3.3} L${x + 6},${y + 6} L${x + 1},${y + 3.3}`,
  extra: (x, y) => `M${x + 7},${y + 0.5} L${x + 2.5},${y + 6.5} L${x + 6},${y + 6.5} L${x + 5},${y + 11.5} L${x + 9.5},${y + 5.5} L${x + 6},${y + 5.5} Z`,
};
export const MOTION_NOTE = "System motion is off · Showing the static view";
/** The three stacked beam layers, outermost first. */
export const BEAM_LAYERS = ["flow-beam-glow", "flow-beam-mid", "flow-beam-core"] as const;

/** An orthogonal polyline with rounded corners (quadratic joins), as SVG path data. */
export function orthoPath(points: Point[], radius = 12): string {
  let d = `M${points[0][0]},${points[0][1]}`;
  for (let i = 1; i < points.length - 1; i++) {
    const [px, py] = points[i - 1], [cx, cy] = points[i], [nx, ny] = points[i + 1];
    const r = Math.min(radius, Math.hypot(cx - px, cy - py) / 2, Math.hypot(nx - cx, ny - cy) / 2);
    const ax = cx - Math.sign(cx - px) * r, ay = cy - Math.sign(cy - py) * r;
    const bx = cx + Math.sign(nx - cx) * r, by = cy + Math.sign(ny - cy) * r;
    d += ` L${ax},${ay} Q${cx},${cy} ${bx},${by}`;
  }
  const last = points[points.length - 1];
  return d + ` L${last[0]},${last[1]}`;
}

/**
 * The canvas for `lanes` dynamic lanes and `projects` projects: each lane adds one 24 px entry to every project card (so the
 * project step and card height grow with it), and the height covers both columns. 0 lanes and up to 6 projects give the
 * original 1180 × 620 map. A project stack shorter than the canvas is centred vertically (`projectTop` is the first
 * project's rail centre).
 */
export type FlowLayout = { lanes: number; step: number; cardH: number; height: number; projectTop: number };
export function flowLayout(lanes: number, projects: number): FlowLayout {
  const step = PROJECT.step + LANE_GAP * lanes;
  const cardH = PROJECT.h + LANE_GAP * lanes;
  const stackH = projects > 0 ? (projects - 1) * step + cardH : 0;
  const projectBottom = PROJECT.top - PROJECT.h / 2 + stackH;
  const laneBottom = lanes ? LANE.top + (lanes - 1) * LANE.step + LANE.h : 0;
  const height = Math.max(H, projectBottom + 22, laneBottom + 24);
  const freeY = projects > 0 ? Math.max(0, height - 44 - stackH) : 0;
  const projectTop = Math.round(PROJECT.top + freeY / 2);
  return { lanes, step, cardH, height, projectTop };
}
const CORE_LAYOUT = flowLayout(0, 6);

/** A core agent's fixed box, or a dynamic lane's box in its slot. */
export const agentBox = (id: AgentId, slot?: number): Box => Object.hasOwn(AGENT_BOX, id) ? AGENT_BOX[id]
  : { x: LANE.x, y: LANE.top + (slot ?? 0) * LANE.step, w: LANE.w, h: LANE.h };

/**
 * Trace geometry for one link id: path data, its exact start (A) and end (B), and the pill anchor. Hub pills start at
 * the anchor (between the agent boxes); project pills end at it (just before the card), so they never reach a trunk. A hub
 * to a dynamic lane has no pill (`align: "none"`): its label still reaches the Neon focus line and the node's title.
 */
export function linkGeometry(from: AgentId, to: string, projectIndex: number, layout: FlowLayout = CORE_LAYOUT, slots: ReadonlyMap<string, number> = new Map()):
  { d: string; start: Point; end: Point; label: Point; align: "start" | "end" | "none" } {
  const fromSlot = slots.get(from);
  const a = agentBox(from, fromSlot);
  const sy = a.y + a.h / 2;
  const hub = (target: Box, dy: number, labelY: number) => {
    const points: Point[] = [[a.x + a.w + 2.5, sy + dy], [HUB_X, sy + dy], [HUB_X, target.y + target.h / 2], [target.x - PORT_DOCK, target.y + target.h / 2]];
    return { d: orthoPath(points), start: points[0], end: points[3], label: [HUB_X + 12, labelY] as Point, align: "start" as const };
  };
  if (projectIndex < 0 && to === "claude") return hub(AGENT_BOX.claude, -18, 268);
  if (projectIndex < 0 && to === "codex") return hub(AGENT_BOX.codex, 18, 362);
  const toSlot = projectIndex < 0 ? slots.get(to) : undefined;
  if (toSlot !== undefined) {
    const target = agentBox(to, toSlot);
    const x = LANE_RISER(toSlot), ty = target.y + target.h / 2;
    const points: Point[] = [[x, a.y + a.h + 2.5], [x, ty], [target.x - PORT_DOCK, ty]];
    return { d: orthoPath(points), start: points[0], end: points[2], label: [x, ty], align: "none" };
  }
  const offset = fromSlot === undefined && Object.hasOwn(ENTRY, from) ? ENTRY[from] : LANE_ENTRY(fromSlot ?? 0);
  const trunk = fromSlot === undefined && Object.hasOwn(TRUNK, from) ? TRUNK[from] : LANE_TRUNK(fromSlot ?? 0);
  const cy = layout.projectTop + projectIndex * layout.step + offset;
  const points: Point[] = [[a.x + a.w + 2.5, sy], [trunk, sy], [trunk, cy], [PROJECT.x - PORT_DOCK, cy]];
  // Neon and Claude pills sit above their rail; Codex and every dynamic lane below theirs.
  const below = from === "codex" || fromSlot !== undefined;
  const pillY = cy + (below ? 1 : -1) * (PILL_H / 2 + PILL_RAIL_GAP);
  return { d: orthoPath(points), start: points[0], end: points[3], label: [PROJECT.x - PILL_GAP, pillY], align: "end" };
}

/**
 * Targeted watchdog return arc from a project's Diamond Gate back to an overdue lane. Routes along the clean perimeter
 * channel (right-of-diamonds gutter x=940 -> bottom margin -> pill-free vertical riser) so it never enters any agent card,
 * project card, or project/hub pill across all dynamic lane and project topologies.
 */
export function watchdogReturnGeometry(from: AgentId, projectIndex: number, layout: FlowLayout = CORE_LAYOUT, slots: ReadonlyMap<string, number> = new Map()):
  { d: string; arrow: string; start: Point; end: Point; points: Point[] } {
  const fromSlot = slots.get(from);
  const a = agentBox(from, fromSlot);
  const cy = layout.projectTop + projectIndex * layout.step;
  const sx = GATE_X + GATE_R;
  const sy = cy;
  const gutterX = 940;
  const bottomY = layout.height - 7;
  // Neon rises between its card and the bus. Workers rise midway between the last lane trunk (590) and Claude's (600).
  const riserX = from === "neon" ? 248 : 595;
  const tx = a.x + a.w + (from === "neon" ? 4 : 8);
  const ty = a.y + a.h - 24;
  const points: Point[] = [[sx, sy], [gutterX, sy], [gutterX, bottomY], [riserX, bottomY], [riserX, ty], [tx, ty]];
  const d = orthoPath(points, 10);
  const reach = from === "neon" ? 6 : 5;
  const arrow = `M${tx + reach},${ty - 3.5} L${tx},${ty} L${tx + reach},${ty + 3.5}`;
  return { d, arrow, start: [sx, sy], end: [tx, ty], points };
}

const cap = (text: string, max: number) => (text.length > max ? text.slice(0, max - 1).trimEnd() + "…" : text);
/** Label capped so the elapsed time (when known) always fits after it. */
const timedCap = (label: string, elapsedMs: number | undefined, max: number) => {
  const time = elapsedMs === undefined ? "" : formatElapsed(elapsedMs);
  return time ? timedText(cap(label, max - time.length - 3), elapsedMs) : cap(label, max);
};

export type FlowMapHandle = {
  root: HTMLElement;
  readonly demo: boolean;
  render(connection: Connection, snapshot: OfficeSnapshot | null, now: number, selected: string): void;
  /** Parks every beam now (the map is hidden or its data is not current) until the next render. */
  stopMotion(): void;
};

export type FlowMapOptions = {
  /** Starts with the "Turn beams on" opt-in already on (a choice the page restored; this module never stores it). */
  initialMotionOverride?: boolean;
  /** Called after each click on the opt-in toggle, with its new value. */
  onMotionOverrideChange?: (on: boolean) => void;
};

type ProjectSpec = { id: string; name: string };

export function createFlowMap(onSelectProject: (id: string) => void, doc: Document = document, onDemoChange?: (demo: boolean) => void, onOpenNeon?: () => void,
  { initialMotionOverride = false, onMotionOverrideChange }: FlowMapOptions = {}): FlowMapHandle {
  const svg = <K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}, ...children: Node[]): SVGElementTagNameMap[K] => {
    const node = doc.createElementNS(SVG, tag) as SVGElementTagNameMap[K];
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, String(value));
    node.append(...children);
    return node;
  };
  const html = <K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, text?: string, ...children: Node[]): HTMLElementTagNameMap[K] => {
    const node = doc.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    if (text !== undefined) node.textContent = text;
    node.append(...children);
    return node;
  };
  const setText = (node: Element, text: string) => { if (node.textContent !== text) node.textContent = text; };
  const setAttr = (node: Element, name: string, value: string) => { if (node.getAttribute(name) !== value) node.setAttribute(name, value); };
  const setHidden = (node: Element, hidden: boolean) => { if (hidden) setAttr(node, "hidden", ""); else node.removeAttribute("hidden"); };
  // Empties a container (no markup is parsed: an empty textContent only removes the children).
  const clear = (node: Element) => { node.textContent = ""; };

  let demo = false;
  let activeOnly = true;
  let lastMap: FlowMap | null = null;
  let focusAgent: AgentId | null = null;
  let hoverId: string | null = null;
  let last: { connection: Connection; snapshot: OfficeSnapshot | null; now: number; selected: string } | null = null;
  const win = doc.defaultView ?? (typeof window !== "undefined" ? window : undefined);
  const motionQuery = win?.matchMedia?.("(prefers-reduced-motion: reduce)");
  let reducedMotion = Boolean(motionQuery?.matches);
  let motionOverride = initialMotionOverride;
  // Each drawn lane keeps its slot (place and hue) for as long as this renderer keeps drawing it.
  const slotMap: SlotMap = new Map();
  let baseHeight = H;
  // Switching views parks the map until its next render.
  let parked = false;

  const summary = html("span");
  const pill = html("p", { class: "flow-summary", role: "status", "data-state": "connecting" }, undefined, html("i", { "aria-hidden": "true" }), summary);
  const motionNote = html("p", { class: "flow-motion-note", role: "note" }, MOTION_NOTE);
  const motionButton = html("button", { type: "button", class: "flow-motion-toggle", "aria-pressed": "false" }, "Turn beams on");
  const motionControls = html("div", { class: "flow-motion-controls", hidden: "" }, undefined, motionNote, motionButton);
  const overflowChip = html("p", { class: "flow-overflow", role: "note", tabindex: "0", hidden: "" });
  const demoButton = html("button", { type: "button", class: "flow-demo", "aria-pressed": "false" }, "Preview flow");
  const activeButton = html("button", { type: "button", class: "flow-active-filter", "aria-pressed": "true" }, undefined,
    html("span", { class: "flow-switch", "aria-hidden": "true" }, undefined, html("span", { class: "flow-switch-thumb", "aria-hidden": "true" })),
    doc.createTextNode("Active only"));
  const banner = html("p", { class: "flow-banner", role: "note", hidden: "" }, DEMO_BANNER);

  // Live 4-stage blueprint step rail above the stage (pure HTML textContent, zero DOM churn on poll).
  const STAGE_DEFS: readonly { id: FlowStageId; index: string; label: string; initial: string }[] = [
    { id: "source", index: "01", label: "Source & Brain", initial: "Connecting" },
    { id: "coord", index: "02", label: "Coordinator", initial: "Unverified" },
    { id: "exec", index: "03", label: "Parallel Execution", initial: "Unverified" },
    { id: "gates", index: "04", label: "Verification Gates", initial: "Unverified" },
  ];
  const stageViews = new Map<FlowStageId, { item: HTMLLIElement; value: HTMLElement }>();
  const stepRail = html("ol", { class: "flow-step-rail", "aria-label": "4-stage pipeline" });
  for (const def of STAGE_DEFS) {
    const value = html("strong", { class: "flow-stage-val" }, def.initial);
    const item = html("li", { class: "flow-stage-step", "data-stage": def.id, "data-stage-state": "unknown", title: `${def.label}: ${def.initial}` }, undefined,
      html("span", { class: "flow-stage-idx", "aria-hidden": "true" }, def.index),
      html("span", { class: "flow-stage-meta" }, undefined,
        html("span", { class: "flow-stage-label" }, def.label), value));
    stepRail.append(item);
    stageViews.set(def.id, { item, value });
  }

  // 4-column blueprint header bar aligned with the 1180-unit SVG columns, placed in HTML above <svg> so zero SVG coords collide with y=22.
  const stageHead = html("div", { class: "flow-stage-head", "aria-hidden": "true" }, undefined,
    html("span", { class: "flow-col-hdr", "data-col": "coord" }, "COORDINATOR"),
    html("span", { class: "flow-col-hdr", "data-col": "exec" }, "EXECUTION LANES"),
    html("span", { class: "flow-col-hdr", "data-col": "gates" }, "GATES"),
    html("span", { class: "flow-col-hdr", "data-col": "projects" }, "PROJECTS"));

  // Compact jump strip for the projects "Active only" leaves off the canvas.
  const quietChips = html("div", { class: "flow-quiet-chips" });
  const quietLabel = html("span", { class: "flow-quiet-label" }, "Quiet projects:");
  const quietTray = html("div", { class: "flow-quiet-tray", role: "region", "aria-label": "Quiet projects", hidden: "" }, undefined,
    quietLabel, quietChips);
  let lastQuietKey = "";
  let lastQuietProjects: FlowProject[] = [];
  let lastSelected = "";
  let lastHasUnknownAgent = false;

  // SVG shell: kept across topology changes, so the motion and focus attributes on it persist.
  const canvas = svg("svg", { class: "flow-svg", viewBox: `0 0 ${W} ${H}`, role: "group", "aria-label": "Signal flow map: 3 agents and 6 projects", "data-connection": "connecting", "data-motion": "off" });
  const defs = svg("defs", {}, svg("pattern", { id: "flow-grid", width: 28, height: 28, patternUnits: "userSpaceOnUse" },
    svg("path", { d: "M28,0 L0,0 0,28", class: "flow-grid-line" }), svg("circle", { cx: 0, cy: 0, r: 1.15, class: "flow-grid-dot" })));
  const grid = svg("rect", { x: 0, y: 0, width: W, height: H, fill: "url(#flow-grid)", class: "flow-grid" });
  canvas.append(defs, grid);

  const conduitLayer = svg("g", { class: "flow-conduits" });
  const beamLayer = svg("g", { class: "flow-beams" });
  const labelLayer = svg("g", { class: "flow-labels" });
  const nodeLayer = svg("g", { class: "flow-nodes" });
  // Neither a later conduit bed nor a pill can cover a running beam, including its widest glow.
  canvas.append(conduitLayer, beamLayer, nodeLayer, labelLayer);
  const overflowBox = svg("rect", { x: LANE.x, y: 0, width: LANE.w, height: OVERFLOW.h, rx: OVERFLOW.h / 2 });
  const overflowText = svg("text", { x: LANE.x + LANE.w / 2, y: 0, "text-anchor": "middle" });
  const overflowTitle = svg("title");
  // Lives in the node layer (re-attached by build), so pills still paint above it.
  const overflowBadge = svg("g", { class: "flow-overflow-badge", hidden: "", "aria-hidden": "true" }, overflowTitle, overflowBox, overflowText);

  type LinkView = { fromKey: string; toKey: string; groups: readonly SVGGElement[]; label: SVGGElement; labelText: SVGTextElement; labelBox: SVGRectElement; anchor: Point; align: "start" | "end" | "none" };
  const setLinkFlag = ({ groups }: LinkView, name: string, on: boolean) => {
    for (const group of groups) if (on) setAttr(group, name, "true"); else group.removeAttribute(name);
  };
  type NodeView = { group: SVGGElement; status: SVGTextElement; name: SVGTextElement; title: SVGTitleElement; focus?: SVGTextElement; count?: { badge: SVGGElement; text: SVGTextElement };
    extra?: { badge: SVGGElement; text: SVGTextElement; ide: SVGTextElement; dots: SVGGElement; box: Box; slots: ReadonlyMap<string, number> } };
  type GateView = { group: SVGGElement; glyph: SVGTextElement };
  const links = new Map<string, LinkView>();
  const nodes = new Map<string, NodeView>();
  const returnViews = new Map<string, SVGGElement>();
  const gateViews = new Map<string, GateView>();
  let busGroup: SVGGElement | null = null;
  let agentIds: AgentId[] = [];

  // Narrow screens: agent strip, then one card per project (same data, plain HTML).
  const strip = html("ul", { class: "flow-strip", "aria-label": "Agent" });
  const chips = new Map<AgentId, { item: HTMLLIElement; title: HTMLElement; status: HTMLSpanElement; focus: HTMLSpanElement }>();
  const cards = html("div", { class: "flow-cards" });
  const cardViews = new Map<string, { button: HTMLButtonElement; name: HTMLElement; route: HTMLSpanElement; status: HTMLSpanElement; watchdog: HTMLSpanElement; gate: HTMLSpanElement; ide: HTMLSpanElement }>();

  // Hover, keyboard focus and agent focus only flip attributes: no node moves or resizes.
  const openNeon = (trigger: SVGElement | HTMLButtonElement) => {
    if (!onOpenNeon) return;
    trigger.focus({ preventScroll: true });
    onOpenNeon();
  };
  const activate = (kind: string | null, id: string, trigger: SVGGElement) => {
    if (kind === "project") onSelectProject(id);
    else if (kind === "agent") {
      focusAgent = focusAgent === id ? null : id;
      paintFocus();
      if (id === "neon") openNeon(trigger);
    }
  };
  // Keeps paired quiet Diamond Gates restored to full opacity whenever their project is hovered, focused, or selected.
  function paintDiamondActive(): void {
    for (const [id, gate] of gateViews) {
      const lit = id === lastSelected || hoverId === "project:" + id;
      if (lit) setAttr(gate.group, "data-active", "true"); else gate.group.removeAttribute("data-active");
    }
  }
  // Spotlight: the hovered (or keyboard-focused) node wins over the clicked agent; unrelated traces dim.
  function paintFocus(): void {
    const focus = hoverId ?? (focusAgent && "agent:" + focusAgent);
    if (focus) setAttr(canvas, "data-focus", focus.slice(focus.indexOf(":") + 1)); else canvas.removeAttribute("data-focus");
    for (const link of links.values()) {
      setLinkFlag(link, "data-lit", Boolean(focus && (link.fromKey === focus || link.toKey === focus)));
    }
    for (const id of agentIds) setAttr(nodes.get("agent:" + id)!.group, "aria-pressed", String(id === focusAgent));
    paintDiamondActive();
  }

  let topology = "";
  const topologyKey = (agents: readonly AgentSpec[], projects: readonly ProjectSpec[], listed: readonly ProjectSpec[]) =>
    [agents.map((agent) => (agent.slot === undefined ? agent.id : `${agent.id}@${agent.slot}`)), projects.map((project) => project.id), listed.map((project) => project.id)].join("|");
  /**
   * (Re)builds every lane, project, link, chip and card; only called when the set of agent, drawn project or listed project
   * ids changes. `projects` are drawn on the canvas; every `listed` project gets a narrow-layout card.
   */
  function build(agents: readonly AgentSpec[], projects: readonly ProjectSpec[], listed: readonly ProjectSpec[] = projects): void {
    topology = topologyKey(agents, projects, listed);
    const active = doc.activeElement;
    const oldNodes = [...nodes.keys()];
    const oldCards = [...cardViews.keys()];
    const nodeAt = oldNodes.findIndex((key) => nodes.get(key)!.group === active);
    const cardAt = oldCards.findIndex((key) => cardViews.get(key)!.button === active);
    const chipFocused = chips.get("neon")?.title === active && Boolean(active);
    for (const layer of [conduitLayer, beamLayer, labelLayer, nodeLayer, strip, cards]) clear(layer);
    links.clear(); nodes.clear(); chips.clear(); cardViews.clear(); returnViews.clear(); gateViews.clear(); busGroup = null;
    agentIds = agents.map((agent) => agent.id);
    if (focusAgent && !agentIds.includes(focusAgent)) focusAgent = null;
    hoverId = null;
    const slots = new Map(agents.flatMap((agent) => (agent.slot === undefined ? [] : [[agent.id, agent.slot] as [string, number]])));
    // Sticky slots can leave gaps, so the canvas is sized for the highest slot in use.
    const layout = flowLayout(Math.max(0, ...[...slots.values()].map((slot) => slot + 1)), projects.length);
    baseHeight = layout.height;
    const slotAttr = (id: string): Record<string, string> => (slots.has(id) ? { "data-slot": String(slots.get(id)) } : {});
    setAttr(canvas, "viewBox", `0 0 ${W} ${layout.height}`);
    setAttr(grid, "height", String(layout.height));
    paintAspect(layout.height);
    setAttr(canvas, "aria-label", `Signal flow map: ${agents.length} agents and ${projects.length} projects`);

    // Architectural Dispatch Bus at x = HUB_X (270), plus return-arc and diamond-gate sublayers mounted inside nodeLayer
    // before .flow-node cards so they paint above beams, beneath node cards, and keep the 4 top-level SVG layer groups intact.
    const busTop = AGENT_BOX.claude.y + AGENT_BOX.claude.h / 2;
    // Only the Claude and Codex hubs ride the bus (dynamic lanes use their own left risers), so the spine ends at Codex.
    const busBottom = AGENT_BOX.codex.y + AGENT_BOX.codex.h / 2;
    const busTag = svg("g", { class: "flow-bus-tag" },
      svg("rect", { x: HUB_X - 18, y: busTop - 32, width: 36, height: 16, rx: 3 }),
      svg("text", { x: HUB_X, y: busTop - 20.5, "text-anchor": "middle" }, doc.createTextNode("BUS")));
    busGroup = svg("g", { class: "flow-bus", "data-bus-state": "quiet", "aria-hidden": "true" },
      svg("line", { class: "flow-bus-spine", x1: HUB_X, y1: busTop, x2: HUB_X, y2: busBottom }),
      svg("path", { class: "flow-bus-pulse", d: `M${HUB_X},${busTop} L${HUB_X},${busBottom}`, pathLength: 100 }),
      svg("circle", { class: "flow-bus-node", cx: HUB_X, cy: busTop, r: 2.5 }),
      svg("circle", { class: "flow-bus-node flow-bus-node-mid", cx: HUB_X, cy: AGENT_BOX.neon.y + AGENT_BOX.neon.h / 2, r: 2.5 }),
      svg("circle", { class: "flow-bus-node", cx: HUB_X, cy: AGENT_BOX.codex.y + AGENT_BOX.codex.h / 2, r: 2.5 }),
      busTag);
    const returnLayer = svg("g", { class: "flow-returns", "aria-hidden": "true" });
    const gateLayer = svg("g", { class: "flow-gates", "aria-hidden": "true" });
    nodeLayer.append(busGroup, returnLayer, gateLayer);

    for (const link of linkIds(projects.map((project) => ({ ...project, watchKey: project.id })), agents)) {
      const { id, from, to } = link;
      const project = isProjectLink(link);
      const index = project ? projects.findIndex((room) => room.id === to) : -1;
      const { d, start, end, label: anchor, align } = linkGeometry(from, to, index, layout, slots);
      // Both groups use the same state attributes, and all paths stay mounted across polls.
      const attrs = { class: "flow-link", "data-from": from, "data-to": to, "data-state": "quiet", ...slotAttr(from), ...(!project ? { "data-hub": "true" } : {}) };
      const conduit = svg("g", attrs, svg("path", { d, class: "flow-bed" }), svg("path", { d, class: "flow-trace" }));
      const beam = svg("g", attrs, svg("path", { d, class: "flow-halo" }),
        ...BEAM_LAYERS.map((layer) => svg("path", { d, class: "flow-beam " + layer, pathLength: 100 })),
        svg("circle", { class: "flow-port flow-port-start", cx: start[0], cy: start[1], r: 3.5 }),
        svg("circle", { class: "flow-port flow-port-end", cx: end[0], cy: end[1], r: 3.5 }));
      conduitLayer.append(conduit);
      beamLayer.append(beam);
      const labelBox = svg("rect", { x: anchor[0], y: anchor[1] - PILL_H / 2, width: 0, height: PILL_H, rx: PILL_H / 2 });
      const labelText = svg("text", { x: anchor[0] + PILL_PAD / 2, y: anchor[1] + 3.8 });
      const label = svg("g", { class: "flow-pill", "data-from": from, "data-to": to, hidden: "", ...slotAttr(from) }, labelBox, labelText);
      labelLayer.append(label);
      links.set(id, { fromKey: "agent:" + from, toKey: (project ? "project:" : "agent:") + to, groups: [conduit, beam], label, labelText, labelBox, anchor, align });
      if (project && index >= 0) {
        const ret = watchdogReturnGeometry(from, index, layout, slots);
        const retGroup = svg("g", { class: "flow-return", "data-from": from, "data-to": to, hidden: "" },
          svg("path", { class: "flow-return-path", d: ret.d, pathLength: 100 }),
          svg("path", { class: "flow-return-arrow", d: ret.arrow }));
        returnLayer.append(retGroup);
        returnViews.set(id, retGroup);
      }
    }

    projects.forEach((room, i) => {
      const cy = layout.projectTop + i * layout.step;
      const diamondPath = `M${GATE_X},${cy - GATE_R} L${GATE_X + GATE_R},${cy} L${GATE_X},${cy + GATE_R} L${GATE_X - GATE_R},${cy} Z`;
      const glyph = svg("text", { class: "flow-diamond-glyph", x: GATE_X, y: cy + 3.8, "text-anchor": "middle" });
      const gateGroup = svg("g", { class: "flow-diamond", "data-project": room.id, "data-gate-state": "unknown" },
        svg("path", { class: "flow-diamond-shape", d: diamondPath }),
        svg("circle", { class: "flow-diamond-dot", cx: GATE_X, cy, r: 2.6 }),
        glyph);
      gateLayer.append(gateGroup);
      gateViews.set(room.id, { group: gateGroup, glyph });
    });

    // The halo ring always exists (only its opacity changes), so a running node never changes its bounding box.
    // Extruded 2.5D isometric-style bevels (2.5px, clear inside the 4px halo ring) & outer drop shadow.
    // Square Trace perimeter rect follows the 2.5D shapes so children[0] (halo) and children[1] (box) remain unchanged.
    const nodeGroup = (kind: "agent" | "project", id: string, box: Box, label: string) => {
      const { x, y, w, h } = box;
      return svg("g", { class: "flow-node", "data-kind": kind, "data-id": id, "data-tone": "unknown", tabindex: 0, role: "button", "aria-pressed": "false", "aria-label": label, ...(kind === "agent" ? slotAttr(id) : {}) },
        svg("rect", { class: "flow-node-halo", x: x - 4, y: y - 4, width: w + 8, height: h + 8, rx: 9, "aria-hidden": "true" }),
        svg("rect", { class: "flow-node-box", x, y, width: w, height: h, rx: 6 }),
        svg("path", { class: "flow-node-drop", d: `M${x + 10},${y + h + 4.5} L${x + w + 4.5},${y + h + 4.5} L${x + w + 4.5},${y + 10} L${x + w + 7},${y + 12.5} L${x + w + 7},${y + h + 7} L${x + 12.5},${y + h + 7} Z`, "aria-hidden": "true" }),
        svg("path", { class: "flow-node-depth-b", d: `M${x + 4},${y + h} L${x + w - 1},${y + h} L${x + w + 2.5},${y + h + 2.5} L${x + 6.5},${y + h + 2.5} Z`, "aria-hidden": "true" }),
        svg("path", { class: "flow-node-depth-r", d: `M${x + w},${y + 4} L${x + w + 2.5},${y + 6.5} L${x + w + 2.5},${y + h + 2.5} L${x + w},${y + h - 1} Z`, "aria-hidden": "true" }),
        svg("path", { class: "flow-node-bevel", d: `M${x + 7},${y + 1.5} L${x + w - 7},${y + 1.5}`, "aria-hidden": "true" }),
        svg("rect", { class: "flow-node-trace", x, y, width: w, height: h, rx: 6, pathLength: 100, "aria-hidden": "true" }));
    };
    for (const agent of agents) {
      const box = agentBox(agent.id, agent.slot);
      const group = nodeGroup("agent", agent.id, box, agent.name);
      const status = svg("text", { class: "flow-node-status", x: box.x + 22, y: box.y + 76 });
      // What the agent is doing: a fixed watcher label, capped to the box, so the box never resizes.
      const focus = svg("text", { class: "flow-node-focus", x: box.x + 22, y: box.y + 98 });
      const name = svg("text", { class: "flow-node-name", x: box.x + 22, y: box.y + 52 });
      const title = svg("title");
      const countX = box.x + box.w - COUNT.right - COUNT.w;
      const countText = svg("text", { x: countX + COUNT.w / 2, y: box.y + COUNT.top + 13, "text-anchor": "middle" });
      const count = svg("g", { class: "flow-agent-count", hidden: "", "aria-hidden": "true" },
        svg("rect", { x: countX, y: box.y + COUNT.top, width: COUNT.w, height: COUNT.h, rx: COUNT.h / 2 }), countText);
      const glyph = (AGENT_GLYPH[agent.id] ?? AGENT_GLYPH.extra)(box.x + 19, box.y + 15);
      const railY = box.y + box.h - 7;
      group.append(
        title,
        svg("rect", { class: "flow-node-bar", x: box.x + 3, y: box.y + 8, width: 4, height: box.h - 16, rx: 2 }),
        svg("path", { class: "flow-node-icon", d: glyph, "aria-hidden": "true" }),
        svg("text", { class: "flow-node-role", x: box.x + 36, y: box.y + 26 }, doc.createTextNode(cap(agent.role, MAX_ROLE))),
        name, status, focus, count,
        svg("rect", { class: "flow-node-rail", x: box.x + 14, y: railY, width: box.w - 28, height: 3, rx: 1.5, "aria-hidden": "true" }),
        svg("path", { class: "flow-node-rail-fill", d: `M${box.x + 15.5},${railY + 1.5} L${box.x + box.w - 15.5},${railY + 1.5}`, pathLength: 100, "aria-hidden": "true" }));
      nodeLayer.append(group);
      nodes.set("agent:" + agent.id, { group, status, name, title, focus, count: { badge: count, text: countText } });
    }
    projects.forEach((room, i) => {
      const box = { x: PROJECT.x, y: layout.projectTop + i * layout.step - PROJECT.h / 2, w: PROJECT.w, h: layout.cardH };
      const group = nodeGroup("project", room.id, box, room.name);
      const status = svg("text", { class: "flow-node-status", x: box.x + 30, y: box.y + 56 });
      const name = svg("text", { class: "flow-node-name", x: box.x + 30, y: box.y + 30 });
      const title = svg("title");
      const badgeText = svg("text", { x: box.x + box.w - 34, y: box.y + 24, "text-anchor": "middle" });
      const badge = svg("g", { class: "flow-gate", hidden: "" }, svg("rect", { x: box.x + box.w - 60, y: box.y + 10, width: 52, height: 20, rx: 4 }), badgeText);
      // Third line, below the status and clear of the gate badge; it fits the card height of every layout.
      const ide = svg("text", { class: "flow-project-ide", x: box.x + 30, y: box.y + 72, hidden: "" });
      const accent = svg("rect", { class: "flow-node-accent", x: box.x + 3, y: box.y + 8, width: 3, height: box.h - 16, rx: 1.5, "aria-hidden": "true" });
      const dots = svg("g", { class: "flow-project-dots", "aria-hidden": "true" });
      group.append(title, accent, svg("circle", { class: "flow-node-lamp", cx: box.x + 16, cy: box.y + 25, r: 5 }), name, status, badge, ide, dots);
      nodeLayer.append(group);
      nodes.set("project:" + room.id, { group, status, name, title, extra: { badge, text: badgeText, ide, dots, box, slots } });
    });
    nodeLayer.append(overflowBadge);
    for (const [key, view] of nodes) {
      const kind = view.group.getAttribute("data-kind");
      const id = view.group.getAttribute("data-id")!;
      if (key === "agent:neon" && onOpenNeon) view.group.setAttribute("aria-haspopup", "dialog");
      const touching = [...links.values()].filter((link) => link.fromKey === key || link.toKey === key);
      const enter = () => { for (const link of touching) setLinkFlag(link, "data-hot", true); hoverId = key; paintFocus(); };
      const leave = () => { for (const link of touching) setLinkFlag(link, "data-hot", false); if (hoverId === key) hoverId = null; paintFocus(); };
      view.group.addEventListener("pointerenter", enter);
      view.group.addEventListener("pointerleave", leave);
      view.group.addEventListener("focus", enter);
      view.group.addEventListener("blur", leave);
      view.group.addEventListener("click", () => activate(kind, id, view.group));
      view.group.addEventListener("keydown", (event) => {
        const key = (event as KeyboardEvent).key;
        if (key === "Enter" || key === " ") { event.preventDefault(); activate(kind, id, view.group); }
      });
    }

    for (const agent of agents) {
      const status = html("span", { class: "flow-chip-status" });
      const focus = html("span", { class: "flow-chip-focus", hidden: "" });
      let title: HTMLElement = html("strong", {}, agent.name);
      if (agent.id === "neon" && onOpenNeon) {
        const button = html("button", { type: "button", class: "neon-composer-chip", "aria-haspopup": "dialog" }, agent.name);
        button.addEventListener("click", () => openNeon(button));
        title = button;
      }
      const item = html("li", { class: "flow-chip", "data-agent": agent.id, "data-tone": "unknown", ...slotAttr(agent.id) }, undefined, title, html("span", { class: "flow-chip-role" }, agent.role), status, focus);
      strip.append(item);
      chips.set(agent.id, { item, title, status, focus });
    }
    for (const room of listed) {
      const route = html("span", { class: "flow-card-route" });
      const status = html("span", { class: "flow-card-status" });
      const watchdog = html("span", { class: "flow-card-watchdog", hidden: "" }, "Overdue 5m+");
      const gate = html("span", { class: "flow-card-gate", hidden: "" });
      const ide = html("span", { class: "flow-card-ide", hidden: "" });
      const name = html("strong", {}, room.name);
      const button = html("button", { type: "button", class: "flow-card", "data-project": room.id, "data-tone": "unknown", "aria-pressed": "false" }, undefined,
        html("span", { class: "flow-card-lamp", "aria-hidden": "true" }), name, status, route, watchdog, gate, ide);
      button.addEventListener("click", () => onSelectProject(room.id));
      cards.append(button);
      cardViews.set(room.id, { button, name, route, status, watchdog, gate, ide });
    }
    paintFocus();
    if (nodeAt >= 0) {
      const keys = [...nodes.keys()];
      (nodes.get(keys[focusIndex(keys, oldNodes[nodeAt], nodeAt)])?.group ?? demoButton).focus({ preventScroll: true });
    } else if (cardAt >= 0) {
      const keys = [...cardViews.keys()];
      (cardViews.get(keys[focusIndex(keys, oldCards[cardAt], cardAt)])?.button ?? demoButton).focus({ preventScroll: true });
    } else if (chipFocused) {
      (chips.get("neon")?.title ?? demoButton).focus({ preventScroll: true });
    }
  }
  // The frame holds the header and the canvas at one width; CSS caps it by viewport height through --flow-aspect (W / height).
  const stageFrame = html("div", { class: "flow-stage-frame" }, undefined, stageHead, canvas);
  function paintAspect(height: number): void {
    stageFrame.style?.setProperty("--flow-aspect", (W / height).toFixed(4));
  }
  build(AGENTS, boardRooms());

  const root = html("div", { class: "flow-map-body" }, undefined,
    html("div", { class: "flow-toolbar" }, undefined, pill, overflowChip, motionControls, activeButton, demoButton), banner,
    stepRail, html("div", { class: "flow-stage" }, undefined, stageFrame), quietTray, strip, cards);

  // Beams run only while shown, current and allowed; the attribute alone starts or stops them (CSS).
  function paintMotion(): void {
    const connection = canvas.getAttribute("data-connection");
    const current = connection === "connected" || connection === "demo";
    if (motionOverride) setAttr(canvas, "data-motion-override", "true");
    else canvas.removeAttribute("data-motion-override");
    setAttr(canvas, "data-motion", !parked && !doc.hidden && current && (!reducedMotion || motionOverride) ? "on" : "off");
    setHidden(motionControls, !reducedMotion);
    setAttr(motionButton, "aria-pressed", String(motionOverride));
    setText(motionButton, motionOverride ? "Turn beams off" : "Turn beams on");
    setText(motionNote, motionOverride ? "Beams enabled for this page" : MOTION_NOTE);
  }
  for (const target of [canvas, cards]) setAttr(target, "data-active-only", "true");
  motionQuery?.addEventListener?.("change", (event) => {
    reducedMotion = Boolean((event as MediaQueryListEvent).matches);
    paintMotion();
  });
  doc.addEventListener("visibilitychange", paintMotion);
  motionButton.addEventListener("click", () => {
    motionOverride = !motionOverride;
    paintMotion();
    onMotionOverrideChange?.(motionOverride);
  });
  paintMotion();

  // Ids that were neither running, recent nor gated on the last live paint.
  let liveIdle: ReadonlySet<string> | null = null;
  /**
   * The projects "Active only" leaves off: those neither running, recent nor gated. A stale read keeps the last live choice
   * (its tones are all unknown), so a brief disconnect never rebuilds the canvas. Nothing is left off when the toggle is
   * off, there is no data, or no project qualifies (the map is never blank).
   */
  function hiddenProjects(map: FlowMap): FlowProject[] {
    let idle: FlowProject[];
    if (map.isDemo || (map.connection === "connected" && !map.waitingData)) {
      idle = map.projects.filter((project) => project.tone !== "running" && project.tone !== "recent" && !project.gateCount);
      if (!map.isDemo) liveIdle = new Set(idle.map((project) => project.id));
    } else if (map.connection === "stale" && last?.snapshot) {
      // With no live paint to keep, the last observed links and gates decide.
      const seen = new Set(map.links.filter((link) => isProjectLink(link) && link.state !== "quiet").map((link) => link.to));
      idle = map.projects.filter((project) => (liveIdle ? liveIdle.has(project.id) : !seen.has(project.id) && !project.gateCount));
    } else return [];
    return activeOnly && idle.length < map.projects.length ? idle : [];
  }

  /**
   * Narrow layout: the same projects as the canvas. `focused` is read before the caller changes any attribute that could
   * hide a card; focus on a card being hidden moves first.
   */
  function syncCardsFilter(focused: Element | null): void {
    const hidden = new Set(lastQuietProjects.map((project) => project.id));
    const buttons = [...cardViews.values()].map((view) => view.button);
    const hide = (button: HTMLButtonElement) => hidden.has(button.getAttribute("data-project")!);
    const shown = buttons.filter((button) => !hide(button));
    for (const button of shown) setHidden(button, false);
    if (buttons.some((button) => button === focused && hide(button))) (shown[0] ?? activeButton).focus({ preventScroll: true });
    for (const button of buttons) if (hide(button)) setHidden(button, true);
  }

  /** Keeps the off-canvas chip strip synced with "Active only", rescuing focus before rebuild/hide. */
  function syncQuietTray(focused: Element | null): void {
    const show = lastQuietProjects.length > 0;
    const verifiedQuiet = !lastHasUnknownAgent && lastQuietProjects.every((project) => project.tone === "quiet");
    const heading = verifiedQuiet ? "Quiet projects" : "Inactive projects";
    setText(quietLabel, `${heading} (${lastQuietProjects.length}):`);
    setAttr(quietTray, "aria-label", heading);
    const oldChips = Array.from(quietChips.children) as HTMLButtonElement[];
    const focusedAt = focused ? oldChips.indexOf(focused as HTMLButtonElement) : -1;
    const focusedId = focusedAt >= 0 ? oldChips[focusedAt].getAttribute("data-project") : null;
    const key = lastQuietProjects.map((project) => `${project.id}:${project.name}`).join("|");
    if (key !== lastQuietKey) {
      lastQuietKey = key;
      clear(quietChips);
      for (const project of lastQuietProjects) {
        const chip = html("button", { type: "button", class: "flow-quiet-chip", "data-project": project.id, "aria-pressed": String(project.id === lastSelected) }, project.name);
        chip.addEventListener("click", () => onSelectProject(project.id));
        quietChips.append(chip);
      }
    } else {
      for (const chip of Array.from(quietChips.children)) {
        setAttr(chip, "aria-pressed", String(chip.getAttribute("data-project") === lastSelected));
      }
    }
    if (focusedAt >= 0) {
      if (show) {
        const newChips = Array.from(quietChips.children) as HTMLButtonElement[];
        const newIds = newChips.map((chip) => chip.getAttribute("data-project") ?? "");
        const nextIdx = focusedId !== null ? focusIndex(newIds, focusedId, focusedAt) : 0;
        (newChips[nextIdx] ?? activeButton).focus({ preventScroll: true });
      } else {
        activeButton.focus({ preventScroll: true });
      }
    }
    setHidden(quietTray, !show);
  }

  // A page-only view toggle; no choice is stored. The last map is repainted, so the canvas gains or drops projects at once.
  activeButton.addEventListener("click", () => {
    activeOnly = !activeOnly;
    setAttr(activeButton, "aria-pressed", String(activeOnly));
    for (const target of [canvas, cards]) if (activeOnly) setAttr(target, "data-active-only", "true"); else target.removeAttribute("data-active-only");
    if (lastMap) paint(lastMap, lastSelected);
  });

  demoButton.addEventListener("click", () => {
    demo = !demo;
    demoButton.setAttribute("aria-pressed", String(demo));
    setHidden(banner, !demo);
    onDemoChange?.(demo);
    if (last && !parked) paint(flowMapModel(last.connection, last.snapshot, last.now, { demo, slotMap }), last.selected);
  });

  function paint(map: FlowMap, selected: string): void {
    lastMap = map;
    lastQuietProjects = hiddenProjects(map);
    const off = new Set(lastQuietProjects.map((project) => project.id));
    const drawn = map.projects.filter((project) => !off.has(project.id));
    // A focused project (node or card) that leaves the canvas hands focus to its own chip.
    const before = doc.activeElement;
    const leaving = before ? [...off].find((id) => nodes.get("project:" + id)?.group === before || cardViews.get(id)?.button === before) : undefined;
    if (topologyKey(map.agents, drawn, map.projects) !== topology) build(map.agents, drawn, map.projects);
    const focused = doc.activeElement;
    paintOverflow(map);
    setAttr(canvas, "data-connection", map.isDemo ? "demo" : map.connection);
    setAttr(pill, "data-state", map.isDemo ? "demo" : map.connection);
    setText(summary, map.summary);
    for (const stage of map.stages) {
      const view = stageViews.get(stage.id);
      if (!view) continue;
      setAttr(view.item, "data-stage-state", stage.state);
      setAttr(view.item, "title", `${stage.label}: ${stage.value}`);
      setText(view.value, stage.value);
    }
    paintMotion();
    const current = map.isDemo || (map.connection === "connected" && !map.waitingData);
    lastHasUnknownAgent = map.agents.some((agent) => agent.tone === "unknown");
    if (busGroup) {
      const hubLinks = map.links.filter((link) => !isProjectLink(link) && link.from === "neon" && (link.to === "claude" || link.to === "codex"));
      const busState = current && hubLinks.some((link) => link.state === "running") ? "running"
        : hubLinks.some((link) => link.state === "recent") ? "recent" : "quiet";
      setAttr(busGroup, "data-bus-state", busState);
    }
    for (const link of map.links) {
      const view = links.get(link.id);
      if (!view) continue;
      for (const group of view.groups) setAttr(group, "data-state", link.state);
      // The model sets watchdog only on a running link of connected (or preview) data.
      setLinkFlag(view, "data-watchdog", link.watchdog === true);
      const retGroup = returnViews.get(link.id);
      if (retGroup) setHidden(retGroup, !(current && link.state === "running" && link.watchdog === true));
      const times = link.workers ? `×${link.workers} · ` : "";
      const text = view.align !== "none" && link.state === "running" && link.label ? times + timedCap(link.label, link.elapsedMs, MAX_PILL - times.length) : "";
      setText(view.labelText, text);
      setHidden(view.label, !text);
      setAttr(view.label, "data-watchdog", String(Boolean(text && link.watchdog)));
      if (text) {
        const width = Math.round(text.length * PILL_CHAR + PILL_PAD);
        const x = view.align === "end" ? view.anchor[0] - width : view.anchor[0];
        setAttr(view.labelBox, "width", String(width));
        setAttr(view.labelBox, "x", String(x));
        setAttr(view.labelText, "x", String(x + PILL_PAD / 2));
      }
    }
    for (const agent of map.agents) {
      const view = nodes.get("agent:" + agent.id)!;
      const focus = agent.focus ? timedCap(agent.focus, agent.elapsedMs, MAX_FOCUS) : "";
      const watchdog = String(Boolean(focus && agent.watchdog));
      setAttr(view.group, "data-tone", agent.tone);
      setAttr(view.group, "data-watchdog", watchdog);
      const times = agent.workers ? `×${agent.workers}` : "";
      const status = times ? `${agent.statusText} · ${times}` : agent.statusText;
      const described = [`${agent.name}, ${agent.role}: ${status}`, focus].filter(Boolean).join(". ");
      setAttr(view.group, "aria-label", described);
      setText(view.title, described);
      // A core agent's name follows the observed model; the box size never depends on it.
      const box = agentBox(agent.id, agent.slot);
      const name = cap(agent.name, EFFORT_SUFFIX.test(agent.name) ? MAX_EFFORT_NAME : MAX_NAME);
      if (name.length > MAX_NAME) setAttr(view.name, "data-long", "true"); else view.name.removeAttribute("data-long");
      fitText(view.name, name, box.w - 36);
      setText(view.status, agent.statusText);
      setText(view.focus!, focus);
      // Parallel runs replace the project count in the header pill; the status line still names the projects.
      const badge = times || (agent.count ? String(agent.count) : "");
      const width = times ? Math.max(COUNT.w, times.length * COUNT_CHAR + COUNT_PAD) : COUNT.w;
      const x = box.x + box.w - COUNT.right - width;
      setAttr(view.count!.badge.children[0], "x", String(x));
      setAttr(view.count!.badge.children[0], "width", String(width));
      setAttr(view.count!.text, "x", String(x + width / 2));
      setText(view.count!.text, badge);
      setHidden(view.count!.badge, !badge);
      const chip = chips.get(agent.id)!;
      setText(chip.title, agent.name);
      setAttr(chip.item, "data-tone", agent.tone);
      setAttr(chip.item, "data-watchdog", watchdog);
      setText(chip.status, status);
      setText(chip.focus, focus);
      setHidden(chip.focus, !focus);
    }
    const shortName = new Map(map.agents.map((agent) => [agent.id, agent.short]));
    for (const project of map.projects) {
      // No node when the project is off the canvas; its card and chip still follow the data.
      const view = nodes.get("project:" + project.id);
      const isSelected = String(project.id === selected);
      const partial = Boolean(map.partialProjects?.includes(project.id));
      const overflowWatchdog = Boolean(map.overflowWatchdogProjects?.includes(project.id));
      const gateState = projectGateState(project, map.links, current, { partial, overflowWatchdog });
      const gate = gateViews.get(project.id);
      if (gate) {
        setAttr(gate.group, "data-gate-state", gateState);
        const glyph = gateState === "watchdog" ? "!"
          : gateState === "pending" ? (project.gateCount > 9 ? "!" : String(project.gateCount))
          : gateState === "clear" ? "✓" : "";
        setText(gate.glyph, glyph);
      }
      const watchdogNote = gateState === "watchdog" ? "Over 5 minutes" : "";
      const gates = project.gateCount ? `${project.gateCount} pending ${project.gateCount === 1 ? "gate" : "gates"}` : "";
      const described = [project.name, project.shortStatus, watchdogNote, gates, project.ideLabel].filter(Boolean).join(", ");
      if (view) {
        setAttr(view.group, "data-tone", project.tone);
        setAttr(view.group, "data-watchdog", String(gateState === "watchdog"));
        setAttr(view.group, "aria-pressed", isSelected);
        setAttr(view.group, "aria-label", described);
        setText(view.title, described);
        // The gate pill occupies the card's right edge (52px + 8px inset); keep the title clear of it.
        fitText(view.name, cap(project.name, 20), project.gateCount > 0 ? PROJECT.w - 94 : PROJECT.w - 42);
        // The full status stays in the title and aria-label; the drawn line is squeezed to the card.
        fitText(view.status, project.shortStatus, PROJECT.w - 42, STATUS_CHAR);
        setText(view.extra!.text, project.gateCount ? `${project.gateCount} ${project.gateCount === 1 ? "gate" : "gates"}` : "");
        setHidden(view.extra!.badge, !gates);
        setHidden(view.extra!.ide, !project.ideLabel);
        const besideDots = project.activeAgents.length > 0 && view.extra!.box.h < SHORT_CARD;
        fitText(view.extra!.ide, cap(project.ideLabel ?? "", besideDots ? MAX_IDE_BESIDE_DOTS : MAX_IDE), PROJECT.w - 38, IDE_CHAR);
        paintDots(view.extra!, project.activeAgents);
      }
      const card = cardViews.get(project.id)!;
      setText(card.name, project.name);
      setAttr(card.button, "data-tone", project.tone);
      setAttr(card.button, "data-watchdog", String(gateState === "watchdog"));
      setAttr(card.button, "aria-pressed", isSelected);
      setText(card.status, project.shortStatus);
      const route = project.activeAgents.map((id) => shortName.get(id) ?? id);
      setText(card.route, route.length ? route.join(" + ") + " → " + project.name : "");
      setHidden(card.watchdog, gateState !== "watchdog");
      setText(card.gate, gates);
      setHidden(card.gate, !gates);
      setText(card.ide, project.ideLabel ?? "");
      setHidden(card.ide, !project.ideLabel);
    }
    lastSelected = selected;
    paintDiamondActive();
    syncCardsFilter(focused);
    syncQuietTray(focused);
    if (leaving !== undefined) (Array.from(quietChips.children) as HTMLButtonElement[]).find((chip) => chip.getAttribute("data-project") === leaving)?.focus({ preventScroll: true });
  }

  /** One dot per agent running on a project, right to left from the card's corner; redrawn only when that set changes. */
  function paintDots({ dots, box, slots }: NonNullable<NodeView["extra"]>, active: readonly AgentId[]): void {
    const key = active.join(",");
    if ((dots.getAttribute("data-agents") ?? "") === key) return;
    setAttr(dots, "data-agents", key);
    clear(dots);
    dots.append(...active.map((id, i) => svg("circle", { cx: box.x + box.w - 14 - i * DOT_STEP, cy: box.y + box.h - 12, r: 3, "data-agent": id,
      ...(slots.has(id) ? { "data-slot": String(slots.get(id)) } : {}) })));
  }

  /** Lanes beyond the drawn ones: a badge under the agent column and a toolbar chip (also the narrow layout's). */
  function paintOverflow(map: FlowMap): void {
    const more = map.overflowLanes;
    const text = more ? `+${more.count} more ${more.count === 1 ? "lane" : "lanes"}` : "";
    const lowest = Math.max(0, ...map.agents.map((agent) => agent.slot ?? 0));
    const y = LANE.top + lowest * LANE.step + LANE.h + OVERFLOW.gap;
    const height = more ? Math.max(baseHeight, y + OVERFLOW.h + OVERFLOW.gap) : baseHeight;
    setAttr(canvas, "viewBox", `0 0 ${W} ${height}`);
    setAttr(grid, "height", String(height));
    paintAspect(height);
    setHidden(overflowBadge, !more);
    setHidden(overflowChip, !more);
    setText(overflowChip, text);
    setText(overflowText, text);
    setText(overflowTitle, more?.summary ?? "");
    if (!more) {
      for (const [node, name] of [[overflowChip, "title"], [overflowChip, "aria-label"], [pill, "title"]] as const) node.removeAttribute(name);
      return;
    }
    setAttr(overflowBox, "y", String(y));
    setAttr(overflowText, "y", String(y + OVERFLOW.h / 2 + 4));
    setAttr(overflowChip, "title", more.summary);
    setAttr(overflowChip, "aria-label", more.summary);
    setAttr(pill, "title", more.summary);
  }

  /** Writes SVG text, compressed only when wider than `width`; `perChar` estimates it where it cannot be measured. */
  function fitText(node: SVGTextElement, text: string, width: number, perChar = NAME_CHAR): void {
    if (node.textContent === text && node.getAttribute("data-fit-w") === String(width)) return;
    setAttr(node, "data-fit-w", String(width));
    setText(node, text);
    node.removeAttribute("textLength");
    const natural = node.getComputedTextLength?.() || text.length * perChar;
    if (natural > width) {
      setAttr(node, "textLength", String(width));
      setAttr(node, "lengthAdjust", "spacingAndGlyphs");
    }
  }

  return {
    root,
    get demo() { return demo; },
    render(connection, snapshot, now, selected) {
      last = { connection, snapshot, now, selected };
      parked = false;
      paint(flowMapModel(connection, snapshot, now, { demo, slotMap }), selected);
    },
    stopMotion() {
      parked = true;
      paintMotion();
    },
  };
}
