import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { AgentActivity } from "../agent-activity.mjs";
import { analyzeCommand, matchRoots } from "../antigravity-activity.mjs";
import { CodexActivity } from "../codex-activity.mjs";
import { BRAIN_PROJECTS, DEFAULT_ROOT, readSharedBrain } from "../shared-brain-reader.mjs";
import { createOfficeProjects, discoverWorkspaces, fallbackWorkspaceRoot, parseOfficeProjects, watchProjects } from "../session-watch.mjs";
import { roomsFor } from "../src/office-rooms.ts";
import { officeSnapshot } from "../src/office-snapshot.ts";
import { compactPrompt, sessionStartPrompt, workspacePath } from "../src/project-actions.ts";
import { localWorkspace } from "../src/workspace-path.mjs";

const now = Date.parse("2026-12-07T10:00:00Z");

function fixture(t) {
  const base = mkdtempSync(join(realpathSync.native(tmpdir()), "relay-discovery-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  for (const name of ["claude", "codex", "fallback", "alpha", "beta"]) mkdirSync(join(base, name));
  return { base, cwd: join(base, "fallback"), claudeHome: join(base, "claude"), codexHome: join(base, "codex") };
}

function session(file, records, modifiedAt) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, records.map((record) => JSON.stringify(record)).join("\n") + "\n");
  utimesSync(file, modifiedAt / 1000, modifiedAt / 1000);
}

test("zero-config discovery ranks Claude and Codex workspaces by recent activity and deduplicates them", (t) => {
  const inputs = fixture(t);
  const alpha = join(inputs.base, "alpha"), beta = join(inputs.base, "beta");
  const claudeDir = join(inputs.claudeHome, "projects", alpha.replace(/[^a-z0-9_-]/gi, "-"));
  const timestamp = new Date(now - 500).toISOString();
  session(join(claudeDir, "older.jsonl"), [{ cwd: alpha, type: "assistant", timestamp,
    message: { stop_reason: "tool_use", content: [{ type: "tool_use", name: "Read", input: { file_path: "PRIVATE_SENTINEL" } }] } }], now - 500);
  const codexDir = join(inputs.codexHome, "sessions", "2026", "12", "07");
  session(join(codexDir, "newer.jsonl"), [{ type: "session_meta", payload: { cwd: beta } }], now);
  session(join(codexDir, "older-duplicate.jsonl"), [{ type: "session_meta", payload: { cwd: alpha } }], now - 1000);
  session(join(codexDir, "unrelated.jsonl"), [{ type: "turn_context", payload: { cwd: inputs.cwd } }], now + 2000);
  const discovered = discoverWorkspaces(inputs);
  assert.deepEqual(discovered.map(({ name, root }) => [name, root]), [["beta", beta], ["alpha", alpha]]);
  const [betaId, alphaId] = discovered.map(({ id }) => id);

  const payload = watchProjects({ ...inputs, now, activity: new AgentActivity(), listWorktrees: () => [], sharedBrainRoot: null });
  assert.equal(payload.replaceCatalog, true);
  assert.equal(payload.projects[alphaId].claude.active, true);
  assert.doesNotMatch(JSON.stringify(payload), /PRIVATE_SENTINEL/);
  const snapshot = officeSnapshot(payload, now);
  assert.deepEqual(roomsFor(snapshot).map(({ id }) => id), [betaId, alphaId, "unassigned"]);
  assert.equal(sessionStartPrompt(alphaId, snapshot.catalog, snapshot.brainRoot), null);
});

test("discovery ignores unsafe, missing and symlinked session entries and falls back to cwd", (t) => {
  const inputs = fixture(t);
  const claudeDir = join(inputs.claudeHome, "projects", "synthetic");
  const unsafe = ["//server/share/folder", "\\\\server\\share\\folder", "C:\\", "/", "/sys/kernel", "C:\\Windows\\System32",
    join(inputs.base, "missing"), inputs.base + sep + ".." + sep + "alpha"];
  for (const [i, cwd] of unsafe.entries()) session(join(claudeDir, `${i}.jsonl`), [{ cwd }], now + i);
  const outside = join(inputs.base, "outside");
  session(join(outside, "session.jsonl"), [{ cwd: join(inputs.base, "alpha") }], now + 10);
  symlinkSync(outside, join(inputs.claudeHome, "projects", "linked"), process.platform === "win32" ? "junction" : "dir");
  const [found] = discoverWorkspaces(inputs);
  assert.equal(found.name, "fallback");
  assert.equal(found.root, inputs.cwd);
  const payload = watchProjects({ ...inputs, now, activity: new AgentActivity(), listWorktrees: () => [], sharedBrainRoot: null });
  assert.equal(payload.replaceCatalog, true);
  assert.deepEqual(payload.catalog.map(({ id }) => id), [found.id]);
});

