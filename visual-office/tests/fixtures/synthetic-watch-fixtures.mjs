import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { watchKeys } from "../../src/office-rooms.ts";
import { AgentActivity } from "../../agent-activity.mjs";
import { createAntigravityActivity } from "../../antigravity-activity.mjs";
import { CodexActivity, SESSION_RECENT_MS } from "../../codex-activity.mjs";
import { createBrainDiscovery } from "../../shared-brain-reader.mjs";
import { createDelegationLedger, createOfficeAgents, parseWorktreeList, watchRoots } from "../../session-watch.mjs";

export const FIXTURE_NOW = Date.parse("2026-12-02T10:00:00.000Z");
export const SENTINELS = ["PROMPT_SECRET", String.raw`C:\Users\secret`, "sk-synthetic1234", "<img src=x>", "__proto__"];
export const iso = (ms) => new Date(ms).toISOString();
const PRIVATE = SENTINELS.join(" ");
const DETAIL = PRIVATE.repeat(8);
const ROOT = "G:\\Synthetic\\Main";
const SONNET = "claude-sonnet-4-6";
const OPUS = "claude-opus-4-6";
const idFor = (index) => `12345678-0000-4000-8000-${String(index).padStart(12, "0")}`;
const jsonl = (rows) => rows.map((row) => JSON.stringify(row) + "\n").join("");
const stamp = (file, at) => utimesSync(file, new Date(at), new Date(at));
const claudeDir = (home, cwd) => join(home, "projects", cwd.replace(/[^a-z0-9_-]/gi, "-"));
const write = (file, contents) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, contents);
};

function fixture(setup, now) {
  const dir = mkdtempSync(join(tmpdir(), "izu-watch-synthetic-"));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  const claudeHome = join(dir, "claude"), codexHome = join(dir, "codex"), neonHome = join(dir, "neon");
  const registry = join(dir, "office-agents.json");
  let sequence = 0;
  const counts = { claudeFiles: 0, codexFiles: 0, neonFiles: 0, records: 0, transcriptBytes: 0 };
  const recordFile = (kind, file, at, rows) => {
    const content = jsonl(rows);
    write(file, content);
    stamp(file, at);
    counts[`${kind}Files`]++;
    counts.records += rows.length;
    counts.transcriptBytes += Buffer.byteLength(content);
  };
  const options = {
    roots: new Map([["relay", ROOT]]),
    listWorktrees: () => [],
  };
  const world = {
    now, dir, counts, options, cleanup,
    createOptions() {
      const activity = new AgentActivity();
      return { claudeHome, now, activity, codex: new CodexActivity(activity, { home: codexHome }),
        antigravity: createAntigravityActivity({ root: neonHome }), agents: createOfficeAgents({ file: registry }),
        ledger: createDelegationLedger(), runStarts: new Map(), sharedBrain: null, brainHygiene: null,
        ...options, ...(world.createDiscovery ? { discover: world.createDiscovery() } : {}) };
    },
    claude(cwd, at, { model = SONNET, effort, complete = false, history = 0, tools, timestamp = iso(at) } = {}) {
      const file = join(claudeDir(claudeHome, cwd), `${idFor(++sequence)}.jsonl`);
      const prior = Array.from({ length: history }, (_, i) => ({ type: "user", timestamp: iso(at - history * 10 + i * 10),
        message: { content: [{ type: "text", text: DETAIL }] } }));
      const content = complete ? [{ type: "text", text: PRIVATE }] : tools ?? [{ type: "tool_use", id: "tool-read", name: "Read", input: { file_path: SENTINELS[1] } }];
      recordFile("claude", file, at, [...prior, { type: "assistant", timestamp, effort,
        message: { model, stop_reason: complete ? "end_turn" : "tool_use", content } }]);
      return file;
    },
    codex(cwd, at, { model, effort, end, history = 0 } = {}) {
      const id = idFor(++sequence);
      const day = new Date(at);
      const file = join(codexHome, "sessions", String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"),
        String(day.getDate()).padStart(2, "0"), `rollout-fixture-${id}.jsonl`);
      const rows = [
        { timestamp: iso(at), type: "session_meta", payload: { id, cwd, originator: "codex_exec", source: "exec", instructions: PRIVATE } },
        { timestamp: iso(at), type: "turn_context", payload: { cwd, model, effort, user_instructions: PRIVATE } },
        { timestamp: iso(at), type: "event_msg", payload: { type: "task_started", turn_id: id } },
        ...Array.from({ length: history }, () => ({ timestamp: iso(at), type: "response_item", payload: { type: "function_call_output", output: DETAIL } })),
        { timestamp: iso(at), type: "response_item", payload: { type: "function_call", name: "shell_command", arguments: JSON.stringify({ command: PRIVATE }) } },
      ];
      if (end !== undefined) rows.push({ timestamp: iso(end), type: "event_msg", payload: { type: "task_complete", turn_id: id, last_agent_message: PRIVATE } });
      recordFile("codex", file, end ?? at, rows);
    },
    neon(cwd, at, { command, model, history = 0, timestamp = iso(at) } = {}) {
      const file = join(neonHome, "brain", `conversation-${++sequence}`, ".system_generated", "logs", "transcript.jsonl");
      const prior = Array.from({ length: history }, (_, i) => ({ type: "USER_INPUT", created_at: iso(at - history * 10 + i * 10), text: DETAIL }));
      const call = command ? { name: "run_command", args: { Cwd: cwd, CommandLine: command, Blocking: false } }
        : { name: "task_boundary", args: { Cwd: cwd, TaskName: PRIVATE } };
      recordFile("neon", file, at, [...prior, { type: "PLANNER_RESPONSE", created_at: timestamp, model, tool_calls: [call], text: PRIVATE }]);
    },
    registry: (agents) => write(registry, JSON.stringify({ agents })),
    failClaude: (cwd) => write(claudeDir(claudeHome, cwd), "file in place of a transcript directory"),
    failNeon: () => {
      options.antigravity = createAntigravityActivity({ root: neonHome, io: { readdir: () => {
        throw Object.assign(new Error("synthetic permission failure"), { code: "EACCES" });
      } } });
    },
  };
  try {
    setup(world);
    return world;
  } catch (error) {
    cleanup();
    throw error;
  }
}

