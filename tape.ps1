# KAI TAPE (DRY book) - event-driven terminal feed. The live screen is
# chronological TRADES of every kind - book ENTER/CLOSE, LANE CLOSE, BAL,
# SHADOW opens/settles - plus operational truth (SERVER DOWN/SLOW/RESTARTED).
# The periodic status lines (VACCINE/HARVEST/DETECTIVE/BACKTEST/PULSE) bunch
# into ONE HOURLY REPORT block at the local top-of-the-hour (first at startup).
# Run:  .\tape.ps1
$ErrorActionPreference = 'SilentlyContinue'
$ProgressPreference = 'SilentlyContinue'   # kills the blue "Reading web response" popup
$Cfg = @{ Tag = 'DRY'; Port = 8787 }

# WIN COLOR LAW (operator order 2026-11-11): every WIN on this tape - book
# CLOSE, LANE CLOSE, SHADOW settle - prints GREEN, no exceptions. (This
# retires the 2026-11-10 true-color orange #FFB900 experiment for shadow WINs;
# samples.ps1 stays in the repo if a custom shade is ever wanted again.)

Write-Host "==== KAI TAPE - DRY book (trades & shadows live + hourly status, Ctrl+C to stop) ====" -ForegroundColor White

$knownClosed = @{}   # trade id -> $true
$knownOpen = @{}     # position id -> $true
$knownRT = @{}       # lane trade composite key -> $true (recent-trades feed)
$lastLanePnl = $null # lane book aggregate pnl (from /api/recent-trades total_pnl)
$lastLaneCount = 0   # lane book total closed trades
$lastBal = $null; $lastPnl = $null; $lastUptime = $null
# Hourly balance anchor (2026-12-01): the balance change used to print after every
# trade; it now prints once, here, in the BALANCE line of the hourly report.
$lastHourBal = $null
# THE UNION (2026-12-01): the same server-authoritative ledger the dashboard
# headlines. Without this the tape printed the SCANNER book's balance (-$55.89)
# while the page printed the union ($340.42) - same instant, same book, two
# numbers that read like different universes.
$lastUnion = $null
$balKnown = $false   # true only when the server reported a REAL balance

$knownShadow = @{}   # shadow event key -> seen
$shadowSeeded = $false
$lastShadowPoll = 0

# HOURLY STATUS REPORT (operator order 2026-11-08, refined): shadow trades are
# TRADES - they print live. Only the periodic status lines (VACCINE/HARVEST/
# DETECTIVE/BACKTEST/PULSE) buffer here and print ONCE, together, at the local
# top-of-the-hour (first block at startup).
$hourlyBuffer = [System.Collections.Generic.List[object]]::new()
$lastHourReported = -1
function HourLine([string]$color, [string]$text) {
  $script:hourlyBuffer.Add([pscustomobject]@{ color = $color; text = $text })
}

function J([string]$u) {
  try { return (Invoke-WebRequest -Uri $u -TimeoutSec 15 -UseBasicParsing).Content | ConvertFrom-Json } catch { return $null }
}

# TRUE liveness: a refused TCP connect is the ONLY proof a server is DOWN.
# A slow answer (busy event loop, big snapshot) means the server is ALIVE.
# SYNCHRONOUS connect on loopback: it returns at once with success or with
# ConnectionRefused. (An async WaitOne never signals on a refused connect.)
function Test-PortRefused([int]$Port) {
  $c = New-Object System.Net.Sockets.TcpClient
  try {
    $c.Connect('127.0.0.1', $Port)
    return $false
  } catch {
    $ex = $_.Exception
    if ($ex.InnerException) { $ex = $ex.InnerException }
    if ($ex -is [System.Net.Sockets.SocketException]) { return ($ex.SocketErrorCode -eq 'ConnectionRefused') }
    return $false
  } finally { try { $c.Close() } catch { } }
}

# ONE SNAPSHOT PER PASS. The tape used to poll /api/scanner-book,
# /api/recent-trades and /api/health as three separate requests, so a trade
# that closed between two of them could show up in one view and not the other:
# the tape printed a CLOSE with a balance that had already moved on. One
# atomic snapshot makes the feed self-consistent.
function Snap {
  $s = J "http://127.0.0.1:$($Cfg.Port)/api/tape-snapshot"
  if ($s -and $s.book -and $s.book.book) { return $s }
  # Older server without the snapshot endpoint: fall back to the three calls,
  # normalized to the SAME shape so the rest of the tape is identical.
  $nb = J "http://127.0.0.1:$($Cfg.Port)/api/scanner-book"
  if (-not $nb) { return $null }
  $rt = J "http://127.0.0.1:$($Cfg.Port)/api/recent-trades?per_page=200"
  $h  = J "http://127.0.0.1:$($Cfg.Port)/api/health"
  return [pscustomobject]@{
    generated_at = $nb.generated_at
    book         = $nb
    lanes        = $rt
    health       = $h
  }
}

