import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { test } from "node:test";
import { classifyProcesses, createProcessSensor } from "../process-sensor.mjs";

const ROOT = String.raw`G:\fixture\RelayDock`;
const WORKTREE = String.raw`G:\fixture\Worktree`;
const OTHER = String.raw`G:\fixture\other`;
const CLAUDE_DESKTOP = String.raw`C:\Program Files\WindowsApps\Claude_123\app\claude.exe`;
const CODEX_DESKTOP = String.raw`C:\Program Files\WindowsApps\OpenAI.Codex_123\app\codex.exe`;
const NODE_SHIM = String.raw`C:\Users\fixture\npm\node_modules\@openai\codex\bin\codex.js`;
const START = Date.parse("2026-12-03T08:00:00Z");
const inputs = { roots: new Map([["relay", [ROOT, WORKTREE]], ["other", OTHER]]), agents: [{ id: "fable", commandMatch: ["fable"] }] };
const row = (pid, name, command, parent = 0, path = null, creationDate = "2026-12-03T08:00:00Z") => ({
  ProcessId: pid, ParentProcessId: parent, Name: name + ".exe", ExecutablePath: path, CommandLine: command, CreationDate: creationDate,
});

test("process classification counts native CLIs, npm wrappers once, shell ancestry and registered worktrees", () => {
  const result = classifyProcesses([
    row(1, "pwsh", `pwsh -NoExit -Command "Set-Location -LiteralPath '${WORKTREE}'; claude -p go; cd '${OTHER}'"`),
    row(2, "claude", "claude -p PRIVATE_PROMPT --model claude-opus-4-6", 1),
    row(3, "claude", `claude --project-config-root "${ROOT}" --model=sk-example`, 0, null, "20261203150000.000000+420"),
    row(4, "node", `node --enable-source-maps "${NODE_SHIM}" -p ci -C "${WORKTREE}" e -m gpt-6.2-astra`),
    row(5, "codex", "codex.exe exec PRIVATE_PROMPT", 4),
    row(6, "codex", `codex --cd="${OTHER}" --model=gpt-6.2-sol`),
    row(7, "fable", `fable --cd "${OTHER}\\nested"`),
    row(8, "cmd", `cmd /d /c cd /d "${ROOT}" && powershell -NoLogo`),
    row(9, "powershell", "powershell -NoLogo", 8),
    row(10, "claude", "claude.exe --print PROMPT", 9),
    row(11, "node", `node "${NODE_SHIM}" --cd="${ROOT}/subdir"`),
    row(12, "codex", `codex exec -C "..\\Worktree"`, 8),
  ], inputs);
  const entry = (target, mode, model, pid) => ({ target, mode, model, startedAtMs: START, pid });
  assert.deepEqual(result.get("relay"), {
    claude: [entry("claude", "headless", "claude-opus-4-6", 2), entry("claude", "cli", null, 3), entry("claude", "headless", null, 10)],
    codex: [entry("codex", "exec", "gpt-6.2-astra", 5), entry("codex", "cli", null, 11), entry("codex", "exec", null, 12)], extras: [],
  });
  assert.deepEqual(result.get("other"), { claude: [], codex: [entry("codex", "cli", "gpt-6.2-sol", 6)], extras: [entry("fable", "cli", null, 7)] });
  assert.doesNotMatch(JSON.stringify([...result]), /PRIVATE_PROMPT|sk-example|Users|fixture|CommandLine|ExecutablePath/);
});

