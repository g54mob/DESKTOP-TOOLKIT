@echo off
REM node-paths.cmd -- the ONE file that names the Windows Node install.
REM Every <app>\<app>.cmd launcher calls it. To move or upgrade Node, edit
REM the NODE_HOME line below and nothing else.
set "NODE_HOME=C:\Program Files\nodejs"
set "NODE_EXE=%NODE_HOME%\node.exe"
set "NPM_CMD=%NODE_HOME%\npm.cmd"
set "NPX_CMD=%NODE_HOME%\npx.cmd"
if not exist "%NODE_EXE%" (
  echo [node-paths] Node not found at "%NODE_HOME%" -- edit NODE_HOME in %~f0
  exit /b 1
)
REM Postinstall scripts call bare node, so NODE_HOME must be on PATH too.
set "PATH=%NODE_HOME%;%PATH%"
exit /b 0
