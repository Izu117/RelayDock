[CmdletBinding()]
param([string]$OutputPath = '', [switch]$IncludeSelfTest)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$lab = Join-Path $repo 'runs\phase3a-lab'
$sources = @(Get-ChildItem -LiteralPath $PSScriptRoot -Filter '*.cs' -File |
    Where-Object { $IncludeSelfTest -or $_.Name -ne 'RelayDock.SelfTest.cs' } |
    Sort-Object Name | Select-Object -ExpandProperty FullName)
if ($IncludeSelfTest) { $sources += '/define:RELAYDOCK_SELF_TEST' }
$iconPath = Join-Path $PSScriptRoot 'RelayDock.ico'
if (-not (Test-Path -LiteralPath $iconPath -PathType Leaf)) { throw 'Missing visual-office/tray/RelayDock.ico.' }
$output = if ($OutputPath) {
    $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputPath)
} else {
    Join-Path $lab 'RelayDock.exe'
}
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'

if (-not (Test-Path -LiteralPath $compiler -PathType Leaf)) {
    throw 'The .NET Framework 4.x (64-bit) compiler was not found.'
}

$outputDirectory = [IO.Path]::GetDirectoryName($output)
[void][IO.Directory]::CreateDirectory($outputDirectory)
$temp = Join-Path $outputDirectory ("RelayDock-build-{0}.exe" -f [Guid]::NewGuid().ToString('N'))
try {
    & $compiler /target:winexe /optimize+ /nologo /utf8output /codepage:65001 /langversion:5 /warnaserror+ /platform:x64 "/out:$temp" `
        /reference:System.Windows.Forms.dll /reference:System.Drawing.dll /reference:System.Web.Extensions.dll `
        /reference:System.Management.dll /reference:System.Core.dll /reference:System.dll "/win32icon:$iconPath" @sources
    if ($LASTEXITCODE -ne 0) { throw "csc.exe exited with code $LASTEXITCODE." }
    $size = (Get-Item -LiteralPath $temp).Length
    $limit = if ($IncludeSelfTest) { 450000 } else { 349999 }
    if ($size -gt $limit) { throw "RelayDock.exe is $size bytes (maximum $limit)." }
    $sha = [Security.Cryptography.SHA256]::Create()
    try {
        $bytes = $sha.ComputeHash([IO.File]::ReadAllBytes($temp))
        $hash = [BitConverter]::ToString($bytes).Replace('-', '')
    } finally {
        $sha.Dispose()
    }

    # Replace only after a successful compile. A running copy can lock the destination.
    if ([IO.File]::Exists($output)) {
        if (-not ('RelayDockBuild.FileMove' -as [type])) {
            Add-Type -TypeDefinition @'
using System.ComponentModel;
using System.Runtime.InteropServices;

namespace RelayDockBuild
{
    public static class FileMove
    {
        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool MoveFileEx(string source, string destination, int flags);

        public static void Replace(string source, string destination)
        {
            const int replaceExisting = 1;
            if (!MoveFileEx(source, destination, replaceExisting))
                throw new Win32Exception(Marshal.GetLastWin32Error());
        }
    }
}
'@
        }
        [RelayDockBuild.FileMove]::Replace($temp, $output)
    } else {
        [IO.File]::Move($temp, $output)
    }
    Write-Output ('RelayDock.exe · {0} bytes · SHA-256 {1}' -f $size, $hash)
} finally {
    if ([IO.File]::Exists($temp)) { [IO.File]::Delete($temp) }
}
