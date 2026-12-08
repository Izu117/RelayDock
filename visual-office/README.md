# RelayDock Web (`visual-office/`)

TypeScript + Vite read-only telemetry frontend, Node.js loopback watcher/SSE server, and the native Windows `RelayDock.exe` (Glass Dock + Mini-HUD) for **RelayDock**.

## Quick start (Windows, Linux, macOS)

Requires **Node.js 22.18+**. From the repository root:

```bash
npm run install:web   # locked install, scripts disabled
npm start             # http://127.0.0.1:4173/
```

Projects are **auto-discovered with zero configuration**. Add `visual-office/office-projects.json` only if you want to override them (see below).

## Launch on Windows (staged lab runtime)

Optional **Python 3.12+** is needed only for the synthetic runner fixture.

```powershell
# First run: installs locked dependencies into the ignored runs/phase3a-lab/app with scripts disabled
.\visual-office\Start-VisualOffice.ps1 -Install

# Subsequent runs: checks port 4173, stages runtime files, and starts Vite on 127.0.0.1:4173
.\visual-office\Start-VisualOffice.ps1
```


### Lab Drift Check
Re-running `Start-VisualOffice.ps1` while the server is already running does **not** touch the live process. Instead, it performs a read-only SHA-256 comparison between `visual-office/` and the staged runtime in `runs/phase3a-lab/app`:
- Exit `0`: Lab is running and matches checkout (`0 drift`).
- Exit `3`: Lab is running with drift (lists changed, missing, and lab-only files by relative path).
- Exit `1`: Port `4173` is held by an unrelated process or launch failed.

### Native Tray & Pinned Mini-HUD (Windows)
```powershell
# Compile runs/phase3a-lab/RelayDock.exe (< 350 KB, C# 5 /warnaserror+)
.\visual-office\tray\Build-RelayDock.ps1

# Verify the build (prints a JSON report)
.\runs\phase3a-lab\RelayDock.exe --self-test

# Open the Tray control window & Mini-HUD
.\visual-office\Open-VisualOffice.ps1
```
- The non-activating Mini-HUD shows up to 4 active lanes and dims to 58% opacity after 30 seconds. Use its **Apps** button, the tray icon, or `Ctrl+Alt+I` to toggle the Dock, and use **Pin** to keep it open when clicking elsewhere.
- **Glass Dock popover** uses one painted surface, a slide/fade animation, and native Windows 11 rounded corners where supported. The tray is a lightweight native C# WinForms binary (< 350 KB, zero WebView2/Chromium overhead).
  - **Apps** shows a four-column macOS-style Dock icon grid with running indicators and one-click start/stop. Local apps launch hidden with Job Object process-tree cleanup and external port detection.
  - **`Logs`:** tabbed live stdout/stderr viewer for hidden apps.
  - **`Agents`:** live RelayDock telemetry and Mini-HUD controls.
- The live metrics card shows VRAM, RAM, CPU usage, and GPU temperature and load. NVIDIA readings use `nvidia-smi` when available.
- **Glass Dock apps (`office-apps.json`):** the dock lists apps from the gitignored `visual-office/office-apps.json`, which Vite serves as HTTP 403. Start with `visual-office/office-apps.example.json`. Each entry requires `id`, `name`, and a local-drive `exe`. The `subtitle`, `args`, `cwd`, `port` (1024–65535), and loopback `url` (`http://127.0.0.1:<port>/...`) fields are optional. The optional `icon` takes an absolute local `.png` or `.ico` path. Missing, unreadable, or oversized icons (over 512 KiB) use the app's initials. Invalid entries are skipped.

## Views & Routes

- `/` — **Work Board (`Work Board`):** KPI strip, active project decks, latest dispatches, 2-layer project detail panel, and session event feed.
- `/?view=map` — **Signal Flow Map v3 (`Signal Flow Map`):** 4-stage live Step Rail, Architectural Dispatch Bus, execution lanes, Diamond Gates (`◇`), perimeter Watchdog return paths, default `"Active only"` SVG compaction with vertical project centering, right-rail `"Tracked projects"` switchboard drawer, and built-in `"Preview flow"` demo mode.
- `/?theme=light` / `/?theme=dark` — Explicit Light (Editorial Blueprint) or Dark (Telemetry) theme override.
- `/?phase4a-runner` / `/?phase4a-smoke` — Isolated synthetic fixture runner page (real repository execution remains locked).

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
python -B -m unittest discover -s tests -v
```
