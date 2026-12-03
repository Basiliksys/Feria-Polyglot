@echo off
chcp 65001 >nul
cd /d "%~dp0"

if not exist "node_modules" (
  echo Installing npm dependencies...
  call npm install
)

:menu
cls
echo ========================================================
echo    Feria Polyglot — D^&D Language Voice Server
echo ========================================================
echo.
echo   [1] Local launch (http://localhost:3456)
echo       For local testing or playing over Radmin VPN / LAN
echo.
echo   [2] Launch with public HTTPS link (Tunnel)
echo       For playing with friends online (microphone works out of the box)
echo.
echo   [3] Exit
echo.
set /p choice="Select mode [1-3]: "

if "%choice%"=="1" goto local
if "%choice%"=="2" goto tunnel
if "%choice%"=="3" exit /b 0
goto menu

:local
echo.
echo Starting local server on http://localhost:3456 ...
echo To test solo, open http://localhost:3456 in your browser
echo Default GM PIN: 1250
echo.
start "" "http://localhost:3456"
node server.js
pause
goto :eof

:tunnel
echo.
echo Starting local server in background...
start "Feria Polyglot Server" cmd /k "cd /d "%~dp0" && node server.js"
timeout /t 2 /nobreak >nul
start "" "http://localhost:3456"

where cloudflared >nul 2>&1
if %errorlevel%==0 (
  echo Found cloudflared! Creating secure HTTPS tunnel...
  echo Copy the https://....trycloudflare.com link and share it with players.
  cloudflared tunnel --url http://localhost:3456
) else (
  echo Starting free HTTPS tunnel via localtunnel...
  echo Copy the generated https://...loca.lt URL and share it with players.
  echo If localtunnel asks for a password on first visit, enter your public IP ^(https://loca.lt/mytunnelpassword^).
  npx --yes localtunnel --port 3456
)
pause
goto :eof
