@echo off
rem Local web UI for the video -> FBX pipeline: https://localhost:7878
cd /d "%~dp0web"
start "" https://localhost:7878
node server.js
pause
