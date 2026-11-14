# Kai-Mirror DRY control - the root operator handle (port 8787).
# 2026-11-14: MASTER_TRACKER.md has listed `kai.ps1` ("DRY control script") and
# `kai.cmd` ("DRY shortcut") since 2026-10-29, and server.js OPERATOR_LAW names
# 'kai.ps1 on/off' as a legal writer of ls.running - but the files never existed
# in this repo, so a bare `.\kai.ps1` did nothing. This is that script.
#
#   .\kai.ps1                      status: server + every lane (the default)
#   .\kai.ps1 on  [lane]           lanes ON  (all, or one by name); boots the
#                                  server first if it is down
#   .\kai.ps1 off [lane]           lanes OFF (all, or one by name)
#   .\kai.ps1 start|stop|restart   server process - delegated 1:1 to ops/kctl.ps1
#                                  (graceful /api/shutdown stop + log rotation
#                                  live there; not duplicated here)
#   .\kai.ps1 check                node tools/check-server.js (end-to-end verify)
#   .\kai.ps1 dashboard            open http://127.0.0.1:8787/ in the browser
#
# OPERATOR_LAW: this script never supervises, never auto-restarts anything, and
# keeps nothing alive. on/off are plain operator toggles through the server's
# own /api/strategy/:name/toggle endpoint (which enforces the law server-side
# and persists state.json atomically); start/stop/restart are one-shot
# delegations. The lane list is fetched LIVE from /api/strategies so it can
# never drift from the LANES registry in server.js (9 lanes documented
# 2026-10-29, 10 in code today).
param(
  [Parameter(Position=0)][string]$Cmd = 'status',
  [Parameter(Position=1)][string]$Lane
)

$repo = $PSScriptRoot
$Port = 8787
$Base = "http://127.0.0.1:$Port"
$Kctl = Join-Path $repo 'ops\kctl.ps1'

function Test-Up {
  # TCP port probe, NOT /api/health: the health handler makes external Kalshi
  # calls and can stall for its full timeout during outbound flap waves (proven
  # on this box 2026-11-04 - see ops/kctl.ps1 Test-PortListening). The port
  # accepting connections is the up/down truth. Explicit ConnectionRefused =
  # DOWN (the ConnectAsync task faults instantly on loopback); a probe TIMEOUT
  # is treated as UP - a slow server is never assumed dead.
  $c = New-Object System.Net.Sockets.TcpClient
  try {
    $t = $c.ConnectAsync('127.0.0.1', $Port)
    if (-not $t.Wait(3000)) { return $true }   # timeout: slow != dead
    return $c.Connected
  } catch { return $false } finally { $c.Dispose() }
}

function Get-Lanes {
  try { Invoke-RestMethod -Uri "$Base/api/strategies" -TimeoutSec 8 } catch { $null }
}

function Invoke-Kctl([string]$Act) {
  if (-not (Test-Path $Kctl)) { Write-Error "missing $Kctl"; exit 1 }
  & powershell -NoProfile -ExecutionPolicy Bypass -File $Kctl mirror $Act
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}