const cli = (id, name = id, role) => ({ id, name, short: name, role, commandMatch: [id] });
const launch = (id) => ({ type: "tool_use", id, name: "Bash", input: { command: `${id} "${PRIVATE}"` } });

export function coreHealthy(now = FIXTURE_NOW) {
  return fixture((w) => {
    const recent = "G:\\Synthetic\\Recent";
    w.options.roots = new Map([["relay", ROOT], ["alpha", recent], ["beta", "G:\\Synthetic\\Idle"]]);
    w.claude(ROOT, now - 1000);
    w.codex(ROOT, now - 2000);
    w.neon(ROOT, now - 3000);
    w.claude(recent, now - 180_000, { model: OPUS, complete: true });
    w.codex(recent, now - 180_000, { end: now - 179_000 });
    w.neon(recent, now - 178_000);
  }, now);
}

export function multiProvider(now = FIXTURE_NOW) {
  return fixture((w) => {
    w.registry([cli("fable", "Fable", "Assistant"), cli("__proto__", "Prototype"), cli("bad-markup", SENTINELS[3]), cli("bad-path", SENTINELS[1])]);
    w.claude(ROOT, now - 3000, { tools: [launch("fable")] });
    w.codex(ROOT, now - 2000, { model: "gpt-6.2-astra" });
    w.neon(ROOT, now - 2000, { command: `codex exec -m gpt-6.2-astra "${PRIVATE}"` });
  }, now);
}

