# RelayDock · Product Scope

RelayDock is a read-only telemetry viewer for multi-agent coding workflows. It runs locally and shows what your AI coding agents are doing without sending anything off your machine. The two daily views are the **Work Board** (`/`) and the **Signal Flow Map** (`/?view=map`). On Windows they are accompanied by `RelayDock.exe`, a native tray app with a **Glass Dock** app launcher and an always-visible **Mini-HUD**. It uses **0 model tokens and 0 WebGL/VRAM, and it has no chat and no auto-dispatch**.

`?phase4a-runner` and `?phase4a-smoke` are separate entry points for the synthetic (fixture) runner. They open only when requested by name. Real runs against a repository remain gated.

## Platforms

- **Web UI and watcher (Node.js 22+):** Windows and Linux. CI runs the full test suite on both.
- **`RelayDock.exe` (tray, Glass Dock, Mini-HUD):** Windows only. It is a native C# WinForms binary under 350 KB.

## Data sources (read-only)

- **SSE `GET /__izu/stream` (fallback `GET /__izu/watch`)** on `127.0.0.1`: reads metadata from local Antigravity, Claude Code and Codex CLI transcripts and rollouts, neutral IDE-open state (Cursor) and the optional external CLI registry (`visual-office/office-agents.json`). The `/__izu/` path prefix is a stable wire contract shared with the tray app.
- Every activity label maps through a fixed English enum (NFC-normalized). Dispatch labels pass through the shared `sanitize()` filter, which masks secrets, API keys, tokens, emails, UUIDs and private paths.
- **Zero-config workspace auto-discovery:** watched projects are found automatically. An optional `visual-office/office-projects.json` overrides or extends them.
- **Shared Brain and Brain Hygiene (optional, read-only):** reads router and handoff status and checks Git drift (`git status --porcelain=v2`, `--no-optional-locks`, 2-second timeout, UNC/reparse rejection). Without a Shared Brain the app keeps working with watcher data.
- **Time display:** every timestamp is shown in the browser's local timezone.

## Glass Dock (optional, Windows)

An optional, gitignored `visual-office/office-apps.json` registers local apps for one-click launch from the Glass Dock. Apps start hidden inside a Win32 Job Object so the whole process tree is cleaned up on stop. The file is never served over HTTP (it returns `403`).

## Out of Scope

Model dispatch from the board UI, multi-tenant use, enterprise permissions, cloud orchestration, and automatic commit/push/merge/deploy without approval are all outside the scope of RelayDock.