function Set-Lane([string]$Name, [bool]$Running) {
  Invoke-RestMethod -Uri "$Base/api/strategy/$Name/toggle" -Method Post `
    -ContentType 'application/json' `
    -Body ('{"running":' + $(if ($Running) { 'true' } else { 'false' }) + '}') `
    -TimeoutSec 10
}

function Wait-Up([int]$Tries = 10) {
  # kctl start already boot-verifies by TCP port; this only waits for HTTP
  # (health can lag a few seconds behind the port during Kalshi outbound flaps).
  for ($i = 0; $i -lt $Tries; $i++) { if (Test-Up) { return $true }; Start-Sleep 2 }
  $false
}

function Show-Status {
  if (-not (Test-Up)) {
    "mirror DOWN on port $Port  -  bring it up:  .\kai.ps1 start"
    return
  }
  $lanes = Get-Lanes
  if (-not $lanes) { "mirror port $Port UP but /api/strategies failed"; return }
  $rows = @($lanes.PSObject.Properties | ForEach-Object {
    $v = $_.Value
    [pscustomobject]@{
      lane      = $v.name
      state     = if ($v.running) { 'ON ' } else { 'off' }
      entries   = $v.entries
      last_skip = $v.last_skip
      heartbeat = $v.heartbeat
    }
  })
  $on = @($rows | Where-Object { $_.state -eq 'ON ' }).Count
  "mirror port $Port UP  -  dashboard: $Base/"
  $rows | Format-Table -AutoSize | Out-String -Width 220
  "$on/$($rows.Count) lanes ON"
}

function Resolve-Targets {
  # Returns the lane names to toggle: the one named by -Lane, or all of them.
  # /api/strategies is a local-only handler, but during boot the server may be
  # mid calibration-backfill - retry instead of failing on the first miss.
  $lanes = $null
  for ($i = 0; $i -lt 15 -and -not $lanes; $i++) {
    $lanes = Get-Lanes
    if (-not $lanes -and $i -lt 14) { Start-Sleep 4 }
  }
  if (-not $lanes) { Write-Error "cannot read $Base/api/strategies - server up but API not answering; check server.err"; exit 1 }
  $all = @($lanes.PSObject.Properties | ForEach-Object { $_.Value.name })
  if ($Lane) {
    if ($all -notcontains $Lane) {
      Write-Error "unknown lane '$Lane'. valid: $($all -join ', ')"
      exit 1
    }
    return @($Lane)
  }
  return $all
}

switch ($Cmd.ToLower()) {
  'on' {
    if (-not (Test-Up)) {
      "server down - starting it first (ops/kctl.ps1 mirror start)"
      Invoke-Kctl 'start'
      if (-not (Wait-Up)) { Write-Error "server never answered on port $Port - check server.err"; exit 1 }
    }
    $targets = Resolve-Targets
    foreach ($n in $targets) {
      $r = Set-Lane $n $true
      '{0,-24} ON     {1}' -f $r.name, $r.law
    }
    if ($targets.Count -gt 1) { "all $($targets.Count) lanes ON (persisted to state.json)" }
  }
  'off' {
    if (-not (Test-Up)) {
      "mirror is DOWN - every lane is already inert. The persisted lane flags"
      "stay exactly as the operator last set them (OPERATOR_LAW). To also clear"
      "the flags:  .\kai.ps1 start  then  .\kai.ps1 off"
      exit 0
    }
    $targets = Resolve-Targets
    foreach ($n in $targets) {
      $r = Set-Lane $n $false
      '{0,-24} off    {1}' -f $r.name, $r.law
    }
    if ($targets.Count -gt 1) { "all $($targets.Count) lanes OFF (persisted to state.json)" }
  }
  'start'   { Invoke-Kctl 'start' }
  'stop'    { Invoke-Kctl 'stop' }
  'restart' { Invoke-Kctl 'restart' }
  'status'  { Show-Status }
  'check'   {
    Push-Location $repo
    try {
      node (Join-Path $repo 'tools\check-server.js')
      if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    } finally { Pop-Location }
  }
  'dashboard' { Start-Process $Base }
  default {
    "kai.ps1 - Kai-Mirror DRY control (port $Port)"
    ""
    "  .\kai.ps1                      status (default when run bare)"
    "  .\kai.ps1 on  [lane]           lanes ON (all, or one by name)"
    "  .\kai.ps1 off [lane]           lanes OFF (all, or one by name)"
    "  .\kai.ps1 start|stop|restart   server process (delegates to ops/kctl.ps1)"
    "  .\kai.ps1 check                end-to-end verifier (tools/check-server.js)"
    "  .\kai.ps1 dashboard            open $Base/ in the browser"
    exit 1
  }
}
