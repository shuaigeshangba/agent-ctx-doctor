@echo off
chcp 65001 >nul
set "ROOT_DIR=%~dp0.."
echo [agent-ctx-doctor] Starting Visual GUI Cockpit (100%% local offline)...
where node >nul 2>nul
if %ERRORLEVEL% EQU 0 (
  node "%ROOT_DIR%\bin\cli.js" ui -d "%ROOT_DIR%"
) else (
  npx -y agent-ctx-doctor@latest ui
)
pause
