@echo off
cd /d "%~dp0"
rem Manual mode only. Normally run-all.bat starts the tunnel by itself.
rem Use this file only if AUTO_TUNNEL=0 is set in local\.env

set "CF_EXE=cloudflared"
if exist cloudflared.exe set "CF_EXE=cloudflared.exe"

echo Manual tunnel for localhost:8080.
echo Copy the https://XXXX.trycloudflare.com address shown below and put it into
echo VIDEO_RENDERER_URL and PROXY_GATEWAY_URL secrets of the Worker in the Cloudflare dashboard.
echo.
%CF_EXE% tunnel --no-autoupdate --url http://localhost:8080
pause