export function parallelLanes(now = FIXTURE_NOW) {
  return fixture((w) => {
    const ids = ["zeta", "alpha", "theta", "beta", "gamma", "delta", "epsilon", "zeta-a", "zeta-b", "zeta-c", "zeta-d", "zeta-e"];
    w.registry(ids.map((id) => cli(id)));
    w.claude(ROOT, now - 2000, { tools: ids.map(launch) });
    for (let index = 0; index < 3; index++) w.codex(ROOT, now - 5000 + index * 1000);
    w.codex(ROOT, now - 1700, { model: "gpt-6.2-astra", end: now - 1000 });
  }, now);
}

export function multiEffortWorkers(now = FIXTURE_NOW) {
  return fixture((w) => {
    const roots = new Map(["alpha", "beta", "gamma", "delta"].map((id) => [id, `G:\\Synthetic\\${id}`]));
    w.options.roots = roots;
    const [alpha, beta, gamma, delta] = roots.values();
    const hydrogen = "gemini-4-hydrogen-high";
    for (let i = 0; i < 5; i++) w.neon(alpha, now - 400 - i, { model: hydrogen });
    w.neon(alpha, now - 180_000, { model: hydrogen, timestamp: iso(now - 180_000) });
    w.neon(beta, now - 750, { model: hydrogen });
    w.neon(alpha, now - 900);
    w.neon(alpha, now - 800, { command: "codex exec -m gpt-6.2-sol --config model_reasoning_effort=HIGH fixture" });

    for (const [cwd, model, effort, at] of [
      [alpha, "gpt-6.2-sol", "HIGH", 800],
      [alpha, "gpt-6.2-sol", "high", 1000],
      [alpha, "gpt-6.2-sol", "high", 1050],
      [alpha, "gpt-6.2-sol", "medium", 1100],
      [alpha, "gpt-6-luna", "high", 1200],
      [alpha, "gpt-6-luna", "max", 1300],
      [alpha, "gpt-6.2-astra", "invalid-effort", 1400],
      [beta, "gpt-6.2-sol", "medium", 1500],
      [gamma, "gpt-6-luna", "max", 1600],
      [delta, "gpt-6.2-astra", "medium", 1700],
      [delta, "gpt-6.2-astra", "medium", 1800],
    ]) w.codex(cwd, now - at, { model, effort });
    w.codex(alpha, now - 10_000, { model: "gpt-6.2-sol", effort: "high", end: now - 9000 });

    w.registry([cli("deepseek", "DeepSeek")]);
    const deepseek = (id) => ({ ...launch("deepseek"), id });
    w.claude(alpha, now - 300, { effort: "HIGH", tools: [deepseek("launch-one"), deepseek("launch-two")] });
    w.claude(alpha, now - 4000, { effort: "high" });
    w.claude(alpha, now - 5000, { model: OPUS, effort: "low" });
    w.claude(alpha, now - 8000, { model: OPUS, effort: "low" });
    w.claude(alpha, now - 6000, { model: OPUS, effort: "medium" });
    w.claude(beta, now - 1000, { model: OPUS, effort: "low" });
    w.claude(gamma, now - 1000, { model: OPUS, effort: "medium" });
    w.claude(delta, now - 1000, { effort: "high" });
  }, now);
}

export function unicodeLanes(now = FIXTURE_NOW) {
  return fixture((w) => {
    const nfc = "G:\\Synthetic\\Coördination";
    const nfd = nfc.normalize("NFD");
    const name = "Synthèse".normalize("NFD");
    w.options.roots = new Map([["relay", nfd], ["alpha", "G:\\Synthetic\\Exploration"]]);
    w.registry([cli("synthese", name, "Réviseur".normalize("NFD"))]);
    w.neon(nfd, now - 3000, { command: `synthese "${PRIVATE}"` });
    // The same workspace in the other normalization form is a separate source record for P2's attribution tests.
    w.neon(nfc, now - 1000);
    w.neon(w.options.roots.get("alpha"), now - 2000);
    w.unicode = { nfd, nfc, name };
  }, now);
}

export function shortRun(now = FIXTURE_NOW) {
  return fixture((w) => {
    const startAt = now + 150, endAt = now + 1600;
    w.burst = { startAt, endAt, nextPollAt: now + 3000, write: () => w.codex(ROOT, startAt, { end: endAt }) };
  }, now);
}

