# Registers the scheduled task that keeps the songs line connected to YouTube:
# every day it refreshes the line's own Firefox profile and uploads the cookies
# to Yemot, where the Render server picks them up by itself (kav-cookies.py --auto).
# Run once. Does NOT require admin. ASCII-only: PowerShell 5.1 misreads non-ASCII .ps1.
#
# Coordinated with the YouTube-to-Drive sync (task YT-Cookie-Sync, 12:00):
# this one starts at 12:10, and both scripts share ~/.cookie-sync/firefox.lock,
# so only one of them drives Firefox at a time.
$ErrorActionPreference = "Stop"

$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$script = Join-Path $here "kav-cookies.py"

$pythonw = Join-Path $env:LOCALAPPDATA "Programs\Python\Python313\pythonw.exe"
if (-not (Test-Path $pythonw)) {
    $cmd = Get-Command pythonw.exe -ErrorAction SilentlyContinue
    if ($cmd) { $pythonw = $cmd.Source } else { throw "pythonw.exe not found" }
}

$taskName = "KAV-Cookie-Sync"
$action = New-ScheduledTaskAction -Execute $pythonw -Argument "`"$script`" --auto" -WorkingDirectory $here

# Daily at 12:10, then every hour until 23:10. After a success the script exits
# at once for 20 hours, so the hourly runs are only retries.
$trigger = New-ScheduledTaskTrigger -Daily -At 12:10PM
$trigger.Repetition = (New-ScheduledTaskTrigger -Once -At 12:10PM `
    -RepetitionInterval (New-TimeSpan -Hours 1) -RepetitionDuration (New-TimeSpan -Hours 11)).Repetition

$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 15)

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger `
    -Settings $settings -Force `
    -Description "Songs line: refreshes YouTube cookies and uploads them to Yemot" | Out-Null

Write-Output ("OK - task '" + $taskName + "' registered. Daily from 12:10, hourly retries until it succeeds.")