test("Cursor Agent alone enters the cursor group, and only for attributed non-utility processes", () => {
  const at = `--workspace "${ROOT}"`;
  const agents = [...inputs.agents, { id: "bad-hosts", commandMatch: ["cursor", "cursor-agent", "code", "antigravity"] }];
  const result = classifyProcesses([
    row(1, "Cursor", `Cursor --folder-uri=file:///G:/fixture/RelayDock`),
    row(2, "Code", `Code "${ROOT}"`),
    row(3, "Antigravity", `Antigravity "${ROOT}"`),
    row(4, "cursor-agent", `cursor-agent -p "PRIVATE_PROMPT" ${at}`),
    row(5, "cursor-agent", `cursor-agent --cd="${WORKTREE}\\src"`),
    row(6, "pwsh", `pwsh -Command "Set-Location '${WORKTREE}'; cursor-agent -p PRIVATE_PROMPT"`),
    row(7, "cursor-agent", "cursor-agent -p PRIVATE_PROMPT", 6),
    row(8, "cursor-agent", `cursor-agent -C "${OTHER}"`),
    row(9, "cursor-agent", `cursor-agent -p "${ROOT}"`),
    row(10, "cursor-agent", `cursor-agent ${at} --help`),
    row(11, "cursor-agent", `cursor-agent ${at} login`),
    row(12, "cursor-agent", `cursor-agent --workspace="${ROOT}-lookalike"`, 6),
    row(13, "cursor-agent", `cursor-agent --add-dir="${ROOT}"`),
    row(14, "cursor-agent", `cursor-agent --workspace="${ROOT}\\.. \\other"`),
    row(15, "cursor-agent", `cursor-agent --workspace="${ROOT}" exec PRIVATE_PROMPT`),
  ], { ...inputs, agents });
  const proc = (pid, mode) => ({ target: "cursor", mode, model: null, startedAtMs: START, pid });
  assert.deepEqual(result.get("relay"), { claude: [], codex: [], extras: [], cursor: [proc(4, "headless"), proc(5, "cli"), proc(7, "headless"), proc(15, "headless")] });
  assert.deepEqual(result.get("other").cursor, [proc(8, "cli")]);
  assert.doesNotMatch(JSON.stringify([...result]), /PRIVATE_PROMPT|fixture|CommandLine|ExecutablePath/);
});

test("IDE hosts contribute only explicit main-window workspace presence, with safe matching and close updates", async (t) => {
  const scope = { ...inputs, roots: new Map([...inputs.roots, ["unicode", String.raw`G:\fixture\Synthèse`]]) };
  let records = [
    row(1, "Cursor", "Cursor --folder-uri=file:///G%3A/fixture/RelayDock"),
    row(2, "Code", `Code --new-window "${WORKTREE}"`),
    row(3, "Antigravity", `Antigravity --file-uri file:///G:/fixture/${encodeURIComponent("Synthèse")}`),
    row(4, "Code", "Code --type=renderer --folder-uri=file:///G:/fixture/other"),
    row(5, "Cursor", "Cursor --type utility --folder-uri=file:///G:/fixture/other"),
    row(6, "Code", `Code --user-data-dir "${OTHER}"`),
    row(7, "Cursor", "Cursor --file-uri=file:///G:/fixture/other/PRIVATE.txt"),
    row(8, "Cursor", "Cursor --folder-uri=file:///G:/fixture/other-lookalike"),
    row(9, "Antigravity", `Antigravity --status "${OTHER}"`),
    row(10, "Code", `Code --goto "${OTHER}"`),
    row(11, "Cursor", "Cursor --folder-uri=file://remote/G:/fixture/other"),
    row(12, "Cursor", "Cursor --folder-uri=file:///G:/fixture/RelayDock"),
    row(13, "Code", "Code --folder-uri=file:///G:/fixture/other/..%20/elsewhere"),
  ];
  let now = START;
  const sensor = createProcessSensor({ platform: "win32", clock: () => now,
    exec: (_file, args, _opts, done) => {
      assert.match(args.at(-1), /Name = 'cursor-agent\.exe'/);
      done(null, JSON.stringify(records));
    } });
  t.after(() => sensor.close());
  sensor.read(scope);
  await setImmediate();
  const sample = sensor.read(scope);
  assert.deepEqual(sample.byProject, new Map());
  assert.deepEqual(sample.ideHosts, new Set(["cursor", "vscode", "antigravity"]));
  assert.equal(sample.cursorHasExplicitWorkspace, true);
  assert.deepEqual(sample.ideByProject, new Map([["relay", new Set(["cursor", "vscode"])], ["unicode", new Set(["antigravity"])]]));
  assert.doesNotMatch(JSON.stringify([...sample.ideByProject]), /fixture|PRIVATE|CommandLine|ExecutablePath/);
  records = records.filter((record) => record.ProcessId === 8);
  now += 1500;
  sensor.read(scope);
  await setImmediate();
  assert.deepEqual(sensor.read(scope).ideByProject, new Map());
  assert.equal(sensor.read(scope).cursorHasExplicitWorkspace, true, "an explicit folder outside the watched projects still suppresses stale fallback");
  records = [row(14, "Cursor", "Cursor"), row(15, "Cursor", "Cursor --file-uri=file:///G:/fixture/other/PRIVATE.txt")];
  now += 1500;
  sensor.read(scope);
  await setImmediate();
  assert.equal(sensor.read(scope).cursorHasExplicitWorkspace, false);
  records = [row(4, "Code", "Code --type=renderer")];
  now += 1500;
  sensor.read(scope);
  await setImmediate();
  assert.deepEqual(sensor.read(scope).ideHosts, new Set());
  assert.deepEqual(sensor.read(scope).ideByProject, new Map());
  assert.deepEqual(sensor.read(scope).seenExit, new Map());
});

