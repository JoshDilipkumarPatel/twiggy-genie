@echo off
cd /d "%~dp0"
set NODE_ENV=development
set TWIGGY_DATASET=official
set TWIGGY_LOCAL_ORIGIN=1
rem Let the private .env choose the planner. Without it Genie defaults to offline.
set PORT=4317
call npm run setup || goto failed
call npm run build || goto failed
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "for ($i = 0; $i -lt 120; $i++) { try { if ((Invoke-WebRequest -UseBasicParsing -TimeoutSec 2 'http://127.0.0.1:4317/ready').StatusCode -eq 200) { Start-Process 'http://127.0.0.1:4317'; break } } catch {}; Start-Sleep -Milliseconds 500 }"
call npm start
:failed
pause
