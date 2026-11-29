@echo off
setlocal EnableExtensions
cd /d "%~dp0"
title PROMPIT

REM ===========================================================================
REM  PROMPIT launcher
REM  Double-click this file. Keep it in the SAME folder as prompit_server.ts and
REM  index.html. Closing this window stops the server.
REM
REM  This file deliberately contains NO PowerShell. It runs a few plain cmd
REM  checks and then hands over to deno. The browser is opened by the server
REM  itself, the moment it is actually listening - so there is no timer to race
REM  and no log file to parse.
REM ===========================================================================

REM v12.75 (review C5): the folder is said by a FOR variable inside the ( ) blocks below, never by %CD%. cmd expands %CD%
REM when it reads the whole block, so a ")" in the path (C:\Program Files (x86)\...) closed the block early and this file
REM stopped after its banner on every start, with no word of its own (measured: exit 255). A FOR variable is expanded
REM only when its line runs.
REM v12.75 (review C8): the watchdog starts this file with --no-open after a restart. That one word, and only it, is passed
REM on to the server (never %%*), and then nothing pauses: there is no one at a minimized window to press a key.
set "PROMPIT_NOOPEN="
if /I "%~1"=="--no-open" set "PROMPIT_NOOPEN=--no-open"

echo ============================================
echo   PROMPIT launcher
echo ============================================
echo.

