# RelayDock Web (`visual-office/`)

TypeScript + Vite read-only telemetry frontend, Node.js loopback watcher/SSE server, and the native Windows `RelayDock.exe` (Glass Dock + Mini-HUD) for **RelayDock**.

## Quick start (Windows, Linux, macOS)

Requires **Node.js 22.18+**. From the repository root:

```bash
npm run install:web   # locked install, scripts disabled
npm run build
npm --prefix visual-office start  # http://127.0.0.1:4173/
```

Projects are **auto-discovered with zero configuration**. Add `visual-office/office-projects.json` only if you want to override them (see below).

## Launch on Windows (staged lab runtime)

The optional synthetic runner fixture requires Python 3.12+ and a full development checkout.

```powershell
# First run: installs locked dependencies into the ignored runs/phase3a-lab/app with scripts disabled
.\visual-office\Start-VisualOffice.ps1 -Install

# Subsequent runs rebuild dist/ only when needed and start the Node server
.\visual-office\Start-VisualOffice.ps1
```
The lightweight Node server (`visual-office/server.mjs`) serves `dist/` and the watcher API on `127.0.0.1:4173` without a Vite dev server at runtime. Use `-Dev` for Vite hot module replacement (HMR). When running `node server.mjs` directly, `--port` overrides `RELAYDOCK_PORT`.

### Lab Drift Check
Re-running `Start-VisualOffice.ps1` while the server is already running does **not** touch the live process. Instead, it performs a read-only SHA-256 comparison between `visual-office/` and the staged runtime in `runs/phase3a-lab/app`:
- Exit `0`: Lab is running and matches checkout (`0 drift`).
- Exit `3`: Lab is running with drift (lists changed, missing, and lab-only files by relative path).
- Exit `1`: Port `4173` is held by an unrelated process or launch failed.

### Native Tray & Pinned Mini-HUD (Windows)

Open **+ Add App** → **Add My App** and choose **Browse .exe...** or **Scan Start Menu...**. New apps default to `LaunchOnly`. Use **Open Config Folder** in the tray menu to find the active settings.

**Schedules in v2.0.0** — Open **Schedules** in the tray to run an **Executable**, open an **App or URL**, or start a **Warmup Sequence**. Choose **Daily**, **Weekdays**, **Interval**, or **Logon**. By default, the scheduler runs while the tray is active, needs no external DLLs, and never auto-dispatches AI agents.

Use **Dry Run** to preview a schedule, **Run Now** to start it, or **Cancel** to stop a managed run. **Pause** and **Quiet Hours** control automatic runs. Standalone Mode writes schedules atomically to `%LOCALAPPDATA%\RelayDock\relaydock-schedules.json` and keeps a separate run ledger in `relaydock-schedule-state.json` with the last 50 runs.

Opt in to Windows Task Scheduler sync for a single executable or HTTP(S) URL. Each task runs as the current user without elevation under `\RelayDock\<jobId>`.

**Config Export/Import** uses `relaydock-backup-v2.json` to move settings between machines. Imported schedules start paused by default. The v1 → v2 schema migration preserves existing data.

The tray has 8 modular `.cs` files. The release executable is ~228 KB (350 KB cap). CI and release builds require 51 self-tests in a separate `-IncludeSelfTest` executable. In `release.yml`, setting both `AUTHENTICODE_PFX_BASE64` and `AUTHENTICODE_PFX_PASSWORD` enables Authenticode signing and verification before provenance attestation and checksum generation. Without both secrets, releases remain unsigned. The [portable WinGet manifest template](../packaging/winget/RelayDock.yaml) requires the release SHA-256 in place of the zero placeholder before submission.

```powershell
# Compile runs/phase3a-lab/RelayDock.exe (~228 KB, C# 5 /warnaserror+)
.\visual-office\tray\Build-RelayDock.ps1

.\runs\phase3a-lab\RelayDock.exe --version

# Run all 51 checks without replacing the release executable
$tmp = Join-Path $env:TEMP 'RelayDock-test.exe'
.\visual-office\tray\Build-RelayDock.ps1 -IncludeSelfTest -OutputPath $tmp
& $tmp --self-test

# Open the Tray control window & Mini-HUD
.\visual-office\Open-VisualOffice.ps1
```
- The non-activating Mini-HUD shows up to 4 active lanes and dims to 58% opacity after 30 seconds. Use its **Apps** button, the tray icon, or `Ctrl+Alt+I` to toggle the Dock, and use **Pin** to keep it open when clicking elsewhere.
- **Glass Dock popover** uses one painted surface, a slide/fade animation, and native Windows 11 rounded corners where supported. The tray is a lightweight native C# WinForms binary (~228 KB, zero WebView2/Chromium overhead).
  - **Apps** shows a four-column macOS-style Dock icon grid with running indicators and one-click start/stop. Managed apps launch hidden with Job Object process-tree cleanup and external port detection.
  - **`Logs`:** tabbed live stdout/stderr viewer for hidden apps.
  - **`Agents`:** live RelayDock telemetry and Mini-HUD controls.