test("desktop hosts and persistent tabs, helpers, utilities and look-alike directories are excluded", () => {
  const at = `--cd "${ROOT}"`;
  const result = classifyProcesses([
    row(1, "claude", `"${CLAUDE_DESKTOP}"`, 0, CLAUDE_DESKTOP),
    row(2, "claude", `"${CLAUDE_DESKTOP}" --type=renderer`, 1, CLAUDE_DESKTOP),
    row(3, "claude", `claude --add-dir "${ROOT}"`, 2),
    row(4, "claude", `claude --input-format=stream-json --add-dir "${ROOT}"`),
    row(5, "codex", `"${CODEX_DESKTOP}" ${at}`, 0, CODEX_DESKTOP),
    ...["app-server", "exec-server", "--help", "--version", "login", "mcp"].map((arg, i) => row(6 + i, "codex", `codex ${at} ${arg}`)),
    ...["codex-computer-use-swift", "codex-code-mode-host", "node_repl", "codex-switcher"].map((name, i) => row(12 + i, name, `${name} ${at}`)),
    row(16, "node", `node other.js "${NODE_SHIM}" ${at}`),
    row(17, "codex", `codex -C "${ROOT}-lookalike" exec`),
    row(18, "cmd", `cmd /c cd /d "${ROOT}"`),
    row(19, "codex", `codex -C "${ROOT}\\..\\unwatched" exec`, 18),
    row(20, "codex", `codex exec "don't run --cd ${ROOT}"`),
    row(21, "fable", `fable --help ${at}`),
  ], inputs);
  assert.deepEqual(result, new Map());
});

test("process models are restricted to recognized families and aliases", () => {
  const result = classifyProcesses([
    ...["Sonnet", "opus", "internalProjectName", "gpt-6.2-astra"].map((model, i) =>
      row(i + 1, "claude", `claude --add-dir "${ROOT}" -p go --model=${model}`)),
    ...["gpt-6.2-astra", "o3-mini", "privateCustomerName", "opus"].map((model, i) =>
      row(i + 10, "codex", `codex exec -C "${ROOT}" --model ${model} go`)),
  ], inputs).get("relay");
  assert.deepEqual(result.claude.map((proc) => proc.model), ["sonnet", "opus", null, null]);
  assert.deepEqual(result.codex.map((proc) => proc.model), ["gpt-6.2-astra", "o3-mini", null, null]);
});

