@echo off
cd /d "%~dp0"

REM Node paths live in ..\node-paths.cmd - do not hardcode them here.
call "%~dp0..\node-paths.cmd" || exit /b 1

"%NPX_CMD%" electron .

REM Keep the window open if the app failed, so the error stays readable
REM when this file is launched by double-click.
if errorlevel 1 pause
