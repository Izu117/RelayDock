import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import vm from "node:vm";

// Executes the real runner-ui.ts against a minimal fake DOM: the runner must be reachable without any task UI.
function load() {
  const nodes = new Map();
  const make = (id) => ({
    id, hidden: true, disabled: false, value: "60", valueAsNumber: 60, textContent: "", children: [], listeners: {},
    addEventListener(type, listener) { this.listeners[type] = listener; }, prepend(child) { this.children.unshift(child); }, setAttribute() {}, append() {},
  });
  const document = {
    getElementById: (id) => { if (!nodes.has(id)) nodes.set(id, make(id)); return nodes.get(id); },
    createElement: () => make("created"),
  };
  const calls = [];
  const fetch = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return { ok: true, json: async () => ({ state: "DRAFT" }) };
  };
  const source = stripTypeScriptTypes(readFileSync(new URL("../src/runner-ui.ts", import.meta.url), "utf8"), { mode: "strip" })
    .replace("export function setupRunner", "function setupRunner");
  const context = vm.createContext({ document, fetch, crypto, setTimeout, clearTimeout, Date });
  const { setupRunner } = vm.runInContext(source + "\n({ setupRunner })", context);
  return { setupRunner, nodes, calls };
}

test("the runner card opens from prepareFixture with no composer or task in the page", async () => {
  const { setupRunner, nodes, calls } = load();
  const runner = setupRunner();
  assert.equal(nodes.get("runner-card").hidden, true);
  runner.prepareFixture();
  assert.equal(nodes.get("runner-card").hidden, false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  const status = calls.find((call) => call.url === "/__izu/runner/status");
  assert.ok(status, "the card polls the runner backend");
  assert.match(status.body.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test("the Review button sends the fixture draft for the delta runner root, never the archived fixture", async () => {
  const { setupRunner, nodes, calls } = load();
  setupRunner().prepareFixture();
  nodes.get("runner-review").listeners.click();
  await new Promise((resolve) => setTimeout(resolve, 20));
  const reviews = calls.filter((call) => call.url === "/__izu/runner/review");
  assert.equal(reviews.length, 1, "one click, one review request");
  assert.equal(reviews[0].body.project, "delta");
  assert.notEqual(reviews[0].body.project, "archive-lab");
  assert.equal(reviews[0].body.seconds, 60);
  assert.equal(reviews[0].body.id, calls.find((call) => call.url === "/__izu/runner/status").body.id, "the reviewed draft is the prepared one");
});

test("the standalone runner keeps smoke before fixture when both flags are set", () => {
  const source = stripTypeScriptTypes(readFileSync(new URL("../src/runner-page.ts", import.meta.url), "utf8"), { mode: "strip" })
    .replace(/^import .*$/gm, "");
  for (const [search, expected] of [["?phase4a-runner", "fixture"], ["?phase4a-smoke", "smoke"],
    ["?phase4a-runner&phase4a-smoke", "smoke"]]) {
    const calls = [];
    const document = { title: "", body: { replaceChildren() {} }, querySelector: () => ({ content: { cloneNode() {} } }) };
    const setupRunner = () => ({ prepareFixture: () => calls.push("fixture"), prepareSmoke: () => calls.push("smoke") });
    new Function("document", "location", "setupRunner", source)(document, { search }, setupRunner);
    assert.deepEqual(calls, [expected]);
  }
});
