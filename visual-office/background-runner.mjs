import { createHash, randomUUID } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const lab = fileURLToPath(new URL("../", import.meta.url));
const fixture = join(lab, "runner-fixture");
const smokeRoot = join(lab, "runner-real-smoke");
const smokeId = "2cad104a-e0f5-4e80-9a5a-7272181a4e47";
const smokePrompt = "Read README.md in the current repository and describe it in exactly one sentence. Leave files unchanged and avoid unnecessary external tools.";
const smokeModel = "gpt-6.1-sol";
const smokeTimeout = 60;
const directory = join(lab, "runner-logs");
const host = fileURLToPath(new URL("./runner-host.py", import.meta.url));
const origin = "http://127.0.0.1:4173";
const readSentinel = "Izu smoke fixture: the paper kite is blue.";

export function classifySmoke(state) {
  if (state.id !== smokeId || state.state !== "COMPLETED" || state.readmeRead === true) return state;
  return { ...state, state: "FAILED", processCompleted: true,
    activity: "Process exited. Task failed because reading README.md could not be verified." };
}

function runnerEnv(smoke) {
  const names = ["systemroot", "systemdrive", "path", "windir", "temp", "tmp"];
  if (smoke) names.push("comspec", "pathext", "userprofile", "appdata", "localappdata", "codex_home");
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => names.includes(key.toLowerCase())));
}

function smokeHead(root, options) {
  const git = (args) => execFileSync("git.exe", ["--no-optional-locks", "-C", root, ...args], options);
  const head = git(["rev-parse", "HEAD"]).trim();
  if (git(["ls-tree", "--name-only", "HEAD"]).trim() !== "README.md" ||
      git(["status", "--porcelain", "--untracked-files=all", "--ignored"]).trim() ||
      readFileSync(join(root, "README.md"), "utf8").trim() !== "Izu smoke fixture: the paper kite is blue.") {
    throw new Error("Smoke root is no longer pristine");
  }
  return head;
}

function smokePreflight(root) {
  const env = runnerEnv(true);
  const exe = join(process.env.APPDATA, "npm/node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe");
  const options = { cwd: root, env, windowsHide: true, encoding: "utf8", timeout: 8000 };
  const version = execFileSync(exe, ["--version"], options).trim();
  const auth = spawnSync(exe, ["-c", "forced_login_method=chatgpt", "login", "status"], options);
  if (version !== "codex-cli 0.165.0" || auth.status !== 0 ||
      !((auth.stdout ?? "") + (auth.stderr ?? "")).includes("Logged in using ChatGPT")) {
    throw new Error("Codex version or auth");
  }
  const head = smokeHead(root, options);
  const flags = [
    "windows.sandbox=mxc", "forced_login_method=chatgpt", 'model_provider="openai"',
    "approval_policy=never", "features.hooks=false", "features.plugins=false",
    "features.remote_plugin=false", "features.skill_mcp_dependency_install=false",
    'mcp_servers.node_repl.command="izu-disabled-mcp.exe"', "mcp_servers.node_repl.enabled=false",
    "web_search=disabled", "analytics.enabled=false",
    'default_permissions="izu-smoke"',
    'permissions={izu-smoke={filesystem={":minimal"="read",":workspace_roots"={"."="read"}},network={enabled=false}}}',
  ].flatMap((entry) => ["-c", entry]);
  const probe = spawnSync(exe, [...flags, "sandbox", "--include-managed-config", "--permission-profile", "izu-smoke",
    "--", join(env.SystemRoot || process.env.SystemRoot, "System32", "cmd.exe"), "/d", "/c", "type README.md"], options);
  if (probe.status !== 0 || !probe.stdout.includes("the paper kite is blue")) throw new Error("MXC probe failed");
  const servers = JSON.parse(execFileSync(exe, ["mcp", "list", "--json", ...flags], options));
  if (!Array.isArray(servers) || servers.some((server) => server.enabled !== false)) throw new Error("MCP preflight failed");
  return { argv: [exe, "exec", ...flags, "--ignore-user-config", "--json", "--ephemeral", "-m", smokeModel, "-C", root, "-"],
    version, head, digest: createHash("sha256").update(readFileSync(exe)).digest("hex") };
}

