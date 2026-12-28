# Architecture

RelayDock is a single-user, read-only local observability suite for multi-agent coding workflows. It separates data collection (Node.js loopback sensors), presentation (TypeScript/Vite Work Board and 2D SVG Flow Map, cross-platform), and desktop ambient awareness (native Windows `RelayDock.exe`: Glass Dock and Mini-HUD).

## 1. Local Read-Only Sensors (`visual-office/*.mjs`)

All sensors are strictly read-only, bounded in concurrency and memory, and consume **0 LLM tokens**:

- The lightweight Node server (`visual-office/server.mjs`) serves `dist/` and the watcher API on `127.0.0.1:4173` without a Vite dev server at runtime. Use `-Dev` for Vite hot module replacement (HMR).
- **`session-watch.mjs`**: Central aggregator exposed by `server.mjs` on `127.0.0.1:4173` via SSE (`/__izu/stream`) and JSON (`/__izu/watch`). Maintains a monotonic event cursor, a short-run completion buffer, `fs.watch` wakeups with debouncing, and per-client `try/catch` SSE delivery isolation.
- **Workspace auto-discovery (`src/workspace-discovery.mjs`)**: Finds watched projects with zero configuration. An optional `office-projects.json` overrides or extends the result.
- **`agent-activity.mjs` / `codex-activity.mjs` / `antigravity-activity.mjs`**: Read bounded transcript/rollout tails (with `mtime`/size caching and NFD/NFC path normalization) to classify live activity into fixed English UI labels and extract model names.
- **`process-sensor.mjs` & `cursor-activity.mjs`**: Detect live CLI workers, external tools registered in `office-agents.json`, and open IDE workspace presence (kept strictly neutral, never counted as a running agent).
- **`shared-brain-reader.mjs` & `brain-hygiene.mjs`**: Optional read-only readers for Shared Brain snapshots and async `git status --porcelain=v2` hygiene checks (TTL 60s, concurrency 2, timeout 2s, `--no-optional-locks`, UNC/reparse rejection).
- **`provider-adapters.mjs`**: Normalizes all telemetry sources into the canonical additive `lanes[]` wire contract while preserving backward-compatible `roles`/`extras` fields.

## 2. Web UI (`visual-office/src/`)

- **Pure projection models:** `office-snapshot.ts` (strict schema validation and credential-shape filtering), `board-model.ts` (KPIs, bounded FIFO `finishCounter`, 15-minute monotonic sparkbars), and `flow-map-model.ts` (4-stage Step Rail truth model, sticky dynamic lane `SlotMap`, Diamond Gate state priority).
- **Renderers:**
  - `office-board.ts` + `office-board.css`: Work Board, keyboard shortcuts, and a 2-layer detail drawer.
  - `flow-map.ts` + `flow-map.css`: Single persistent `1180×620` 2D SVG (attribute-only updates on polls so CSS beams never restart), a 4-column horizontal signal topology (`Coordinator → BUS → Execution lanes → Gates ◇ → Projects`), perimeter Watchdog return paths, and a mobile card fallback.
  - `motion-craft.css`: Micro-interactions gated by `prefers-reduced-motion` and `:root[data-motion-override="true"]`, with no blur filters and no hover layout drift.
- Runs on any platform with Node.js 22.18+ (`npm run build` then `npm --prefix visual-office start` from the repository root).

## 3. Native Windows App (`visual-office/tray/*.cs`)

- Standalone C# 5 WinForms executable compiled by `Build-RelayDock.ps1` with the .NET Framework `csc.exe` that ships with Windows (`/warnaserror+`, ~228 KB, below the 350 KB cap, no WebView2 or Chromium).
- **Glass Dock:** a single-canvas GDI+ popover with a four-column app icon grid, running indicators, one-click start/stop, live VRAM/RAM/CPU/GPU metrics, a sanitized `Logs` tab and an `Agents` tab. Apps come from the optional `office-apps.json`.
- **Mini-HUD:** an always-visible, non-activating `WS_EX_NOACTIVATE` pill that connects to `/__izu/stream`, shows up to 4 live lanes, dims when idle, and toggles the Dock (`Ctrl+Alt+I`).
- **Hidden launcher containment:** apps are created `CREATE_SUSPENDED`, assigned with `AssignProcessToJobObject`, then started with `ResumeThread`, so no child escapes the Job Object.
- **Modules:** The tray spans 8 modular `.cs` files. Core (`RelayDock.cs`) handles startup and configuration. Process manages launches, Monitor collects telemetry, Ui draws the tray surfaces, and Discovery finds installed apps.
- **Scheduler:** Runs user-defined schedules while the tray is active. It stores definitions and run history in separate local JSON files and never auto-dispatches AI agents.
- **TaskScheduler:** Opt in to Windows Task Scheduler sync for a single executable or HTTP(S) URL. Each task runs as the current user without elevation under `\RelayDock\<jobId>`.
- **Config Export/Import** uses `relaydock-backup-v2.json` to move settings between machines. Imported schedules start paused by default. The v1 → v2 schema migration preserves existing data.
- **SelfTest:** Only builds made with `Build-RelayDock.ps1 -IncludeSelfTest` include the test suite. CI runs `--self-test` on that separate executable and requires a passing JSON report with at least 51 checks.
- **Release v2.0.0:** In `release.yml`, setting both `AUTHENTICODE_PFX_BASE64` and `AUTHENTICODE_PFX_PASSWORD` enables Authenticode signing and verification before provenance attestation and checksum generation. Without both secrets, releases remain unsigned.

## 4. Isolated Synthetic Runner (`visual-office/runner-host.py` & `izu_office/windows_job.py`)

- Accessible only via explicit `?phase4a-runner` / `?phase4a-smoke` URLs.
- Uses Win32 Job Objects (`KILL_ON_JOB_CLOSE`, `active_limit = 3`) with idempotent handle cleanup to contain synthetic fixture process trees. Real-repository execution remains locked behind explicit approval gates.
