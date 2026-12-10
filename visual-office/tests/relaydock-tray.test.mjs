import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const buildScript = fileURLToPath(new URL("../tray/Build-RelayDock.ps1", import.meta.url));
const skip = process.platform !== "win32" ? "WinForms requires Windows"
  : !existsSync(buildScript) ? "The staged Vite lab does not include the desktop tray sources" : false;

const checks = [
  "snapshot", "catalog-replacement", "lanes", "parallel-workers", "hud-agent-labels", "alerts", "tooltip", "icons", "state", "server-identity", "transport", "stale-20s",
  "repo-arguments", "launcher-logs", "teardown", "browser-guard", "tray-palette", "mini-hud",
  "app-registry", "local-ai-presets", "app-job", "metrics", "glass-popup",
];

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
    const log = join(dir, "child.log");
    const env = { ...process.env, RELAYDOCK_TEST_BUILD: buildScript, RELAYDOCK_TEST_EXE: binary };
    const run = (file, args, timeout) => {
      const fd = openSync(log, "w");
      let child;
      try {
        child = spawnSync(file, args, { stdio: ["ignore", fd, fd], env, windowsHide: true, timeout });
      } finally {
        closeSync(fd);
      }
      return { error: child.error, status: child.status, output: readFileSync(log, "utf8") };
    };
    const shellArgs = ["-NoProfile", "-NonInteractive"];
    const build = () => {
      const result = run(shell, [...shellArgs, "-File", buildScript, "-OutputPath", binary], 30_000);
      assert.ifError(result.error);
      assert.equal(result.status, 0, result.output);
      const banner = /RelayDock\.exe\s+·\s+(\d+) bytes\s+·\s+SHA-256 ([0-9A-F]{64})/.exec(result.output);
      assert.ok(banner, result.output);
      const size = statSync(binary).size;
      assert.ok(size < 350_000);
      assert.equal(Number(banner[1]), size);
      assert.equal(banner[2], sha256().toUpperCase());
    };
    const sha256 = () => createHash("sha256").update(readFileSync(binary)).digest("hex");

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
      const selfTest = run(binary, ["--self-test"], 25_000);
      assert.ifError(selfTest.error);
      assert.equal(selfTest.status, 0, selfTest.output);
      assert.deepEqual(JSON.parse(selfTest.output), { result: "PASS", checks });

      for (const args of [["--repo"], ["--repo", "--show"], ["--repo", dir]]) {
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
      assert.deepEqual(readdirSync(dir).sort(), ["RelayDock.exe", "child.log"]);

      build();
      assert.notEqual(sha256(), before, "the unlocked destination must be replaceable");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}
