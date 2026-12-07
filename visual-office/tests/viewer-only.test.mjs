import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const read = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8");
const html = read("index.html");

test("the page has no composer, CLI launcher, task queue or DeepSeek run controls", () => {
  for (const gone of ["task-composer", "task-draft", "task-save", "open-cli", "check-cli", "bind-session", "confirm-handoff",
    "deepseek-cancel", "deepseek-files", "worker-form", "task-detail-card", "legacy-notes", "queued-count"]) {
    assert.doesNotMatch(html, new RegExp('id="' + gone + '"'), gone + " must stay removed");
  }
  assert.doesNotMatch(read("src/office-board.ts"), /task-queue|worker-pool|__izu\/(cli|ds|runner)|localStorage|enqueue|recoverInterruptedRuns/);
});

test("every runner control exists in its HTML template", () => {
  const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map((match) => match[1]));
  const lookups = [];
  for (const match of read("src/runner-ui.ts").matchAll(/node(?:<[^>(]*>)?\("([^"]+)"\)/g)) lookups.push("runner-" + match[1]);
  assert.ok(lookups.length >= 8);
  for (const id of lookups) assert.ok(ids.has(id), "index.html is missing #" + id);
});

test("the runner controls are inert on the daily page", () => {
  const template = html.match(/<template id="runner-page">([\s\S]*?)<\/template>/);
  assert.ok(template);
  for (const id of ["runner-card", "runner-review", "runner-approve", "runner-reject", "runner-stop"]) {
    assert.match(template[1], new RegExp('id="' + id + '"'));
    assert.doesNotMatch(html.replace(template[0], ""), new RegExp('id="' + id + '"'));
  }
  assert.doesNotMatch(html, /office-canvas|CHIBI WORKSPACE/);
});