REM --- 0. an update cut off part-way (next version) ----------------------------
REM  If an update was cut off part-way (power, a kill), it is put back FIRST,
REM  before this file looks for its own files, since the cut may have left any of
REM  them out of place (Planning's ruling R2). It runs from the whole copy of the
REM  old applier the apply made in .prompit_update\putback\, with the applier's
REM  permissions: this folder only. No copy, or a put-back that did not finish:
REM  stop and say so, never guess. As in 2b, everything is in ONE block of
REM  exclusive branches (cmd reads a block whole), and the only way on is to start
REM  this file again from its top without CALL. NOT VERIFIED ON WINDOWS.
set "PROMPIT_PUTBACK="
if not defined PROMPIT_APPLIED if exist ".prompit_update\applying.json" set "PROMPIT_PUTBACK=1"
if defined PROMPIT_PUTBACK (
    set "PROMPIT_APPLIED=1"
    set "PROMPIT_PUTBACK="
    if not exist ".prompit_update\putback\prompit_apply.ts" (
        echo [X] An update was cut off part-way, and the copy that puts it back
        echo     .prompit_update\putback is missing. Nothing was changed.
        echo     Restore this folder from the release you installed.
        if not defined PROMPIT_NOOPEN pause
        exit /b 1
    ) else if not exist ".prompit_update\putback\prompit_sign.ts" (
        echo [X] An update was cut off part-way, and the copy that puts it back
        echo     .prompit_update\putback is missing. Nothing was changed.
        echo     Restore this folder from the release you installed.
        if not defined PROMPIT_NOOPEN pause
        exit /b 1
    ) else (
        echo [i] An update was cut off part-way. Putting the previous files back before anything else.
        deno run --no-prompt --no-config --no-npm --no-remote --allow-import=127.0.0.1:1 --allow-read=. --allow-write=. .prompit_update\putback\prompit_apply.ts
        if errorlevel 1 (
            echo [X] The cut-off update could not be fully put back ^(the lines above say what^).
            echo     Restore this folder from the release you installed.
            if not defined PROMPIT_NOOPEN pause
            exit /b 1
        ) else (
            "%~f0" %PROMPIT_NOOPEN%
        )
    )
)

REM --- 1. required files -----------------------------------------------------
if not exist "prompit_server.ts" (
    echo [X] prompit_server.ts was not found in this folder:
    for %%D in (.) do echo     %%~fD
    echo     Keep prompit.bat next to prompit_server.ts and index.html.
    goto :die
)
if not exist "index.html" (
    echo [X] index.html was not found in this folder:
    for %%D in (.) do echo     %%~fD
    goto :die
)
if not exist "prompit_writer.ts" (
    echo [X] prompit_writer.ts was not found in this folder:
    for %%D in (.) do echo     %%~fD
    echo     Pump mode writes every file through it, in a process the operating
    echo     system confines to one project folder. Without it, Pump mode will
    echo     refuse to start. Keep it next to prompit_server.ts.
    goto :die
)
if not exist "prompit.css" (
    echo [!] prompit.css is missing - the interface will load unstyled.
    echo     It should sit next to index.html.
)
if not exist "prompit_pty.ts" (
    echo [!] prompit_pty.ts is missing - the Claude Code terminal will not open.
    echo     Every other provider still works.
)
if not exist "prompit_xterm.js" (
    echo [!] prompit_xterm.js is missing - the Claude Code terminal panel will
    echo     load empty. It should sit next to index.html.
)
echo [ok] found prompit_server.ts, index.html and prompit_writer.ts

REM --- 2. deno on PATH -------------------------------------------------------
where deno >nul 2>&1
if errorlevel 1 (
    echo.
    echo [X] 'deno' is not on your PATH, so the server cannot start.
    echo.
    echo     Install it from an ordinary PowerShell window:
    echo         irm https://deno.land/install.ps1 ^| iex
    echo.
    echo     Then CLOSE this window and every open terminal, and run
    echo     prompit.bat again - PATH only refreshes for new windows.
    goto :die
)
echo [ok] deno found:
deno --version
if errorlevel 1 (
    echo.
    echo [X] 'deno --version' failed. The install looks broken; reinstall Deno.
    goto :die
)

REM --- 2b. an update waiting for this start (next version) ---------------------
REM  An update the operator confirmed in PROMPIT's UPDATES window is applied HERE,
REM  before the server starts, by the signed applier, which may read and write
REM  this folder only. It always clears the waiting note, so it runs once, and it
REM  puts every file back if the new ones do not pass their check.
REM  cmd reads a .bat as it runs it, so a .bat the applier has just replaced must
REM  never be read on from where this one was. Everything below sits in ONE block,
REM  which cmd reads whole before it runs any of it, and the block ends by
REM  starting this file again from its top (without CALL, so control never comes
REM  back here). PROMPIT_APPLIED stops a second pass. NOT VERIFIED ON WINDOWS.
set "PROMPIT_APPLY="
if not defined PROMPIT_APPLIED if exist ".prompit_update\pending.json" set "PROMPIT_APPLY=1"
if defined PROMPIT_APPLY (
    set "PROMPIT_APPLIED=1"
    set "PROMPIT_APPLY="
    echo.
    echo [i] Applying the update you confirmed in UPDATES before the server starts.
    deno run --no-prompt --no-config --no-npm --no-remote --allow-import=127.0.0.1:1 --allow-read=. --allow-write=. prompit_apply.ts
    "%~f0" %PROMPIT_NOOPEN%
)

REM --- 3. ports already in use ----------------------------------------------
netstat -an | findstr /C:":8000" | findstr /I /C:"LISTENING" >nul 2>&1
if not errorlevel 1 (
    echo.
    echo [X] Something is already listening on port 8000.
    echo     That is probably an older PROMPIT window still running.
    echo     Close it - or find the owner with:  netstat -ano ^| findstr :8000
    goto :die
)
REM Ports 8001-8016 are the preview range: PROMPIT gives every open project its
REM own port so one project's preview cannot read another's files. A port that
REM is already taken is simply skipped, so only 8000 is fatal here.
echo [ok] port 8000 is free (previews use 8001-8016, taken ones are skipped)

REM PROMPIT starts llama-server itself, always on 8080. Not fatal here - you may
REM never use the local provider - but if 8080 is taken, Start will refuse and
REM say so, and this is the earliest point where you can see why.
netstat -an | findstr /C:":8080" | findstr /I /C:"LISTENING" >nul 2>&1
if not errorlevel 1 (
    echo [!] Port 8080 is already in use, so PROMPIT cannot start its own
    echo     llama-server. Close whatever is on 8080 - a llama-server window
    echo     you opened yourself, most likely - or use a cloud provider.
)

echo.
echo Starting the server. It opens your browser once it is listening.
echo Do NOT open index.html directly - use the tab it opens.
echo Press Ctrl+C or close this window to stop the server.
echo.

REM --- 4. run the server -----------------------------------------------------
REM The long --allow-net list is deliberate: 8000 is the app, 8001-8016 are the
REM per-project preview ports, 8080 is llama.cpp, 8081 is the audio model (AUD,
REM a second llama-server PROMPIT runs only while it transcribes), 8082 is the decision
REM model's own llama-server (DCN, v12.76), 8083 is the embedding model (EMB, run while it
REM indexes or searches, stopped when idle), 8084 is the audio model's second port
REM (used only when another program holds 8081). Every port is spelled out
REM rather than using a wildcard, so the server cannot reach anything else.
REM LOCAL ONLY, with no exceptions: there is no host on this list that is not
REM this machine. PROMPIT no longer talks to any paid per-token API, so the two
REM cloud hosts that used to be here are gone and nothing in the app can reach
REM the internet.
REM
REM To use a hosted model, run its own CLI in the Terminal, where it signs in
REM with your subscription instead of being billed per token.
REM
REM THE TERMINAL FLAGS (--allow-ffi and --allow-env=SystemRoot)
REM   These exist for one feature: the "Claude Code (subscription)" provider,
REM   which runs the claude CLI already installed on this machine inside a real
REM   terminal. Windows has no other way to give a program a console than the
REM   pseudo-console API in kernel32, and Deno reaches that through FFI.
REM
REM   --allow-ffi is BARE, not scoped to a path, and that is not laziness:
REM   Deno gates UnsafePointer.of/value/create on the UNSCOPED permission, and
REM   driving a pseudo-console is nothing but pointer work, so a scoped grant
REM   loads the library and then fails on the first pointer.
REM
REM   Read plainly, this is the widest permission on the line: kernel32 is where
REM   CreateProcessW lives, so anything that can call into it can start any
REM   program. Being honest about it: this does NOT widen PROMPIT's trust
REM   boundary, because the line already ends with --allow-run, which is the
REM   same power by a shorter route.
REM
REM   TO RUN WITHOUT IT: delete --allow-ffi and --allow-env=SystemRoot from the
REM   line below. Verified: everything else works unchanged, and the terminal
REM   says exactly why it cannot open instead of failing obscurely. Do that if
REM   you never use the Terminal provider - it is the one permission you can
REM   drop without losing anything else.
REM
REM   SystemRoot is read only to build that kernel32 path. It is probed with
REM   permissions.querySync first, so removing the flag degrades to C:\Windows
REM   rather than prompting or crashing.
REM
REM Add --no-open after prompit_server.ts if you would rather open the browser
REM yourself (the URL is printed below either way).
REM
REM To capture everything to a file for a bug report, run this instead, from a
REM cmd window in this folder. NOTE: redirecting like this DISABLES the Claude
REM Code terminal - Windows will not attach a pseudo console to a process whose
REM standard handles are redirected, so terminals will refuse to start and say
REM so. Every other provider is unaffected.
REM cmd window in this folder - then delete the URL line before sharing it,
REM because it contains this session's access token:
REM     prompit.bat > prompit_launch.log 2>&1

