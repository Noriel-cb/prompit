<#
.SYNOPSIS
  Create the standard Windows user PROMPIT's butlers run as, and grant it
  exactly the folders it needs. Run from an ELEVATED PowerShell, once.

.DESCRIPTION
  What it grants, and nothing else:
    Modify         on the PROMPIT install folder (state, logs, stores)
    Modify         on the projects folder (the butlers' work)
    Read & execute on the llama.cpp folder and the models folder
  What it LOCKS, because the butler account must not reach it:
    the courier folder (the Gotify token and any mailbox password),
    the Gotify folder (its database holds every Gotify token), and
    prompit_signing.key if it is still in the install folder
  What it DENIES writing, because it runs as YOU (v12.69): deploy\,
    courier\ and .prompit_tools\ in the install, the signed file list, and
    every file it names. Run this again after every update.
  What does NOT work in this shape: the connectors (Discord, Telegram, Email,
    support). The courier folder is locked from this account, and PROMPIT,
    running as it, cannot pass messages through it.
  What it does NOT touch: your profile, your documents, anything under
  C:\Users\<you>. If a butler needs a folder that is not under -Projects,
  grant it by hand and write down why.

  The password is typed by YOU into this window. PROMPIT never sees it;
  Windows asks for it again when run-as-butler.bat starts the process.

.EXAMPLE
  .\setup-butler-user.ps1 -Install C:\path\to\prompit -Projects D:\butler-projects
#>
param(
  [string]$User = "prompit-butler",
  [Parameter(Mandatory = $true)][string]$Install,
  [Parameter(Mandatory = $true)][string]$Projects,
  [string]$Llama = "C:\llama.cpp",
  [string]$Models = "C:\Models",
  # The courier folder. It holds the Gotify token and, if mail is on, the
  # SMTP and IMAP passwords. The butler account must have NO access to it.
  [string]$Courier = "C:\PROMPIT-courier",
  # v12.69 (S12): Gotify's folder. Its database holds every Gotify token, the one
  # the courier sends with included. Locked the same way.
  [string]$Gotify = "C:\Gotify"
)
$ErrorActionPreference = "Stop"
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { Write-Host "[X] Run this from an elevated (Administrator) PowerShell."; exit 1 }
foreach ($p in @($Install, $Projects)) { if (-not (Test-Path $p)) { Write-Host "[X] folder not found: $p"; exit 1 } }

if (Get-LocalUser -Name $User -ErrorAction SilentlyContinue) {
  Write-Host "[ok] user $User already exists; leaving it as it is"
} else {
  $pw = Read-Host -AsSecureString "Choose a password for the new user '$User'"
  New-LocalUser -Name $User -Password $pw -FullName "PROMPIT butler" -Description "Runs PROMPIT unattended. Standard user on purpose." -PasswordNeverExpires:$true -UserMayNotChangePassword:$false | Out-Null
  Add-LocalGroupMember -Group "Users" -Member $User
  Write-Host "[ok] created standard user $User (member of Users only)"
}

# icacls: (OI)(CI) = files and subfolders inherit; M = modify, RX = read+execute,
# WO = write owner.
#
# WO on the PROJECTS folder only, and it is load-bearing: setting a mandatory
# integrity label needs WRITE_OWNER on the object, and Modify does not include
# it. Without it PROMPIT cannot label a project's `.prompit_run/` Low, so every
# model script runs at MEDIUM behind the first two walls -- the third wall is
# simply absent in the deployed shape this script sets up. It is not a widening:
# the account already has Modify on that tree, so it can rewrite and delete
# everything in it either way; WO adds nothing outside it. The INSTALL folder
# deliberately does NOT get it -- nothing there should be relabelled by the
# account that runs the butler.
$acct = "$env:COMPUTERNAME\$User"
& icacls $Install  /grant "${acct}:(OI)(CI)M"      | Out-Null; Write-Host "[ok] Modify         $Install"
& icacls $Projects /grant "${acct}:(OI)(CI)(M,WO)" | Out-Null; Write-Host "[ok] Modify+WriteOwner $Projects (WriteOwner is what lets the Low-integrity wall be set up)"
if (Test-Path $Llama)  { & icacls $Llama  /grant "${acct}:(OI)(CI)RX" | Out-Null; Write-Host "[ok] Read & execute $Llama" } else { Write-Host "[..] no llama.cpp folder at $Llama; grant it yourself when you know where it is" }
if (Test-Path $Models) { & icacls $Models /grant "${acct}:(OI)(CI)RX" | Out-Null; Write-Host "[ok] Read & execute $Models" } else { Write-Host "[..] no models folder at $Models; grant it yourself when you know where it is" }

# THE COURIER FOLDER IS THE ALARM, AND IT WAS WIDE OPEN.
#
# The design claim is that the Gotify token lives only in the courier's own
# folder, so a compromised PROMPIT cannot reach the operator's phone. That
# claim did not hold on a default install: C:\PROMPIT-courier inherits
# BUILTIN\Users:(I)(RX) and NT AUTHORITY\Authenticated Users:(I)(M) from the
# root of C:, so the butler account could read the token, read the mailbox
# passwords, repoint `alerts` at an empty file it controls (the courier then
# reports nothing, for ever), or simply overwrite courier.ts.
#
# Inheritance is BROKEN here rather than a deny added on top, because the
# grant being removed is inherited from C:\ and a deny would leave the same
# hole for every other non-administrator account on the machine.
if (Test-Path $Courier) {
  $owner = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  & icacls $Courier /inheritance:r | Out-Null
  & icacls $Courier /grant "Administrators:(OI)(CI)F" "SYSTEM:(OI)(CI)F" "${owner}:(OI)(CI)F" | Out-Null
  # Belt and braces: even if something re-enables inheritance later, an
  # explicit deny for the butler account still wins.
  & icacls $Courier /deny "${acct}:(OI)(CI)(R,W,D)" | Out-Null
  Write-Host "[ok] LOCKED   $Courier to Administrators, SYSTEM and $owner only; DENIED $User"
} else {
  Write-Host "[..] no courier folder at $Courier. If you install one elsewhere, run this again with -Courier <path>: until you do, the Gotify token and any mailbox password in it are readable by every account on this machine."
}

# v12.69 (S12): GOTIFY'S FOLDER, THE SAME WAY. It inherited the same grants from C:\
# and was not locked at all: its database holds every application and client
# token, so the butler account could post to your phone as the courier, or read it.
if (Test-Path $Gotify) {
  $owner = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  & icacls $Gotify /inheritance:r | Out-Null
  & icacls $Gotify /grant "Administrators:(OI)(CI)F" "SYSTEM:(OI)(CI)F" "${owner}:(OI)(CI)F" | Out-Null
  & icacls $Gotify /deny "${acct}:(OI)(CI)(R,W,D)" | Out-Null
  Write-Host "[ok] LOCKED   $Gotify to Administrators, SYSTEM and $owner only; DENIED $User"
} else {
  Write-Host "[..] no Gotify folder at $Gotify. If Gotify is somewhere else, run this again with -Gotify <path>."
}

# v12.69 (S12): WHAT RUNS AS YOU STAYS YOURS. The account has Modify on the
# install for PROMPIT's state, logs and stores, and the install also holds code
# that runs as YOU: the watchdog's task runs deploy\watchdog.ps1 every five
# minutes and, with -Restart, starts the launcher; DEPLOY copies courier\ into
# the courier's folder, where it runs as you; and you start prompit.bat and
# run-as-butler.bat yourself. So the account may not write or delete any of it:
# deploy\, courier\ and .prompit_tools\ whole, the signed file list
# (prompit_manifest.json) and every file it names, deno.json among them. In a
# copy that was never signed: every code file in the install's top folder. An
# explicit deny wins over the inherited Modify, and Modify does not carry
# "delete subfolders and files", so a denied file cannot be replaced or renamed
# away either. A file that is NEW in an update has no deny of its own until
# this runs again: run it after every update.
foreach ($sub in @("deploy", "courier", ".prompit_tools")) {
  $d = Join-Path $Install $sub
  if (Test-Path $d) {
    & icacls $d /deny "${acct}:(OI)(CI)(W,D)" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls deny failed on $d (exit $LASTEXITCODE)" }
    Write-Host "[ok] DENIED  $User writing in $d"
  }
}
# Audit S10: keep .prompit_update out of the Prop user's reach too (prompit.bat reads putback/ from there).
$updDir = Join-Path $Install ".prompit_update"
if (-not (Test-Path $updDir)) { New-Item -ItemType Directory -Path $updDir -Force | Out-Null }
& icacls $updDir /deny "${acct}:(OI)(CI)(W,D)" | Out-Null
if ($LASTEXITCODE -ne 0) { throw "icacls deny failed on $updDir (exit $LASTEXITCODE)" }
Write-Host "[ok] DENIED  $User writing in $updDir"
$manifest = Join-Path $Install "prompit_manifest.json"
if (Test-Path $manifest) {
  $code = @((Get-Content $manifest -Raw | ConvertFrom-Json).files.PSObject.Properties.Name | Where-Object { $_ -notmatch "[\\/]" })
  $code += @("prompit_manifest.json", "deno.json", "deno.jsonc", "deno.exe")
} else {
  $code = @(Get-ChildItem -LiteralPath $Install -File | Where-Object { @(".ts", ".js", ".html", ".css", ".bat", ".ps1", ".sh", ".svg") -contains $_.Extension.ToLower() } | ForEach-Object { $_.Name })
  $code += @("deno.json", "deno.jsonc", "deno.exe")
}
$denied = 0
foreach ($f in ($code | Select-Object -Unique)) {
  $p = Join-Path $Install $f
  if (Test-Path -LiteralPath $p) {
    & icacls $p /deny "${acct}:(W,D)" | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls deny failed on $p (exit $LASTEXITCODE)" }
    $denied++
  }
}
Write-Host "[ok] DENIED  $User writing or deleting $denied code file(s) in $Install (run this again after every update)"

# The private signing key, if it is still in the install folder, must NOT be
# readable by the butler user: a process that can read it can re-sign what it
# changed. Deny is explicit and wins over the inherited Modify above.
$key = Join-Path $Install "prompit_signing.key"
if (Test-Path $key) {
  & icacls $key /deny "${acct}:(R,W,D)" | Out-Null
  Write-Host "[ok] DENIED  $User any access to prompit_signing.key (better still: move it off this machine)"
}

Write-Host ""
Write-Host "Not in this shape: the connectors (Discord, Telegram, Email, support). PROMPIT runs as $User, and the courier folder is locked from $User."
Write-Host "Next: run-as-butler.bat starts PROMPIT as $User (Windows will ask for the password)."
Write-Host "Check in the PROMPIT console that 'whoami' answers $acct before trusting it."
