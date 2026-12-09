@echo off
cd /d "%~dp0"

REM Use shared ..\node-paths.cmd when present; fall back to standard Windows Node install.
if exist "%~dp0..\node-paths.cmd" (
  call "%~dp0..\node-paths.cmd" || exit /b 1
) else (
  if exist "C:\Program Files\nodejs\npx.cmd" (
    set "NODE_HOME=C:\Program Files\nodejs"
    set "PATH=C:\Program Files\nodejs;%PATH%"
    set "NPX_CMD=C:\Program Files\nodejs\npx.cmd"
  ) else (
    set "NPX_CMD=npx.cmd"
  )
)

"%NPX_CMD%" electron .

if errorlevel 1 pause
