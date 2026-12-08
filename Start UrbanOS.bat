@echo off
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows\start-urbanos.ps1" %*
exit /b %ERRORLEVEL%
