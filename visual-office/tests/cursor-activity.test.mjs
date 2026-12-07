import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { AgentActivity } from "../agent-activity.mjs";
import { createCursorActivity, IDE_OPEN_WINDOW_MS, MAX_FILES, MAX_LINE, MAX_WORKSPACES, readCursorActivity, TAIL_BYTES } from "../cursor-activity.mjs";
import { sessionWatch } from "../session-watch.mjs";

const NOW = Date.parse("2026-12-04T08:30:00Z");
const ROOT = String.raw`G:\Workspaces\RelayDock`;
const WORKTREE = "G:\\Worktrees\\Synthèse";
const ROOTS = new Map([["relay", [ROOT, WORKTREE]]]);
const ISO = (ms) => new Date(ms).toISOString();
const PRIVATE = ["SYNTHETIC_ONLY_PROMPT", "fixture@example.invalid", "12345678-0000-4000-8000-123456789012", "sk-synthetickey", String.raw`C:\Users\fixture\private`];
const secret = PRIVATE.join(" ");
const fsKey = (path) => process.platform === "win32" ? path.toLowerCase() : path;
const jsonl = (...rows) => rows.map((row) => JSON.stringify({ cwd: ROOT, ...row }) + "\n").join("");

function fixture(t) {
  const dir = fs.mkdtempSync(join(tmpdir(), "izu-cursor-fixture-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, ".cursor"), cursorAppData = join(dir, "AppData", "Cursor");
  const location = { root, cursorAppData };
  const inputs = { roots: ROOTS, now: NOW, activeMs: 5000 };
  const put = (file, content, ms) => {
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
    fs.utimesSync(file, new Date(ms), new Date(ms));
    return file;
  };
  return {
    dir, location, inputs,
    write: (slug, file, rows, at = NOW) => put(join(root, "projects", slug, "agent-transcripts", file), rows, at),
    workspace: (hash, uri, jsonAt, dbAt) => {
      const base = join(cursorAppData, "User", "workspaceStorage", hash);
      put(join(base, "workspace.json"), JSON.stringify({ folder: uri }), jsonAt);
      if (dbAt) put(join(base, "state.vscdb"), secret, dbAt);
    },
    read: (options) => readCursorActivity({ ...location, ...inputs, ...options }),
  };
}

test("Cursor absence is healthy and the one-shot defaults never read host homes", (t) => {
  const w = fixture(t);
  assert.deepEqual(w.read({ ideHosts: new Set(["cursor"]) }), { projects: {} });
  fs.mkdirSync(w.location.root);
  fs.writeFileSync(join(w.location.root, "projects"), "not a directory");
  assert.deepEqual(w.read(), { projects: {} });
  const noReads = { lstatSync() { assert.fail("unexpected host probe"); } };
  assert.deepEqual(readCursorActivity({ fs: noReads, roots: ROOTS, ideHosts: new Set(["cursor"]) }), { projects: {} });
});

test("Cursor uses verified paths across drive slugs, NFC worktrees and opaque directories", (t) => {
  const w = fixture(t);
  const start = { type: "turn_started", timestamp: ISO(NOW - 3000) };
  for (const slug of ["g-Workspaces-RelayDock", "G--Workspaces-RelayDock", "G--Worktrees-Synthèse"]) {
    w.write(slug, "chat.jsonl", jsonl({ ...start, cwd: slug.includes("Worktrees") ? WORKTREE.normalize("NFD") : ROOT }));
    assert.equal(w.read().projects.relay.active, true);
    fs.rmSync(join(w.location.root, "projects", slug), { recursive: true });
  }
  w.write("g-Workspaces-RelayDock-lookalike", "chat.jsonl", jsonl({ ...start, cwd: undefined }));
  w.write("opaque", "opaque/opaque.jsonl", jsonl({ ...start, cwd: undefined, workspacePath: `${WORKTREE.normalize("NFD")}\\src` }));
  w.write("G--Workspaces-RelayDock", "wrong.jsonl", jsonl({ ...start, timestamp: ISO(NOW - 1000), cwd: `${ROOT}-lookalike` }));
  assert.equal(w.read().projects.relay.lastActivity, start.timestamp);
  const roots = new Map([...ROOTS, ["collision", String.raw`G:\AI\Workstation\RelayDock`]]);
  fs.rmSync(join(w.location.root, "projects", "opaque"), { recursive: true });
  w.write("G--Workspaces-RelayDock", "ambiguous.jsonl", jsonl({ ...start, cwd: undefined }));
  assert.deepEqual(w.read({ roots }), { projects: {} });
});

test("Cursor rejects a dash-collapsed slug collision and verifies bounded transcript head metadata", (t) => {
  const w = fixture(t);
  const slug = "G--Synthetic-Fixture", watched = String.raw`G:\Synthetic\Fixture`, outside = String.raw`G:\Synthetic-Fixture`;
  const roots = new Map([["fixture", watched]]);
  const start = { type: "turn_start", cwd: undefined };
  w.write(slug, "chat.jsonl", jsonl(start));
  assert.deepEqual(w.read({ roots }), { projects: {} });
  w.write(slug, "chat.jsonl", jsonl({ ...start, cwd: outside }));
  assert.deepEqual(w.read({ roots }), { projects: {} });
  const head = jsonl({ type: "meta", cwd: undefined, workspacePath: "file:///G:/Synthetic/Fixture" });
  w.write(slug, "chat.jsonl", `${head}${"x".repeat(TAIL_BYTES)}\n${jsonl(start)}`);
  assert.equal(w.read({ roots }).projects.fixture.active, true);
  w.write(slug, "chat.jsonl", `${head}${"x".repeat(TAIL_BYTES)}\n${jsonl({ ...start, cwd: outside })}`);
  assert.deepEqual(w.read({ roots }), { projects: {} });
});

test("Cursor completed and failed tool records cannot start a turn", (t) => {
  const w = fixture(t);
  const slug = "G--Workspaces-RelayDock";
  for (const subtype of ["completed", "failed"]) {
    w.write(slug, "chat.jsonl", jsonl({ type: "tool_call", subtype, name: "read", role: "user", status: "started" }));
    assert.deepEqual(w.read().projects.relay, { active: false, activity: "Reading code", lastActivity: ISO(NOW) });
  }
  w.write(slug, "chat.jsonl", jsonl({ type: "assistant", name: "read" }));
  assert.equal(w.read().projects.relay.active, false);
  w.write(slug, "chat.jsonl", jsonl({ type: "toolStart", name: "read", timestamp: ISO(NOW - 1000) },
    { type: "tool_call", subtype: "completed", name: "read" }));
  assert.equal(w.read().projects.relay.startedAt, ISO(NOW - 1000));
});

test("Cursor emits only bounded lifecycle metadata and fixed tool labels", (t) => {
  const w = fixture(t);
  const slug = "g-Workspaces-RelayDock";
  const startedAt = ISO(NOW - 2500), lastActivity = ISO(NOW - 1000);
  const tools = [
    [{ tool_call: { readToolCall: { args: { path: secret } } } }, "Reading code"],
    [{ name: "StrReplace", input: { text: secret } }, "Editing code"],
    [{ tool: { name: "shell" }, args: { command: secret } }, "Running command"],
    [{ toolName: "spawn-agent" }, "Calling subagent"],
    [{ tool_name: "review" }, "Auditing"],
    [{ name: secret }, "Working"],
  ];
  for (const [metadata, activity] of tools) {
    w.write(slug, "chat.jsonl", jsonl(
      { role: "user", timestamp: startedAt, message: { content: [{ type: "text", text: secret }] } },
      { type: "tool_call", subtype: "started", timestamp: lastActivity, ...metadata, thinking: secret },
    ));
    const project = w.read().projects.relay;
    assert.deepEqual(project, { active: true, activity, startedAt, lastActivity });
    assert.equal(project.activity, project.activity.normalize("NFC"));
    for (const sentinel of PRIVATE) assert.ok(!JSON.stringify(project).includes(JSON.stringify(sentinel).slice(1, -1)));
    assert.equal(w.read({ now: NOW + 5000 }).projects.relay.active, false);
  }
  for (const event of ["turn_complete", "task_complete", "turn_aborted", "completed", "turn_ended"]) {
    const endedAt = ISO(NOW - 600);
    w.write(slug, "chat.jsonl", jsonl(
      { type: "turn_started", timestamp: startedAt },
      { role: "assistant", timestamp: lastActivity, message: { content: [{ type: "tool_use", name: "Edit", input: { text: secret } }] } },
      { type: event, timestamp: endedAt },
      { type: "thinking", timestamp: ISO(NOW), text: secret },
      { role: "assistant", timestamp: ISO(NOW), message: { content: [{ type: "text", text: secret }] } },
    ));
    assert.deepEqual(w.read().projects.relay, { active: false, activity: "Editing code", lastActivity: endedAt });
  }
});

test("Cursor bounds transcript reads, skips long/malformed records and reuses unchanged stamps", (t) => {
  const w = fixture(t);
  const slug = "g-Workspaces-RelayDock";
  const record = { type: "turn_start", timestamp: ISO(NOW - 1000) };
  for (let i = 0; i < MAX_FILES + 2; i++) w.write(slug, `old-${i}.jsonl`, jsonl(record), NOW - 5000 - i);
  const file = w.write(slug, "latest.jsonl", `${"x".repeat(TAIL_BYTES)}\n${jsonl(record)}{broken\n${jsonl({ type: "completed", text: "x".repeat(MAX_LINE) })}`, NOW - 500);
  const fsSpy = { ...fs, readSync(fd, buffer, offset, length, pos) {
    assert.ok(length <= TAIL_BYTES);
    return fs.readSync(fd, buffer, offset, length, pos);
  } };
  const cursor = createCursorActivity({ ...w.location, indexTtlMs: 0, fs: fsSpy });
  t.after(cursor.close);
  assert.equal(cursor(w.inputs).projects.relay.active, true);
  assert.equal(cursor.stats().tailReads, MAX_FILES);
  cursor(w.inputs);
  assert.equal(cursor.stats().tailReads, MAX_FILES);
  fs.appendFileSync(file, jsonl({ type: "completed", timestamp_ms: NOW }));
  fs.utimesSync(file, new Date(NOW - 500), new Date(NOW - 500));
  assert.equal(cursor(w.inputs).projects.relay.active, true, "independent transcripts can still be running");
  assert.equal(cursor.stats().tailReads, MAX_FILES + 1);
});

test("Cursor IDE presence requires a live host, bounds storage reads, and only stats the database", (t) => {
  const w = fixture(t);
  const old = NOW - IDE_OPEN_WINDOW_MS - 1000;
  w.workspace("aaa", "file:///G%3A/Workspaces/RelayDock", old, NOW - 1000);
  w.workspace("bbb", "file:///G%3A/Workspaces/RelayDock-other", old, NOW - 1000);
  w.workspace("ccc", "file:///G%3A/Misc", old, old);
  for (let i = 0; i < MAX_WORKSPACES; i++) w.workspace(`work-${i}`, "file:///G%3A/Other", old);
  const opened = [], statted = [];
  const cursor = createCursorActivity({ ...w.location, fs: { ...fs,
    openSync(file, ...args) { opened.push(file); return fs.openSync(file, ...args); },
    lstatSync(file) { if (file.endsWith("state.vscdb")) statted.push(file); return fs.lstatSync(file); },
  } });
  t.after(cursor.close);
  const inputs = { ...w.inputs, roots: new Map([...ROOTS, ["old", "G:\\Misc"]]) };
  assert.deepEqual(cursor(inputs), { projects: {} });
  assert.equal(opened.length, 0);
  const ideHosts = new Set(["cursor"]);
  const alive = { ...inputs, ideHosts };
  assert.deepEqual(cursor(alive), { projects: { relay: { ideOpen: true } } });
  assert.ok(opened.length <= MAX_WORKSPACES);
  assert.ok(opened.every((file) => file.endsWith("workspace.json")));
  assert.equal(statted.length, 2);
  assert.ok(statted.every((file) => file.endsWith("state.vscdb")));
  cursor(alive);
  assert.equal(cursor.stats().workspaceReads, opened.length);
  assert.deepEqual(cursor({ ...alive, now: NOW + IDE_OPEN_WINDOW_MS }), { projects: {} });
  assert.deepEqual(cursor(inputs), { projects: {} });
});

test("Cursor only uses workspace mtime in the absence of storage.json and explicit window attribution", (t) => {
  const w = fixture(t);
  const roots = new Map([...ROOTS, ["other", String.raw`G:\Synthetic\Other`]]);
  const ideHosts = new Set(["cursor"]), ideByProject = new Map([["other", new Set(["cursor"])]]);
  const args = { roots, ideHosts, ideByProject };
  const uri = "file:///G:/Workspaces/RelayDock", otherUri = "file:///G:/Synthetic/Other";
  w.workspace("closed", uri, NOW - 1000, NOW - 300_000);
  assert.deepEqual(w.read(args).projects, { other: { ideOpen: true } });
  assert.deepEqual(w.read({ roots, ideHosts }).projects, {});
  w.workspace("closed", uri, NOW - 1000, NOW - 1000);
  assert.deepEqual(w.read(args).projects, { other: { ideOpen: true } }, "CLI attribution blocks even a fresh hint for an unrelated workspace");
  assert.deepEqual(w.read({ roots, ideHosts, cursorHasExplicitWorkspace: true }).projects, {});

  const storage = join(w.location.cursorAppData, "User", "globalStorage", "storage.json");
  fs.mkdirSync(dirname(storage), { recursive: true });
  fs.writeFileSync(storage, JSON.stringify({ windowsState: { lastActiveWindow: { folder: otherUri }, openedWindows: [] } }));
  assert.deepEqual(w.read({ roots, ideHosts }).projects, { other: { ideOpen: true } });
  fs.writeFileSync(storage, JSON.stringify({ windowsState: { openedWindows: [{ folder: uri }], lastActiveWindow: { folder: otherUri } } }));
  assert.deepEqual(w.read({ roots, ideHosts }).projects, { relay: { ideOpen: true }, other: { ideOpen: true } });
  assert.deepEqual(w.read({ roots }).projects, {});
  fs.writeFileSync(storage, JSON.stringify({ windowsState: { lastActiveWindow: { folder: otherUri } }, padding: "x".repeat(TAIL_BYTES) }));
  assert.deepEqual(w.read({ roots, ideHosts }).projects, {}, "over-limit storage is never treated as absent");
});

test("Cursor genuine read failures are partial and keep independently positive evidence", (t) => {
  const w = fixture(t);
  const slug = "G--Workspaces-RelayDock";
  const failedFile = w.write(slug, "blocked.jsonl", jsonl({ type: "turn_start" }));
  w.write(slug, "good.jsonl", jsonl({ type: "turn_start" }));
  w.workspace("workspace", "file:///G%3A/Workspaces/RelayDock", NOW - 1000, NOW - 1000);
  const result = w.read({ ideHosts: new Set(["cursor"]), fs: { ...fs,
    openSync(file, ...args) {
      if (fsKey(file) === fsKey(fs.realpathSync(failedFile))) throw Object.assign(new Error(secret), { code: "EACCES" });
      return fs.openSync(file, ...args);
    },
  } });
  assert.deepEqual(result, { projects: { relay: { active: true, activity: "Working", lastActivity: ISO(NOW), startedAt: ISO(NOW), ideOpen: true } }, partial: true });
  assert.deepEqual(w.read({ fs: { lstatSync() { throw Object.assign(new Error(secret), { code: "EPERM" }); } } }), { projects: {}, partial: true });
});

test("Cursor rejects escaped ancestors in both transcript and AppData sources", async (t) => {
  const w = fixture(t), external = join(w.dir, "outside");
  const projects = join(w.location.root, "projects"), slug = "G--Workspaces-RelayDock";
  const transcripts = join(external, "projects", slug, "agent-transcripts");
  const user = join(external, "User"), globalStorage = join(user, "globalStorage");
  fs.mkdirSync(transcripts, { recursive: true });
  fs.mkdirSync(globalStorage, { recursive: true });
  fs.mkdirSync(w.location.root);
  fs.mkdirSync(w.location.cursorAppData, { recursive: true });
  fs.writeFileSync(join(transcripts, "chat.jsonl"), jsonl({ type: "turn_start" }));
  fs.writeFileSync(join(globalStorage, "storage.json"), JSON.stringify({ windowsState: { lastActiveWindow: { folder: "file:///G:/Workspaces/RelayDock" } } }));
  fs.symlinkSync(join(external, "projects"), projects, "junction");
  fs.symlinkSync(user, join(w.location.cursorAppData, "User"), "junction");
  const io = { ...fs, openSync() { assert.fail("the escaped file must never be opened"); },
    opendirSync() { assert.fail("the escaped directory must never be enumerated"); } };
  assert.deepEqual(w.read({ ideHosts: new Set(["cursor"]), fs: io }), { projects: {} });

  const httpServer = new EventEmitter();
  let invalidations = 0;
  const cursor = Object.assign(() => ({ projects: {} }), { root: w.location.root, invalidate: () => invalidations++ });
  sessionWatch({ roots: ROOTS, activity: new AgentActivity(), cursor, processSensor: null,
    claudeHome: join(w.dir, "claude"), listWorktrees: () => [] }).configureServer({ httpServer, middlewares: { use() {} } });
  try {
    fs.mkdirSync(join(external, "projects", "new-sibling"));
    await delay(200);
    assert.equal(invalidations, 0, "no watcher is registered on the escaped directory");
  } finally { httpServer.emit("close"); }

  fs.unlinkSync(projects);
  fs.mkdirSync(join(projects, slug), { recursive: true });
  fs.symlinkSync(transcripts, join(projects, slug, "agent-transcripts"), "junction");
  assert.deepEqual(w.read({ fs: { ...fs, openSync: io.openSync } }), { projects: {} });
});

test("Cursor prioritizes watched slugs and resumes bounded directory and transcript pages", (t) => {
  const w = fixture(t), parent = join(w.location.root, "projects"), slug = "G--Workspaces-RelayDock";
  const orderedOpen = (file) => {
    const entries = fs.readdirSync(file, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    let offset = 0;
    return { readSync() {
      const key = fsKey(file);
      counts.set(key, (counts.get(key) ?? 0) + 1);
      return entries[offset++] ?? null;
    }, closeSync() {} };
  };
  const counts = new Map();
  const create = () => {
    const read = createCursorActivity({ ...w.location, indexTtlMs: 0, fs: { ...fs, opendirSync: orderedOpen } });
    t.after(read.close);
    return read;
  };
  for (let i = 0; i < 129; i++) fs.mkdirSync(join(parent, `a-${i}`), { recursive: true });
  const opaque = w.write("zz-opaque", "chat.jsonl", jsonl({ type: "turn_start" }));
  const general = create();
  assert.deepEqual(general(w.inputs), { projects: {} });
  assert.equal(counts.get(fsKey(parent)), 128);
  assert.equal(general(w.inputs).projects.relay.active, true);
  assert.ok(counts.get(fsKey(parent)) <= 256);
  general.close();
  fs.unlinkSync(opaque);

  const transcriptDir = join(parent, slug, "agent-transcripts");
  for (let i = 0; i < 64; i++) w.write(slug, `a-${i}.jsonl`, jsonl({ type: "turn_start", cwd: ROOT + "-outside" }));
  w.write(slug, "zz.jsonl", jsonl({ type: "turn_start" }), NOW - 1000);
  const prioritized = create();
  assert.deepEqual(prioritized(w.inputs), { projects: {} });
  assert.equal(counts.get(fsKey(transcriptDir)), 64);
  assert.equal(prioritized(w.inputs).projects.relay.lastActivity, ISO(NOW - 1000));
  assert.ok(counts.get(fsKey(transcriptDir)) <= 128);

  for (let i = 0; i < MAX_FILES + 1; i++) w.write(slug, `zy-${i}.jsonl`, jsonl({ type: "turn_start", cwd: ROOT + "-outside" }));
  const queued = create();
  assert.deepEqual(queued(w.inputs), { projects: {} });
  assert.deepEqual(queued(w.inputs), { projects: {} }, "newer unrelated files fill the first read batch of the second page");
  let discovered;
  for (let i = 0; i < 30 && !discovered; i++) discovered = queued(w.inputs).projects.relay;
  assert.equal(discovered?.lastActivity, ISO(NOW - 1000));
});

test("session watcher binds the Cursor projects watch after the source is created", async (t) => {
  const w = fixture(t);
  const httpServer = new EventEmitter();
  let invalidations = 0;
  const cursor = Object.assign(() => ({ projects: {} }), { root: w.location.root, invalidate: () => invalidations++ });
  sessionWatch({ roots: ROOTS, activity: new AgentActivity(), cursor, processSensor: null,
    claudeHome: join(w.dir, "claude"), listWorktrees: () => [] }).configureServer({ httpServer, middlewares: { use() {} } });
  try {
    const waitFor = async (count) => {
      const until = Date.now() + 3000;
      while (invalidations < count && Date.now() < until) await delay(25);
      assert.ok(invalidations >= count);
    };
    fs.mkdirSync(join(w.location.root, "projects"), { recursive: true });
    await waitFor(1);
    w.write("g-Workspaces-RelayDock", "chat.jsonl", jsonl({ type: "turn_start" }));
    await waitFor(2);
  } finally { httpServer.emit("close"); }
});
