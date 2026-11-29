@echo off
REM PROMPIT courier launcher. The DEPLOY panel fills in the three settings
REM below when it sets the courier up; to run it by hand, edit them once.
REM
REM   PROMPIT_LOOP  the .prompit_loop folder beside prompit_server.ts (read only)
REM   GOTIFY        host:port of your Gotify, the ONLY host this script may reach
REM   DENO          the deno.exe that runs the courier. DEPLOY writes the one
REM                 PROMPIT itself runs on, so a machine with no deno on PATH
REM                 works; left as "deno", PATH finds it
REM
REM The permission list is the point: the courier can read PROMPIT's alert
REM stream and its own folder, write only its own folder, and reach only Gotify.
set "PROMPIT_LOOP=C:\prompit\.prompit_loop"
set GOTIFY=127.0.0.1:8090
set "DENO=deno"
cd /d "%~dp0"

REM A bare `pause` used to end this file, and it was the opposite of what a
REM service needs. This launcher is registered as a logon task with
REM restart-on-failure, and `pause` waits forever for a keypress a hidden task
REM can never receive: the courier exits, the BATCH FILE does not, Task
REM Scheduler never sees a failure, never restarts it, and the only alarm that
REM leaves this machine stays dead until somebody happens to notice.
REM A bounded wait keeps the message readable for a person who double-clicked
REM and still exits on its own. Pass --service to skip it entirely.
set HOLD=1
if /i "%~1"=="--service" set HOLD=0

if not exist courier.json (
  echo [X] courier.json is missing. Copy courier.json.example to courier.json and fill it in.
  call :hold
  exit /b 1
)
REM The courier runs from :run below, and its line ends in "& goto :eof". cmd reads a batch file
REM again from the byte where it stopped, and DEPLOY rewrites the run line while the courier runs
REM (it grows when Discord is switched on). Measured (v12.29): cmd came back into the middle of the
REM new line, ran a piece of it as a command, and the courier's own exit code was lost. Nothing
REM after the run line is read again now; the exit code comes back through the call.
call :run
set RC=%ERRORLEVEL%
if not defined RC set RC=1
call :hold
exit /b %RC%

:run
"%DENO%" run --no-prompt --allow-import=127.0.0.1:1 --no-npm --allow-read="%PROMPIT_LOOP%","%~dp0." --allow-write="%~dp0." --allow-net=%GOTIFY% courier.ts & goto :eof

:hold
if "%HOLD%"=="0" goto :eof
timeout /t 30 /nobreak >nul 2>&1
goto :eof
