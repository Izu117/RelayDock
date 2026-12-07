param([uint32]$ProcessId, [string]$CreationStamp)

try {
    $process = Get-Process -Id $ProcessId -ErrorAction Stop
    if ($process.ProcessName -eq 'claude' -and
        $process.StartTime.ToFileTimeUtc().ToString() -ceq $CreationStamp) { exit 0 }
} catch {}
exit 1
