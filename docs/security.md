# Security Model

RelayDock is designed as a **strictly read-only, loopback-only local viewer**. Its primary security goals are preventing unauthorized writes, preventing credential/PII leaks into browser telemetry, and isolating any process it launches on the user's behalf.

## 1. Network & Surface Isolation

- **Loopback only:** The Vite dev server binds exclusively to `127.0.0.1` (`cors: false`). No telemetry leaves the local machine.
- **Config protection (`vite.config.mjs`):** direct HTTP serving of `office-agents.json`, `office-projects.json` and `office-apps.json` is blocked across path normalization, case folding, URL percent-encoding, malformed encoding (`%ZZ`), trailing dots/spaces, and Windows NTFS Alternate Data Streams (`::$DATA`), failing closed with `HTTP 403`. Configured workspace paths and app launch commands stay on the server.
- **Zero markup sinks:** Dynamic telemetry rendering uses `textContent` and DOM element builders (`flow-map.ts` has zero `innerHTML`/`outerHTML`/`insertAdjacentHTML`, `fetch`, `localStorage`, `setInterval`, or `requestAnimationFrame`). `office-board.ts` assigns only one static, non-interpolated template literal on bootstrap.

## 2. Secret & Private-Path Redaction

- **Fixed activity enums:** Transcript watchers emit fixed English status categories rather than raw model prompts, thinking traces, or shell outputs.
- **Shared `sanitize()` boundary (`shared-brain-reader.mjs` & `session-watch.mjs`):** Delegation labels and Shared Brain text pass through a unified redactor that masks:
  - API keys and tokens (`sk-...`, `AKIA`/`ASIA`/`AIDA`/`AROA` AWS keys, `xox[abprs]-` Slack tokens, `gh[pousr]_` GitHub tokens, `pk-`/`rk-` keys)
  - `Authorization: Bearer` and `Authorization: Basic` headers
  - Quoted secrets (single- and double-quoted with escaped quotes)
  - Email addresses, UUIDs, and private filesystem paths
- **Snapshot validation (`office-snapshot.ts`):** Rejects prototype-polluting keys (`__proto__`, `constructor`, `prototype`), secret-shaped model/lane/catalog names, and unsafe workspace paths before anything reaches the UI or copy actions.
- **Tray log buffer:** the `Logs` tab keeps a bounded ring buffer (300 lines) that is sanitized before display.

## 3. Filesystem & Process Safety

- **Read-only sensors:** Watchers never modify watched repos, transcripts, or Shared Brain files. Git hygiene checks pass `--no-optional-locks`, isolate `GIT_*` config environment variables, enforce a 2-second timeout, and reject UNC paths and Windows reparse points/symlinks.
- **Glass Dock launcher (`RelayDock.exe`):** apps listed in `office-apps.json` start hidden. The process is created `CREATE_SUSPENDED`, assigned with `AssignProcessToJobObject`, then started with `ResumeThread`, so the whole tree is killed when the Job Object closes. Paths pass a `SafePath` check that rejects UNC paths, `..` segments and device names. Port-listener checks match the executable and its full arguments. App icons load through a memory stream (512 KiB limit) so no file stays locked.
- **Windows Job Object containment (`izu_office/windows_job.py`):** The isolated synthetic runner (`?phase4a-runner`) assigns child processes to a non-inheritable Win32 Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`, active process limit `3`) with idempotent `close()` and context-manager cleanup.
- **Locked execution gate:** Daily viewer routes (`/` and `/?view=map`) have no dispatch, chat, or write controls. Real-repository background execution remains **BLOCKED** pending full OS/AppContainer sandbox verification.

## 4. Reporting a Vulnerability

Please open a private security advisory on the GitHub repository rather than a public issue.
