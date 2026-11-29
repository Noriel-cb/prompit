<#
.SYNOPSIS
  Register watchdog.ps1 with Task Scheduler, every 5 minutes. Elevated, once.

.EXAMPLE
  .\register-watchdog.ps1 -Install C:\path\to\prompit
  .\register-watchdog.ps1 -Install C:\path\to\prompit -Restart
#>
param(
  [Parameter(Mandatory = $true)][string]$Install,
  [switch]$Restart,
  [int]$EveryMinutes = 5,
  [string]$TaskName = "PROMPIT watchdog"
)
$ErrorActionPreference = "Stop"
# v12.75 (review C7): no separator at the end of the folder. It is written below inside quotes, and a backslash before the
# closing quote escapes it ("C:\path\to\prompit\" reads as C:\path\to\prompit" plus whatever follows), so the task got a broken
# -Install. A drive root keeps a form that does not end in one.
$Install = $Install.TrimEnd('\', '/')
if ($Install -match '^[A-Za-z]:$') { $Install += '\.' }
$script = Join-Path $PSScriptRoot "watchdog.ps1"
if (-not (Test-Path $script)) { Write-Host "[X] watchdog.ps1 not found beside this script"; exit 1 }
$args = "-NoProfile -ExecutionPolicy Bypass -File `"$script`" -Install `"$Install`""
if ($Restart) { $args += " -Restart -Launcher `"$(Join-Path $Install 'prompit.bat')`"" }
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $args
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $EveryMinutes)
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 2) -StartWhenAvailable
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Write-Host "[ok] '$TaskName' runs every $EveryMinutes min: $args"
Write-Host "     Check it: Get-ScheduledTask -TaskName '$TaskName' | Get-ScheduledTaskInfo"