test("discovery rejects workspace links and paths with a linked ancestor", (t) => {
  const inputs = fixture(t);
  const target = join(inputs.base, "alpha");
  const link = join(inputs.base, "workspace-link");
  mkdirSync(join(target, "nested"));
  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");
  const transcripts = join(inputs.claudeHome, "projects", "synthetic");
  session(join(transcripts, "direct.jsonl"), [{ cwd: link }], now);
  session(join(transcripts, "ancestor.jsonl"), [{ cwd: join(link, "nested") }], now - 1000);

  assert.deepEqual(discoverWorkspaces(inputs).map(({ root }) => root), [inputs.cwd]);
  assert.deepEqual(discoverWorkspaces({ ...inputs, cwd: link }), []);
});

test("the watcher fallback uses the checkout from either runtime layout and validates an override", (t) => {
  const inputs = fixture(t);
  const staged = join(inputs.base, "runs", "phase3a-lab", "app");
  mkdirSync(staged, { recursive: true });
  const link = join(inputs.base, "repo-link");
  symlinkSync(inputs.cwd, link, process.platform === "win32" ? "junction" : "dir");

  assert.equal(fallbackWorkspaceRoot(join(inputs.base, "visual-office"), null), inputs.base);
  assert.equal(fallbackWorkspaceRoot(staged, inputs.cwd), inputs.cwd);
  for (const override of [null, link, "//server/share", join(inputs.base, "missing")]) {
    assert.equal(fallbackWorkspaceRoot(staged, override), inputs.base);
  }
  const payload = watchProjects({ ...inputs, cwd: fallbackWorkspaceRoot(staged, null), now,
    activity: new AgentActivity(), listWorktrees: () => [], sharedBrainRoot: null });
  assert.deepEqual(payload.catalog.map(({ name }) => name), [inputs.base.split(sep).at(-1)]);
});

