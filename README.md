<div align="center">

<img src="docs/assets/social-preview.png" alt="RelayDock — Native Glass Dock, Signal Flow Map, and Zero-Token AI Agent Monitor" width="860" />

# RelayDock

**A native Windows macOS-style Glass Dock, floating Mini-HUD, and zero-token Signal Flow Map for monitoring Claude Code, Codex, Cursor, and Local AI servers — zero Electron, zero VRAM.**

[![CI](https://github.com/Izu117/RelayDock/actions/workflows/ci.yml/badge.svg)](https://github.com/Izu117/RelayDock/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/Izu117/RelayDock?display_name=tag)](https://github.com/Izu117/RelayDock/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%2011%20Tray%20%C2%B7%20Cross--Platform%20Web%20UI-blue.svg)](#-30-second-quick-start)

<img src="docs/assets/relaydock-demo.gif" alt="RelayDock demo: Signal Flow Map dark with parallel worker lanes, 60fps right-rail Tracked projects drawer, light blueprint, and Work Board" width="860" />

<br />

<img src="docs/assets/glass-dock.png" alt="RelayDock Glass Dock on Windows 11 with four app icons and VRAM, RAM, CPU, GPU telemetry" width="420" />
&nbsp;&nbsp;
<img src="docs/assets/mini-hud.png" alt="RelayDock floating Mini-HUD pill with logo emblem and Apps button" width="300" />

<sub>Real Windows 11 screenshots: the Glass Dock (left) and the always-reachable floating Mini-HUD (right).</sub>

</div>

---

## Why RelayDock?

| | What you get | How |
|---|---|---|
| **Multi-provider `(model, effort)` & `×N` lanes** | Track parallel runs across every provider | Groups Claude (`Sonnet`/`Opus`/`Haiku`), Codex (`Sol`/`Luna`/`Astra`), Antigravity (`Neon`/`Hydrogen`/`Carbon`/`Flash`), and Cursor by `(model, effort)` with live parallel worker counts (`×N`) |
| **Signal Flow Map + Tracked Projects drawer** | Stay focused without clutter | Defaults to **Active only** with vertical centering and an `840 px` readability floor, deduplicates git worktrees, and includes a 60fps right-rail **Tracked projects** switchboard to mute idle repos live |
| **Native tray footprint** | `~228 KB` single C# WinForms `.exe` | Zero Electron, zero WebView2, zero Python, zero VRAM |
| **Local AI auto-scan + `+ Add App` presets** | Zero-config Local AI discovery on the Glass Dock | Single `GetExtendedTcpTable` pass detects live `Ollama (:11434)`, `LM Studio (:1234)`, and `ComfyUI (:8188)` with 1-click `Open` and inline `+ Add App` preset picker |
| **Zero-Token Clean Resume Pack** | Start fresh chats without re-scanning the repo | 1-click `Resume` button copies a compact, sanitized context pack with live `~N tokens` estimate |
| **Zero-config auto-discovery** | Active workspaces appear on their own | Reads `~/.claude/projects/` and `~/.codex/sessions/`; falls back cleanly to the current repo or Demo Mode |
| **Local AI app dock + hardware telemetry** | Start and stop local AI servers in one click | Hidden-CMD launcher wrapped in Win32 Job Objects, live VRAM (NVIDIA), RAM, CPU, GPU °C/%, plus a sanitized live **Logs** tab |
| **Always-reachable UX** | The dock is never more than one gesture away | Floating Mini-HUD (`Apps · N` one-click toggle, 58% auto-dim), global hotkey `Ctrl+Alt+I`, `Pin` keep-open mode, instant tray click |
| **Truth-first and read-only** | You can trust what it shows | `0` LLM tokens, loopback `127.0.0.1` only, secret/path redaction, HTTP `403` protection on local configs, automated tests and a 51-check tray self-test |

RelayDock separates `Running` (live run), `Recent activity`, `IDE open`, `Quiet` (verified quiet), and `Unverified` (stale, partial, or unreadable source). It never claims "quiet" or "clean" when it cannot verify it.

---

## ⚡ 30-Second Quick Start

### Standalone Mode (Windows, default in v2.0.0)

Download and double-click `RelayDock.exe` from [GitHub Releases](https://github.com/Izu117/RelayDock/releases). The Glass Dock and Mini-HUD run without Git, Node.js, or Python. Settings live in `%LOCALAPPDATA%\RelayDock\`.

Open **+ Add App** → **Add My App** and choose **Browse .exe...** or **Scan Start Menu...**. New apps default to `LaunchOnly`. Use **Open Config Folder** in the tray menu to find the active settings.

**Schedules in v2.0.0** — Open **Schedules** in the tray to run an **Executable**, open an **App or URL**, or start a **Warmup Sequence**. Choose **Daily**, **Weekdays**, **Interval**, or **Logon**. By default, the scheduler runs while the tray is active and needs no external DLLs. It checks filenames for known AI agent tools as a guardrail against accidental dispatch. This is not an OS security boundary. Scripts and renamed executables can still launch agents, so schedule only targets you trust.

Use **Dry Run** to preview a schedule, **Run Now** to start it, or **Cancel** to stop a managed run. **Pause** and **Quiet Hours** apply only to automatic scheduled runs. **Run Now** still works during Quiet Hours. **LaunchOnly** starts the target without enforcing a timeout. Standalone Mode writes schedules atomically to `%LOCALAPPDATA%\RelayDock\relaydock-schedules.json` and keeps a separate run ledger in `relaydock-schedule-state.json` with the last 50 runs.

Opt in to Windows Task Scheduler sync for a single executable or HTTP(S) URL. Each task runs as the current user without elevation under `\RelayDock\<jobId>`.

**Config Export/Import** uses `relaydock-backup-v2.json` to move settings between machines. Imported schedules start paused by default. The v1 → v2 schema migration preserves existing data.

The tray has 8 modular `.cs` files. The release executable is ~228 KB (350 KB cap). CI and release builds require 51 self-tests in a separate `-IncludeSelfTest` executable. In `release.yml`, setting both `AUTHENTICODE_PFX_BASE64` and `AUTHENTICODE_PFX_PASSWORD` enables Authenticode signing and verification before provenance attestation and checksum generation. Without both secrets, releases remain unsigned. The [portable WinGet manifest template](packaging/winget/RelayDock.yaml) requires the release SHA-256 in place of the zero placeholder before submission.

### Optional Office Mode (Windows)

Install Node.js 22.18+ and use the checkout matching your executable. Exit any running Standalone instance. On first use, `-Install` installs the locked dependencies and then starts the watcher.

```powershell
git clone --branch v2.0.0 https://github.com/Izu117/RelayDock.git
cd RelayDock
.\visual-office\Start-VisualOffice.ps1 -Install
```

The lightweight Node server (`visual-office/server.mjs`) serves `dist/` and the watcher API on `127.0.0.1:4173` without a Vite dev server at runtime. Use `-Dev` for Vite hot module replacement (HMR).

Leave the watcher running. In a second PowerShell window at the checkout root, launch the downloaded executable with `--repo`. On later starts, omit `-Install`.

```powershell
& "$HOME\Downloads\RelayDock.exe" --repo "$PWD" --show
```

### Cross-platform Web UI (macOS, Linux, Windows)

Requires Node.js 22.18+.

```bash
git clone https://github.com/Izu117/RelayDock.git
cd RelayDock
npm run install:web
npm run build
npm --prefix visual-office start
```

Open <http://127.0.0.1:4173/> for the **Work Board**, or <http://127.0.0.1:4173/?view=map> for the **Signal Flow Map**. Click **Preview flow** on the map toolbar to try it with synthetic Demo Mode data immediately.

### Optional local configuration

Both files are gitignored and blocked with HTTP `403` by the dev server.

| Copy this example | To this local file | Purpose |
|---|---|---|
| [`visual-office/office-apps.example.json`](visual-office/office-apps.example.json) | `visual-office/office-apps.json` | Apps shown in the Glass Dock (optional `icon`: absolute local `.png`/`.ico`, up to 512 KiB) |
| [`visual-office/office-projects.example.json`](visual-office/office-projects.example.json) | `visual-office/office-projects.json` | Custom workspace overrides; set `"replaceDefaults": true` to replace auto-discovery |

See the [Visual Office README](visual-office/README.md) for every accepted field.

---

## Screenshots and Views

All captured in built-in Demo Mode (synthetic data only).

<details open>
<summary><b>Signal Flow Map — Dark Telemetry</b> (<code>/?view=map&amp;theme=dark</code>)</summary>
<br />
<img src="docs/assets/flow-map-dark.png" alt="Signal Flow Map, dark telemetry theme" width="860" />
</details>

<details>
<summary><b>Signal Flow Map — Light Editorial Blueprint</b> (<code>/?view=map&amp;theme=light</code>)</summary>
<br />
<img src="docs/assets/flow-map-light.png" alt="Signal Flow Map, light editorial blueprint theme" width="860" />
</details>

<details>
<summary><b>Work Board — Dark</b> (<code>/</code>)</summary>
<br />
<img src="docs/assets/work-board-dark.png" alt="Work Board, dark theme" width="860" />
</details>

---

## Architecture

```mermaid
flowchart LR
  subgraph SENSORS["Local read-only sensors (0 LLM tokens)"]
    S1["Claude / Codex / Antigravity\nsession and rollout metadata"]
    S2["OS process and Cursor\nworkspace sensor"]
    S3["Shared Brain handoff and\ngit hygiene audit (optional)"]
    S4["office-agents.json\nexternal CLI registry"]
  end

  HUB["session-watch.mjs\nSanitize · Redact · Monotonic cursor"]
  S1 & S2 & S3 & S4 --> HUB

  HUB -->|"SSE stream + watch endpoint\n127.0.0.1 only"| WEB["Work Board and Signal Flow Map\nTypeScript · Vite · 2D SVG"]
  HUB -->|"SSE stream"| TRAY["RelayDock.exe\nGlass Dock + Mini-HUD"]
```

Module boundaries and the threat model: [docs/architecture.md](docs/architecture.md), [docs/security.md](docs/security.md), [docs/PRODUCT-SCOPE.md](docs/PRODUCT-SCOPE.md).

---

## Security Guarantees

- **Loopback only:** the server binds strictly to `127.0.0.1` with CORS disabled.
- **No model calls:** no chat input, no prompt submission, no CLI execution triggers. `0` LLM tokens.
- **Secret and path redaction:** watcher payloads use fixed activity enums, and extracted labels pass through `sanitize()` (credentials, API keys, Basic/Bearer tokens, emails, UUIDs, private paths).
- **Protected local configs:** direct HTTP access to `office-apps.json`, `office-projects.json`, and `office-agents.json` returns `403`, including traversal, percent-encoded aliases, and NTFS alternate data streams (`::$DATA`).
- **Process-tree containment:** managed apps launch hidden inside Win32 Job Objects so child and grandchild processes are cleaned up.
- **Read-only toward your repos:** RelayDock never mutates a watched repository.

---

## Verification

From the repository root:

```powershell
npm.cmd --prefix .\visual-office run typecheck
npm.cmd --prefix .\visual-office run build
npm.cmd --prefix .\visual-office test
if ((Test-Path tests/test_windows_job.py) -and (Test-Path izu_office/windows_job.py)) {
    python -B -m unittest discover -s tests -v
}
```

Tray binary self-test (51 checks):

```powershell
$tmp = Join-Path $env:TEMP 'RelayDock-test.exe'
.\visual-office\tray\Build-RelayDock.ps1 -IncludeSelfTest -OutputPath $tmp
& $tmp --self-test
```

---

## Repository Layout

```text
.
├── .github/workflows/          # Linux + Windows CI (ci.yml) and release build (release.yml)
├── docs/                       # Architecture, security, product scope, README assets
├── izu_office/                 # Dev only: Python Win32 Job Object helper
├── tests/                      # Dev only: Python Job Object unit tests
├── visual-office/              # Work Board, Signal Flow Map, SSE watcher, tray
│   ├── src/                    # TypeScript UI, pure state models, 2D SVG map
│   ├── tests/                  # Public hygiene and tray tests, plus dev tests in full checkouts
│   └── tray/                   # C# WinForms tray (RelayDock*.cs) and build script
├── CONTRIBUTING.md             # Contribution guide
└── LICENSE                     # MIT
```

---

## Upcoming

- **Opt-in `Init Shared Brain`:** One-command bootstrap to scaffold a minimal `SHARED_BRAIN/` folder for handoff tracking and Brain Hygiene audits while keeping default usage strictly zero-config.

---

## Contributing

Issues and pull requests are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) first, and run the verification commands above before opening a PR.

## License

MIT — see [LICENSE](LICENSE).
