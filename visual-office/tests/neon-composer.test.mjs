import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import ts from "typescript";
import { boardRooms } from "../src/board-model.ts";
import { focusIndex } from "../src/event-feed.ts";
import { createFlowMap } from "../src/flow-map.ts";
import { NEON_PRESETS, buildNeonCommand, createNeonComposer } from "../src/neon-composer.ts";
import { officeSnapshot } from "../src/office-snapshot.ts";
import { roomsFor, watchKeys } from "../src/office-rooms.ts";

const METADATA = [
  ["alpha", "Alpha", "Projects\\Alpha", "Alpha"],
  ["beta", "Beta", "Projects\\Beta", "Beta"],
  ["gamma", "Gamma", "LocalAI\\Gamma", "Gamma"],
  ["delta", "Delta", "Projects\\Delta", "Delta"],
  ["epsilon", "Epsilon", "Projects\\Epsilon", "Epsilon"],
  ["relay", "RelayDock", "RelayDock", "RelayDock"],
];
function snap(gates = {}) {
  const now = Date.parse("2026-12-02T08:00:00Z");
  const projects = Object.fromEntries(watchKeys.map((id) => [id, {
    claude: { active: false }, agents: [], delegations: [],
    ...(Object.hasOwn(gates, id) ? { sharedBrain: { status: "Waiting", gates: gates[id] } } : {}),
  }]));
  const catalog = METADATA.map(([id, name, path, brain]) => ({ id, name, root: "G:\\Workspaces\\" + path, brain }));
  const result = officeSnapshot({ observedAt: new Date(now).toISOString(), projects, catalog, replaceCatalog: true, brainRoot: "G:\\Workspaces\\brain-fixture" }, now);
  assert.ok(result);
  return result;
}
const build = (patch = {}) => buildNeonCommand({ projectId: "alpha", preset: "custom", instruction: "", snapshot: snap(), connection: "connecting", ...patch });

test("brief format and metadata are exact for all six watched projects", () => {
  for (const [projectId, name, path, brain] of METADATA) {
    assert.equal(build({ projectId, instruction: "Read current state" }), [
      `[Project: ${name} · G:\\Workspaces\\${path}]`,
      `Shared Brain: handoffs/${brain}.md · projects/${brain}.md`,
      "Request: Read current state",
    ].join("\n"));
  }
  for (const projectId of ["unassigned", "unknown", "", "RELAY", "constructor", "__proto__"]) {
    assert.equal(build({ projectId, instruction: "Has content" }), null, projectId);
  }
});

test("presets supply their exact prompt only when the sanitized instruction is empty", () => {
  assert.deepEqual(NEON_PRESETS, {
    survey: { label: "Explore", prompt: "Survey the current state and outline a short plan before changing anything." },
    fix: { label: "Fix bug", prompt: "Reproduce the bug, find the root cause and propose a minimal fix." },
    audit: { label: "Audit", prompt: "Independently review risks, security and verification gaps." },
    custom: { label: "Custom", prompt: "" },
  });
  for (const [preset, { prompt }] of Object.entries(NEON_PRESETS)) {
    assert.equal(build({ preset, instruction: " \x00\x1f\t\n " })?.split("\n").at(-1) ?? null, prompt ? `Request: ${prompt}` : null);
    assert.equal(build({ preset, instruction: "Custom request" }).split("\n").at(-1), "Request: Custom request");
  }
});

test("sanitization preserves tabs and newlines, trims, and caps the cleaned text without splitting an emoji", () => {
  const controls = Array.from({ length: 32 }, (_, code) => String.fromCharCode(code)).join("").replace(/[\t\n]/g, "");
  assert.ok(build({ instruction: ` \n${controls}Check\tit\r\nLine 2${controls}\t ` }).endsWith("Request: Check\tit\nLine 2"));
  assert.ok(build({ instruction: ` ${controls}${"a".repeat(1200)}b ` }).endsWith(`Request: ${"a".repeat(1200)}`));
  assert.ok(build({ instruction: `${"a".repeat(1199)}🙂b` }).endsWith(`Request: ${"a".repeat(1199)}`));
  assert.ok(build({ instruction: `${"a".repeat(1198)}🙂b` }).endsWith(`Request: ${"a".repeat(1198)}🙂`));
});

