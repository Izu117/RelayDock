import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { observeSessions, projectRoots, verifiedRoot, verifyGitRoot } from "../cli-bridge.mjs";

test("the bridge has no built-in runner targets and rejects unapproved IDs", () => {
  assert.deepEqual([...projectRoots], []);
  for (const project of ["alpha", "beta", "gamma", "delta", "relay", "unknown", "__proto__", "toString", "", null, undefined]) {
    assert.equal(verifiedRoot(project), undefined);
  }
});

test("watch-only projects are rejected by verifiedRoot even when their folder is a real Git top level", (t) => {
  if (process.platform !== "win32") { t.skip("verifyGitRoot is Windows-only"); return; }
  const watchOnly = ["beta", "gamma", "epsilon", "relay"];
  // A synthetic repository proves the Git check alone would pass; only the allowlist refuses.
  const repo = realpathSync.native(mkdtempSync(join(tmpdir(), "izu-git-top-")));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync("git.exe", ["-C", repo, "init", "--quiet", "--template="], { stdio: "ignore", windowsHide: true });
  assert.equal(verifyGitRoot(repo), repo, "the synthetic folder is its own Git top level");
  const junction = join(repo, "alias");
  symlinkSync(repo, junction, "junction");
  assert.equal(verifyGitRoot(junction), undefined, "a junction to a real Git top level fails closed");
  for (const project of watchOnly) assert.equal(verifiedRoot(project), undefined);
  const here = dirname(fileURLToPath(import.meta.url));
  // The launcher also stages tests under runs/phase3a-lab/app/tests, without copying the launcher itself.
  const checkout = realpathSync.native(existsSync(join(here, "..", "Start-VisualOffice.ps1"))
    ? resolve(here, "..", "..") : resolve(here, "..", "..", "..", ".."));
  assert.ok(verifyGitRoot(checkout), "this checkout itself is a real Git top level");
});

test("session observations match the exact checkout, CLI and liveness evidence", (t) => {
  const home = mkdtempSync(join(tmpdir(), "izu-sessions-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, "project");
  const other = join(home, "other-worktree");
  const claude = "10000000-0000-4000-8000-000000000001";
  const codex = "10000000-0000-4000-8000-000000000002";
  const desktop = "10000000-0000-4000-8000-000000000003";
  const options = { claudeHome: home, codexHome: home, processMatches: () => false };
  const sessions = join(home, "sessions");
  mkdirSync(sessions);
  writeFileSync(join(sessions, "123.json"), JSON.stringify({ sessionId: claude, cwd: root, pid: 123 }));
  const date = new Date();
  const day = join(sessions, String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"));
  mkdirSync(day, { recursive: true });
  for (const [id, source] of [[codex, "cli"], [desktop, "vscode"]]) {
    writeFileSync(join(day, id + ".jsonl"),
      JSON.stringify({ type: "session_meta", payload: { id, cwd: root, source } }) + "\n{}\n");
  }
  assert.equal(observeSessions(root, "claude", claude, options).state, "LAST SEEN");
  assert.equal(observeSessions(root, "claude", claude, { ...options, processMatches: () => true }).state, "ACTIVE VERIFIED");
  assert.equal(observeSessions(other, "claude", claude, options).state, "UNKNOWN");
  assert.equal(observeSessions(root, "codex", codex, options).state, "LAST SEEN");
  assert.equal(observeSessions(root, "codex", claude, options).state, "UNKNOWN");
  assert.equal(observeSessions(root, "codex", desktop, options).state, "UNKNOWN");
  assert.deepEqual(observeSessions(root, "codex", undefined, options).map(({ id }) => id), [codex]);
});

test("no assignment endpoint remains: the retired bridges are gone and the dev server registers only the runner", async () => {
  const config = readFileSync(new URL("../vite.config.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(config, /cliBridge|deepseekBridge|deepseek-bridge/);
  const bridge = readFileSync(new URL("../cli-bridge.mjs", import.meta.url), "utf8");
  assert.doesNotMatch(bridge, /__izu\/cli|spawn|Open-ProjectCli|configureServer/);
  const { backgroundRunner } = await import("../background-runner.mjs");
  const paths = [];
  backgroundRunner(verifiedRoot, () => undefined).configureServer({ middlewares: { use: (path) => { paths.push(path); } } });
  assert.ok(paths.length > 0);
  for (const path of paths) assert.doesNotMatch(path, /^\/__izu\/(cli|ds)/);
  for (const gone of ["deepseek-bridge.mjs", "Open-ProjectCli.ps1", "src/task-queue.ts", "src/worker-pool.ts"]) {
    assert.equal(existsSync(new URL("../" + gone, import.meta.url)), false, gone + " must stay removed");
  }
});