REM --allow-ffi is BARE, not scoped to kernel32.dll, and that is deliberate.
REM A scoped grant permits dlopen of that one library, but Deno gates
REM Deno.UnsafePointer.of / .value / .create on the UNSCOPED permission, and
REM driving ConPTY is nothing but pointer work - so the terminal cannot start
REM under a scoped grant. This widens FFI to any library. All of PROMPIT's FFI
REM lives in prompit_pty.ts; if you do not want that, delete prompit_pty.ts and
REM every other provider still works.
deno run --no-prompt --allow-net=127.0.0.1:8000,127.0.0.1:8001,127.0.0.1:8002,127.0.0.1:8003,127.0.0.1:8004,127.0.0.1:8005,127.0.0.1:8006,127.0.0.1:8007,127.0.0.1:8008,127.0.0.1:8009,127.0.0.1:8010,127.0.0.1:8011,127.0.0.1:8012,127.0.0.1:8013,127.0.0.1:8014,127.0.0.1:8015,127.0.0.1:8016,127.0.0.1:8080,127.0.0.1:8081,127.0.0.1:8082,127.0.0.1:8083,127.0.0.1:8084 --allow-read --allow-write --allow-run --allow-env=SystemRoot --allow-ffi prompit_server.ts %PROMPIT_NOOPEN%

set "RC=%ERRORLEVEL%"
echo.
echo === PROMPIT server has stopped (exit code %RC%). ===
if not "%RC%"=="0" (
    echo.
    echo The server exited with an error. The full output is above - read it
    echo before closing this window.
)
echo.
if not defined PROMPIT_NOOPEN pause
endlocal
exit /b %RC%

:die
echo.
echo Startup aborted - nothing was launched.
echo.
if not defined PROMPIT_NOOPEN pause
endlocal
exit /b 1
