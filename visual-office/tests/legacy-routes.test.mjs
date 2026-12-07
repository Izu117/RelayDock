import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import { legacyNoticeText, mountLegacyNotice } from "../src/legacy-notice.ts";
import { routeFor } from "../src/route.ts";

// Run the real entry.ts for a URL search string. Dynamic imports are replaced by a recorder.
function load(search) {
  const source = stripTypeScriptTypes(readFileSync(new URL("../src/entry.ts", import.meta.url), "utf8"), { mode: "strip" })
    .replace(/^import .*$/gm, "")
    .replace(/void import\("\.\/(office-board|runner-page)"\)/g, 'load("$1")');
  let loaded;
  new Function("location", "routeFor", "load", source)({ search }, routeFor, (name) => { loaded = name; });
  return loaded;
}

test("the normal HTML loads the entry, and every request that is not a runner flag opens the work board", () => {
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.match(html, /src="\/src\/entry\.ts"/);
  for (const search of ["", "?scene=board", "?scene=unknown", "?scene=", "?scene=BOARD", "?x=1", "?scene=2d", "?scene=v1", "?scene=v2", "?scene=studio", "?scene=studio&scene=2d"]) {
    assert.equal(load(search), "office-board", search);
  }
});

test("both runner flags keep precedence over every scene, retired or not", () => {
  for (const search of ["?phase4a-runner", "?phase4a-smoke", "?phase4a-runner&phase4a-smoke", "?scene=board&phase4a-runner", "?scene=studio&phase4a-smoke",
    "?scene=2d&phase4a-runner", "?scene=2d&phase4a-smoke", "?phase4a-runner&scene=v1", "?phase4a-smoke&scene=v2", "?scene=unknown&phase4a-runner"]) {
    assert.equal(load(search), "runner-page", search);
    assert.deepEqual(routeFor(search), { page: "runner", legacy: null, view: "board" }, search + " carries no legacy notice");
  }
});

test("only the four legacy aliases ask for the notice; the first scene value decides", () => {
  for (const alias of ["2d", "v1", "v2", "studio"]) assert.deepEqual(routeFor("?scene=" + alias), { page: "board", legacy: alias, view: "board" }, alias);
  for (const search of ["", "?scene=board", "?scene=unknown", "?scene=", "?scene=BOARD", "?x=1", "?scene=2D"]) {
    assert.deepEqual(routeFor(search), { page: "board", legacy: null, view: "board" }, search + " shows no notice");
  }
  assert.equal(routeFor("?scene=studio&scene=board").legacy, "studio");
  assert.equal(routeFor("?scene=board&scene=studio").legacy, null);
});

// A minimal fake DOM: enough for the notice, its dismiss button and focus.
function fakeDom() {
  const doc = { activeElement: null };
  const make = (tag) => {
    const node = { tag, children: [], attrs: {}, listeners: {}, textContent: "", className: "", parent: null,
      setAttribute(name, value) { this.attrs[name] = value; },
      addEventListener(type, fn) { this.listeners[type] = fn; },
      append(...kids) { for (const kid of kids) { kid.parent = this; this.children.push(kid); } },
      prepend(kid) { kid.parent = this; this.children.unshift(kid); },
      remove() { if (this.parent) this.parent.children = this.parent.children.filter((kid) => kid !== this); this.parent = null; },
      focus() { doc.activeElement = this; } };
    return node;
  };
  doc.createElement = make;
  return { doc, make };
}

test("the legacy notice is compact, Vietnamese and dismissible, and dismissing it keeps focus on a Board control", () => {
  const { doc, make } = fakeDom();
  const host = make("main");
  const projectButton = make("button");
  assert.equal(mountLegacyNotice(host, null, () => projectButton, doc), null, "no alias, no notice");
  assert.equal(host.children.length, 0);

  const notice = mountLegacyNotice(host, "studio", () => projectButton, doc);
  assert.deepEqual(host.children, [notice]);
  assert.equal(notice.children[0].textContent, legacyNoticeText);
  assert.match(legacyNoticeText, /have been removed/);
  const dismiss = notice.children[1];
  assert.equal(dismiss.attrs["aria-label"], "Dismiss notice");

  dismiss.focus();
  dismiss.listeners.click();
  assert.deepEqual(host.children, [], "dismissed");
  assert.equal(doc.activeElement, projectButton, "focus moves to an existing Board control, not lost");
});

test("dismissing with focus elsewhere does not move focus, and a later poll never brings the notice back", () => {
  const { doc, make } = fakeDom();
  const host = make("main");
  const other = make("button"), projectButton = make("button");
  const notice = mountLegacyNotice(host, "2d", () => projectButton, doc);
  other.focus();
  notice.children[1].listeners.click();
  assert.equal(doc.activeElement, other, "focus stays where the user had it");
  assert.deepEqual(host.children, []);

  // Polls repaint through paintView(), which never mounts the notice; only the load-time call does.
  const source = readFileSync(new URL("../src/office-board.ts", import.meta.url), "utf8");
  assert.equal(source.match(/mountLegacyNotice\(/g).length, 1);
  const paint = source.slice(source.indexOf("function render()"), source.indexOf("const feed = createWatchFeed"));
  assert.doesNotMatch(paint, /mountLegacyNotice/);
});