test("DEL, C1 and bidi controls are removed inside instructions", () => {
  const c1 = Array.from({ length: 32 }, (_, code) => String.fromCharCode(0x80 + code)).join("");
  const bidi = "\u061c\u200e\u200f\u202a\u202b\u202c\u202d\u202e\u2066\u2067\u2068\u2069";
  assert.equal(build({ instruction: `Check\x7f${c1} it\tA${bidi}\nB` }), build({ instruction: "Check it\tA\nB" }));
});

test("only a connected snapshot contributes the selected project's current gates", () => {
  const snapshot = snap({ alpha: ["Awaiting approval", "Awaiting check"], epsilon: ["Other"], gamma: [], relay: null });
  const command = { snapshot, instruction: "Read current state" };
  const withoutGates = build({ instruction: command.instruction });
  assert.equal(build({ ...command, connection: "connected" }), withoutGates.replace("Request:", "Pending gates: Awaiting approval; Awaiting check\nRequest:"));
  for (const connection of ["stale", "unavailable", "connecting", "demo"]) {
    assert.equal(build({ ...command, connection }), withoutGates);
  }
  for (const [projectId, source] of [["alpha", snap()], ["beta", snapshot], ["gamma", snapshot], ["relay", snapshot]]) {
    assert.equal(build({ ...command, projectId, snapshot: source, connection: "connected" }), build({ ...command, projectId, snapshot: snap() }));
  }
});

function fakeDom() {
  const doc = { activeElement: null, hidden: false, addEventListener() {} };
  const descendants = (node) => [node, ...(node.children ?? []).flatMap(descendants)];
  const make = (tag) => ({
    tag, attrs: {}, children: [], listeners: {}, text: "", value: "", open: false, disabled: false, parent: null,
    setAttribute(name, value) { this.attrs[name] = String(value); },
    getAttribute(name) { return this.attrs[name] ?? null; },
    removeAttribute(name) { delete this.attrs[name]; },
    get id() { return this.getAttribute("id"); },
    get hidden() { return this.getAttribute("hidden") !== null; },
    set hidden(value) { if (value) this.setAttribute("hidden", ""); else this.removeAttribute("hidden"); },
    get isConnected() { return this === doc.body || Boolean(this.parent?.isConnected); },
    append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } },
    insertBefore(node, sibling) {
      node.remove();
      node.parent = this;
      this.children.splice(sibling ? this.children.indexOf(sibling) : this.children.length, 0, node);
    },
    remove() {
      if (!this.parent) return;
      this.parent.children.splice(this.parent.children.indexOf(this), 1);
      this.parent = null;
      if (doc.activeElement === this) doc.activeElement = doc.body;
    },
    addEventListener(type, fn) { this.listeners[type] = fn; },
    emit(type, patch = {}) {
      const event = { target: this, defaultPrevented: false, preventDefault() { this.defaultPrevented = true; }, ...patch };
      for (let node = this; node; node = type === "keydown" ? node.parent : null) node.listeners[type]?.(event);
      return event;
    },
    focus() {
      if (doc.activeElement === this) return;
      doc.activeElement?.emit("blur");
      doc.activeElement = this;
      this.emit("focus");
    },
    showModal() {
      assert.ok(this.isConnected);
      this.open = true;
      descendants(this).find((node) => node.getAttribute?.("autofocus") === "")?.focus();
    },
    close() { this.open = false; },
    get textContent() { return this.text + this.children.map((node) => node.textContent).join(""); },
    set textContent(text) { this.text = String(text); this.children = []; },
    set innerHTML(_) { assert.fail("markup assignment"); },
    set outerHTML(_) { assert.fail("markup assignment"); },
    insertAdjacentHTML() { assert.fail("markup assignment"); },
  });
  doc.createElement = make;
  doc.createElementNS = (_, tag) => make(tag);
  doc.createTextNode = (text) => ({ textContent: text });
  doc.body = make("body");
  return { doc, find: (predicate, root = doc.body) => descendants(root).filter(predicate) };
}

