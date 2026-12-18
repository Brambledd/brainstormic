@echo off
setlocal
pushd "%~dp0" || exit /b 1
where.exe node.exe >nul 2>&1
if errorlevel 1 (
  echo Please install Node.js 24 or newer from https://nodejs.org/ and try again.
  pause
  popd
  exit /b 1
)
node.exe start.mjs %*
set "result=%errorlevel%"
if not "%result%"=="0" pause
popd
exit /b %result%
