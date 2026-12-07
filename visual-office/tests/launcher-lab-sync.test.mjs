import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Runs the launcher's own Get-LabDrift (extracted by PowerShell's parser, so the launcher itself is not started)
// against temporary source and lab trees. No listener, port or real lab is involved.
// The tests run from visual-office/tests, or as staged copies from <checkout>/runs/phase3a-lab/app/tests where the
// launcher is not copied. Use the sibling launcher when present, otherwise the nearest ancestor checkout's.
function findLauncher() {
  const here = dirname(fileURLToPath(import.meta.url));
  const sibling = join(here, "..", "Start-VisualOffice.ps1");
  if (existsSync(sibling)) return sibling;
  for (let dir = here, parent = dirname(dir); parent !== dir; dir = parent, parent = dirname(dir)) {
    const candidate = join(dir, "visual-office", "Start-VisualOffice.ps1");
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("Start-VisualOffice.ps1 not found beside or above " + here);
}
const launcher = findLauncher();
const harness = `
param([string]$Launcher, [string]$Source, [string]$Lab, [switch]$SyncOptional)
$ast = [System.Management.Automation.Language.Parser]::ParseFile($Launcher, [ref]$null, [ref]$null)
$fn = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq 'Get-LabDrift' }, $true)
Invoke-Expression $fn.Extent.Text
$text = Get-Content -LiteralPath $Launcher -Raw
$list = [System.Management.Automation.Language.Parser]::ParseInput($text, [ref]$null, [ref]$null).Find({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq '$items' }, $true).Right.Extent.Text
$items = Invoke-Expression $list
$optional = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq '$optionalItems' }, $true)
$optionalItems = Invoke-Expression $optional.Right.Extent.Text
if ($SyncOptional) {
    $loop = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.ForEachStatementAst] -and $n.Condition.Extent.Text -eq '$optionalItems' }, $true)
    $app = $Lab
    Invoke-Expression ($loop.Extent.Text.Replace('$PSScriptRoot', '$Source'))
}
$drift = Get-LabDrift -Source $Source -Lab $Lab -Items $items -OptionalItems $optionalItems
ConvertTo-Json -Compress -InputObject $drift
`;

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "izu-lab-sync-"));
  const source = join(root, "source");
  const files = {
    "package.json": "{}", "tsconfig.json": "{}", "index.html": "<html>", "session-watch.mjs": "watch", "agent-activity.mjs": "agent",
    "brain-hygiene.mjs": "hygiene", "provider-adapters.mjs": "adapters", "cursor-activity.mjs": "cursor",
    "src/office-board.ts": "page", "src/deep/helper.ts": "helper", "tests/a.test.mjs": "test",
    "node_modules/dep/index.js": "dep", "src/debug.log": "log",
  };
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(source, name, ".."), { recursive: true });
    writeFileSync(join(source, name), text);
  }
  const lab = join(root, "lab");
  cpSync(source, lab, { recursive: true });
  for (const skipped of ["tests", "node_modules", "src/debug.log"]) rmSync(join(lab, skipped), { recursive: true, force: true });
  return { root, source, lab };
}
const snapshot = (dir) => {
  const out = {};
  const walk = (base, rel = "") => { for (const e of readdirSync(join(base, rel), { withFileTypes: true })) {
    const p = rel ? rel + "/" + e.name : e.name; if (e.isDirectory()) walk(base, p); else out[p] = readFileSync(join(base, p), "utf8"); } };
  walk(dir);
  return out;
};
function runHarness(script, args) {
  const log = join(dirname(script), "powershell.log");
  const output = openSync(log, "w");
  try { execFileSync("pwsh", ["-NoProfile", "-File", script, ...args], { windowsHide: true, stdio: ["ignore", output, output] }); }
  finally { closeSync(output); }
  return JSON.parse(readFileSync(log, "utf8").trim());
}
const drift = (f, syncOptional = false) => {
  const script = join(f.root, "drift.ps1");
  writeFileSync(script, harness);
  return runHarness(script, ["-Launcher", launcher, "-Source", f.source, "-Lab", f.lab, ...(syncOptional ? ["-SyncOptional"] : [])]);
};