function setup(writeClipboard = async () => true) {
  const { doc, find } = fakeDom();
  const trigger = doc.createElement("button");
  const fallback = doc.createElement("button");
  doc.body.append(trigger, fallback);
  trigger.focus();
  const composer = createNeonComposer(writeClipboard, doc, fallback);
  const attr = (name, value) => find((node) => node.getAttribute?.(name) === value)[0];
  const tag = (name) => find((node) => node.tag === name)[0];
  return {
    doc, find, attr, trigger, fallback, composer, dialog: tag("dialog"), textarea: tag("textarea"), preview: tag("pre"),
    status: attr("role", "status"), copy: attr("class", "neon-composer-copy"),
    project: (id) => attr("data-neon-project", id), preset: (id) => attr("data-neon-preset", id),
  };
}

test("Board and Composer keep catalog order and focus the same project or its neighbor", () => {
  const first = { id: "first", name: "First", brain: "First" };
  const second = { id: "second", name: "Second", brain: "Second" };
  const snapshot = (catalog) => ({ ...snap(), catalog, replaceCatalog: undefined });
  const { composer, find, project, doc } = setup();
  composer.open("alpha");

  // Run the Board's real sync function in isolation so the app and live poll are not mounted.
  const board = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8");
  const start = board.indexOf("function syncProjects()");
  const { outputText } = ts.transpileModule(board.slice(start, board.indexOf("\nfunction select(", start)),
    { compilerOptions: { target: ts.ScriptTarget.ESNext } });
  const boardDoc = fakeDom().doc;
  const roomsBox = boardDoc.createElement("nav");
  boardDoc.body.append(roomsBox);
  const navButtons = new Map();
  const addNavButton = ({ id }) => {
    const button = boardDoc.createElement("button");
    button.setAttribute("data-room", id);
    roomsBox.append(button);
    navButtons.set(id, button);
  };
  const projects = boardRooms();
  projects.forEach(addNavButton);
  const feed = { snapshot: null };
  const syncBoard = runInNewContext(outputText + "\nsyncProjects", {
    boardRooms, roomsFor, focusIndex, feed, projects, projectIds: [...watchKeys], selected: "alpha",
    document: boardDoc, addNavButton, navButtons, roomsBox,
  });
  const update = (catalog) => {
    const current = snapshot(catalog);
    feed.snapshot = current;
    syncBoard();
    composer.update(current, "connected");
    const expected = [...watchKeys, ...catalog.map(({ id }) => id)];
    assert.deepEqual(roomsBox.children.map((node) => node.getAttribute("data-room")), expected);
    assert.deepEqual(find((node) => node.getAttribute?.("data-neon-project")).map((node) => node.getAttribute("data-neon-project")), expected);
  };
  update([first, second]);
  navButtons.get("second").focus();
  project("second").focus();
  update([second, first]);
  assert.equal(boardDoc.activeElement, navButtons.get("second"));
  assert.equal(doc.activeElement, project("second"));
  update([first]);
  assert.equal(boardDoc.activeElement, navButtons.get("first"));
  assert.equal(doc.activeElement, project("first"));
});

