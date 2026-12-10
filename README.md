<div align="center">

<img src="docs/assets/social-preview.png" alt="RelayDock — Native Glass Dock, Signal Flow Map, and Zero-Token AI Agent Monitor" width="860" />

# RelayDock

**A ~305 KB native Windows macOS-style Glass Dock, floating Mini-HUD, and zero-token Signal Flow Map for monitoring Claude Code, Codex, Cursor, and Local AI servers — zero Electron, zero VRAM.**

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
| **Native tray footprint** | `~305 KB` single C# WinForms `.exe` | Zero Electron, zero WebView2, zero Python, zero VRAM |
| **Local AI auto-scan + `+ Add App` presets** | Zero-config Local AI discovery on the Glass Dock | Single `GetExtendedTcpTable` pass detects live `Ollama (:11434)`, `LM Studio (:1234)`, `ComfyUI (:8188)`, `Everyweeb (:8765)`, and `SubLoom (:8766)` with 1-click `Open` and inline `+ Add App` preset picker |
| **Zero-Token Clean Resume Pack** | Start fresh chats without re-scanning the repo | 1-click `Resume` button copies a compact, sanitized context pack with live `~N tokens` estimate |
| **Zero-config auto-discovery** | Active workspaces appear on their own | Reads `~/.claude/projects/` and `~/.codex/sessions/`; falls back cleanly to the current repo or Demo Mode |
| **Local AI app dock + hardware telemetry** | Start and stop local AI servers in one click | Hidden-CMD launcher wrapped in Win32 Job Objects, live VRAM (NVIDIA), RAM, CPU, GPU °C/%, plus a sanitized live **Logs** tab |
| **Always-reachable UX** | The dock is never more than one gesture away | Floating Mini-HUD (`Apps · N` one-click toggle, 58% auto-dim), global hotkey `Ctrl+Alt+I`, `Pin` keep-open mode, instant tray click |
| **Truth-first and read-only** | You can trust what it shows | `0` LLM tokens, loopback `127.0.0.1` only, secret/path redaction, HTTP `403` protection on local configs, 600+ automated tests and a 23/23 tray self-test |

RelayDock separates `Running` (live run), `Recent activity`, `IDE open`, `Quiet` (verified quiet), and `Unverified` (stale, partial, or unreadable source). It never claims "quiet" or "clean" when it cannot verify it.

---

## ⚡ 30-Second Quick Start

### Option A — Windows 11 native Glass Dock and Mini-HUD

Clone the repository first. The tray uses `visual-office/Start-VisualOffice.ps1` from this checkout to launch the local watcher.

```powershell
git clone https://github.com/Izu117/RelayDock.git
cd RelayDock
```

Download `RelayDock.exe` from [GitHub Releases](https://github.com/Izu117/RelayDock/releases), check out the matching release tag, and launch it from PowerShell with the checkout path. This example assumes the executable is in Downloads.

```powershell
& "$HOME\Downloads\RelayDock.exe" --repo "$PWD" --show
```

You can also build the tray from the checkout in about two seconds using the built-in .NET Framework 4.x `csc.exe` and open it with the launcher.

```powershell
.\visual-office\tray\Build-RelayDock.ps1
.\visual-office\Open-VisualOffice.ps1
```

For live monitoring, install Node.js 22.18+ and run `.\visual-office\Start-VisualOffice.ps1 -Install` once from the checkout to install the staged watcher's dependencies and start the server.

### Option B — Cross-platform Web UI (macOS, Linux, Windows)

Requires Node.js 22.18+.

```bash
git clone https://github.com/Izu117/RelayDock.git
cd RelayDock
npm run install:web
npm start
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
- **Process-tree containment:** local apps launch hidden inside Win32 Job Objects so child and grandchild processes are cleaned up ([izu_office/windows_job.py](izu_office/windows_job.py) for the Python fixture runner).
- **Read-only toward your repos:** RelayDock never mutates a watched repository.

---

## Verification

From the repository root:

```powershell
npm.cmd --prefix .\visual-office run typecheck
npm.cmd --prefix .\visual-office run build
npm.cmd --prefix .\visual-office test
python -B -m unittest discover -s tests -v
```

Tray binary self-test (23 checks):

```powershell
$tmp = Join-Path $env:TEMP 'RelayDock-test.exe'
.\visual-office\tray\Build-RelayDock.ps1 -OutputPath $tmp
& $tmp --self-test
```

---

## Repository Layout

```text
.
├── .github/workflows/          # Linux + Windows CI (ci.yml) and release build (release.yml)
├── docs/                       # Architecture, security, product scope, README assets
├── izu_office/                 # Python Win32 Job Object helper
├── tests/                      # Python Job Object unit tests
├── visual-office/              # Work Board, Signal Flow Map, SSE watcher, tray
│   ├── src/                    # TypeScript UI, pure state models, 2D SVG map
│   ├── tests/                  # Node unit, contract, security, and DOM tests
│   └── tray/                   # C# WinForms tray (RelayDock.cs) and build script
├── CONTRIBUTING.md             # Contribution guide
└── LICENSE                     # MIT
```

---

## Upcoming

- **Standalone `.exe` Mode (Zero Git / Node / Python):** Double-click `RelayDock.exe` directly from GitHub Releases on Windows 10/11 to open the Glass Dock, Mini-HUD, hardware telemetry, and Local AI port auto-scanner with zero repository setup (persisting `office-apps.json` under `%LOCALAPPDATA%\RelayDock\`).
- **Opt-in `Init Shared Brain`:** One-command bootstrap to scaffold a minimal `SHARED_BRAIN/` folder for handoff tracking and Brain Hygiene audits while keeping default usage strictly zero-config.

---

## Contributing

Issues and pull requests are welcome. Please read [CONTRIBUTING.md](CONTRIBUTING.md) first, and run the verification commands above before opening a PR.

## License

MIT — see [LICENSE](LICENSE).