test("attribution ignores positional paths and stops at reused parent PIDs", async (t) => {
  const scope = { ...inputs, roots: new Map([...inputs.roots, ["alpha", `${OTHER}\\Alpha`]]) };
  const prompt = `claude -p "${OTHER}\\Alpha"`;
  const records = [
    row(1, "claude", prompt),
    row(2, "pwsh", `pwsh -Command Write-Output "${ROOT}"`),
    row(3, "claude", prompt, 2),
    row(4, "cmd", `cmd /c cd "${ROOT}"`, 0, null, "2026-12-03T08:00:01Z"),
    row(5, "pwsh", "pwsh", 4),
    row(6, "claude", "claude -p go", 5),
    row(7, "codex", "codex exec go", 4),
    row(8, "pwsh", `pwsh -Command "claude -p go; cd '${ROOT}'"`),
    row(9, "claude", "claude -p go", 8),
  ];
  const sensor = createProcessSensor({ platform: "win32", clock: () => START,
    exec: (_file, _args, _opts, done) => done(null, JSON.stringify(records)) });
  t.after(() => sensor.close());
  sensor.read(scope);
  await setImmediate();
  assert.equal(sensor.read(scope).byProject.size, 0);
  assert.equal(sensor.canConfirm("claude"), false, "running headless CLI with an unknown directory");
  assert.equal(sensor.canConfirm("codex"), false, "reused direct parent does not provide a directory");
});

test("only unattributed busy CLIs block confirmation, and a known exit is still recorded", async (t) => {
  const idle = [row(1, "pwsh", "pwsh -NoLogo"), row(2, "claude", "claude", 1), row(3, "codex", "codex", 1)];
  let records = [...idle, row(4, "claude", `claude -p go --cd "${ROOT}"`, 1)];
  let now = START;
  const sensor = createProcessSensor({ platform: "win32", clock: () => now,
    exec: (_file, _args, _opts, done) => done(null, JSON.stringify(records)) });
  t.after(() => sensor.close());
  sensor.read(inputs);
  await setImmediate();
  assert.equal(sensor.canConfirm("claude"), true);
  assert.equal(sensor.canConfirm("codex"), true);

  records = [...idle, row(5, "claude", "claude -p go", 1)];
  now += 1500;
  sensor.read(inputs);
  await setImmediate();
  assert.equal(sensor.canConfirm("claude"), false);
  assert.deepEqual(sensor.read(inputs).seenExit.get("relay").claude.map((proc) => [proc.pid, proc.exitedAtMs]), [[4, now]]);
});

test("async sensor is single-flight, caches for 1500ms, records exits and falls back on query failure", async () => {
  const calls = [];
  let now = START;
  const sensor = createProcessSensor({ platform: "win32", clock: () => now, exec: (...args) => calls.push(args) });
  try {
    assert.equal(sensor.read(inputs).available, false);
    assert.equal(sensor.read(inputs).stale, true);
    now += 2000;
    sensor.read(inputs);
    assert.equal(calls.length, 1);
    const [exe, args, opts, done] = calls[0];
    assert.equal(exe, "powershell.exe");
    assert.deepEqual(args.slice(0, 4), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"]);
    assert.match(args[4], /Get-CimInstance Win32_Process/);
    assert.match(args[4], /Name = 'fable.exe'/);
    assert.match(args[4], /ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine,.*CreationDate/);
    assert.deepEqual(opts, { windowsHide: true, timeout: 2500, maxBuffer: 1024 * 1024 });
    done(null, JSON.stringify(row(10, "codex", `codex --cd "${ROOT}" exec`)));
    await setImmediate();
    assert.equal(sensor.read(inputs).byProject.get("relay").codex[0].pid, 10);
    assert.equal(calls.length, 2, "recheck after the previous slow query settles");
    now += 1499;
    calls[1][3](null, "[]");
    await setImmediate();
    const stopped = sensor.read(inputs);
    assert.equal(stopped.byProject.size, 0);
    assert.equal(stopped.seenExit.get("relay").codex[0].exitedAtMs, now);
    assert.equal(calls.length, 2);
    now += 1;
    sensor.read(inputs);
    calls[2][3](new Error("private process error"));
    await setImmediate();
    assert.equal(sensor.read(inputs).available, false);
    assert.equal(sensor.read(inputs).stale, true);
    now += 1500;
    sensor.read(inputs);
    calls[3][3](null, JSON.stringify([row(11, "codex", "codex exec") ]));
    await setImmediate();
    assert.equal(sensor.read(inputs).available, true);
    assert.equal(sensor.canConfirm("codex"), false, "an unknown inherited cwd cannot prove absence");
    assert.equal(sensor.canConfirm("claude"), true);
  } finally { sensor.close(); }
});

test("process sensor does no work on non-Windows and only schedules refresh while subscribed", async (t) => {
  const unsupported = createProcessSensor({ platform: "linux", exec: () => assert.fail("must not execute") });
  assert.equal(unsupported.read(inputs).available, false);
  unsupported.close();

  let calls = 0;
  let notify = 0;
  const sensor = createProcessSensor({ platform: "win32", refreshMs: 10, exec: (_file, _args, _opts, done) => {
    calls += 1;
    done(null, "[]");
  } });
  t.after(() => sensor.close());
  sensor.read(inputs);
  await new Promise((resolve) => setTimeout(resolve, 35));
  assert.equal(calls, 1, "one request takes one sample");
  sensor.start(() => { notify += 1; });
  await new Promise((resolve) => setTimeout(resolve, 45));
  sensor.stop();
  const stoppedCalls = calls;
  assert.ok(stoppedCalls >= 2);
  assert.equal(notify, 0, "identical samples do not generate early ticks");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, stoppedCalls);
});

