<#
.SYNOPSIS
  A watchdog OUTSIDE PROMPIT. Reads one file's age and one pid; cannot be
  talked to. Kills a hung PROMPIT; optionally restarts a dead one.

.DESCRIPTION
  PROMPIT writes .prompit_loop\liveness every minute while it runs (whether
  or not a butler exists). The owner lock prompit_state.json.owner names the
  pid holding the app port.
    liveness fresh                          -> nothing, not even a line
    liveness stale AND pid alive            -> HUNG: kill the tree, log; a kill that
                                               did not take keeps the lock and stops
    liveness stale AND pid dead (or no lock)-> DEAD: log; with -Restart, start the
                                               launcher, unless the lock's port is held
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
# FRESHNESS FIRST (Wave C, audit M5c): the identity checks below log when something looks wrong, and ran before this
# exit, so a lock they could not match wrote a line on every run while all was well. A future timestamp (clock stepped
# back, or a file touched ahead of now) is not fresh: allow 1 min of skew only.
if ($ageMin -ne $null -and $ageMin -ge -1 -and $ageMin -le $StaleMinutes) { exit 0 }   # fresh: nothing to say
# NOT $pid: that is a read-only automatic variable holding THIS process id.
# Assigning to it fails with VariableNotWritable (a non-terminating error the
# try/catch below never sees), $pid stays the watchdog own pid, $alive is then
# always true, the DEAD-and-restart branch below becomes unreachable, and the
# taskkill targets this script. Measured on Windows 11 / PowerShell 5.1.
$ownerPid = $null
$ownerStarted = $null
$ownerPort = $null
if (Test-Path $lock) {
  try {
    $lockObj = Get-Content $lock -Raw | ConvertFrom-Json
    $ownerPid = [int]$lockObj.pid
    if ($lockObj.started) { $ownerStarted = [datetime]$lockObj.started }
    if ($lockObj.port) { $ownerPort = [int]$lockObj.port }
  } catch { $ownerPid = $null; $ownerStarted = $null; $ownerPort = $null }
}
# THE PORT (Wave C, audit M5b): the lock names the port PROMPIT holds, and a process that does not hold it is not this
# PROMPIT (the courier is a deno too, and a lock naming it got its tree killed). Get-NetTCPConnection is built into
# Windows 8 and later; when it cannot answer, the answer is "no", and nothing is killed.
function Listeners([int]$port) {
  try { return @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction Stop) } catch { return @() }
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
# couple of minutes of it. Wave C (audit M5b): and it must hold the lock's port,
# and its command line, where Windows lets this account read it, must name
# prompit_server.ts.
$alive = $false
if ($ownerPid) {
  $proc = Get-Process -Id $ownerPid -ErrorAction SilentlyContinue
  if ($proc -and $proc.ProcessName -eq "deno" -and $ownerStarted) {
    try {
      $delta = [Math]::Abs(($proc.StartTime.ToUniversalTime() - $ownerStarted.ToUniversalTime()).TotalSeconds)
      $cmd = $null
      try { $cmd = (Get-CimInstance Win32_Process -Filter ("ProcessId={0}" -f $ownerPid) -ErrorAction Stop).CommandLine } catch { $cmd = $null }
      if ($delta -ge 120) { Note ("pid {0} exists but its start time does not match the lock (recycled pid?); not killing" -f $ownerPid) }
      elseif ($cmd -and $cmd -notmatch 'prompit_server\.ts') { Note ("pid {0} is a deno that is not running prompit_server.ts; not killing" -f $ownerPid) }
      elseif (-not $ownerPort) { Note ("the owner lock names no port, so pid {0} cannot be matched to it; not killing" -f $ownerPid) }
      elseif (-not (Listeners $ownerPort | Where-Object { $_.OwningProcess -eq $ownerPid })) { Note ("pid {0} does not hold port {1}, the lock's; not killing" -f $ownerPid, $ownerPort) }
      else { $alive = $true }
    } catch { Note ("pid {0} exists but its identity could not be verified; not killing" -f $ownerPid) }
  } elseif ($proc) {
    Note ("pid {0} exists but is not this PROMPIT (process '{1}', or no start time in the lock); not killing" -f $ownerPid, $proc.ProcessName)
  }
}

if ($alive) {
  Note ("HUNG: liveness is {0:N1} min old, pid {1} alive -> killing the tree" -f $ageMin, $ownerPid)
  & taskkill /PID $ownerPid /T /F | Out-Null
  Start-Sleep -Seconds 2
  # Wave C (audit M5a): a kill that did not take keeps the lock and starts nothing. Deleting the lock left the hung
  # PROMPIT unnamed for the next run, and the restart put a second one beside it.
  if (Get-Process -Id $ownerPid -ErrorAction SilentlyContinue) { Note "kill did not take; leaving it for a person (the lock is kept and nothing is restarted)"; exit 0 }
  Note "killed"
  if (Test-Path $lock) { Remove-Item $lock -Force }
} else {
  $why = if ($ageMin -eq $null) { "no liveness file" } else { ("liveness {0:N1} min old" -f $ageMin) }
  Note ("DEAD: {0}, no live pid" -f $why)
}
if ($Restart -and $Launcher -and (Test-Path $Launcher)) {
  # Wave C (audit M5c): never a second PROMPIT beside a process that still holds the port (one this watchdog could not
  # name as PROMPIT, or anyone's): it would refuse to start anyway.
  if ($ownerPort) {
    # @( ): MEASURED on Windows PowerShell 5.1, one listener (PROMPIT binds 127.0.0.1 only) comes back unrolled as a
    # single CimInstance whose .Count is empty, so a held port read as free.
    $held = @(Listeners $ownerPort)
    if ($held.Count -gt 0) { Note ("not restarting: port {0} is still held by pid {1}; leaving it for a person" -f $ownerPort, $held[0].OwningProcess); exit 0 }
  }
  Note ("restarting: {0}" -f $Launcher)
  Start-Process -FilePath "cmd.exe" -ArgumentList "/c", "`"$Launcher`" --no-open" -WorkingDirectory $Install -WindowStyle Minimized
}
