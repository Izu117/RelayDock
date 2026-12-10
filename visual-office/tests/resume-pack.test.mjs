import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { estimateTokens, resumePackPrompt } from "../src/project-actions.ts";

const ROOM = { id: "alpha", name: "Alpha", watchKey: "alpha" };
const LAST = "Start directly on the next step or my instruction below. Read only the files you need to edit.";
const HEAD = "# Resume: Alpha (fresh session; do not re-scan the whole repo)";

const lane = (name, status, extra = {}) => ({ id: name.toLowerCase(), name, status, ...extra });
const hygiene = (patch = {}) => ({ headSha: "abc1234", dirtyCount: 0, aheadCount: 0, ...patch });
const snapshot = (desk, { catalog = [{ id: "alpha", name: "Alpha", root: "/srv/work/alpha" }], ...top } = {}) =>
  ({ at: 0, desks: { alpha: desk }, catalog, ...top });
const branded = [{ id: "alpha", name: "Alpha", root: "/srv/work/alpha", brain: "Alpha-Notes" }];

test("estimateTokens: about four characters per token, zero for blank text", () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("  \n\t "), 0);
  assert.equal(estimateTokens("a"), 1);
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("abcde"), 2);
  assert.equal(estimateTokens("  abcd  "), 1);
  assert.equal(estimateTokens("x".repeat(400)), 100);
});

test("without a Shared Brain: workspace, git and live lanes, with quiet lanes left out", () => {
  const desk = {
    brainHygiene: hygiene({ dirtyCount: 2, aheadCount: 1 }),
    lanes: [
      lane("Codex", "running", { workers: 3, activity: "editing" }),
      lane("Claude", "recent", { workers: 1 }),
      lane("Neon", "quiet", { activity: "idle" }),
      lane("Cursor", "unknown"),
    ],
  };
  assert.equal(resumePackPrompt(ROOM, snapshot(desk)), [
    HEAD,
    "Workspace: /srv/work/alpha",
    "Git: HEAD abc1234, 2 uncommitted, ahead 1",
    "Lanes: Codex x3 (editing), Claude (recent)",
    LAST,
  ].join("\n"));
});

test("git line: clean checkout, partial data and no data", () => {
  const git = (brainHygiene) => resumePackPrompt(ROOM, snapshot({ brainHygiene })).split("\n").find((line) => line.startsWith("Git:"));
  assert.equal(git(hygiene()), "Git: HEAD abc1234, clean");
  assert.equal(git(hygiene({ headSha: null, dirtyCount: 4, aheadCount: null })), "Git: 4 uncommitted");
  assert.equal(git(hygiene({ headSha: null, dirtyCount: null, aheadCount: null })), undefined);
  assert.equal(git(undefined), undefined);
});

test("lanes are capped at five; the desk is found by watchKey, else by id; an empty desk still resumes", () => {
  const many = Array.from({ length: 7 }, (_, i) => lane(`L${i}`, "running"));
  assert.match(resumePackPrompt(ROOM, snapshot({ lanes: many })), /^Lanes: L0, L1, L2, L3, L4$/m);
  assert.match(resumePackPrompt({ id: "alpha", name: "Alpha" }, snapshot({ lanes: [lane("Solo", "running")] })), /^Lanes: Solo$/m);
  const bare = [HEAD, "Workspace: /srv/work/alpha", LAST].join("\n");
  assert.equal(resumePackPrompt(ROOM, snapshot({})), bare);
  assert.equal(resumePackPrompt(ROOM, snapshot(undefined)), bare);
});

test("with a Shared Brain: capped status, three gates, three next steps, one handoff path", () => {
  const sharedBrain = {
    status: `Building\n   the pack ${"y".repeat(400)}`,
    gates: ["G1", "G2", "G3", "G4"],
    nextSteps: ["S1", "S2", "S3", "S4"],
  };
  const pack = resumePackPrompt(ROOM, snapshot({ sharedBrain }, { catalog: branded, brainRoot: "/srv/brain" }));
  const lines = pack.split("\n");
  const status = lines.find((line) => line.startsWith("Status: "));
  assert.ok(status.startsWith("Status: Building the pack y"));
  assert.equal(status.length, "Status: ".length + 240);
  assert.deepEqual(lines.slice(lines.indexOf("Pending gates:")), [
    "Pending gates:", "- G1", "- G2", "- G3",
    "Next steps:", "1. S1", "2. S2", "3. S3",
    "Handoff: /srv/brain/handoffs/Alpha-Notes.md",
    LAST,
  ]);
  assert.equal(pack.match(/\.md/g).length, 1);
  const windows = resumePackPrompt(ROOM, snapshot({}, { catalog: branded, brainRoot: "D:\\Brain" }));
  assert.match(windows, /^Handoff: D:\\Brain\\handoffs\\Alpha-Notes\.md$/m);
});

test("no snapshot or no room id gives null", () => {
  assert.equal(resumePackPrompt(ROOM, null), null);
  assert.equal(resumePackPrompt({ id: "", name: "x" }, snapshot({})), null);
  assert.equal(resumePackPrompt(undefined, snapshot({})), null);
});

test("unsafe paths and brain names are dropped", () => {
  for (const brainRoot of ["\\\\server\\share", "//server/share", "/srv/../etc", "D:\\Brain\\..\\x", "relative/brain"]) {
    assert.doesNotMatch(resumePackPrompt(ROOM, snapshot({}, { catalog: branded, brainRoot })), /Handoff:/, brainRoot);
  }
  for (const root of ["\\\\server\\share", "/srv/work/../secret", "/home/someone/.ssh"]) {
    assert.doesNotMatch(resumePackPrompt(ROOM, snapshot({}, { catalog: [{ id: "alpha", root }] })), /Workspace:/, root);
  }
  const traversal = [{ id: "alpha", brain: "../escape" }];
  assert.doesNotMatch(resumePackPrompt(ROOM, snapshot({}, { catalog: traversal, brainRoot: "/srv/brain" })), /Handoff:|escape/);
});

test("only listed fields are emitted, without em-dashes or injected lines", () => {
  const desk = {
    token: "sk-secret-desk",
    lanes: [lane("Codex", "running", { activity: "a \u2014 b", role: "sk-secret-role", model: "sk-secret-model" })],
    sharedBrain: { status: "one \u2014 two", gates: ["gate\u2014\nthree"], nextSteps: ["step \u2014 four"], summary: ["sk-secret-summary"] },
  };
  const pack = resumePackPrompt({ ...ROOM, name: "Al\u2014pha" }, snapshot(desk));
  assert.doesNotMatch(pack, /\u2014|sk-secret/);
  assert.match(pack, /^- gate- three$/m);
});

test("project-actions.ts stays free of DOM, storage and network sinks", () => {
  const source = readFileSync(new URL("../src/project-actions.ts", import.meta.url), "utf8");
  for (const sink of ["localStorage", "sessionStorage", "fetch(", "document.", "innerHTML", "navigator", "\u2014"]) {
    assert.equal(source.includes(sink), false, sink);
  }
});