test("composer opens as a labelled native modal, preselects the board project, and handles dismissal and focus", () => {
  const { doc, find, attr, trigger, composer, dialog, textarea, preview, copy, project, preset } = setup();
  assert.equal(dialog.open, false);
  composer.open("epsilon");
  assert.equal(dialog.open, true);
  assert.equal(dialog.getAttribute("aria-modal"), "true");
  assert.equal(attr("id", dialog.getAttribute("aria-labelledby")).textContent, "Neon Composer");
  assert.equal(attr("id", dialog.getAttribute("aria-describedby")).textContent, "Build a standard command to paste (Ctrl+V) into the Neon chat you already have open — it never opens a new session.");
  assert.equal(attr("for", textarea.id).textContent, "Request");
  assert.equal(attr("id", preview.getAttribute("aria-labelledby")).textContent, "Preview");
  assert.equal(doc.activeElement, textarea);
  assert.deepEqual(find((node) => node.getAttribute?.("data-neon-project") != null).map((node) => node.textContent), METADATA.map((row) => row[1]));
  for (const [id] of METADATA) assert.equal(project(id).getAttribute("aria-pressed"), String(id === "epsilon"));
  for (const id of Object.keys(NEON_PRESETS)) assert.equal(preset(id).getAttribute("aria-pressed"), String(id === "custom"));
  assert.equal(copy.disabled, true);
  assert.match(preview.textContent, /^Type a request or pick a preset/);

  dialog.emit("pointerdown", { target: textarea });
  dialog.emit("click");
  assert.equal(dialog.open, true, "dragging from the panel onto the backdrop does not dismiss");
  dialog.emit("pointerdown");
  dialog.emit("click");
  assert.equal(dialog.open, false);
  assert.equal(doc.activeElement, trigger);

  composer.open("relay");
  assert.equal(project("relay").getAttribute("aria-pressed"), "true");
  assert.equal(dialog.emit("cancel").defaultPrevented, true, "native Escape cancel is handled");
  assert.equal(dialog.open, false);
  assert.equal(doc.activeElement, trigger);

  composer.open("alpha");
  find((node) => node.tag === "button" && node.textContent === "Close")[0].emit("click");
  assert.equal(dialog.open, false);
  assert.equal(doc.activeElement, trigger);
});

test("closing restores focus to the board trigger if the opener is hidden or detached", () => {
  const { doc, trigger, fallback, composer, dialog } = setup();
  const svgTrigger = doc.createElementNS("http://www.w3.org/2000/svg", "g");
  doc.body.append(svgTrigger);
  for (const [opener, hide] of [
    [trigger, () => { trigger.offsetParent = null; }],
    [svgTrigger, () => { svgTrigger.getBoundingClientRect = () => ({ width: 0, height: 0 }); }],
    [trigger, () => { delete trigger.offsetParent; trigger.parent = null; }],
  ]) {
    opener.focus();
    composer.open("epsilon");
    hide();
    dialog.emit("cancel");
    assert.equal(doc.activeElement, fallback);
  }
});

test("polls update badges and exact preview without replacing the draft, caret, focus or project choice", () => {
  const { doc, composer, textarea, preview, project, preset } = setup();
  const live = snap({ gamma: ["Wait A", "Wait B"], epsilon: ["Wait Epsilon"] });
  composer.update(live, "connected");
  composer.open("epsilon");
  assert.equal(project("epsilon").children[0].textContent, "1 pending gate");
  project("gamma").emit("click");
  preset("fix").emit("click");
  assert.match(preview.textContent, /Pending gates: Wait A; Wait B\nRequest: Reproduce the bug/);
  textarea.value = "<img src=x onerror=alert(1)>\nLine 2";
  textarea.selectionStart = 4;
  textarea.selectionEnd = 9;
  textarea.emit("input");
  for (const [snapshot, connection, badge] of [[live, "stale", ""], [live, "unavailable", ""], [live, "connecting", ""], [snap({ gamma: ["Wait new"] }), "connected", "1 pending gate"]]) {
    composer.update(snapshot, connection);
    assert.equal(project("gamma").children[0].hidden, !badge);
    assert.equal(project("gamma").children[0].textContent, badge);
    assert.equal(project("gamma").getAttribute("aria-pressed"), "true");
    assert.equal(preset("fix").getAttribute("aria-pressed"), "true");
    assert.equal(doc.activeElement, textarea);
    assert.deepEqual([textarea.selectionStart, textarea.selectionEnd], [4, 9]);
    assert.equal(preview.textContent, build({ snapshot, connection, projectId: "gamma", preset: "fix", instruction: textarea.value }));
    assert.match(preview.textContent, /<img src=x onerror=alert\(1\)>\nLine 2$/);
    assert.equal(preview.children.length, 0);
  }
  assert.equal(project("epsilon").children[0].hidden, true);
});

