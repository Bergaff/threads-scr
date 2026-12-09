@echo off
cd /d "%~dp0"

set "CF_OK=0"
if exist cloudflared.exe set "CF_OK=1"
where cloudflared >nul 2>nul && set "CF_OK=1"
if "%CF_OK%"=="0" (
  echo ERROR: cloudflared not found. Put cloudflared.exe in this folder.
  echo Download cloudflared-windows-amd64.exe from https://github.com/cloudflare/cloudflared/releases
  echo and rename it to cloudflared.exe
  pause
  exit /b 1
)

if not exist node_modules (
  echo node_modules not found, running npm install...
  call npm install
  if errorlevel 1 goto npmfail
)

if not exist .env (
  copy .env.example .env >nul
  echo Created local\.env - open it in Notepad and fill WORKER_URL, ADMIN_API_KEY and R2 keys.
  echo Then run this file again.
  notepad .env
  pause
  exit /b 0
)

echo Starting Threads Digest local service + tunnel. Keep this window open.
echo The tunnel address is sent to the Worker automatically.
echo.
node server.js
pause
exit /b 0

:npmfail
echo ERROR during npm install
pause
exit /b 1