test("activity stays in its own discovered workspace when Claude slugs or Codex roots overlap", (t) => {
  const inputs = fixture(t);
  const active = join(inputs.base, "alpha beta"), idle = join(inputs.base, "alpha-beta");
  const nested = join(active, "subfolder");
  for (const dir of [active, idle, nested]) mkdirSync(dir, { recursive: true });
  const timestamp = new Date(now - 1000).toISOString();
  const transcript = (cwd, type, extra = {}) => ({ cwd, type, timestamp, ...extra });
  const slug = active.replace(/[^a-z0-9_-]/gi, "-");
  const folder = join(inputs.claudeHome, "projects", slug);
  session(join(folder, "active.jsonl"), [transcript(active, "assistant", { message: { stop_reason: "tool_use",
    content: [{ type: "tool_use", name: "Read", id: "read-fixture", input: {} }] } })], now - 1000);
  const priorId = discoverWorkspaces(inputs)[0].id;
  session(join(folder, "idle.jsonl"), [transcript(idle, "assistant", { message: { stop_reason: "end_turn", content: [] } })], now - 500);
  session(join(folder, "oversized-head.jsonl"), [
    { content: "x".repeat(20 * 1024) }, transcript(active, "assistant", { message: { stop_reason: "end_turn", content: [] } }),
  ], now - 700);
  const day = new Date(now);
  const codexDir = join(inputs.codexHome, "sessions", String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
  const id = "00000000-0000-4000-8000-000000000001";
  session(join(codexDir, `rollout-${id}.jsonl`), [
    { type: "session_meta", timestamp, payload: { id, cwd: nested, originator: "codex_exec", source: "exec" } },
    { type: "event_msg", timestamp, payload: { type: "task_started", turn_id: "fixture" } },
  ], now);
  const activity = new AgentActivity();
  const codex = new CodexActivity(activity, { home: inputs.codexHome });
  const snapshot = watchProjects({ ...inputs, now, activity, codex, listWorktrees: () => [], sharedBrainRoot: null });
  const byName = Object.fromEntries(snapshot.catalog.map(({ name, id }) => [name, { id, ...snapshot.projects[id] }]));
  assert.equal(byName["alpha beta"].id, priorId);
  assert.deepEqual([byName["alpha beta"].claude.active, byName["alpha beta"].claude.sessions], [true, 2]);
  assert.deepEqual([byName["alpha-beta"].claude.active, byName["alpha-beta"].claude.sessions], [false, 1]);
  assert.equal(byName["alpha beta"].roles.codex.active, false);
  assert.equal(byName.subfolder.roles.codex.active, true);
});

test("discovery caps the catalog at eight and distinguishes workspaces with the same basename", (t) => {
  const inputs = fixture(t);
  for (let i = 0; i < 12; i++) {
    const cwd = join(inputs.base, `workspace-${i}`, i % 2 === 0 ? "project" : `app-${i}`);
    mkdirSync(cwd, { recursive: true });
    session(join(inputs.claudeHome, "projects", "fixture", `${i}.jsonl`), [{ cwd }], now + i * 1000);
  }
  const catalog = discoverWorkspaces({ ...inputs, limit: 20 });
  assert.equal(catalog.length, 8);
  assert.equal(new Set(catalog.map(({ id }) => id)).size, 8);
  assert.deepEqual(catalog.map(({ root }) => root), [11, 10, 9, 8, 7, 6, 5, 4].map((i) =>
    join(inputs.base, `workspace-${i}`, i % 2 === 0 ? "project" : `app-${i}`)));
});

test("optional config routes notes and hygiene from explicit local paths and rejects UNC and traversal", (t) => {
  const inputs = fixture(t);
  const root = join(inputs.base, "alpha"), hygieneCheckout = join(inputs.base, "beta");
  const sharedBrainRoot = join(inputs.base, "brain-fixture");
  const handoff = join(sharedBrainRoot, "handoffs", "Alpha.md");
  mkdirSync(dirname(handoff), { recursive: true });
  writeFileSync(handoff, "# Alpha\n\n## Status\n\n- Ready\n");
  const config = { sharedBrainRoot, replaceDefaults: true, projects: [{ id: "alpha", name: "Alpha", root, brain: "Alpha", hygieneCheckout }] };
  const file = join(inputs.base, "office-projects.json");
  writeFileSync(file, JSON.stringify(config));
  const officeProjects = createOfficeProjects({ file });
  assert.deepEqual(officeProjects(now), config);
  const checked = [];
  const payload = watchProjects({ ...inputs, now, officeProjects, activity: new AgentActivity(), listWorktrees: () => [],
    brainHygiene: (name, checkout) => { checked.push([name, checkout]); } });
  assert.deepEqual(checked, [["Alpha", hygieneCheckout]]);
  assert.deepEqual(payload.projects.alpha.sharedBrain.summary, ["Ready"]);
  assert.equal(payload.brainRoot, sharedBrainRoot);
  assert.equal(JSON.stringify(payload).includes(JSON.stringify(hygieneCheckout).slice(1, -1)), false);

  for (const path of ["\\\\server\\share", "//server/share", "C:\\Projects\\..\\brain", "/tmp/../brain"]) {
    assert.deepEqual(parseOfficeProjects(JSON.stringify({ ...config, sharedBrainRoot: path })).projects, []);
    assert.deepEqual(parseOfficeProjects(JSON.stringify({ ...config, projects: [{ ...config.projects[0], hygieneCheckout: path }] })).projects, []);
  }
});

test("Shared Brain discovery skips claimed brains and checkouts while keeping explicit projects", (t) => {
  const inputs = fixture(t);
  const root = join(inputs.base, "projects", "Alpha");
  const hygieneCheckout = join(inputs.base, "Alpha-wt", "feat");
  const registeredCheckout = join(inputs.base, "Alpha-wt", "registered");
  const otherCheckout = join(inputs.base, "Gamma-wt", "other");
  const sharedBrainRoot = join(inputs.base, "brain-fixture");
  for (const dir of [root, hygieneCheckout, registeredCheckout, otherCheckout, sharedBrainRoot]) {
    mkdirSync(dir, { recursive: true });
  }
  const file = join(inputs.base, "office-projects.json");
  writeFileSync(file, JSON.stringify({ sharedBrainRoot, projects: [
    { id: "alpha", name: "Alpha", root, brain: "Alpha", hygieneCheckout },
    { id: "gamma-local", name: "Gamma", root: inputs.cwd, brain: "Gamma" },
    { id: "gamma-extra", name: "Gamma Extra", root: join(inputs.base, "alpha"), brain: "Gamma" },
  ] }));
  const index = [
    [hygieneCheckout, "Alpha"],
    [hygieneCheckout, "AlphaFeature"],
    [registeredCheckout, "AlphaRegistered"],
    [otherCheckout, "gAmMa"],
    [join(inputs.base, "beta"), "Beta"],
  ];
  writeFileSync(join(sharedBrainRoot, "BRAIN_INDEX.md"),
    index.map(([path, brain]) => `| \`${path}\` | [${brain}](handoffs/${brain}.md) |`).join("\n"));

  const payload = watchProjects({ ...inputs, now, sharedBrainRoot, activity: new AgentActivity(),
    officeProjects: createOfficeProjects({ file }), listWorktrees: (path) => path === root ? [registeredCheckout] : [] });
  const expected = ["alpha", "gamma-local", "gamma-extra", "beta"];
  assert.deepEqual(payload.catalog.map(({ id }) => id), expected);
  assert.deepEqual(Object.keys(payload.projects), expected);
});

test("Shared Brain discovery keeps unrelated roots with the same unclaimed brain name", (t) => {
  const inputs = fixture(t);
  const root = join(inputs.base, "alpha");
  const sibling = join(inputs.base, "beta");
  const worktree = join(inputs.base, "alpha-wt");
  mkdirSync(worktree);

  const payload = watchProjects({ ...inputs, now, sharedBrainRoot: null, activity: new AgentActivity(),
    discover: () => [
      { id: "alpha", name: "Alpha", root, brain: "Example" },
      { id: "beta", name: "Beta", root: sibling, brain: "Example" },
      { id: "alpha-worktree", name: "Alpha Worktree", root: worktree, brain: "Example" },
    ],
    listWorktrees: (path) => path === root ? [worktree] : [],
  });
  assert.deepEqual(payload.catalog.map(({ id }) => id), ["alpha", "beta"]);
});

test("Shared Brain is opt-in and the RelayDock environment variable takes precedence", (t) => {
  const inputs = fixture(t);
  const { RELAYDOCK_SHARED_BRAIN_ROOT: current, IZU_SHARED_BRAIN_ROOT: legacy } = process.env;
  t.after(() => {
    for (const [key, value] of Object.entries({ RELAYDOCK_SHARED_BRAIN_ROOT: current, IZU_SHARED_BRAIN_ROOT: legacy })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  delete process.env.RELAYDOCK_SHARED_BRAIN_ROOT;
  delete process.env.IZU_SHARED_BRAIN_ROOT;
  assert.equal(DEFAULT_ROOT, null);
  assert.equal(BRAIN_PROJECTS.size, 0);
  assert.deepEqual(readSharedBrain(), { available: false, projects: {} });
  for (const [field, folder] of [["IZU_SHARED_BRAIN_ROOT", "alpha"], ["RELAYDOCK_SHARED_BRAIN_ROOT", "beta"]]) {
    const root = join(inputs.base, folder);
    writeFileSync(join(root, "BRAIN_INDEX.md"), "| `" + inputs.cwd + "` | [Fallback](handoffs/Fallback.md) |\n");
    writeFileSync(join(root, "ACTIVE_HANDOFF.md"), `| Fallback | [Fallback](handoffs/Fallback.md) | ${folder} |\n`);
    process.env[field] = root;
    assert.equal(readSharedBrain().projects.fallback.status, folder);
  }
});

test("localWorkspace allows mid-component tildes only in Windows paths", () => {
  const shortPath = "C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\brain";
  assert.equal(localWorkspace(shortPath), shortPath);
  for (const path of ["~/Private", "/home/~user", "/tmp/runner~1", "C:\\Users\\~user\\brain", "C:\\Projects\\~"]) {
    assert.equal(localWorkspace(path), null, path);
  }
});

test("workspace paths parse on POSIX and Windows regardless of the host", () => {
  for (const path of ["/Users/dev/my-app", "/home/dev/api", "C:\\Projects\\my-app"]) {
    assert.equal(localWorkspace(path), path);
    const parsed = parseOfficeProjects(JSON.stringify({ projects: [{ id: "demo", name: "Demo", root: path }] }));
    assert.equal(parsed.projects[0].root, path);
  }
  const path = "/srv/workspaces/demo";
  const catalog = [{ id: "demo", name: "Demo", root: path, brain: "Demo" }];
  assert.equal(workspacePath("demo", catalog), path);
  assert.match(sessionStartPrompt("demo", catalog, "/srv/brain-fixture"), /^Read \/srv\/brain-fixture\/BRAIN_INDEX\.md/);
  assert.match(compactPrompt("demo", catalog, "C:\\Workspaces\\brain-fixture"), /\\skills\\compact-all\\SKILL\.md/);
  assert.equal(compactPrompt("demo", catalog, "//server/share"), null);
  assert.deepEqual(matchRoots("git -C /home/dev/api status", new Map([["demo", "/home/dev/api"]])), ["demo"]);
  assert.deepEqual(analyzeCommand("cd /home/dev/api && codex exec -C ../my-app", "/Users/dev/my-app").dispatches,
    [{ target: "codex", dir: "/home/dev/my-app" }]);
});