export function stalePartial(now = FIXTURE_NOW) {
  return fixture((w) => {
    const stale = "G:\\Synthetic\\Stale", live = "G:\\Synthetic\\Live", staleAt = now - SESSION_RECENT_MS - 1000;
    w.options.roots = new Map([["relay", ROOT], ["alpha", stale], ["beta", live]]);
    w.failClaude(ROOT);
    w.failNeon();
    w.claude(stale, staleAt, { model: SENTINELS[2], timestamp: "2026-02-30T10:00:00Z" });
    w.codex(stale, staleAt, { end: staleAt + 300 });
    w.neon(stale, staleAt, { timestamp: "2026-12-02T10:00:00Z<bad>" });
    // A failed worktree read coexists with verified activity from the main checkout.
    const unavailable = "G:\\Synthetic\\Unavailable";
    w.options.listWorktrees = (cwd) => cwd === live ? [unavailable] : [];
    w.failClaude(unavailable);
    w.claude(live, now - 1000);
    w.codex(live, now - 1000);
  }, now);
}

export function multiProjectWorktrees(now = FIXTURE_NOW) {
  return fixture((w) => {
    const configured = new Map(watchKeys.map((id) => [id, "G:\\Synthetic\\" + id]));
    const discovered = new Map([["fixture-studio", "G:\\Synthetic\\Studio"], ["fixture-tools", "G:\\Synthetic\\Tools"]]);
    const brain = join(w.dir, "synthetic-index");
    write(join(brain, "BRAIN_INDEX.md"), [...discovered].map(([id, root]) => `| \`${root}\` | [${id}](handoffs/${id}.md) |`).join("\n"));
    w.createDiscovery = () => createBrainDiscovery({ root: brain, exists: (root) => [...discovered.values()].includes(root) });
    w.options.roots = watchRoots; // Discovery is enabled only for this map. All adapter IO is injected or points into the fixture.
    w.options.officeProjects = () => ({ projects: [...configured].map(([id, root]) => ({ id, name: id, root })) });
    const trees = new Map([["alpha", "G:\\Synthetic\\Alpha-worktrees\\feature-layout"], ["beta", "G:\\Synthetic\\Beta-wt\\feature-engine"]]);
    const prunable = "G:\\Synthetic\\Beta-wt\\scratch";
    const porcelain = new Map([...trees].map(([id, path]) => [configured.get(id),
      `worktree ${configured.get(id)}\0HEAD fixture\0\0worktree ${path}\0HEAD fixture\0\0worktree ${prunable}\0prunable fixture\0\0`]));
    w.options.listWorktrees = (root) => parseWorktreeList(porcelain.get(root) ?? "");
    w.registry([cli("fable", "Fable")]);
    for (const [index, [id, root]] of [...configured, ...discovered].entries()) {
      const worktree = trees.get(id) ?? root;
      for (let i = 0; i < 4; i++) {
        w.claude(i % 2 === 0 ? worktree : root, now - 2000 - index * 100 - i * 500,
          { model: id === "alpha" ? OPUS : SONNET, complete: index % 3 === 1 || i > 0, history: 96,
            ...(id === "alpha" && i === 0 ? { tools: [launch("fable")] } : {}) });
      }
      for (let i = 0; i < 3; i++) {
        const at = now - 6000 - index * 100 + i * 500;
        const end = i === 1 || (i === 2 && id !== "alpha") ? at + 250 : undefined;
        w.codex(i % 2 === 0 ? worktree : root, at, { model: i === 1 ? (id === "alpha" ? "gpt-6.2-astra" : "o5-mini") : undefined, end, history: 48 });
      }
      w.neon(worktree, now - 3000 - index * 100, { history: 48 });
    }
    w.codex(prunable, now - 1400, { model: "gpt-6.2-prunable" });
    w.claude(prunable, now - 1300, { model: "claude-haiku-4-5" });
    w.workload = { coreProjects: configured.size, discoveredProjects: discovered.size, registeredWorktrees: trees.size, ...w.counts };
  }, now);
}