test("agy processes classify non-neon Gemini models into extras, respect mode/flags and ignore agy utilities", async (t) => {
  const result = classifyProcesses([
    row(1, "pwsh", `pwsh -NoExit -Command "Set-Location -LiteralPath '${WORKTREE}'; agy --print --mode headless --project epsilon --log-file out.log --model=gemini-4-hydrogen-high 'go'"`),
    row(2, "agy", `agy -p --add-dir "${ROOT}" --model gemini-4-hydrogen-xhigh "PRIVATE_PROMPT"`),
    row(3, "agy", `agy --print --mode headless --project epsilon --log-file out.log --model=gemini-4-hydrogen-high "go"`, 1),
    row(4, "agy", `agy --add-dir "${ROOT}" --model gemini-4-neon`),
    row(5, "agy", `agy --add-dir "${ROOT}"`),
    row(6, "agy", `agy --add-dir "${ROOT}" --model gemini-4-sk-secret123`),
    row(7, "agy", `agy models --add-dir "${ROOT}"`),
    row(8, "agy", `agy help --add-dir "${ROOT}"`),
    row(9, "agy", `agy login`),
    row(10, "agy", `agy --version`),
  ], inputs);
  const entry = (target, mode, model, pid) => ({ target, mode, model, startedAtMs: START, pid });
  assert.deepEqual(result.get("relay").extras, [
    entry("model-gemini-4-hydrogen-xhigh", "headless", "gemini-4-hydrogen-xhigh", 2),
    entry("model-gemini-4-hydrogen-high", "headless", "gemini-4-hydrogen-high", 3),
    entry("gemini", "cli", "gemini-4-neon", 4),
    entry("gemini", "cli", null, 5),
    entry("gemini", "cli", null, 6),
  ]);
  assert.doesNotMatch(JSON.stringify([...result]), /PRIVATE_PROMPT|sk-secret123|CommandLine/);

  const sensor = createProcessSensor({
    platform: "win32",
    clock: () => START,
    exec: (_file, _args, _opts, done) => done(null, JSON.stringify([
      row(11, "agy", `agy -p --model gemini-4-hydrogen-xhigh "PRIVATE_PROMPT"`),
    ])),
  });
  t.after(() => sensor.close());
  sensor.read(inputs);
  await setImmediate();
  assert.equal(sensor.read(inputs).byProject.size, 0);
  assert.equal(sensor.canConfirm("extras"), false, "unattributed headless agy blocks extras confirmation");
});

