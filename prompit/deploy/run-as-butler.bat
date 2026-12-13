@echo off
REM Start PROMPIT as the dedicated butler user. Windows prompts for that
REM user's password; nothing here stores it. Edit INSTALL once.
set INSTALL=C:\prompit
set BUTLER_USER=%COMPUTERNAME%\prompit-butler
if not exist "%INSTALL%\prompit.bat" (
  echo [X] %INSTALL%\prompit.bat not found. Edit INSTALL at the top of this file.
  pause
  exit /b 1
)
echo Starting PROMPIT as %BUTLER_USER% from %INSTALL% ...
runas /user:%BUTLER_USER% "cmd /k cd /d \"%INSTALL%\" && whoami && prompit.bat --no-open"
