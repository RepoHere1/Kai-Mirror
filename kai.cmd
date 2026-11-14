@echo off
rem Kai-Mirror DRY shortcut (MASTER_TRACKER.md: "kai.cmd  # DRY shortcut").
rem Forwards everything to kai.ps1. From cmd.exe / Win+R / Task Scheduler:
rem   kai on | kai off | kai status | kai start | kai stop | kai restart
rem   kai on btc_updown     (single lane)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0kai.ps1" %*
exit /b %ERRORLEVEL%