test("agy -p with utility text stays headless and multiple --add-dir flags stay unattributed", async (t) => {
  const direct = classifyProcesses([
    row(1, "agy", `agy -p "help" --add-dir "${ROOT}"`),
    row(2, "agy", `agy -p=help --add-dir "${ROOT}" --model=gemini-4-hydrogen-high`),
    row(3, "agy", `agy help --add-dir "${ROOT}"`),
    row(4, "pwsh", `pwsh -NoExit -Command "Set-Location -LiteralPath '${ROOT}'; agy -p --add-dir '${ROOT}' --add-dir '${OTHER}' 'go'"`),
    row(5, "agy", `agy -p --add-dir "${ROOT}" --add-dir "${OTHER}" "PRIVATE_PROMPT"`, 4),
    row(6, "agy", `agy -p --add-dir "${ROOT}" --add-dir "${OTHER}" --model=gemini-4-hydrogen-xhigh "go"`),
  ], inputs);
  assert.deepEqual(direct.get("relay").extras, [
    { target: "gemini", mode: "headless", model: null, startedAtMs: START, pid: 1 },
    { target: "model-gemini-4-hydrogen-high", mode: "headless", model: "gemini-4-hydrogen-high", startedAtMs: START, pid: 2 },
  ]);
  assert.equal(direct.has("other"), false);

  const sensor = createProcessSensor({
    platform: "win32",
    clock: () => START,
    exec: (_file, _args, _opts, done) => done(null, JSON.stringify([
      row(10, "pwsh", `pwsh -NoExit -Command "Set-Location -LiteralPath '${ROOT}'"`),
      row(11, "agy", `agy -p --add-dir "${ROOT}" --add-dir "${OTHER}" --model=gemini-4-hydrogen-xhigh "go"`, 10),
    ])),
  });
  t.after(() => sensor.close());
  sensor.read(inputs);
  await setImmediate();
  assert.equal(sensor.read(inputs).byProject.size, 0, "multi-dir agy is not attributed to first --add-dir or shell cwd");
  assert.equal(sensor.canConfirm("extras"), false, "ambiguous multi-dir headless agy stays unattributed");
});

test("agy attributes one watched project across helper directories and falls back to its parent for zero matches", () => {
  const helper = String.raw`G:\fixture\brain-fixture`;
  const result = classifyProcesses([
    row(1, "pwsh", `pwsh -NoExit -Command "Set-Location -LiteralPath '${OTHER}'"`),
    row(2, "agy", `agy -p --add-dir="${helper}" --add-dir "${ROOT}" --model=gemini-4-hydrogen-tiered-high "PRIVATE_PROMPT"`, 1),
    row(3, "agy", `agy -p --add-dir "${helper}" --add-dir "${helper}\\scratch" --model=gemini-4-hydrogen-tiered-xhigh "PRIVATE_PROMPT"`, 1),
    row(4, "agy", `agy -p --add-dir "${ROOT}" --add-dir "${OTHER}" --add-dir "${helper}"`, 1),
    row(5, "agy", `agy -p --add-dir "${WORKTREE}" --add-dir "${ROOT}" --add-dir "${helper}"`, 1),
    row(6, "agy", `agy -p --add-dir "${helper}" --model=gemini-4-neon-sk-secret123`, 1),
  ], inputs);
  assert.deepEqual([...result].map(([id, { extras }]) => [id, extras.map(({ pid, target, model }) => [pid, target, model])]), [
    ["relay", [[2, "model-gemini-4-hydrogen-high", "gemini-4-hydrogen-high"], [5, "gemini", null]]],
    ["other", [[3, "model-gemini-4-hydrogen-xhigh", "gemini-4-hydrogen-xhigh"], [6, "gemini", null]]],
  ]);
  assert.doesNotMatch(JSON.stringify([...result]), /brain-fixture|PRIVATE_PROMPT|CommandLine/);
});
