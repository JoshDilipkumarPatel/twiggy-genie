@echo off
cd /d "%~dp0"
set NODE_ENV=
set TWIGGY_DATASET=official
set PUBLIC_ORIGIN=
set GENIE_PROVIDER=offline
set PORT=4317
call npm run setup || goto failed
call npm run build || goto failed
start "" http://127.0.0.1:4317
call npm start
:failed
pause