- The live metrics card shows VRAM, RAM, CPU usage, and GPU temperature and load. NVIDIA readings use `nvidia-smi` when available.
- **Glass Dock apps (`office-apps.json`):** Standalone Mode (double-click `RelayDock.exe`) stores settings in `%LOCALAPPDATA%\RelayDock\`, including `office-apps.json`. Office Mode (`--repo`) reads the gitignored `visual-office/office-apps.json`, which Vite serves as HTTP 403. Start with `visual-office/office-apps.example.json`. Each entry requires `id` and `name`. The `subtitle`, `args`, `cwd`, `port` (1024–65535), and loopback `url` (`http://127.0.0.1:<port>/...`) fields are optional. The optional `icon` takes an absolute local `.png` or `.ico` path. Missing, unreadable, or oversized icons (over 512 KiB) use the app's initials. Invalid entries are skipped.

The `mode` field controls how the dock handles each app.

| JSON value | Behavior |
| --- | --- |
| `"launchOnly"` | LaunchOnly opens an existing local `.exe` and leaves it running when the dock exits. |
| `"managed"` | ManagedProcess starts a local executable with log capture and process-tree cleanup. Default with `exe`. |
| `"monitorOnly"` | MonitorOnly checks an existing service without launching it. Supply a matching `port` and loopback `url` and omit `exe`, `cwd` and `args`. This is the default without launch fields. |

## Views & Routes

- `/` — **Work Board (`Work Board`):** KPI strip, active project decks, latest dispatches, 2-layer project detail panel, and session event feed.
- `/?view=map` — **Signal Flow Map v3 (`Signal Flow Map`):** 4-stage live Step Rail, Architectural Dispatch Bus, execution lanes, Diamond Gates (`◇`), perimeter Watchdog return paths, default `"Active only"` SVG compaction with vertical project centering, right-rail `"Tracked projects"` switchboard drawer, and built-in `"Preview flow"` demo mode.
- `/?theme=light` / `/?theme=dark` — Explicit Light (Editorial Blueprint) or Dark (Telemetry) theme override.
- `/?phase4a-runner` / `/?phase4a-smoke` — Development checkout only, isolated synthetic fixture runner page (real repository execution remains locked).

## Live Data & Privacy

- Streams snapshots via **SSE (`GET /__izu/stream`)** with automatic 6-second reconnect grace and fallback polling (`GET /__izu/watch`) strictly on `127.0.0.1`.
- Reads only structured metadata (session liveness, fixed activity enums, model IDs, timestamps, git hygiene counts, and sanitized Shared Brain gate headers) — **never** transmits raw prompts, transcripts, or secrets.
- `office-agents.json` registers optional external CLIs by process command name and optional log directory `mtime`.
- Both `office-agents.json` and `office-projects.json` are blocked from direct HTTP serving, including NTFS ADS (`::$DATA`). Workspace paths under user profiles stay on the server.

## Zero-Config Auto-Discovery

When there are no configured or Shared Brain projects to watch, RelayDock uses workspace metadata from Claude Code (`~/.claude/projects/`) and Codex (`~/.codex/sessions/`). If set, `CLAUDE_CONFIG_DIR` and `CODEX_HOME` replace the respective base directories. RelayDock shows up to eight recent workspaces with distinct local directories. If neither source yields a usable workspace, RelayDock watches the checkout root, including when the Windows watcher runs from the staged lab.

## Configure Watched Projects

Copy `visual-office/office-projects.example.json` to `visual-office/office-projects.json` in your checkout. The file is ignored by Git and controls read-only monitoring.

- `projects` accepts up to 12 entries. Each needs a unique lowercase `id`, a display `name`, and a distinct absolute local `root`. Use POSIX paths such as `/home/dev/my-app` or Windows paths such as `C:/Workspaces/my-app`. Escape backslashes if you use them in JSON.
- Set `replaceDefaults` to `true` to watch only your configured projects. When the flag is `false` or omitted, the watcher adds eligible projects from the configured Shared Brain index. Session discovery supplies projects when the resulting catalog is empty.
- Set the optional top-level `sharedBrainRoot` to an absolute local directory to enable Shared Brain. `RELAYDOCK_SHARED_BRAIN_ROOT` can also set the location and takes precedence. Set the optional `brain` field on a project to match its handoff filename stem, such as `My-App` for `handoffs/My-App.md`.
- Set the optional `hygieneCheckout` on a project to the absolute local path of the Git checkout used for that project's Shared Brain hygiene checks.

For the staged Windows lab, stop the viewer and rerun `.\visual-office\Start-VisualOffice.ps1` to copy the config into the lab and restart.

## Verify

Run from the repository root:

```powershell
npm.cmd --prefix .\visual-office run typecheck
npm.cmd --prefix .\visual-office run build
npm.cmd --prefix .\visual-office test
if ((Test-Path tests/test_windows_job.py) -and (Test-Path izu_office/windows_job.py)) {
    python -B -m unittest discover -s tests -v
}
```