test("the optional registry copies when present and a deleted source is reported and removed from a stopped lab", () => {
  const f = fixture();
  try {
    const source = join(f.source, "office-agents.json");
    const lab = join(f.lab, "office-agents.json");
    assert.deepEqual(drift(f, true), [], "the registry may be absent from both locations");
    writeFileSync(source, "{}");
    assert.deepEqual(drift(f, true), []);
    assert.equal(readFileSync(lab, "utf8"), "{}");
    rmSync(source);
    assert.deepEqual(drift(f), ["office-agents.json"]);
    assert.ok(existsSync(lab), "the drift check is read-only");
    assert.deepEqual(drift(f, true), []);
    assert.equal(existsSync(lab), false);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("the optional projects config reports additions, edits and removals and is staged only when stopped", () => {
  const f = fixture();
  try {
    const name = "office-projects.json";
    const source = join(f.source, name);
    const lab = join(f.lab, name);
    writeFileSync(source, '{"projects":[]}');
    assert.deepEqual(drift(f), [name]);
    assert.equal(existsSync(lab), false);
    assert.deepEqual(drift(f, true), []);
    assert.equal(readFileSync(lab, "utf8"), '{"projects":[]}');
    writeFileSync(source, '{"projects":[],"replaceDefaults":true}');
    assert.deepEqual(drift(f), [name]);
    assert.deepEqual(drift(f, true), []);
    assert.equal(readFileSync(lab, "utf8"), readFileSync(source, "utf8"));
    rmSync(source);
    assert.deepEqual(drift(f), [name]);
    assert.ok(existsSync(lab));
    assert.deepEqual(drift(f, true), []);
    assert.equal(existsSync(lab), false);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("matching copies report no drift, and tests, node_modules and logs are ignored", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.source, "tests/a.test.mjs"), "changed test");
    writeFileSync(join(f.source, "src/debug.log"), "changed log");
    assert.deepEqual(drift(f), []);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("one changed file is reported by relative path, and the check leaves the lab untouched", () => {
  const f = fixture();
  try {
    writeFileSync(join(f.lab, "src/deep/helper.ts"), "HELPER"); // same length, different content
    const before = snapshot(f.lab);
    assert.deepEqual(drift(f), ["src/deep/helper.ts"]);
    assert.deepEqual(snapshot(f.lab), before);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("lab-only runtime files are reported and lab-only logs and skipped directories are ignored", () => {
  const f = fixture();
  try {
    for (const name of ["src/deep/old.ts", "src/retired/nested.ts", "src/deep/debug.log",
      "src/dist/ignored.js", "src/deep/logs/ignored.txt", "src/tests/ignored.mjs", "src/node_modules/ignored.js"]) {
      const file = join(f.lab, name);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, "lab-only");
    }
    const before = snapshot(f.lab);
    assert.deepEqual(drift(f), ["src/deep/old.ts", "src/retired/nested.ts"]);
    assert.deepEqual(snapshot(f.lab), before);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("a missing required file and a partial manual sync are both reported", () => {
  const f = fixture();
  try {
    rmSync(join(f.lab, "session-watch.mjs"));
    writeFileSync(join(f.lab, "src/office-board.ts"), "stale page");
    assert.deepEqual(drift(f), ["session-watch.mjs", "src/office-board.ts"]);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("Brain Hygiene is required in the lab and checked by content", () => {
  const f = fixture();
  try {
    const module = join(f.lab, "brain-hygiene.mjs");
    rmSync(module);
    assert.deepEqual(drift(f), ["brain-hygiene.mjs"]);
    writeFileSync(module, "HYGIENE"); // same length, different content
    assert.deepEqual(drift(f), ["brain-hygiene.mjs"]);
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

test("the Cursor reader and provider adapters each require an exact lab copy", () => {
  const f = fixture();
  try {
    for (const name of ["provider-adapters.mjs", "cursor-activity.mjs"]) {
      const lab = join(f.lab, name);
      const original = readFileSync(lab, "utf8");
      rmSync(lab);
      assert.deepEqual(drift(f), [name], `${name} is required`);
      writeFileSync(lab, original.toUpperCase());
      assert.deepEqual(drift(f), [name], `${name} is checked by content`);
      writeFileSync(lab, original);
    }
  } finally { rmSync(f.root, { recursive: true, force: true }); }
});

// Runs the launcher's own $retired list and removal loop (both extracted by the parser) against a temporary fake
// staged lab, with $app pointed at it. The real lab under runs/phase3a-lab/app is never touched.
const cleanupHarness = `
param([string]$Launcher, [string]$Lab)
$ast = [System.Management.Automation.Language.Parser]::ParseFile($Launcher, [ref]$null, [ref]$null)
$retiredAst = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] -and $n.Left.Extent.Text -eq '$retired' }, $true)
$loop = $ast.Find({ param($n) $n -is [System.Management.Automation.Language.ForEachStatementAst] -and $n.Condition.Extent.Text -eq '$retired' }, $true)
$app = $Lab
$retired = Invoke-Expression $retiredAst.Right.Extent.Text
Invoke-Expression $loop.Extent.Text
ConvertTo-Json -Compress -InputObject @($retired)
`;
const RETIRED = ["src/vendor", "src/main.ts", "src/style.css", "src/demo.ts", "src/rail-toggle.ts", "src/activity-scene.ts", "src/layout.ts",
  "src/lighting.ts", "src/ambient-motion.ts", "src/workstations.ts", "src/sharp-scale.ts", "src/day-night.ts", "src/idle-behavior.ts",
  "src/wall-clock.ts", "src/scene-v2.ts", "tests/scene-v2.test.mjs", "tests/layout.test.mjs", "tests/walk-motion.test.mjs",
  "public"];
const LIVE = ["src/entry.ts", "src/route.ts", "src/runner-page.ts", "src/office-board.ts", "src/legacy-notice.ts", "src/presence.ts",
  "src/studio-live.ts", "src/office-2d.css", "tests/office-2d.test.mjs"];

test("the retired 2D/Pixi files stay out of the checkout, and the launcher removes them from an older staged lab", () => {
  const checkout = dirname(launcher);
  for (const gone of RETIRED) assert.equal(existsSync(join(checkout, gone)), false, gone + " stays removed from the checkout");
  for (const live of LIVE) assert.equal(existsSync(join(checkout, live)), true, live + " is live");

  const root = mkdtempSync(join(tmpdir(), "izu-lab-cleanup-"));
  try {
    const lab = join(root, "app");
    const stale = [...RETIRED.filter((name) => name !== "src/vendor" && name !== "public"),
      "src/vendor/office-ai/renderer/OfficeScene.ts", "public/static/props/dais.png", "public/static/props/arcade.png",
      "public/static/chibi/expert.png", "public/OfficeAI-LICENSE.txt"];
    const kept = [...LIVE, "tests/board.test.mjs"];
    for (const name of [...stale, ...kept]) {
      mkdirSync(dirname(join(lab, name)), { recursive: true });
      writeFileSync(join(lab, name), name);
    }
    const script = join(root, "cleanup.ps1");
    writeFileSync(script, cleanupHarness);
    const listed = runHarness(script, ["-Launcher", launcher, "-Lab", lab]);
    for (const gone of RETIRED) {
      assert.ok(listed.includes(gone), gone + " is in $retired");
      assert.equal(existsSync(join(lab, gone)), false, gone + " is removed from the staged lab");
    }
    for (const live of kept) assert.equal(readFileSync(join(lab, live), "utf8"), live, live + " is left alone");
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("the launcher exits 3 for drift only inside the verified-lab branch and keeps its other branches", () => {
  const text = readFileSync(launcher, "utf8").replace(/\r\n/g, "\n");
  assert.match(text, /\$labDriftExit = 3/);
  const branch = text.slice(text.indexOf("if ($isLab -and -not ($Install"), text.indexOf("if ($isLab) { throw"));
  assert.match(branch, /Get-LabDrift/);
  assert.match(branch, /exit \$labDriftExit/);
  assert.match(text, /is not the RelayDock lab server/, "foreign listener message unchanged");
  assert.match(text, /Stop it first, then rerun with -Install/, "explicit modes still stop with a message");
  assert.equal(text.indexOf("Get-LabDrift -Source") > text.indexOf("$listener = Get-NetTCPConnection"), true);
});