test("only explicit copy actions write the exact preview and announce success or failure", async () => {
  const writes = [];
  const { doc, composer, textarea, preview, copy, status, preset } = setup(async (text) => {
    writes.push(text);
    if (writes.length === 3) throw new Error("Clipboard permission refused");
    return writes.length === 1;
  });
  composer.open("epsilon");
  assert.equal(textarea.emit("keydown", { key: "Enter", ctrlKey: true }).defaultPrevented, true);
  copy.emit("click");
  assert.deepEqual(writes, []);
  preset("audit").emit("click");
  composer.update(snap({ epsilon: ["Awaiting approval"] }), "connected");
  for (const patch of [{ key: "Enter" }, { key: "Enter", ctrlKey: true, isComposing: true }, { key: "Enter", ctrlKey: true, repeat: true }]) textarea.emit("keydown", patch);
  assert.deepEqual(writes, []);

  assert.equal(copy.disabled, false);
  const expected = preview.textContent;
  assert.equal(textarea.emit("keydown", { key: "Enter", ctrlKey: true }).defaultPrevented, true);
  assert.deepEqual(writes, [expected]);
  await Promise.resolve();
  assert.equal(status.textContent, "Copied — paste Ctrl+V into Neon chat");
  assert.equal(doc.activeElement, textarea);
  copy.emit("click");
  await Promise.resolve();
  assert.equal(status.textContent, "Copy failed");
  copy.emit("click");
  await Promise.resolve();
  assert.equal(status.textContent, "Copy failed");
  assert.deepEqual(writes, [expected, expected, expected]);
});

test("a late clipboard result cannot display feedback for an edited or reopened brief", async () => {
  let resolve;
  const { composer, dialog, textarea, status, copy, preset } = setup(() => new Promise((done) => { resolve = done; }));
  composer.update(snap(), "connected");
  composer.open("epsilon");
  preset("survey").emit("click");
  copy.emit("click");
  textarea.value = "New request";
  textarea.emit("input");
  resolve(true);
  await Promise.resolve();
  assert.equal(status.textContent, "");
  copy.emit("click");
  dialog.emit("cancel");
  composer.open("relay");
  resolve(true);
  await Promise.resolve();
  assert.equal(textarea.value, "");
  assert.equal(copy.disabled, true);
  assert.equal(status.textContent, "");
});

test("project and preset buttons support Ctrl+Enter and Meta+Enter while the dialog is open", () => {
  const writes = [];
  const { composer, dialog, copy, preview, project, preset } = setup(async (text) => { writes.push(text); return true; });
  const ctrlEnter = { key: "Enter", ctrlKey: true };
  composer.update(snap(), "connected");
  composer.open("epsilon");
  project("beta").focus();
  project("beta").emit("click");
  project("beta").emit("keydown", ctrlEnter);
  assert.equal(copy.disabled, true);
  assert.deepEqual(writes, []);
  preset("fix").focus();
  preset("fix").emit("click");
  assert.equal(preset("fix").emit("keydown", ctrlEnter).defaultPrevented, true);
  assert.deepEqual(writes, [preview.textContent]);
  project("relay").focus();
  project("relay").emit("click");
  assert.equal(project("relay").emit("keydown", ctrlEnter).defaultPrevented, true);
  assert.equal(writes[1], preview.textContent);
  assert.notEqual(writes[0], writes[1]);
  assert.equal(project("relay").emit("keydown", { key: "Enter", metaKey: true }).defaultPrevented, true);
  assert.equal(writes[2], preview.textContent);
  dialog.emit("cancel");
  assert.equal(project("relay").emit("keydown", ctrlEnter).defaultPrevented, false);
  assert.equal(writes.length, 3);
});

