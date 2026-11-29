<#
.SYNOPSIS
  A watchdog OUTSIDE PROMPIT. Reads one file's age and one pid; cannot be
  talked to. Kills a hung PROMPIT; optionally restarts a dead one.

.DESCRIPTION
  PROMPIT writes .prompit_loop\liveness every minute while it runs (whether
  or not a butler exists). The owner lock prompit_state.json.owner names the
  pid holding the app port.
    liveness fresh                          -> nothing
    liveness stale AND pid alive            -> HUNG: kill the tree, log
    liveness stale AND pid dead (or no lock)-> DEAD: log; with -Restart, start the launcher
  Everything it does is appended to .prompit_loop\watchdog.log. It never
  writes to alerts.jsonl (that file is hash-chained by PROMPIT and a foreign
  line would read as a break); the courier's silence alert is how a kill
  reaches your phone.

.EXAMPLE
  .\watchdog.ps1 -Install C:\path\to\prompit -StaleMinutes 5
  .\watchdog.ps1 -Install C:\path\to\prompit -Restart -Launcher C:\path\to\prompit\prompit.bat
#>
param(
  [Parameter(Mandatory = $true)][string]$Install,
  [int]$StaleMinutes = 5,
  [switch]$Restart,
  [string]$Launcher = ""
)
$ErrorActionPreference = "SilentlyContinue"
$loop = Join-Path $Install ".prompit_loop"
$log = Join-Path $loop "watchdog.log"
$live = Join-Path $loop "liveness"
$lock = Join-Path $Install "prompit_state.json.owner"
function Note([string]$m) { $line = "{0}`t{1}" -f (Get-Date).ToString("o"), $m; Add-Content -Path $log -Value $line; Write-Host $line }

if (-not (Test-Path $loop)) { New-Item -ItemType Directory -Force $loop | Out-Null }
$ageMin = $null
if (Test-Path $live) { $ageMin = ((Get-Date) - (Get-Item $live).LastWriteTime).TotalMinutes }
# NOT $pid: that is a read-only automatic variable holding THIS process id.
# Assigning to it fails with VariableNotWritable (a non-terminating error the
# try/catch below never sees), $pid stays the watchdog own pid, $alive is then
# always true, the DEAD-and-restart branch below becomes unreachable, and the
# taskkill targets this script. Measured on Windows 11 / PowerShell 5.1.
$ownerPid = $null
$ownerStarted = $null
if (Test-Path $lock) {
  try {
    $lockObj = Get-Content $lock -Raw | ConvertFrom-Json
    $ownerPid = [int]$lockObj.pid
    if ($lockObj.started) { $ownerStarted = [datetime]$lockObj.started }
  } catch { $ownerPid = $null; $ownerStarted = $null }
}
# Never kill ourselves, whatever the lock says: a lock naming this process is
# either the bug above or a recycled id, and neither is a hung PROMPIT.
if ($ownerPid -eq $PID) { Note "the owner lock names this watchdog; refusing to act on it"; $ownerPid = $null }
# IDENTITY, NOT JUST EXISTENCE (finding #15, liveness dim, v11.34). A stale
# lock plus Windows pid recycling means $ownerPid can now belong to an
# unrelated process; taskkill /T /F would tear down that tree instead of
# PROMPIT. deno.exe is found on PATH (prompit.bat), not shipped inside the
# install, so the cheap and reliable check here is the candidate process's
# own start time against the lock's "started" timestamp, which is the
# PROCESS's launch instant (performance.timeOrigin, ~43 ms after the Windows
# StartTime), NOT the moment the port was bound (v11.35 review): stamped at
# bind it measured boot latency, and a slow start put a healthy PROMPIT
# outside the window for the rest of that process's life. A process recycled
# onto this pid started at some unrelated time and will not land within a
# couple of minutes of it.
$alive = $false
if ($ownerPid) {
  $proc = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
  if ($proc -and $proc.ProcessName -eq "deno" -and $ownerStarted) {
    try {
      $delta = [Math]::Abs(($proc.StartTime.ToUniversalTime() - $ownerStarted.ToUniversalTime()).TotalSeconds)
      if ($delta -lt 120) { $alive = $true } else { Note ("pid {0} exists but its start time does not match the lock (recycled pid?); not killing" -f $ownerPid) }
    } catch { Note ("pid {0} exists but its identity could not be verified; not killing" -f $ownerPid) }
  } elseif ($proc) {
    Note ("pid {0} exists but is not this PROMPIT (process '{1}', or no start time in the lock); not killing" -f $ownerPid, $proc.ProcessName)
  }
}

if ($ageMin -ne $null -and $ageMin -le $StaleMinutes) { exit 0 }   # fresh: nothing to say

if ($alive) {
  Note ("HUNG: liveness is {0:N1} min old, pid {1} alive -> killing the tree" -f $ageMin, $ownerPid)
  & taskkill /PID $ownerPid /T /F | Out-Null
  Start-Sleep -Seconds 2
  if (Get-Process -Id $ownerPid -ErrorAction SilentlyContinue) { Note "kill did not take; leaving it for a person" } else { Note "killed" }
  if (Test-Path $lock) { Remove-Item $lock -Force }
} else {
  $why = if ($ageMin -eq $null) { "no liveness file" } else { ("liveness {0:N1} min old" -f $ageMin) }
  Note ("DEAD: {0}, no live pid" -f $why)
}
if ($Restart -and $Launcher -and (Test-Path $Launcher)) {
  Note ("restarting: {0}" -f $Launcher)
  Start-Process -FilePath "cmd.exe" -ArgumentList "/c", "`"$Launcher`" --no-open" -WorkingDirectory $Install -WindowStyle Minimized
}