# A balance of $0.00 and an UNKNOWN balance are different facts. Print '?'
# for unknown rather than a fake zero.
function BalTxt($v) {
  if ($null -eq $v) { return '?' }
  return ([Math]::Round([double]$v, 2)).ToString()
}
# PnL RENDER (operator order 2026-12-04): every per-line result carries the DOLLAR SIGN and a
# space after the equals, with the sign kept inside the number: PnL= $26.13 / PnL= -$26.13.
# BalTxt stays the bare-number helper for column math; this is the display form for money.
function PnlTxt($v) {
  if ($null -eq $v) { return '?' }
  try { $x = [double]$v } catch { return '?' }
  $a = [Math]::Abs([Math]::Round($x, 2)).ToString('0.00')
  if ($x -lt 0) { return ('-$' + $a) }
  return ('$' + $a)
}function Line([string]$color, [string]$text) {
  Write-Host ("[{0}][{1}] " -f (Get-Date -Format 'HH:mm:ss'), $Cfg.Tag) -NoNewline -ForegroundColor DarkGray
  Write-Host $text -ForegroundColor $color
}

# THE MONEY ON AN ENTRY (ported from the LIVE tape, 2026-12-01): a contract bought at
# price p, quantity q pays q*(1-p) if it settles for the side and costs q*p if not.
#   risk -$3.55 / win +$1.45
function StakeTxt($row) {
  $c = $null
  if ($null -ne $row.cost) { try { $c = [double]$row.cost } catch { $c = $null } }
  if ($null -eq $c -or $c -le 0) {
    try { $c = [double]$row.quantity * [double]$row.entry_price } catch { $c = $null }
  }
  if ($null -eq $c -or $c -le 0) { return 'stake ?' }
  return ("stake `${0}" -f ('{0:0.00}' -f [Math]::Round($c, 2)))
}
function OutcomeTxt($row) {
  $q = 0.0; $p = 0.0
  try { $q = [double]$row.quantity; $p = [double]$row.entry_price } catch { }
  if ($q -le 0 -or $p -le 0) { return 'risk ? / win ?' }
  $risk = $null
  if ($null -ne $row.cost) { try { $risk = [double]$row.cost } catch { $risk = $null } }
  if ($null -eq $risk -or $risk -le 0) { $risk = $q * $p }
  $win = $q - $risk
  return ("risk -`${0} / win +`${1}" -f ('{0:0.00}' -f $risk), ('{0:0.00}' -f $win))
}

# ---------------------------------------------------------------------------
# TRUE COLOUR FOR NEW OPENS (2026-12-01, operator: "make whatever colour this is on
# ENTER bright orange for all new open trades ... not brown").
#
# THE DEFECT. This tape could only use the 16-colour console palette, and that palette
# HAS NO ORANGE: "DarkYellow" is (128,128,0) - OLIVE, which a warm TN panel (the
# operator's Samsung SA300) renders as BROWN - and "Yellow" is (255,255,0), pure
# yellow. ENTER was painted with a colour that was never orange, so the panel turned it
# brown. The palette is the defect, not the choice of entry within it.
#
# The console does 24-bit colour once virtual-terminal processing is on, so this turns
# VT on and emits #FFA500 - full-luminance orange. Luminance is the axis that survives
# this panel; a darker orange (#FF6600 = 255,102,0) picks up green leakage and slides to
# brown, the same finding recorded in the dashboard colour notes. Falls back to Yellow.
$script:VT_ON = $false
try {
  if (-not ('KaiVT.Native' -as [type])) {
    Add-Type -Namespace KaiVT -Name Native -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError=true)]
public static extern System.IntPtr GetStdHandle(int nStdHandle);
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError=true)]
public static extern bool GetConsoleMode(System.IntPtr hConsoleHandle, out uint lpMode);
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError=true)]
public static extern bool SetConsoleMode(System.IntPtr hConsoleHandle, uint dwMode);
'@
  }
  $hStdOut = [KaiVT.Native]::GetStdHandle(-11)
  $vtMode = [uint32]0
  if ([KaiVT.Native]::GetConsoleMode($hStdOut, [ref]$vtMode)) {
    [void][KaiVT.Native]::SetConsoleMode($hStdOut, ($vtMode -bor 0x0004))   # ENABLE_VIRTUAL_TERMINAL_PROCESSING
    $script:VT_ON = $true
  }
} catch { $script:VT_ON = $false }

