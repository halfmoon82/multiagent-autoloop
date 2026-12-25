@echo off
setlocal DisableDelayedExpansion
pushd "%~dp0" || exit /b 1
where node.exe >nul 2>&1 || goto :missing
node.exe -e "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)" || goto :missing
if not exist "node_modules\@agentclientprotocol\codex-acp\dist\index.js" goto :deps
if not exist "node_modules\@agentclientprotocol\claude-agent-acp\dist\index.js" goto :deps
goto :launch
:deps
echo NoMoTo - first run requires npm dependencies.
choice /C YN /M "Install locked dependencies in this folder"
if errorlevel 2 goto :done
if not errorlevel 1 goto :done
call npm.cmd ci --omit=dev --ignore-scripts --no-fund --no-audit
if errorlevel 1 goto :fail
:launch
node.exe scripts\windows.mjs menu
if errorlevel 1 goto :fail
:done
popd
exit /b 0
:missing
echo Node.js 24 or later is required.
:fail
echo See docs\install\windows.md
pause
popd
exit /b 1
