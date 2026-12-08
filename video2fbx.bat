@echo off
rem Video -> FBX animation for Unity. Put videos into the "videos" folder, run this, take .fbx from the "fbx" folder.
rem Handheld (moving) camera: video2fbx.bat --moving-cam
cd /d "%~dp0"
if not exist videos mkdir videos
".venv\Scripts\python.exe" tools\video2fbx\video2fbx.py %*
pause
