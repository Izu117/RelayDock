import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { Worker } from "node:worker_threads";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const buildScript = fileURLToPath(new URL("../tray/Build-RelayDock.ps1", import.meta.url));
const skip = process.platform !== "win32" ? "WinForms requires Windows"
  : !existsSync(buildScript) ? "The staged Vite lab does not include the desktop tray sources" : false;

const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const checks = [
  "snapshot", "catalog-replacement", "lanes", "parallel-workers", "hud-agent-labels", "alerts", "tooltip", "icons", "state", "server-identity", "transport", "stale-20s",
  "repo-arguments", "launcher-logs", "launcher-timeout", "launcher-cancel", "teardown", "browser-guard", "tray-palette", "mini-hud",
  "app-registry", "local-ai-presets", "app-job", "metrics", "glass-popup",
  "runtime-config", "config-folder-target", "profile-conflict", "dock-activation", "startup-ownership", "windows-startup", "standalone", "launch-modes", "launch-only-console", "custom-app-add", "duplicate-exe-path", "reserved-preset-ids", "start-menu-discovery",
  "schedule-triggers", "schedule-ledger", "schedule-dry-run", "schedule-safety", "schedule-execution",
  "schedule-manual-quiet", "schedule-recovery", "schedule-eligibility", "schedule-shutdown", "schedule-launch-only",
  "task-scheduler-sync", "schema-migration", "config-export-import",
];

test("workflow version, release tag and public provenance gates", { skip: !existsSync(buildScript) }, () => {
  const manifest = new URL("../../docs/public-export-allowlist.json", import.meta.url);
  if (existsSync(manifest)) {
    assert.ok(JSON.parse(readFileSync(manifest, "utf8")).include.includes("visual-office/tests/standalone-server.test.mjs"));
  }
  for (const name of ["ci", "release"]) {
    const yaml = readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), "utf8");
    assert.ok(yaml.includes("$pkgVer = (Get-Content visual-office/package.json -Raw | ConvertFrom-Json).version"));
    assert.ok(yaml.includes('if ($LASTEXITCODE -ne 0 -or $version.Trim() -cne "RelayDock $pkgVer.0") { throw'));
    assert.match(yaml, /\$report\.checks\.Count -ne 51\)/);
    if (name === "release") {
      const guard = yaml.indexOf('if ($env:GITHUB_REF_NAME -cne "v$pkgVer") { throw');
      assert.ok(guard >= 0 && guard < yaml.indexOf("gh release"));
      assert.ok(yaml.includes('if ($env:RELEASE_TAG -cne "v$pkgVer") { throw'));
      assert.match(yaml, /if: github\.event\.repository\.private == false\s+uses: actions\/attest-build-provenance@v2/);
    }
  }
});

