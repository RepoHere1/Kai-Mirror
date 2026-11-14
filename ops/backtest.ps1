# Backtest launcher - heap-capped (2026-11-11 death fix).
# CAUSE OF DEATH this wraps: the 992s warm backtest run (default heap promise
# ~4G) ran while the server was booting its calibration backfills on the 7.9G
# box; commit limit hit; mirror stalled and was relaunched 3x (boots 140->143)
# and BOTH operator tape windows died in the storm. kctl already heap-caps the
# servers (mirror 1536 / live 1024); the backtest now gets the same law.
# Also: stdout -> backtest_progress.log, the file the tape's BACKTEST RUNNING
# line reads (age < 10min), so progress is visible while it runs.
# Usage:  powershell -File ops\backtest.ps1          (default 1024MB cap)
#         powershell -File ops\backtest.ps1 -HeapMB 768
param([int]$HeapMB = 1024)
$Repo = Split-Path $PSScriptRoot -Parent
$Node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $Node) { $Node = 'C:\Program Files\nodejs\node.exe' }
$Out = Join-Path $Repo 'backtest_progress.log'
$Err = Join-Path $Repo 'backtest-run.err'
$p = Start-Process $Node -ArgumentList ("--max-old-space-size=$HeapMB"), 'backtest.js', 'run' `
  -WorkingDirectory $Repo -WindowStyle Hidden -PassThru `
  -RedirectStandardOutput $Out -RedirectStandardError $Err
"backtest launched pid $($p.Id) heap-cap ${HeapMB}MB -> $Out"
