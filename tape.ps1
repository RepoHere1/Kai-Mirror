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
$balKnown = $false   # true only when the server reported a REAL balance
# BALANCE AT THE LAST HOURLY REPORT (operator order 2026-11-30): the change in spendable balance is
# reported once an hour now, instead of on every five-cent move. $null = no hourly reading yet.
$lastHourBal = $null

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

$script:lastHttpErr = ''
$script:snapFail = 0
function J([string]$u) {
  # NO KEEP-ALIVE (2026-12-01): PowerShell caches sockets for the life of the
  # process and never recovers from reusing one Node has already closed (Node's
  # idle close default is 5s). A long-running dashboard/tape then fails every poll
  # while the server answers in <200ms - which reads as "SERVER SLOW". Fresh
  # connection per poll, and the failure reason is captured instead of guessed.
  try {
    $r = Invoke-WebRequest -Uri $u -TimeoutSec 15 -UseBasicParsing -DisableKeepAlive
    return ($r.Content | ConvertFrom-Json)
  } catch {
    $m = [string]$_.Exception.Message
    if ($m -match '429') { $script:lastHttpErr = 'HTTP 429 rate-limited' }
    elseif ($m -match 'refused') { $script:lastHttpErr = 'port refused' }
    elseif ($m -match 'timed out|timeout') { $script:lastHttpErr = 'timeout' }
    elseif ($m -match 'closed|reset|aborted') { $script:lastHttpErr = 'socket closed by peer' }
    else { $script:lastHttpErr = $m.Substring(0, [Math]::Min(90, $m.Length)) }
    return $null
  }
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
# MONEY ON EVERY TRADE (2026-11-30 operator: "add the $ amount won lost so its obvious to see
# meaning the single trades win loss $amount"). The figure was already on these lines as
# `pnl=2.28`, but a bare number buried in "in=0.77 out=1 qty=10 pnl=2.28" does not read as
# money and does not read as a verdict - the operator had to do the arithmetic to know whether
# a line was a win or a loss and for how much. Every settled trade now states BOTH, and states
# what it was risking:
#     WON +$2.28  stake $7.70
#     LOST -$8.25  stake $8.25
#     FLAT $0.00  stake $7.60
# A shadow is a one-contract observation, so its money is per contract and says so (/ct).
function MoneyTxt($pnl, $perContract) {
  $suffix = if ($perContract) { '/ct' } else { '' }
  if ($null -eq $pnl) { return ("n/a{0}" -f $suffix) }   # no result recorded is not $0.00
  $v = 0.0
  try { $v = [double]$pnl } catch { return ("n/a{0}" -f $suffix) }
  $amt = '{0:0.00}' -f [Math]::Round([Math]::Abs($v), 2)
  if ($v -gt 0) { return ("WON +`${0}{1}" -f $amt, $suffix) }
  if ($v -lt 0) { return ("LOST -`${0}{1}" -f $amt, $suffix) }
  return ("FLAT `${0}{1}" -f $amt, $suffix)
}
# The stake is the dollars actually committed. The row's own `cost` is authoritative; the
# fallback (qty x entry) is only for a row that lacks it, and '?' is printed rather than a
# number when neither exists - a guessed stake would be exactly the kind of quiet lie this
# tape has been cleaned of.
function StakeTxt($row) {
  $c = $null
  if ($null -ne $row.cost) { try { $c = [double]$row.cost } catch { $c = $null } }
  if ($null -eq $c -or $c -le 0) {
    try { $c = [double]$row.quantity * [double]$row.entry_price } catch { $c = $null }
  }
  if ($null -eq $c -or $c -le 0) { return 'stake ?' }
  return ("stake `${0}" -f ('{0:0.00}' -f [Math]::Round($c, 2)))
}
# THE MONEY ON AN ENTRY (2026-11-30 operator: "in this kind of tape line put the $ amount loss
# win in it so its easy to see"). A CLOSE line reports money that has already moved; an ENTER line
# is a trade whose TWO outcomes are fixed the moment it opens, and neither was on the tape - the
# operator had to multiply quantity by price in their head to see what was at stake. For a
# contract bought at price p, quantity q: it returns q*(1-p) if it settles for the side and costs
# q*p if it does not. Both are printed, so a line reads
#     risk -$7.40 / win +$2.60
# and there is nothing left to work out. Gross, before fees, because fees are not known per-row
# at entry time and a made-up number would be worse than a stated one.
function OutcomeTxt($row) {
  $q = 0.0; $p = 0.0
  try { $q = [double]$row.quantity; $p = [double]$row.entry_price } catch { }
  if ($q -le 0 -or $p -le 0) { return 'risk ? / win ?' }
  $risk = $null
  if ($null -ne $row.cost) { try { $risk = [double]$row.cost } catch { $risk = $null } }
  if ($null -eq $risk -or $risk -le 0) { $risk = $q * $p }
  $win = $q - $risk            # qty*(1-price) exactly when cost == qty*price
  return ("risk -`${0} / win +`${1}" -f ('{0:0.00}' -f $risk), ('{0:0.00}' -f $win))
}
function Line([string]$color, [string]$text) {
  Write-Host ("[{0}][{1}] " -f (Get-Date -Format 'HH:mm:ss'), $Cfg.Tag) -NoNewline -ForegroundColor DarkGray
  Write-Host $text -ForegroundColor $color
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
    foreach ($p in @($nb.open_rows)) {
      if (-not $knownOpen[$p.id]) {
        $knownOpen[$p.id] = $true
        Line 'Yellow' ("ENTER {0} {1} in={2} qty={3} fair={4} edge={5}  {6}" -f $p.market_id, $p.side, $p.entry_price, $p.quantity, $p.entry_fair, [Math]::Round([double]$p.edge, 4), (OutcomeTxt $p))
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
        Line $col ("CLOSE {0} in={1} out={2} qty={3} {4}  {5} [{6}]  scanner free cash `${7}" -f $t.market_id, $t.entry_price, $t.exit_price, $t.quantity, (MoneyTxt $t.pnl), (StakeTxt $t), $t.exit_reason, (BalTxt $nb.book.balance))
      }
    }

    # BALANCE TRUTH: a null balance is UNKNOWN, not $0.00.
    # CHATTER REMOVED (operator order 2026-11-30): "BAL(scanner, spendable) $201.35 -> $196.75
    # (realized $-32.61) ... can be deleted and have a line added to the hourly to show change in
    # balance instead." This block used to print a BALANCE notice the first time it saw a balance and
    # a BAL(...) line on every move of five cents or more. Both are gone. The live stream now carries
    # only money MOVES - and every CLOSE line already ends with "scanner free cash $X" - while the
    # balance level and its change since the last report print in the hourly block, once.
    # The identity the old line existed to explain (spendable = closed balance minus the cost of open
    # positions, which is why it never matched the dashboard's CLOSED balance) is named on the hourly
    # line and asserted by tools/reconcile.js.
    $balRaw = $nb.book.balance
    if ($null -ne $balRaw) {
      $bal = [double]$balRaw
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
        Line $col ("LANE CLOSE [{0}] {1} {2} in={3} out={4} qty={5} {6}  {7} [{8}]" -f $t.strategy, $t.market_id, $t.side, $t.entry_price, $t.exit_price, $t.quantity, (MoneyTxt $t.pnl), (StakeTxt $t), $t.exit_reason)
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
          Line 'DarkMagenta' ("SHADOW OPEN {0} {1} @{2} claimed={3} adj={4} {5} [{6}]" -f $e.market_id, $e.side, $e.price, $e.claimed, $e.adjusted, (OutcomeTxt ([pscustomobject]@{ quantity = 1; entry_price = $e.price; cost = $e.price })), $e.strategy)
        } else {
          # VERDICT FROM THE OUTCOME FIELD THAT ACTUALLY EXISTS (2026-11-29).
          # server.js emits `outcome: exit_price > 0` - a BOOLEAN. The old line tested
          # `-eq 'WIN'`, which was only ever true through PowerShell coercing the
          # non-empty string 'WIN' to $true, and it then treated EVERYTHING else as
          # "not a win". Two lies came out of one line:
          #   1. a LOSING shadow printed WHITE - the operator saw them: "these tape
          #      white losses ... should be red now". Wins were green, losses were the
          #      same colour as the hourly banner.
          #   2. the label was `if ($e.outcome) {..} else {'SWEPT'}`, and a loss is
          #      `false`, so a losing row WITH a recorded pnl was printed as "SWEPT" -
          #      which this tape defines as "market closed, NO RECORDED RESULT". The
          #      tape was reporting an unknown where it had a number.
          # COLOUR LAW 2026-11-29: red is money lost, here as everywhere. White survives
          # only for a row that genuinely has no result, which is the one honest white.
          # MONEY IS THE TIEBREAKER: a settled row carrying a pnl is not "swept" whatever
          # the verdict field says, so pnl decides whenever the field is absent.
          $isWin  = (($e.outcome -is [bool]) -and $e.outcome) -or ("$($e.outcome)" -eq 'WIN')
          $isLoss = (($e.outcome -is [bool]) -and (-not $e.outcome)) -or ("$($e.outcome)" -eq 'LOSS')
          if (-not $isWin -and -not $isLoss -and $null -ne $e.pnl) {
            if ([double]$e.pnl -gt 0) { $isWin = $true } elseif ([double]$e.pnl -lt 0) { $isLoss = $true }
          }
          $outTxt = if ($isWin) { 'WIN' } elseif ($isLoss) { 'LOSS' } else { 'SWEPT' }
          # The money, per contract - a shadow is a ONE-CONTRACT observation - and the stake with
          # it, so "+$0.24/ct" is readable as the return on the $0.76 that was at risk rather than
          # as a bare number.
          $shadowTxt = "SHADOW {0} {1} {2} @{3} {4}  (1 ctr, stake `${3}) [{5}]" -f $outTxt, $e.market_id, $e.side, $e.price, (MoneyTxt $e.pnl $true), $e.strategy
          $scol = if ($isWin) { 'Green' } elseif ($isLoss) { 'Red' } else { 'White' }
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
    $script:snapFail = 0
  } else {
    # ONE failed poll is not a sick server (a 5s boot window or a single 429 makes
    # one). Require two consecutive failures and name the reason.
    $script:snapFail = [int]$script:snapFail + 1
    if ($script:snapFail -ge 2) {
      if (Test-PortRefused $Cfg.Port) {
        Line 'Magenta' 'SERVER DOWN (port refused) - watchdog should restore within 60s'
      } elseif ($script:lastHttpErr -match '429') {
        Line 'DarkYellow' 'CLIENT THROTTLED (HTTP 429) - the SERVER is up; this poll was rate-limited'
      } else {
        Line 'DarkYellow' ('SERVER SLOW (' + $script:lastHttpErr + ') - port listening, retrying next pass')
      }
      $script:snapFail = 0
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
    $totPnl = if ($null -ne $lastPnl -and $null -ne $lastLanePnl) { [Math]::Round($lastPnl + $lastLanePnl, 2) } else { '?' }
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
      # GREEN/RED ARE RESERVED FOR MONEY (operator 2026-11-29: "make winning be green and
      # losing be red and these hourly lines anything else but those 2"). A status panel
      # that goes green when healthy makes green mean "healthy", and then a green win is
      # indistinguishable from a green diagnostic. Nominal = Cyan; warning = DarkYellow.
      $vcol = if ($warm.Count -eq 0) { 'DarkYellow' } elseif ($over.Count -gt $okBk.Count) { 'DarkYellow' } else { 'Cyan' }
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
      # Positive measured EV is NOMINAL, not "won" - Cyan, never green (see the colour law
      # above the VACCINE line). DarkYellow = negative or not yet measured.
      $hcol = if ($null -eq $ev) { 'DarkYellow' } elseif ([double]$ev -gt 0) { 'Cyan' } else { 'DarkYellow' }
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
      # Proven strategies = a healthy diagnostic, not a win: Cyan, never green.
      $bcol = if ($provenN -gt 0) { 'Cyan' } else { 'DarkYellow' }
      HourLine $bcol ("BACKTEST {0} ({1}d, {2} strategies) | {3}" -f $bt.generated_at, $bt.window.days, @($bt.strategies).Count, $vcount)
    }
    $btLog = Join-Path (Join-Path (Split-Path $PSScriptRoot -Parent) 'Kai-Mirror') 'backtest_progress.log'
    if (Test-Path -LiteralPath $btLog) {
      $btAge = ((Get-Date) - (Get-Item -LiteralPath $btLog).LastWriteTime).TotalMinutes
      if ($btAge -lt 10) { HourLine 'DarkCyan' ("BACKTEST RUNNING: {0}" -f (Get-Content -LiteralPath $btLog -Tail 1)) }
    }
    # BALANCE CHANGE SINCE THE LAST HOURLY (operator order 2026-11-30). This is the line that
    # replaced the deleted live BAL(scanner, spendable) chatter - same information, once an hour
    # instead of on every five-cent move. Green/Red is the tape's money law: a balance move IS money,
    # so this line may use them; every other hourly line is diagnostic and stays Cyan/DarkYellow.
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
    HourLine 'DarkCyan' ("PULSE alive | bal `${0} | scanner `${1} (n={2}) | lanes `${3} (n={4}) | TOTAL `${5} | lanes {6} on | uptime {7}m | boots {8}" -f (BalTxt $lastBal), (BalTxt $lastPnl), ($(if ($nb) { $nb.book.entries } else { '?' })), (BalTxt $lastLanePnl), $lastLaneCount, $totPnl, $lanesOn, [int]($lastUptime/60), $boots)

    # ---- FLUSH: one status block, once per hour - trades and shadow trades
    # printed above are live, chronological; only these status lines bunch. ----
    Line 'White' ("================ HOURLY REPORT {0}:00 ================" -f (Get-Date -Format 'HH'))
    foreach ($bl in $script:hourlyBuffer) { Line $bl.color $bl.text }
    Line 'White' ("================ end hourly report ================")
    $script:hourlyBuffer.Clear()
  }

  Start-Sleep -Seconds 5
}