test("a late clipboard rejection cannot run the fallback or overwrite the newer copy feedback", async () => {
  // Run the real clipboard helper in isolation because importing the board mounts the whole app.
  const board = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8");
  const start = board.indexOf("const copyTimers");
  const helper = board.slice(start, board.indexOf("\nfor (const button of copyButtons)", start));
  const { outputText } = ts.transpileModule(helper, { compilerOptions: { target: ts.ScriptTarget.ESNext } });
  const fallbacks = [];
  let rejectFirst;
  let clipboard;
  let selectedText;
  const writeClipboard = runInNewContext(`${outputText}\nwriteClipboard`, {
    navigator: { clipboard: { writeText(text) {
      if (text.endsWith("Old")) return new Promise((_, reject) => { rejectFirst = reject; });
      if (text.endsWith("Fallback")) return Promise.reject(new Error("Clipboard permission refused"));
      clipboard = text;
      return Promise.resolve();
    } } },
    document: {
      querySelector: () => null,
      body: { append() {} },
      execCommand(command) { fallbacks.push(command); clipboard = selectedText; return true; },
    },
    el: () => ({ select() { selectedText = this.value; }, remove() {} }),
  });
  const writes = [];
  const { composer, textarea, preview, copy, status } = setup((text) => {
    const write = writeClipboard(text);
    writes.push(write);
    return write;
  });
  composer.update(snap(), "connected");
  composer.open("epsilon");
  for (const value of ["Old", "New"]) {
    textarea.value = value;
    textarea.emit("input");
    copy.emit("click");
  }
  const latest = preview.textContent;
  assert.equal(await writes[1], true);
  rejectFirst(new Error("Clipboard permission refused"));
  assert.equal(await writes[0], false);
  assert.deepEqual(fallbacks, []);
  assert.equal(clipboard, latest);
  assert.match(status.textContent, /^Copied/);

  textarea.value = "Fallback";
  textarea.emit("input");
  copy.emit("click");
  assert.equal(await writes[2], true);
  assert.deepEqual(fallbacks, ["copy"]);
  assert.equal(clipboard, preview.textContent);
});

test("Neon click, Enter, and Space open the same composer while preserving spotlight toggles", () => {
  const { doc, attr, composer, dialog, textarea, project } = setup();
  const selected = [];
  const map = createFlowMap((id) => selected.push(id), doc, undefined, () => composer.open("beta"));
  doc.body.append(map.root);
  const neon = attr("data-id", "neon");
  const claude = attr("data-id", "claude");
  const svg = attr("class", "flow-svg");
  assert.equal(neon.getAttribute("aria-haspopup"), "dialog");
  for (const [type, patch, pressed] of [["click", {}, "true"], ["keydown", { key: "Enter" }, "false"], ["keydown", { key: " " }, "true"]]) {
    if (type === "keydown") neon.focus();
    assert.equal(neon.emit(type, patch).defaultPrevented, type === "keydown");
    assert.equal(neon.getAttribute("aria-pressed"), pressed);
    assert.equal(dialog.open, true);
    assert.equal(doc.activeElement, textarea);
    assert.equal(project("beta").getAttribute("aria-pressed"), "true");
    dialog.emit("cancel");
    assert.equal(doc.activeElement, neon);
    assert.equal(svg.getAttribute("data-focus"), "neon");
  }
  attr("class", "neon-composer-chip").emit("click");
  assert.equal(dialog.open, true, "narrow map has a native button as well");
  dialog.emit("cancel");
  assert.equal(doc.activeElement, attr("class", "neon-composer-chip"));
  claude.emit("click");
  assert.equal(claude.getAttribute("aria-pressed"), "true");
  assert.equal(dialog.open, false);
  attr("data-id", "relay").emit("click");
  assert.deepEqual(selected, ["relay"]);
});

test("composer uses the existing read-only telemetry and clipboard path without markup or side-effect APIs", () => {
  const source = (name) => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
  const composer = source("neon-composer.ts");
  assert.doesNotMatch(composer, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\b/);
  assert.doesNotMatch(composer, /\b(?:fetch|XMLHttpRequest|WebSocket|EventSource|sendBeacon|localStorage|sessionStorage|indexedDB|cookie|caches|openDatabase|dispatchEvent)\b|clipboard\.(?:write|writeText)/);
  const board = source("office-board.ts");
  assert.match(board, /class="board-heading-meta">\s*<button[^>]+aria-haspopup="dialog"[^>]*>Neon Composer</);
  assert.match(board, /const composer = createNeonComposer\(writeClipboard, document, composerTrigger\)/);
  assert.match(board, /composer\.update\(view === "map" && flowMap\.demo \? null : feed\.snapshot, feed\.connection\)/);
  assert.doesNotMatch(source("neon-composer.css"), /(?:backdrop-)?filter\s*:|\burl\(/);
});
