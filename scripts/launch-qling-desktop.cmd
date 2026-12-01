@echo off
setlocal
set "ROOT=%~dp0.."
cd /d "%ROOT%"
set "ELECTRON_EXE=%ROOT%\desktop\node_modules\electron\dist\electron.exe"
if not exist "%ELECTRON_EXE%" (
  echo [Qling Desktop] Electron runtime missing. Run: npm --prefix desktop install ^&^& node desktop\node_modules\electron\install.js
  pause
  exit /b 1
)
if not exist "%ROOT%\dist\desktop\host.js" (
  echo [Qling Desktop] Building backend host...
  call npm run build || exit /b 1
)
if not exist "%ROOT%\desktop\dist\renderer\index.html" (
  echo [Qling Desktop] Building desktop renderer...
  call npm --prefix desktop run build || exit /b 1
)
start "" "%ELECTRON_EXE%" "%ROOT%\desktop" --workspace "%CD%" %*
