@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows\stop-urbanos.ps1" %*
exit /b %ERRORLEVEL%