export function backgroundRunner(verifyRoot, verifyGitRoot) {
  return {
    name: "izu-background-runner",
    configureServer(server) {
      const synthetic = process.env.IZU_PHASE4A_FIXTURE === "1";
      const smoke = !synthetic && process.env.IZU_PHASE4A_SMOKE === "1";
      const approvals = new Map();
      let active;
      const log = (id) => join(directory, id + ".json");
      const now = () => new Date().toISOString();
      const save = (state) => {
        mkdirSync(directory, { recursive: true });
        writeFileSync(log(state.id) + ".tmp", JSON.stringify(state));
        renameSync(log(state.id) + ".tmp", log(state.id));
      };
      function status(id) {
        if (active?.state.id === id) return active.state;
        try {
          const state = JSON.parse(readFileSync(log(id), "utf8"));
          return state.state === "RUNNING" || state.state === "AWAITING_APPROVAL"
            ? { ...state, state: "UNKNOWN", activity: "The backend lost track of the process. Do not rerun it." } : classifySmoke(state);
        } catch { return { id, state: "DRAFT" }; }
      }
      function target(project) {
        if (!verifyRoot(project)) return;
        return synthetic ? verifyGitRoot(fixture) : verifyRoot(project);
      }
      function stop(reason) {
        if (!active || active.reason) return;
        active.reason = reason;
        active.child.stdin.end("\n");
        const child = active.child;
        active.watchdog = setTimeout(() => child.kill(), 5000);
      }
      server.httpServer?.once("close", () => stop("Backend stopped"));

      function start(id, approved, native) {
        const state = { id, state: "AWAITING_APPROVAL", synthetic: !native, activity: "Starting the background process.",
          ...(native && { executable: native.argv[0], version: native.version, digest: native.digest, root: approved.root, head: native.head }) };
        save(state);
        const child = spawn("python.exe", ["-I", "-B", host], {
          cwd: approved.root, windowsHide: true, shell: false,
          env: runnerEnv(Boolean(native)),
        });
        const run = { child, state, completed: false, exited: false };
        active = run;
        child.stdin.on("error", () => {});
        child.once("error", () => { state.activity = "Could not start the background process."; });
        const record = () => {
          state.updatedAt = now();
          try { save(state); } catch { stop("Could not save runner state."); }
        };
        let outputBytes = 0;
        const limit = (chunk) => {
          outputBytes += chunk.length;
          if (outputBytes > 128 * 1024) stop("Output limit exceeded.");
        };
        child.stdout.on("data", limit);
        createInterface({ input: child.stdout }).on("line", (line) => {
          if (outputBytes > 128 * 1024) return;
          try {
            const event = JSON.parse(line);
            if (native && (/mcp|hook/i.test(event.type ?? "") || /mcp|hook/i.test(event.item?.type ?? ""))) {
              stop("MCP or hook event outside the approved scope.");
            } else if (event.type === "izu.spawned") {
              state.state = "RUNNING";
              state.startedAt = now();
              state.activity = native ? "Codex process started." : "Fixture process started.";
            } else if (native && event.type === "thread.started" && uuid.test(event.thread_id)) {
              state.sessionId = event.thread_id;
            } else if (event.type === "item.started") {
              state.command = native ? "Received Codex activity." : "git status --short (fixture event)";
              state.activity = "Received a command event.";
            } else if (native && event.type === "item.completed" && event.item?.type === "command_execution"
                && event.item.exit_code === 0 && typeof event.item.aggregated_output === "string"
                && event.item.aggregated_output.includes(readSentinel)) {
              state.readmeRead = true;
            } else if (event.type === "item.completed" && event.item?.type === "agent_message") {
              state.result = native ? String(event.item.text ?? "").slice(0, 1500) : "Fixture completed. Task acceptance is pending.";
              state.activity = native ? "Received the Codex result." : "Received the fixture result.";
            } else if (event.type === "turn.completed") {
              run.completed = true;
              if (!native) state.usage = { input: 0, output: 0 };
              else if (Number.isSafeInteger(event.usage?.input_tokens) && Number.isSafeInteger(event.usage?.output_tokens)) {
                state.usage = { input: event.usage.input_tokens, output: event.usage.output_tokens };
              }
            } else if (event.type === "izu.exited") {
              run.exited = true;
              run.exitCode = event.code;
            }
            record();
          } catch { /* Never publish raw lines. */ }
        });
        child.stderr.on("data", (chunk) => { limit(chunk); state.stderr = "Received stderr. Raw output was discarded."; record(); });
        run.timeout = setTimeout(() => stop("Timeout"), approved.seconds * 1000);
        child.once("close", (code) => {
          clearTimeout(run.timeout);
          clearTimeout(run.watchdog);
          if (native) {
            try { state.repoUnchanged = smokeHead(approved.root, { cwd: approved.root, env: runnerEnv(true),
              windowsHide: true, encoding: "utf8", timeout: 8000 }) === native.head; }
            catch { state.repoUnchanged = false; }
          }
          state.state = run.exited && run.reason === "Stop" ? "CANCELLED"
            : run.exited && !run.reason && code === 0 && run.exitCode === 0 && run.completed &&
              (!native || state.sessionId && state.result && state.repoUnchanged) ? "COMPLETED"
            : !run.exited && state.startedAt ? "UNKNOWN" : "FAILED";
          state.activity = run.reason || (state.state === "COMPLETED" ? "Process exited with valid completion events." : "Process exited unexpectedly.");
          Object.assign(state, classifySmoke(state));
          state.finishedAt = now();
          active = undefined;
          record();
        });
        child.stdin.write(JSON.stringify({ prompt: approved.prompt, argv: native?.argv }) + "\n");
        return state;
      }

      server.middlewares.use("/__izu/runner", async (req, res) => {
        function reply(code, payload) {
          res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
          res.end(JSON.stringify(payload));
        }
        if (req.socket.remoteAddress !== "127.0.0.1" || req.headers.host !== "127.0.0.1:4173" ||
          req.headers.origin !== origin || req.method !== "POST" || req.headers["x-izu-cli"] !== "1") {
          return reply(403, { error: "Localhost app only." });
        }
        try {
          const action = req.url;
          const chunks = [];
          let size = 0;
          for await (const chunk of req) {
            size += chunk.length;
            if (size > 24000) return reply(413, { error: "Task is too long." });
            chunks.push(chunk);
          }
          const { id, project, prompt, token, seconds } = JSON.parse(Buffer.concat(chunks).toString());
          if (action === "/smoke") return reply(200, smoke
            ? { id: smokeId, project: "smoke", prompt: smokePrompt, seconds: smokeTimeout } : {});
          if (typeof id !== "string" || !uuid.test(id)) return reply(400, { error: "Invalid task ID." });
          if (action === "/status") return reply(200, status(id));
          if (action === "/stop") {
            if (active?.state.id !== id) return reply(409, { error: "No process is running for this task." });
            stop("Stop");
            return reply(200, active.state);
          }
          if (action === "/reject") {
            approvals.delete(id);
            return reply(200, { state: "DRAFT" });
          }
          if (!["/review", "/approve"].includes(action) || typeof prompt !== "string" ||
              !prompt.trim() || prompt.length > 8000 || !Number.isInteger(seconds) || seconds < 1 || seconds > 300) {
            return reply(400, { error: "Invalid prompt or timeout." });
          }
          const realSmoke = smoke && id === smokeId && project === "smoke" && prompt === smokePrompt && seconds === smokeTimeout;
          if (realSmoke && existsSync(log(smokeId))) return reply(409, { error: "The smoke test has already been used. Do not rerun it." });
          const root = realSmoke ? verifyGitRoot(smokeRoot) : target(project);
          if (!root) return reply(409, { error: "Could not verify the Git root." });
          if (action === "/review") {
            const native = realSmoke ? smokePreflight(root) : undefined;
            const record = { token: randomUUID(), project, root: realpathSync(root), prompt, seconds,
              mode: realSmoke ? "READ-ONLY · MXC" : "READ-ONLY",
              model: realSmoke ? smokeModel : synthetic ? "Synthetic fixture" : "Codex CLI · account default",
              synthetic, realSmoke, native, blocked: !synthetic && !realSmoke, expires: Date.now() + 300000 };
            if (approvals.size >= 32) approvals.delete(approvals.keys().next().value);
            approvals.set(id, record);
            return reply(200, { ...record, state: "AWAITING_APPROVAL" });
          }
          if (!synthetic && !realSmoke) return reply(409, { error: "Blocked because Windows sandbox and tool isolation are unverified." });
          const approval = approvals.get(id);
          approvals.delete(id);
          if (!approval || approval.token !== token || approval.expires < Date.now() || approval.root !== root ||
              approval.project !== project || approval.prompt !== prompt || approval.seconds !== seconds) {
            return reply(409, { error: "Approval expired or the task changed. Review it again." });
          }
          if (active) return reply(409, { error: "A process is already running. Review the task again when it finishes." });
          const native = realSmoke ? smokePreflight(root) : undefined;
          if (realSmoke && JSON.stringify(native) !== JSON.stringify(approval.native)) {
            return reply(409, { error: "Preflight results changed. Review the task again." });
          }
          return reply(200, start(id, approval, native));
        } catch (error) {
          if (["Codex version or auth", "Smoke root is no longer pristine", "MXC probe failed", "MCP preflight failed"].includes(error.message)) {
            return reply(409, { error: error.message });
          }
          return reply(400, { error: "Could not process the runner request." });
        }
      });
    },
  };
}