# PALETTE FALLBACK - VT-INDEPENDENT. If VT is refused (old conhost, redirected handle,
# ISE, some hosts) the only colour mechanism left is the 16-entry console palette, so we
# REDEFINE its "Yellow" entry (index 14) to #FFA500. SetConsoleScreenBufferInfoEx exists
# on every Windows console, so the fallback is genuine orange, never olive/brown. That is
# the monitor defect itself: the tape was asking the palette for a colour the palette does
# not contain.
$script:PALETTE_ORANGE = $false
try {
  if (-not ('KaiVT.Pal' -as [type])) {
    Add-Type -Namespace KaiVT -Name Pal -MemberDefinition @'
[System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
public struct COORD { public short X; public short Y; }
[System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
public struct SMALL_RECT { public short Left; public short Top; public short Right; public short Bottom; }
[System.Runtime.InteropServices.StructLayout(System.Runtime.InteropServices.LayoutKind.Sequential)]
public struct INFOEX {
  public uint cbSize; public COORD dwSize; public COORD dwCursorPosition; public ushort wAttributes;
  public SMALL_RECT srWindow; public COORD dwMaximumWindowSize; public ushort wPopupAttributes;
  public int bFullscreenSupported;
  [System.Runtime.InteropServices.MarshalAs(System.Runtime.InteropServices.UnmanagedType.ByValArray, SizeConst=16)] public uint[] ColorTable;
}
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError=true)] public static extern System.IntPtr GetStdHandle(int n);
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError=true)] public static extern bool GetConsoleScreenBufferInfoEx(System.IntPtr h, ref INFOEX i);
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError=true)] public static extern bool SetConsoleScreenBufferInfoEx(System.IntPtr h, ref INFOEX i);
'@
  }
  $hPal = [KaiVT.Pal]::GetStdHandle(-11)
  $bi = New-Object KaiVT.Pal+INFOEX
  $bi.ColorTable = New-Object 'uint32[]' 16
  $bi.cbSize = [uint32][System.Runtime.InteropServices.Marshal]::SizeOf($bi)
  if ([KaiVT.Pal]::GetConsoleScreenBufferInfoEx($hPal, [ref]$bi)) {
    $bi.ColorTable[1] = 0x0072FF            # #FF7200 as 0x00BBGGRR - remaps the DarkBlue
                                            # slot (index 1), NOT Yellow (index 14). Yellow is
                                            # used by the DETECTIVE hourly line ($dcol), so
                                            # remapping it painted that line orange too and broke
                                            # the operator's exclusivity law (2026-12-04). No line
                                            # on this tape prints in DarkBlue, so orange stays a
                                            # reserved colour: new real opens and nothing else.
    if ([KaiVT.Pal]::SetConsoleScreenBufferInfoEx($hPal, [ref]$bi)) { $script:PALETTE_ORANGE = $true }
  }
} catch { $script:PALETTE_ORANGE = $false }
$script:ORANGE = ([char]27) + '[38;2;255;114;0m'      # #FF7200 - OPERATOR PICK (255,114,0)
$script:COLOR_RESET = ([char]27) + '[0m'
function LineOrange([string]$text) {
  $stamp = "[{0}][{1}] " -f (Get-Date -Format 'HH:mm:ss'), $Cfg.Tag
  # Path 1: true 24-bit colour (VT on) - exact #FF7200 on any modern terminal.
  # Path 2: no VT, so palette slot DarkBlue (index 1) was remapped to #FF7200 above and
  #         printing "DarkBlue" IS orange. NOT Yellow: Yellow belongs to other lines.
  # Path 3: the palette call failed - still print the line rather than lose it.
  if ($script:VT_ON) { Write-Host ($stamp + $script:ORANGE + $text + $script:COLOR_RESET) }
  else { Write-Host ($stamp + $text) -ForegroundColor DarkBlue }
}

# Seed known state so the tape doesn't replay history on startup.
$seed = Snap
if ($seed) {
  foreach ($t in @($seed.book.closed_rows)) { $knownClosed[$t.id] = $true }
  foreach ($p in @($seed.book.open_rows)) { $knownOpen[$p.id] = $true }
  if ($seed.book.book -and $null -ne $seed.book.book.balance) {
    $lastBal = [double]$seed.book.book.balance
    $balKnown = $true
  }
  if ($seed.book.book -and $null -ne $seed.book.book.pnl) { $lastPnl = [double]$seed.book.book.pnl }
}
if ($seed -and $seed.lanes -and $seed.lanes.trades) {
  foreach ($t in @($seed.lanes.trades)) { $knownRT["$($t.market_id)|$($t.exit_timestamp)|$($t.entry_price)|$($t.pnl)"] = $true }
  if ($null -ne $seed.lanes.total_pnl) { $lastLanePnl = [double]$seed.lanes.total_pnl }
  $lastLaneCount = [int]$seed.lanes.total
}
# RESEED AFTER RESTART (2026-11-10): the 12:05:16 flood printed 21 stale closes
# at once because a running tape held pre-retag ids - any boot-time id change,
# state restore, or ledger surgery made the whole history look "new". When the
# server restarts or comes back from down, the next good snapshot is absorbed
# SILENTLY instead of replayed.
$needsReseed = $false
$lastBoots = $null   # the server's OWN boot counter - the authoritative restart signal

