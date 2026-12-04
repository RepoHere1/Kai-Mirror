# Kai-Mirror DRY Server - Persistent Background Launcher (portable: repo = script dir)
$repo = $PSScriptRoot
$serverPath = Join-Path $repo 'server.js'
$outLog = Join-Path $repo 'server-out.log'
$errLog = Join-Path $repo 'server-err.log'
$port = 8787

# SHARED-KEY THROTTLE (2026-12-03). The DRY and LIVE books use the SAME Kalshi API key
# (dc817127-...), and both were pacing at the default 200 tps x 0.25 = 50 req/s. Together
# they blew the account's limit: measured the same day, DRY had made 67,465 requests with
# 437 rate-limit trips, while LIVE was getting HTTP 429 on 126 /portfolio/balance and 20
# /portfolio/positions reads in one hour - every one of those is a real order that could
# not be sized. The paper book's fills are simulated, so it does not need 50 req/s. 40 tps
# x 0.25 safety = 10 req/s, which leaves the key's budget to the book spending real money.
# THE PERMANENT FIX is a second Kalshi key for the paper book; until the operator creates
# one, this throttle is what keeps LIVE able to read its own balance.
# RE-MEASURED (2026-12-04) - and the measurement inverted the previous conclusion.
# Straight from this key's own 429 headers: x-ratelimit-limit=600, x-ratelimit-cost=50 and
# x-ratelimit-reset=2.84 for a 50-token read => the account refills ~17.6 read tokens/s, NOT the
# 200/s that was assumed from /account/limits. At the old 10 t/s (40 x 0.25) a single filtered
# /markets read (50 tokens) still ate five seconds of budget, and at 30 t/s the book 429'd
# itself instantly (spent 3,190 tokens in 170s with bucket remaining=0).
# The lesson: the read budget cannot be raised by asking for more rate - it is ~17.6 t/s for the
# whole account, shared with the LIVE book that spends real money. So DRY fixes the DEMAND side
# instead (server.js markDryPositions now marks only the 8 nearest-to-close tickers per pass,
# 1,550 -> 400 tokens per cycle) and paces at 15 t/s with a one-ladder bucket, leaving ~2.6 t/s
# of headroom for LIVE's balance and position reads.
$env:KAI_KALSHI_TPS = '60'
$env:KAI_KALSHI_BUCKET = '240'

# Kill any existing node on this port
$existing = netstat -ano | Select-String ":$port "
if ($existing) {
    $foundPids = $existing | ForEach-Object { ($_ -split '\s+')[-1] } | Sort-Object -Unique
    foreach ($foundPid in $foundPids) {
        if ($foundPid -ne '0') { taskkill /F /PID $foundPid 2>$null }
    }
    Start-Sleep 1
}

# Start server with redirected I/O (use separate files for stdout/stderr)
# 2026-11-07: --max-old-space-size=4096 after LIVE OOMed at the 2GB default cap
# 2026-11-10: 4096 -> 1536 (mirror). The 7.9GB box hit commit famine at 14:36
# (explorer.exe 4.2GB + chrome 2.5GB + cline 2.3GB) and BOTH books stalled
# (mirror loop_lag 74.7s, LIVE 6.9s). A 4096 ceiling per server is an 8GB
# promise on an 8GB box; measured mirror peak is 93MB heap after the 5555-row
# calibration backfill. 1536 = 16x headroom, bounded promise. LIVE: 1024.
# (heap-out-of-memory native crash ~51min after boot during the Kalshi REST outage).
$process = Start-Process node -ArgumentList '--max-old-space-size=1536',"`"$serverPath`"" -WorkingDirectory $repo -RedirectStandardOutput $outLog -RedirectStandardError $errLog -PassThru -WindowStyle Hidden

Write-Host "Kai-Mirror DRY started (PID: $($process.Id)) on port $port"
Write-Host "Stdout: $outLog"
Write-Host "Stderr: $errLog"
$process.Id | Out-File (Join-Path $repo 'server.pid') -Encoding ascii

# Verify it's up
Start-Sleep 3
for ($i=0; $i -lt 10; $i++) {
    try {
        $resp = Invoke-WebRequest -Uri "http://127.0.0.1:$port/api/health" -TimeoutSec 2 -UseBasicParsing
        if ($resp.StatusCode -eq 200) {
            Write-Host "[OK] Server healthy on port $port"
            exit 0
        }
    } catch { }
    Start-Sleep 1
}
Write-Warning "Server may not be fully ready yet"