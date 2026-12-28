import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join, relative, sep } from "node:path";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";

const root = new URL("../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, root), "utf8");

test("only an explicit dev opt-in mounts the runner", async () => {
  const previous = process.env.RELAYDOCK_ENABLE_DEV_RUNNER;
  try {
    for (const value of [undefined, "0", "true", "1"]) {
      if (value === undefined) delete process.env.RELAYDOCK_ENABLE_DEV_RUNNER;
      else process.env.RELAYDOCK_ENABLE_DEV_RUNNER = value;
      if (value === "1" && !existsSync(new URL("../background-runner.mjs", import.meta.url))) {
        await assert.rejects(import("../vite.config.mjs?runner=1"), {
          code: "ERR_MODULE_NOT_FOUND", message: /background-runner\.mjs/,
        });
        continue;
      }
      const { default: config } = await import(`../vite.config.mjs?runner=${value}`);
      assert.deepEqual(config.plugins.map((plugin) => plugin.name), [
        "protect-office-agents",
        ...(value === "1" ? ["izu-background-runner"] : []),
        "izu-session-watch",
      ]);
    }
  } finally {
    if (previous === undefined) delete process.env.RELAYDOCK_ENABLE_DEV_RUNNER;
    else process.env.RELAYDOCK_ENABLE_DEV_RUNNER = previous;
  }
});

test("public agent registry is empty and generic", () => {
  const raw = read("visual-office/office-agents.json");
  assert.deepEqual(JSON.parse(raw).agents, []);
  assert.doesNotMatch(raw, /fable|deepseek|opencode-cli|kryptonite/i);
});

test("web and tray versions match", () => {
  const { version } = JSON.parse(read("visual-office/package.json"));
  assert.equal(version, "2.0.0");
  const lock = JSON.parse(read("visual-office/package-lock.json"));
  assert.equal(lock.version, version);
  assert.equal(lock.packages[""].version, version);
  assert.equal(JSON.parse(read("docs/public-export-allowlist.json")).version, version);
  const winget = read("packaging/winget/RelayDock.yaml");
  assert.equal(winget.match(/^PackageVersion: (\S+)$/m)?.[1], version);
  assert.equal(winget.match(/^ +InstallerUrl: (\S+)$/m)?.[1],
    `https://github.com/Izu117/RelayDock/releases/download/v${version}/RelayDock.exe`);
  const tray = read("visual-office/tray/RelayDock.cs");
  for (const field of ["AssemblyVersion", "AssemblyFileVersion"]) {
    assert.ok(tray.includes(`[assembly: ${field}("${version}.0")]`), field);
  }
});

test("public sources exclude private presets and Neon Composer", () => {
  for (const file of readdirSync(new URL("visual-office/tray/", root))) {
    if (/\.cs$/i.test(file)) assert.doesNotMatch(read("visual-office/tray/" + file), /everyweeb|subloom/i, file);
  }
  for (const file of readdirSync(new URL("visual-office/src/", root), { recursive: true })) {
    assert.doesNotMatch(file, /neon-composer/i);
  }
  assert.doesNotMatch(read("visual-office/src/office-board.ts"), /neon-composer/i);
  assert.doesNotMatch(read("docs/architecture.md"), /neon[\s-]+composer/i);
});

test("public export paths exist and cannot overlap exclusions", () => {
  const { version, include, exclude } = JSON.parse(read("docs/public-export-allowlist.json"));
  assert.equal(version, "2.0.0");
  assert.ok(Array.isArray(include) && include.length > 0);
  assert.ok(Array.isArray(exclude) && exclude.length > 0);
  for (const file of ["relaydock-schedules.json", "relaydock-schedule-state.json"]) {
    assert.ok(exclude.includes(file) && exclude.includes("visual-office/" + file), file);
  }
  const key = (path) => {
    assert.match(path, /^(?!.*(?:^|\/)\.{1,2}(?:\/|$))(?:[\w.-]+\/)*[\w.-]+\/?$/);
    return path.toLowerCase().replace(/\/?$/, "/");
  };
  const denied = exclude.map(key);
  for (const path of include) {
    const allowed = key(path);
    const info = statSync(new URL(path, root));
    assert.ok(path.endsWith("/") ? info.isDirectory() : info.isFile(), path);
    for (const blocked of denied) {
      assert.ok(!allowed.startsWith(blocked) && !blocked.startsWith(allowed), `${path} overlaps ${blocked}`);
    }
  }
});

test("clean public export stages Office Mode and loads Vite without the dev runner", async (t) => {
  const { include, exclude } = JSON.parse(read("docs/public-export-allowlist.json"));
  // Resolve installed Vite from the parent without copying dependencies into the export.
  const source = fileURLToPath(root);
  const dir = mkdtempSync(join(source, "visual-office", ".export-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const path of include) {
    cpSync(join(source, path), join(dir, path), {
      recursive: true,
      filter(file) {
        const name = relative(source, file).split(sep).join("/");
        return !exclude.some((entry) => entry.endsWith("/") ? (name + "/").startsWith(entry) : name === entry);
      },
    });
  }

  const manifest = "packaging/winget/RelayDock.yaml";
  assert.ok(include.includes(manifest));
  assert.ok(statSync(join(dir, manifest)).isFile());
  const app = join(dir, "visual-office");
  const exported = (name) => readFileSync(join(app, name), "utf8");
  assert.ok(include.includes("visual-office/server.mjs"));
  assert.ok(statSync(join(app, "server.mjs")).isFile());
  const list = exported("Start-VisualOffice.ps1").match(/^\$items\s*=\s*([^$]+?)\s*^\$optionalItems/m)?.[1];
  assert.match(list, /^'[^']+'(?:,\s*'[^']+')*$/);
  const mandatory = Array.from(list.matchAll(/'([^']+)'/g), ([, item]) => item);
  assert.ok(mandatory.includes("server.mjs"));
  for (const item of mandatory) {
    assert.ok(existsSync(join(app, item)), item);
  }
  for (const file of ["background-runner.mjs", "runner-host.py", "Test-ClaudeProcess.ps1"]) {
    assert.equal(existsSync(join(app, file)), false, file);
  }
  const previous = process.env.RELAYDOCK_ENABLE_DEV_RUNNER;
  try {
    delete process.env.RELAYDOCK_ENABLE_DEV_RUNNER;
    const { default: config } = await import(pathToFileURL(join(app, "vite.config.mjs")).href);
    assert.deepEqual(config.plugins.map(({ name }) => name), ["protect-office-agents", "izu-session-watch"]);
    let guard;
    config.plugins[0].configureServer({ config: { root: app }, middlewares: { use(fn) { guard = fn; } } });
    for (const file of ["relaydock-schedules.json", "relaydock-schedule-state.json"]) {
      const response = { end() {} };
      guard({ url: "/" + file }, response, () => assert.fail(file));
      assert.equal(response.statusCode, 403, file);
    }
  } finally {
    if (previous !== undefined) process.env.RELAYDOCK_ENABLE_DEV_RUNNER = previous;
  }

  const { version } = JSON.parse(exported("package.json"));
  const lock = JSON.parse(exported("package-lock.json"));
  assert.equal(version, "2.0.0");
  assert.equal(lock.version, version);
  assert.equal(lock.packages[""].version, version);
  const tray = exported("tray/RelayDock.cs");
  for (const field of ["AssemblyVersion", "AssemblyFileVersion"]) {
    assert.ok(tray.includes('[assembly: ' + field + '("' + version + '.0")]'), field);
  }
});
