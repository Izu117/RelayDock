[CmdletBinding()]
param([switch]$Install, [switch]$RunnerFixture, [switch]$RealRunnerSmoke, [switch]$Dev)

$ErrorActionPreference = 'Stop'
if ($RunnerFixture -and $RealRunnerSmoke) { throw 'Choose only one runner mode.' }
$repo = Split-Path -Parent $PSScriptRoot
$app = Join-Path $repo 'runs/phase3a-lab/app'
$items = 'package.json', 'package-lock.json', 'tsconfig.json', 'index.html', 'src',
    'vite.config.mjs', 'server.mjs', 'cli-bridge.mjs',
    'session-watch.mjs', 'process-sensor.mjs', 'agent-activity.mjs', 'codex-activity.mjs',
    'shared-brain-reader.mjs', 'antigravity-activity.mjs', 'brain-hygiene.mjs',
    'provider-adapters.mjs', 'cursor-activity.mjs'
$optionalItems = @('office-agents.json', 'office-projects.json', 'tests', 'Test-ClaudeProcess.ps1',
    'runner-host.py', 'background-runner.mjs')
if ($RunnerFixture -or $RealRunnerSmoke) {
    foreach ($file in 'runner-host.py', 'background-runner.mjs') {
        if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot $file) -PathType Leaf)) {
            throw "Runner switches require $file. Use a development checkout."
        }
    }
}
# Exit codes: 0 launched or already running with a matching lab; 1 any failure (throw); 3 already running, but the
# lab differs from this checkout (read-only report, nothing was touched).
$labDriftExit = 3
# Differences between source and lab files, including lab-only files. Contents are compared (SHA-256), so a partial manual
# sync shows up. Tests, dependencies, generated output and logs are not part of the runtime and are skipped.
function Get-LabDrift {
    param([string]$Source, [string]$Lab, [string[]]$Items, [string[]]$OptionalItems)
    $Source = (Get-Item -LiteralPath $Source).FullName
    $sourceLength = $Source.TrimEnd('\', '/').Length
    $skip = 'node_modules', 'dist', 'logs', 'tests'
    $drift = [System.Collections.Generic.List[string]]::new()
    $runtimeFiles = {
        param([string]$Directory, [int]$RootLength)
        Get-ChildItem -LiteralPath $Directory -Recurse -File -Force | Where-Object {
            $parts = $_.DirectoryName.Substring($RootLength).TrimStart('\', '/') -split '[\\/]'
            -not ($parts | Where-Object { $_ -in $skip }) -and $_.Extension -ne '.log'
        }
    }
    foreach ($item in (($Items + $OptionalItems) | Where-Object { $_ -ne 'tests' })) {
        $from = Join-Path $Source $item
        if (-not (Test-Path -LiteralPath $from)) {
            if ($item -in $OptionalItems -and (Test-Path -LiteralPath (Join-Path $Lab $item) -PathType Leaf)) {
                $drift.Add($item)
            }
            continue
        }
        $files = if ((Get-Item -LiteralPath $from).PSIsContainer) {
            $labDir = Join-Path $Lab $item
            if (Test-Path -LiteralPath $labDir -PathType Container) {
                $labLength = (Get-Item -LiteralPath $Lab).FullName.TrimEnd('\', '/').Length
                foreach ($file in (& $runtimeFiles $labDir $labLength)) {
                    $rel = $file.FullName.Substring($labLength).TrimStart('\', '/')
                    if (-not (Test-Path -LiteralPath (Join-Path $Source $rel) -PathType Leaf)) {
                        $drift.Add(($rel -replace '\\', '/'))
                    }
                }
            }
            & $runtimeFiles $from $sourceLength
        } else { Get-Item -LiteralPath $from }
        foreach ($file in $files) {
            $rel = $file.FullName.Substring($sourceLength).TrimStart('\', '/')
            $copy = Join-Path $Lab $rel
            if (-not (Test-Path -LiteralPath $copy -PathType Leaf) -or
                (Get-FileHash -LiteralPath $file.FullName).Hash -ne (Get-FileHash -LiteralPath $copy).Hash) {
                $drift.Add(($rel -replace '\\', '/'))
            }
        }
    }
    return , @($drift | Sort-Object -Unique)
}
# Only reuse a running lab when its entry point matches the requested mode.
$useVite = $Dev -or $RunnerFixture -or $RealRunnerSmoke
$port = 4173
$serverJs = Join-Path $app 'server.mjs'
$viteJs = Join-Path $app 'node_modules\vite\bin\vite.js'
$listener = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue |
    Where-Object { $_.LocalAddress -in '127.0.0.1', '0.0.0.0', '::' } | Select-Object -First 1
if ($listener) {
    $owner = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)" -ErrorAction SilentlyContinue
    $entry = if ($useVite) { $viteJs } else { $serverJs }
    $cmd = if ($owner -and $owner.CommandLine) { ($owner.CommandLine -replace '/', '\' -replace '\\+', '\' -replace '\\\.bin\\\.\.\\', '\').ToLowerInvariant() } else { '' }
    $isLab = $owner.Name -eq 'node.exe' -and $cmd.Contains(($entry -replace '/', '\').ToLowerInvariant()) -and $cmd -match "(?:^|\s)--port\s+$port(?:\s|$)"
    if ($isLab) {
        try {
            $watch = Invoke-RestMethod -Uri "http://127.0.0.1:$port/__izu/watch" -TimeoutSec 3
            $isLab = $null -ne $watch.projects
        } catch { $isLab = $false }
    }
    if ($isLab -and -not ($Install -or $RunnerFixture -or $RealRunnerSmoke)) {
        Write-Host "RelayDock is already running (PID $($listener.OwningProcess)): http://127.0.0.1:$port/"
        # Launch-time check only: read-only, the running process and the lab are left as they are.
        $drift = Get-LabDrift -Source $PSScriptRoot -Lab $app -Items $items -OptionalItems $optionalItems
        if (-not $useVite -and -not (Test-Path -LiteralPath (Join-Path $app 'dist/index.html') -PathType Leaf)) {
            $drift += 'dist/index.html'
        }
        if ($drift.Count) {
            Write-Host "The running lab differs from this checkout in $($drift.Count) file(s):"
            $drift | ForEach-Object { Write-Host "  $_" }
            Write-Host "To refresh it, stop the server (Ctrl+C in its terminal, or Stop-Process -Id $($listener.OwningProcess)), then run .\visual-office\Start-VisualOffice.ps1 again. Nothing was changed."
            exit $labDriftExit
        }
        exit 0
    }
    if ($isLab) { throw "RelayDock already runs on port $port (PID $($listener.OwningProcess)). Stop it first, then rerun with -Install, -RunnerFixture or -RealRunnerSmoke. Nothing was copied or changed." }
    $ownerName = if ($owner) { $owner.Name } else { 'unknown' }
    throw "Port $port is in use by PID $($listener.OwningProcess) ($ownerName), which is not the RelayDock lab server for this mode. It was left running and nothing was copied. Stop it yourself or free the port, then rerun."
}
New-Item -ItemType Directory -Path $app -Force | Out-Null
# Remove obsolete modules, tests, and assets from older staged copies.
$retired = 'Open-ProjectCli.ps1', 'src/task-queue.ts', 'src/worker-pool.ts',
    'tests/activity-feed.test.mjs',
    'src/vendor', 'src/main.ts', 'src/style.css', 'src/demo.ts', 'src/rail-toggle.ts', 'src/activity-scene.ts', 'src/layout.ts',
    'src/lighting.ts', 'src/ambient-motion.ts', 'src/workstations.ts', 'src/sharp-scale.ts', 'src/day-night.ts',
    'src/idle-behavior.ts', 'src/wall-clock.ts', 'src/scene-v2.ts',
    'tests/accent.test.mjs', 'tests/ambient-motion.test.mjs', 'tests/activity-scene.test.mjs', 'tests/day-night.test.mjs',
    'tests/idle-behavior.test.mjs', 'tests/layout.test.mjs', 'tests/lighting.test.mjs', 'tests/props.test.mjs',
    'tests/scene-paths.test.mjs', 'tests/scene-v2.test.mjs', 'tests/sharp-scale.test.mjs', 'tests/variants.test.mjs',
    'tests/walk-motion.test.mjs', 'tests/wall-clock.test.mjs', 'tests/walls.test.mjs', 'tests/workstations.test.mjs',
    'public'
foreach ($file in $retired) {
    Remove-Item -LiteralPath (Join-Path $app $file) -Recurse -Force -ErrorAction SilentlyContinue
}
foreach ($item in $items) {
    $destination = Split-Path -Parent (Join-Path $app $item)
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $item) -Destination $destination -Recurse -Force
}
foreach ($item in $optionalItems) {
    $from = Join-Path $PSScriptRoot $item
    $copy = Join-Path $app $item
    if (Test-Path -LiteralPath $from) {
        Copy-Item -LiteralPath $from -Destination $app -Recurse -Force
    } elseif (Test-Path -LiteralPath $copy -PathType Leaf) {
        Remove-Item -LiteralPath $copy -Force
    }
}

Push-Location -LiteralPath $app
$previousRunner = $env:RELAYDOCK_ENABLE_DEV_RUNNER
$previousFixture = $env:IZU_PHASE4A_FIXTURE
$previousSmoke = $env:IZU_PHASE4A_SMOKE
$previousRepoRoot = $env:RELAYDOCK_REPO_ROOT
try {
    $env:RELAYDOCK_ENABLE_DEV_RUNNER = if ($RunnerFixture -or $RealRunnerSmoke) { '1' } else { '0' }
    $env:IZU_PHASE4A_FIXTURE = if ($RunnerFixture) { '1' } else { '0' }
    $env:IZU_PHASE4A_SMOKE = if ($RealRunnerSmoke) { '1' } else { '0' }
    $env:RELAYDOCK_REPO_ROOT = $repo
    if ($RealRunnerSmoke) {
        $smoke = Join-Path (Split-Path -Parent $app) 'runner-real-smoke'
        if (-not (Test-Path -LiteralPath $smoke)) {
            New-Item -ItemType Directory -Path $smoke | Out-Null
            Set-Content -LiteralPath (Join-Path $smoke 'README.md') -Encoding ascii -Value 'RelayDock smoke fixture: the paper kite is blue.'
            git.exe -C $smoke init --quiet --template=
            if ($LASTEXITCODE) { throw 'Could not initialize the smoke repository.' }
            git.exe -C $smoke -c core.hooksPath=NUL add -- README.md
            if ($LASTEXITCODE) { throw 'Could not stage the smoke README.' }
            git.exe -C $smoke -c core.hooksPath=NUL -c commit.gpgsign=false -c user.name='RelayDock Fixture' -c user.email='fixture@local.invalid' commit --quiet -m 'Synthetic README'
            if ($LASTEXITCODE) { throw 'Could not commit the smoke README.' }
        }
    }
    if ($RunnerFixture) {
        $fixture = Join-Path (Split-Path -Parent $app) 'runner-fixture'
        New-Item -ItemType Directory -Path $fixture -Force | Out-Null
        git.exe -C $fixture init --quiet
        if ($LASTEXITCODE) { throw 'Could not create the isolated Git fixture.' }
    }
    if ($Install) {
        npm.cmd ci --ignore-scripts --no-audit --no-fund --registry=https://registry.npmjs.org --cache ../npm-cache
        if ($LASTEXITCODE) { throw "npm ci failed ($LASTEXITCODE)" }
    }
    # Cache only successful lab builds. A -Dev sync may have changed inputs since the last build.
    $stamp = Join-Path $app 'dist/.relaydock-build'
    if (-not $useVite) {
        $inputs = Get-ChildItem -LiteralPath 'src' -File -Recurse -Force
        $inputs = @($inputs) + @(Get-Item -LiteralPath 'index.html', 'vite.config.mjs', 'tsconfig.json', 'package.json', 'package-lock.json')
        $signature = ($inputs | Sort-Object FullName | ForEach-Object {
            $_.FullName.Substring($app.Length) + ' ' + (Get-FileHash -LiteralPath $_.FullName).Hash
        }) -join "`n"
        $build = -not (Test-Path -LiteralPath 'dist/index.html' -PathType Leaf) -or
            -not (Test-Path -LiteralPath $stamp -PathType Leaf) -or
            (Get-Content -LiteralPath $stamp -Raw -Encoding UTF8) -cne $signature
    }
    if (($useVite -or $build) -and -not (Test-Path -LiteralPath 'node_modules/.bin/vite.cmd')) {
        throw 'Lab dependencies are missing. Rerun this script with -Install to install the locked packages.'
    }
    if ($useVite) {
        npm.cmd run dev
        if ($LASTEXITCODE) { throw "Vite exited with code $LASTEXITCODE" }
    } else {
        if ($build) {
            npm.cmd run build
            if ($LASTEXITCODE -or -not (Test-Path -LiteralPath 'dist/index.html' -PathType Leaf)) {
                throw "RelayDock build failed ($LASTEXITCODE)"
            }
            Set-Content -LiteralPath $stamp -Value $signature -Encoding UTF8 -NoNewline
        }
        node.exe $serverJs --port $port
        if ($LASTEXITCODE) { throw "RelayDock exited with code $LASTEXITCODE" }
    }
}
finally {
    $env:RELAYDOCK_ENABLE_DEV_RUNNER = $previousRunner
    $env:IZU_PHASE4A_FIXTURE = $previousFixture
    $env:IZU_PHASE4A_SMOKE = $previousSmoke
    $env:RELAYDOCK_REPO_ROOT = $previousRepoRoot
    Pop-Location
}