while ($true) {
  $snap = Snap
  if ($snap -and $needsReseed) {
    # Server restarted / recovered: absorb the whole current state silently so
    # no id change or ledger surgery can ever replay history as fresh CLOSEs.
    foreach ($t in @($snap.book.closed_rows)) { $knownClosed[$t.id] = $true }
    foreach ($p in @($snap.book.open_rows)) { $knownOpen[$p.id] = $true }
    if ($snap.book.book -and $null -ne $snap.book.book.balance) { $lastBal = [double]$snap.book.book.balance; $balKnown = $true }
    if ($snap.book.book -and $null -ne $snap.book.book.pnl) { $lastPnl = [double]$snap.book.book.pnl }
    # THE UNION WINS (2026-12-01): when the server publishes the union ledger, the
    # balance the tape shows is the SAME number the page headlines.
    if ($snap.union -and $null -ne $snap.union.closed_balance) {
      $lastUnion = $snap.union
      $lastBal = [double]$snap.union.closed_balance
      $balKnown = $true
    }
    if ($snap.lanes -and $snap.lanes.trades) {
      foreach ($t in @($snap.lanes.trades)) { $knownRT["$($t.market_id)|$($t.exit_timestamp)|$($t.entry_price)|$($t.pnl)"] = $true }
      if ($null -ne $snap.lanes.total_pnl) { $lastLanePnl = [double]$snap.lanes.total_pnl }
      $lastLaneCount = [int]$snap.lanes.total
    }
    $needsReseed = $false
    Line 'DarkCyan' 'SERVER BACK - tape re-seeded silently (no history replay)'
  }
  $nb = $null
  if ($snap) {
    $nb = $snap.book
    # THE UNION, EVERY PASS (2026-12-01). This was first placed in the re-seed branch
    # by mistake, so it only ran after a restart and the tape kept printing the
    # scanner-only balance (-$55.89) beside the page's union ($340.42). Captured here,
    # before anything can overwrite $lastBal.
    if ($snap.union -and $null -ne $snap.union.closed_balance) { $lastUnion = $snap.union }
    foreach ($p in @($nb.open_rows)) {
      if (-not $knownOpen[$p.id]) {
        $knownOpen[$p.id] = $true
        LineOrange (("ENTER {0} {1} in={2} qty={3} fair={4} edge={5}  {6}  {7}" -f $p.market_id, $p.side, $p.entry_price, $p.quantity, $p.entry_fair, [Math]::Round([double]$p.edge, 4), (OutcomeTxt $p), (StakeTxt $p)))
      }
    }
    # REPLAY GUARD (2026-11-29). A restart, a re-base, or a book moved between stores
    # makes the WHOLE history look new, and this loop then printed ~50 "CLOSE" lines in
    # a single second - indistinguishable from ~50 real closes. The old guard keyed on
    # uptime DECREASING, and the burst was printed BEFORE the restart was noticed
    # (operator log: 50 closes at 00:14:55, then "SERVER RESTARTED" one line later).
    # A mass arrival inside ONE poll is a replay, never a settlement burst: absorb it.
    $newClosed = @($nb.closed_rows | Where-Object { -not $knownClosed[$_.id] })
    if ($newClosed.Count -gt 6) {
      foreach ($t in $newClosed) { $knownClosed[$t.id] = $true; $knownOpen.Remove($t.id) | Out-Null }
      if ($nb.book -and $null -ne $nb.book.balance) { $lastBal = [double]$nb.book.balance; $balKnown = $true }
      if ($nb.book -and $null -ne $nb.book.pnl) { $lastPnl = [double]$nb.book.pnl }
      Line 'DarkCyan' ("STATE RE-SEEDED - absorbed {0} settled rows silently (a mass arrival in one poll is a replay/re-base, NOT {0} closes)" -f $newClosed.Count)
      $newClosed = @()
    }
    foreach ($t in $newClosed) {
      if (-not $knownClosed[$t.id]) {
        $knownClosed[$t.id] = $true
        $knownOpen.Remove($t.id) | Out-Null
        # RED MEANS MONEY LOST (2026-11-29 operator: "anything now red be different and
        # make any loss be red instead"). This painted a FLAT close (+/-0.00) red as if
        # it were a loss; flat is now grey. Red is reserved for pnl < 0 across the tape.
        $col = if ([double]$t.pnl -gt 0) { 'Green' } elseif ([double]$t.pnl -lt 0) { 'Red' } else { 'DarkGray' }
        Line $col ("CLOSE {0} in={1} out={2} qty={3} PnL= {4} [{5}]  scanner free cash `${6}" -f $t.market_id, $t.entry_price, $t.exit_price, $t.quantity, (PnlTxt $t.pnl), $t.exit_reason, (BalTxt $nb.book.balance))
      }
    }

    # BALANCE TRUTH: a null balance is UNKNOWN, not $0.00.
    # UNION FIRST (2026-12-01): the page headlines the UNION closed balance, so the
    # tape must print the same number. Scanner-spendable stays available and labelled,
    # but it can no longer overwrite the headline with a number that looks like ruin.
    $usingUnion = [bool]($lastUnion -and $null -ne $lastUnion.closed_balance)
    $balRaw = if ($usingUnion) { $lastUnion.closed_balance } else { $nb.book.balance }
    if ($null -ne $balRaw) {
      $bal = [double]$balRaw
      if (-not $balKnown) {
        Line 'DarkYellow' ("BALANCE now known ({0}): `${1}" -f $(if ($usingUnion) { 'union, closed' } else { 'scanner, spendable' }), [Math]::Round($bal,2))
      }
      # NO PER-TRADE BALANCE LINE (2026-12-01, operator: "put this in the hourly only, not
      # after each trade, its pollution"). This used to print BAL(union, closed) $a -> $b
      # on every five-cent move - one line per fill, forever. The same information now
      # appears exactly once an hour in the BALANCE line of the hourly report below.
      $lastBal = $bal
      $balKnown = $true
    } elseif ($balKnown) {
      Line 'DarkYellow' 'BALANCE UNAVAILABLE (balance read failed - showing "?", NOT $0.00)'
      $balKnown = $false
    }
    if ($null -ne $nb.book.pnl) { $lastPnl = [double]$nb.book.pnl }
  }

  $rt = if ($snap) { $snap.lanes } else { $null }
  if ($rt -and $rt.trades) {
    # Same replay guard, on the lanes book (see the STATE RE-SEEDED note above).
    $newRT = @($rt.trades | Where-Object {
      $k = "$($_.market_id)|$($_.exit_timestamp)|$($_.entry_price)|$($_.pnl)"
      -not $knownRT[$k]
    })
    if ($newRT.Count -gt 6) {
      foreach ($t in $newRT) { $knownRT["$($t.market_id)|$($t.exit_timestamp)|$($t.entry_price)|$($t.pnl)"] = $true }
      if ($null -ne $rt.total_pnl) { $lastLanePnl = [double]$rt.total_pnl }
      $lastLaneCount = [int]$rt.total
      Line 'DarkCyan' ("LANE BOOK RE-SEEDED - absorbed {0} settled rows silently (mass arrival in one poll is a replay, NOT {0} closes)" -f $newRT.Count)
      $newRT = @()
    }
    foreach ($t in $newRT) {
      $key = "$($t.market_id)|$($t.exit_timestamp)|$($t.entry_price)|$($t.pnl)"
      if (-not $knownRT[$key]) {
        $knownRT[$key] = $true
        $col = if ([double]$t.pnl -gt 0) { 'Green' } elseif ([double]$t.pnl -lt 0) { 'Red' } else { 'DarkGray' }
        Line $col ("LANE CLOSE [{0}] {1} {2} in={3} out={4} PnL= {5} [{6}]" -f $t.strategy, $t.market_id, $t.side, $t.entry_price, $t.exit_price, (PnlTxt $t.pnl), $t.exit_reason)
      }
    }
    if ($rt.total_pnl -ne $null) { $lastLanePnl = [double]$rt.total_pnl }
    $lastLaneCount = [int]$rt.total
    if ($knownRT.Count -gt 400) { $knownRT.Clear(); foreach ($t in @($rt.trades)) { $knownRT["$($t.market_id)|$($t.exit_timestamp)|$($t.entry_price)|$($t.pnl)"] = $true } }
  }

  # SHADOW TRADES ON THE TAPE: every blocked or cold candidate the vaccine
  # paper-trades is printed when it opens and when it settles. Polled every 15s.
  $nowShadow = [int][DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  if (($nowShadow - $lastShadowPoll) -ge 15) {
    $lastShadowPoll = $nowShadow
    $sc = J "http://127.0.0.1:$($Cfg.Port)/api/calibration"
    if ($sc -and $sc.shadow_events) {
      foreach ($e in @($sc.shadow_events)) {
        $sk = "$($e.at)|$($e.kind)|$($e.market_id)|$($e.side)"
        if ($knownShadow[$sk]) { continue }
        $knownShadow[$sk] = $true
        if (-not $shadowSeeded) { continue }
        if ($e.kind -eq 'SHADOW_OPEN') {
          Line 'DarkMagenta' ("SHADOW OPEN {0} {1} @{2} claimed={3} adj={4} [{5}]" -f $e.market_id, $e.side, $e.price, $e.claimed, $e.adjusted, $e.strategy)
        } else {
          # OPERATOR SPEC (2026-11-07; color law 2026-11-11): a settled shadow
          # keeps its full text, but the color IS the verdict - WIN prints
          # GREEN, exactly like every other win of every kind on this tape
          # (book CLOSE, LANE CLOSE); LOSS prints white. (Supersedes the
          # 2026-11-10 true-color orange #FFB900 pick for shadow WINs.) A
          # settle with no outcome/pnl is a sweep (market closed, no recorded
          # result) - it gets real labels, never blank fields.
          $outTxt = if ($e.outcome) { $e.outcome } else { 'SWEPT' }
          $pnlTxt = if ($null -ne $e.pnl) { $e.pnl } else { 'n/a' }
          $shadowTxt = "SHADOW {0} {1} {2} @{3} PnL= {4} [{5}]" -f $outTxt, $e.market_id, $e.side, $e.price, (PnlTxt $pnlTxt), $e.strategy
          $scol = if ($e.outcome -eq 'WIN') { 'Green' } else { 'White' }
          Line $scol $shadowTxt
        }
      }
    }
    if ($sc) { $shadowSeeded = $true }
  }

  $h = if ($snap) { $snap.health } else { $null }
  if ($h -and $null -ne $h.uptime_sec) {
    $up = [int]$h.uptime_sec
    # BOOT IDENTITY (2026-11-29): uptime alone missed the restarts the tape sampled
    # late - which is exactly how a burst of history got printed as fresh closes before
    # the "SERVER RESTARTED" line. The server's own boot counter is authoritative, so
    # ANY change re-seeds; that is what keeps history out of the live tape.
    if ($null -ne $h.boots) {
      if ($lastBoots -ne $null -and [int]$h.boots -ne $lastBoots) {
        Line 'Magenta' ("SERVER RESTARTED - boot #{0} (watchdog or deploy)" -f $h.boots)
        $needsReseed = $true
      }
      $lastBoots = [int]$h.boots
    }
    if ($lastUptime -ne $null -and $up -lt $lastUptime) { Line 'Magenta' 'SERVER RESTARTED (uptime went backwards)'; $needsReseed = $true }
    $lastUptime = $up
  } elseif ($lastUptime -ne -1) {
    if (Test-PortRefused $Cfg.Port) {
      Line 'Magenta' 'SERVER DOWN (port refused) - watchdog should restore within 60s'
      $lastUptime = -1
      $needsReseed = $true
    } else {
      Line 'DarkYellow' 'SERVER SLOW (no health answer, port still listening - NOT down)'
      $lastUptime = -1
      $needsReseed = $true
    }
  }

  $nowSec = [int][DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $boots = if ($h -and $null -ne $h.boots) { $h.boots } elseif ($nb) { $nb.boots } else { '?' }
  # HOURLY REPORT TRIGGER: fires once at startup, then exactly once per hour,
  # on the LOCAL top-of-the-hour (matches the timestamps on screen).
  $curHour = [int](Get-Date -Format 'yyyyMMddHH')
  if ($curHour -ne $lastHourReported) {
    $lastHourReported = $curHour
    $st = J "http://127.0.0.1:$($Cfg.Port)/api/strategies"
    $lanesOn = 0
    if ($st) { foreach ($p in $st.PSObject.Properties) { if ($p.Value.running) { $lanesOn++ } } }
    $totPnl = if ($lastUnion -and $null -ne $lastUnion.pnl) { [double]$lastUnion.pnl }
              elseif ($null -ne $lastPnl -and $null -ne $lastLanePnl) { [Math]::Round($lastPnl + $lastLanePnl, 2) }
              else { '?' }
    # THE VACCINE, on the tape: empirical calibration verdict. Green = the model
    # is calibrated or understates; Red = the death zone (it overstates favorites);
    # DarkYellow = not enough settled evidence yet (n < 20 per bucket).
    $cal = J "http://127.0.0.1:$($Cfg.Port)/api/calibration"
    if ($cal -and $cal.buckets) {
      $warm = @($cal.buckets | Where-Object { [int]$_.n -ge 20 })
      $over = @($warm | Where-Object { $_.status -eq 'overstated' })
      $okBk = @($warm | Where-Object { $_.status -ne 'overstated' })
      $worst = $null
      foreach ($bkt in $warm) { if ($null -eq $worst -or [double]$bkt.bias -gt [double]$worst.bias) { $worst = $bkt } }
      $vcol = if ($warm.Count -eq 0) { 'DarkYellow' } elseif ($over.Count -gt $okBk.Count) { 'DarkYellow' } else { 'Green' }
      $wtxt = 'no warm buckets (n>=20) yet'
      if ($worst) { $wtxt = ("worst {0}: model {1} real {2} (n={3})" -f $worst.bucket, [Math]::Round([double]$worst.center,2), [Math]::Round([double]$worst.realized,2), $worst.n) }
      HourLine $vcol ("VACCINE {0} warm buckets | {1} overstated / {2} ok | {3} | shadows {4} pending" -f $warm.Count, $over.Count, $okBk.Count, $wtxt, $(if ($null -ne $cal.pending_shadows_n) { $cal.pending_shadows_n } elseif ($null -ne $cal.pending_shadows -and $cal.pending_shadows -isnot [array]) { $cal.pending_shadows } else { 0 }))
    }
    # THE HARVESTER, on the tape: mass maker-order lane stats. EV/contract goes
    # Green once settled fills prove it positive, Red once negative.
    $hv = J "http://127.0.0.1:$($Cfg.Port)/api/harvester"
    if ($hv) {
      $ev = $hv.stats.ev_per_contract
      $evTxt = '?'
      if ($null -ne $ev) { $evTxt = [Math]::Round([double]$ev, 3) }
      elseif ($hv.stats.settled -eq 0) { $evTxt = 'n/a (0 settled)' }   # honest: nothing measured yet, not unknown
      # HONEST COLOURS (2026-11-29): a negative EXPECTANCY READING is information, not a
      # loss - it is not money that left the book, so it is no longer red. Green = the
      # measured EV is positive, DarkYellow = negative/unknown. Red is reserved for
      # settled trades that lost money (see the CLOSE lines).
      $hcol = if ($null -eq $ev) { 'DarkYellow' } elseif ([double]$ev -gt 0) { 'Green' } else { 'DarkYellow' }
      HourLine $hcol ("HARVEST {0} open | bids {1} filled {2} settled {3} wins {4} | EV/contract {5}" -f $hv.open_positions, $hv.stats.intents, $hv.stats.filled, $hv.stats.settled, $hv.stats.wins, $evTxt)
    }
    # REHAB v2, on the tape (operator commission 2026-11-10): DNA-revamp system
    # for refuted lanes. Yellow = a lane trading again on a measured entry DNA
    # (probation/graduated); Red = halted (death spiral, refuted cohort, no +EV
    # DNA, or generation cap). Silent while all lanes are clean.
    $rh = J "http://127.0.0.1:$($Cfg.Port)/api/rehab"
    if ($rh -and $rh.lanes) {
      $rhTxt = @()
      $rhcol = 'Yellow'
      foreach ($k in @($rh.lanes.PSObject.Properties.Name)) {
        $r = $rh.lanes.$k
        if ($r.status -and $r.status -ne 'clean') {
          $t = "{0}:{1}(g{2})" -f $k, $r.status, $(if ($null -ne $r.gen) { $r.gen } else { 0 })
          if ($r.dna) { $t += (" DNA e>={0} p[{1},{2}]" -f $r.dna.edge_bar, $r.dna.price_min, $r.dna.price_max) }
          if ($null -ne $r.cohort_n -and $r.cohort_n -gt 0) { $t += (" n={0} ev={1}" -f $r.cohort_n, $r.cohort_ev) }
          if ($r.status -eq 'halted') {
            # A HALTED lane is the safety system WORKING - it is not a loss, so it is no
            # longer red (2026-11-29 operator). Yellow = the lane is being held back on
            # measured evidence.
            $rhcol = 'Yellow'
            if ($r.halt_reason) { $t += (" [{0}]" -f $r.halt_reason) }
          }
          $rhTxt += $t
        }
      }
      if ($rhTxt.Count -gt 0) {
        HourLine $rhcol ("REHAB {0}" -f ($rhTxt -join ' | '))
      }
    }
    # SUPER-DETECTIVE (operator commission 2026-11-07): factual-edge mining
    # across Kalshi/Polymarket/Manifold + our own settled trades. Yellow = a
    # walk-forward-confirmed edge is on the table right now.
    $dtv = J "http://127.0.0.1:$($Cfg.Port)/api/detective"
    if ($dtv -and $dtv.discovered) {
      $dtop = @($dtv.discovered)[0]
      $srcOk = 0
      if ($dtv.sources) { foreach ($sp in $dtv.sources.PSObject.Properties) { if ($sp.Value.ok) { $srcOk++ } } }
      $dcol = if ($dtop -and [double]$dtop.edge_per_contract -gt 0) { 'Yellow' } else { 'DarkCyan' }
      HourLine $dcol ("DETECTIVE {0} edges | {1} | sources ok {2}/4" -f @($dtv.discovered).Count, $(if ($dtop) { "{0} {1} edge={2}/ct n={3}" -f $dtop.source, $dtop.rule, $dtop.edge_per_contract, $dtop.n_test } else { 'no confirmed edge yet (mining)' }), $srcOk)
    }

    # BACKTESTER ON THE TAPE: latest settled-market verdict per strategy, plus live
    # progress while a run is writing its log (backtest.js lives in Kai-Mirror).
    # Portable sibling-repo path (was hardcoded C:\Users\darri\... from the old box).
    $btPath = Join-Path (Join-Path (Split-Path $PSScriptRoot -Parent) 'Kai-Mirror') 'backtest_results.json'
    $bt = $null
    try { $bt = Get-Content -LiteralPath $btPath -Raw | ConvertFrom-Json } catch { }
    if ($bt -and $bt.strategies) {
      $vcount = @($bt.strategies | Group-Object verdict | ForEach-Object { "$($_.Name) $($_.Count)" }) -join ' | '
      $provenN = @($bt.strategies | Where-Object { $_.verdict -eq 'PROVEN' }).Count
      $bcol = if ($provenN -gt 0) { 'Green' } else { 'DarkYellow' }
      HourLine $bcol ("BACKTEST {0} ({1}d, {2} strategies) | {3}" -f $bt.generated_at, $bt.window.days, @($bt.strategies).Count, $vcount)
    }
    $btLog = Join-Path (Join-Path (Split-Path $PSScriptRoot -Parent) 'Kai-Mirror') 'backtest_progress.log'
    if (Test-Path -LiteralPath $btLog) {
      $btAge = ((Get-Date) - (Get-Item -LiteralPath $btLog).LastWriteTime).TotalMinutes
      if ($btAge -lt 10) { HourLine 'DarkCyan' ("BACKTEST RUNNING: {0}" -f (Get-Content -LiteralPath $btLog -Tail 1)) }
    }
    $uTxt = if ($lastUnion) { " | UNION $($lastUnion.trades) settled $($lastUnion.win_rate)% WR" } else { '' }
    # SCANNER n: `book.entries` counts ENTRIES (open + settled), while the page's
    # "323 closed" counts SETTLED rows - 343 vs 323 was one more pair of numbers that
    # looked like a disagreement. Use the union's own scanner trade count when present.
    $scanN = '?'
    if ($lastUnion -and $lastUnion.books -and $lastUnion.books.scanner) { $scanN = $lastUnion.books.scanner.trades }
    elseif ($nb) { $scanN = $nb.book.entries }
    # BALANCE CHANGE SINCE THE LAST HOURLY (2026-12-01, operator: "put this in the hourly
    # only not after each trade its pollution"). Green/Red is this tape's money law - a
    # balance move IS money, so it may use them; every other hourly line stays diagnostic.
    if ($balKnown -and $null -ne $bal) {
      $balNow = [double]$bal
      if ($null -eq $lastHourBal) {
        HourLine 'DarkCyan' ("BALANCE `${0} (first hourly reading - no change to report yet)" -f (BalTxt $balNow))
      } else {
        $balDelta = [Math]::Round($balNow - $lastHourBal, 2)
        $dcol = if ($balDelta -gt 0) { 'Green' } elseif ($balDelta -lt 0) { 'Red' } else { 'Cyan' }
        HourLine $dcol ("BALANCE `${0} -> `${1}  ({2}{3})" -f (BalTxt $lastHourBal), (BalTxt $balNow), $(if ($balDelta -ge 0) { '+' } else { '' }), $balDelta)
      }
      $lastHourBal = $balNow
    }
    HourLine 'DarkCyan' (("PULSE alive | bal `${0} | scanner `${1} (n={2}) | lanes `${3} (n={4}) | TOTAL `${5}{9} | lanes {6} on | uptime {7}m | boots {8}" -f (BalTxt $lastBal), (BalTxt $lastPnl), $scanN, (BalTxt $lastLanePnl), $lastLaneCount, $totPnl, $lanesOn, [int]($lastUptime/60), $boots, $uTxt))

    # ---- FLUSH: one status block, once per hour - trades and shadow trades
    # printed above are live, chronological; only these status lines bunch. ----
    Line 'White' ("================ HOURLY REPORT {0}:00 ================" -f (Get-Date -Format 'HH'))
    foreach ($bl in $script:hourlyBuffer) { Line $bl.color $bl.text }
    Line 'White' ("================ end hourly report ================")
    $script:hourlyBuffer.Clear()
  }

  Start-Sleep -Seconds 5
}
