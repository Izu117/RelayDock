[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$exe = Join-Path $repo 'runs\phase3a-lab\RelayDock.exe'
$source = Join-Path $PSScriptRoot 'tray\RelayDock.cs'

try {
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf) -or
        (Get-Item -LiteralPath $exe).LastWriteTimeUtc -lt (Get-Item -LiteralPath $source).LastWriteTimeUtc) {
        & (Join-Path $PSScriptRoot 'tray\Build-RelayDock.ps1')
    }
} catch {
    # Windows prevents replacing a running executable. Keep the existing tray usable after a failed rebuild.
    if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
        Add-Type -AssemblyName System.Windows.Forms
        [void][Windows.Forms.MessageBox]::Show('Could not build RelayDock.exe. Run Build-RelayDock.ps1 for details.',
            'RelayDock', 'OK', 'Error')
        exit 1
    }
    Write-Warning 'Could not update RelayDock.exe. Opening the existing version.'
}

try {
    Start-Process -FilePath $exe -ArgumentList @('--repo', ('"' + $repo + '"'), '--show') -WorkingDirectory $repo
} catch {
    Add-Type -AssemblyName System.Windows.Forms
    [void][Windows.Forms.MessageBox]::Show('Could not open RelayDock.exe.', 'RelayDock', 'OK', 'Error')
    exit 1
}