test("standalone entry starts through a junction or directory symlink", { skip: !existsSync(buildScript) }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "RelayDock entry "));
  try {
    const app = join(dir, "app");
    const link = join(dir, "linked");
    mkdirSync(join(app, "dist"), { recursive: true });
    const source = fileURLToPath(new URL("../", import.meta.url));
    for (const file of readdirSync(source).filter(name => name.endsWith(".mjs"))) {
      copyFileSync(join(source, file), join(app, file));
    }
    mkdirSync(join(app, "src"));
    for (const file of readdirSync(join(source, "src")).filter(name => name.endsWith(".mjs"))) {
      copyFileSync(join(source, "src", file), join(app, "src", file));
    }
    symlinkSync(app, link, process.platform === "win32" ? "junction" : "dir");
    const worker = new Worker(join(link, "server.mjs"), {
      argv: ["--port", "0"], stdout: true,
      env: { ...process.env, RELAYDOCK_ENABLE_DEV_RUNNER: "0" },
    });
    const timeout = setTimeout(() => worker.terminate(), 10000);
    try {
      const [line] = await Promise.race([once(worker.stdout, "data"), once(worker, "exit")]);
      assert.match(String(line), /listening on http:\/\/127\.0\.0\.1:[1-9]\d*/);
    } finally {
      clearTimeout(timeout);
      await worker.terminate();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Office launcher rebuilds only for newer release inputs", { skip }, () => {
  const dir = mkdtempSync(join(tmpdir(), "RelayDock timestamps "));
  try {
    const tray = join(dir, "visual-office", "tray");
    const lab = join(dir, "runs", "phase3a-lab");
    mkdirSync(tray, { recursive: true });
    mkdirSync(lab, { recursive: true });
    copyFileSync(new URL("../Open-VisualOffice.ps1", import.meta.url), join(dir, "visual-office", "Open-VisualOffice.ps1"));
    writeFileSync(join(lab, "RelayDock.exe"), "");
    for (const file of ["RelayDock.cs", "RelayDock.New.cs", "RelayDock.SelfTest.cs", "RelayDock.ico"])
      writeFileSync(join(tray, file), "");
    writeFileSync(join(tray, "Build-RelayDock.ps1"), "'rebuilt'");
    const result = runLogged(dir, process.env, "powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `
      $ErrorActionPreference = 'Stop'
      function Start-Process { param($FilePath, $ArgumentList, $WorkingDirectory) 'opened' }
      $time = [DateTime]::UtcNow.Date
      (Get-Item runs/phase3a-lab/RelayDock.exe).LastWriteTimeUtc = $time
      $files = Get-ChildItem visual-office/tray -File
      foreach ($file in $files) { $file.LastWriteTimeUtc = $time }
      foreach ($file in $files) {
        $file.LastWriteTimeUtc = $time.AddMinutes(1)
        $actual = (& ./visual-office/Open-VisualOffice.ps1) -join ','
        $expected = if ($file.Name -eq 'RelayDock.SelfTest.cs') { 'opened' } else { 'rebuilt,opened' }
        if ($actual -ne $expected) { throw "$file returned $actual" }
        $file.LastWriteTimeUtc = $time
      }
    `], 15000, dir);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.output);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function runLogged(dir, env, file, args, timeout, cwd) {
  const log = join(dir, "child.log");
  const fd = openSync(log, "w");
  let child;
  try {
    child = spawnSync(file, args, { cwd, stdio: ["ignore", fd, fd], env, windowsHide: true, timeout });
  } finally {
    closeSync(fd);
  }
  return { error: child.error, status: child.status, output: readFileSync(log, "utf8") };
}

const lockedBuild = `
$ErrorActionPreference = 'Stop'
$lock = [IO.File]::Open($env:RELAYDOCK_TEST_EXE, 'Open', 'Read', 'Read')
try {
    & $env:RELAYDOCK_TEST_BUILD -OutputPath $env:RELAYDOCK_TEST_EXE
} finally {
    $lock.Dispose()
}
`;

for (const [shell, version] of [["pwsh", /^\d+\./], ["powershell.exe", /^5\.1\./]]) {
  test(`RelayDock builds and protects a locked executable with ${shell}`, { skip }, (t) => {
    const dir = mkdtempSync(join(tmpdir(), "RelayDock test "));
    const binary = join(dir, "RelayDock.exe");
    const testBinary = join(dir, "RelayDock.Test.exe");
    const env = { ...process.env, RELAYDOCK_TEST_BUILD: buildScript, RELAYDOCK_TEST_EXE: binary };
    const run = (file, args, timeout) => runLogged(dir, env, file, args, timeout);
    const shellArgs = ["-NoProfile", "-NonInteractive"];
    const build = (output = binary) => {
      const flags = output === testBinary ? ["-IncludeSelfTest"] : [];
      const result = run(shell, [...shellArgs, "-File", buildScript, ...flags, "-OutputPath", output], 30_000);
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.output);
      const banner = /RelayDock\.exe\s+·\s+(\d+) bytes\s+·\s+SHA-256 ([0-9A-F]{64})/.exec(result.output);
      assert.ok(banner, result.output);
      const size = statSync(output).size;
      assert.ok(output === binary ? size < 350_000 : size <= 450_000);
      assert.equal(Number(banner[1]), size);
      assert.equal(banner[2], sha256(output).toUpperCase());
    };
    const sha256 = (output = binary) => createHash("sha256").update(readFileSync(output)).digest("hex");

    try {
      const probe = run(shell, [...shellArgs, "-Command", "$PSVersionTable.PSVersion.ToString()"], 15_000);
      if (probe.error?.code === "ENOENT") {
        t.skip(`${shell} is not installed`);
        return;
      }
      assert.ifError(probe.error);
      assert.equal(probe.status, 0, probe.output);
      assert.match(probe.output.trim(), version);

      build();
      t.diagnostic(`RelayDock.exe: ${statSync(binary).size} bytes`);
      const release = run(binary, ["--version"], 5_000);
      assert.ifError(release.error);
      assert.equal(release.status, 0, release.output);
      assert.equal(release.output.trim(), `RelayDock ${pkg.version}.0`);
      const disabled = run(binary, ["--self-test"], 5_000);
      assert.ifError(disabled.error);
      assert.equal(disabled.status, 1, disabled.output);
      assert.match(disabled.output, /-IncludeSelfTest/);

      build(testBinary);
      t.diagnostic("RelayDock.Test.exe: " + statSync(testBinary).size + " bytes");
      const selfTest = run(testBinary, ["--self-test"], 35_000);
      assert.ifError(selfTest.error);
      assert.equal(selfTest.status, 0, selfTest.output);
      assert.equal(new Set(checks).size, 51);
      assert.deepEqual(JSON.parse(selfTest.output), { result: "PASS", checks });

      for (const args of [["--repo"], ["--repo", "--show"], ["--repo", dir],
        ["--data-dir"], ["--data-dir", dir, "--data-dir", dir], ["--standalone", "--standalone"]]) {
        const invalid = run(binary, args, 5_000);
        assert.ifError(invalid.error);
        assert.equal(invalid.status, 1, invalid.output);
        assert.match(invalid.output, /--repo/);
      }

      appendFileSync(binary, "locked destination fixture");
      const before = sha256();
      const locked = run(shell, [...shellArgs, "-Command", lockedBuild], 30_000);
      assert.ifError(locked.error);
      assert.equal(locked.status, 1, locked.output);
      assert.match(locked.output, /Replace/);
      assert.equal(sha256(), before, "failed replace must preserve the complete destination");
      assert.deepEqual(readdirSync(dir).sort(), ["RelayDock.Test.exe", "RelayDock.exe", "child.log"]);

      build();
      assert.notEqual(sha256(), before, "the unlocked destination must be replaceable");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
