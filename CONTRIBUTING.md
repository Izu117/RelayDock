# Contributing to RelayDock

Thanks for helping out! RelayDock is a read-only telemetry viewer for multi-agent coding workflows, and small, focused pull requests are very welcome.

## Prerequisites

- **Node.js 22.18+** and npm (all platforms)
- **Python 3.12+** (for the Windows Job Object tests in `tests/`)
- **Windows PowerShell 5.1+ or PowerShell 7** (only to build and test `RelayDock.exe`)

## Getting started

```bash
npm run install:web   # locked install with lifecycle scripts disabled
npm start             # web UI at http://127.0.0.1:4173/
npm run typecheck
npm run build
npm test              # Node test suite
python -B -m unittest discover -s tests -v
```

On Windows, also build and verify the native app:

```powershell
.\visual-office\tray\Build-RelayDock.ps1
.\runs\phase3a-lab\RelayDock.exe --self-test   # must report PASS; the binary must stay under 350 KB
```

## Security rules

RelayDock must stay **read-only and loopback-only**. Please do not:

- add write, dispatch, chat or remote-execution controls to the web UI;
- bind to anything other than `127.0.0.1`, or enable CORS;
- send telemetry off the machine;
- commit secrets, tokens, personal paths, or your own `office-projects.json` / `office-apps.json` (both are gitignored and served as HTTP 403);
- use `innerHTML` or similar markup sinks for telemetry. Use `textContent` and DOM builders.

New text that can reach the UI must pass through the shared `sanitize()` filter. The `/__izu/stream` and `/__izu/watch` paths are a wire contract with the tray app, so please do not rename them.

Found a vulnerability? Open a private security advisory instead of a public issue.

## Pull request checklist

- [ ] The change is small, focused and described in the PR.
- [ ] `npm run typecheck`, `npm run build` and `npm test` pass locally.
- [ ] Python tests pass if you touched `izu_office/` or `visual-office/runner-host.py`.
- [ ] `Build-RelayDock.ps1` and `--self-test` pass if you touched `visual-office/tray/`.
- [ ] New behavior has a test, and bug fixes have a regression test.
- [ ] Docs are updated if behavior changed.
- [ ] No secrets, personal paths or machine-specific strings are included.

CI runs the same checks on Windows and Linux for every pull request.
