@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows\update-urbanos-data.ps1" %*
exit /b %ERRORLEVEL%
