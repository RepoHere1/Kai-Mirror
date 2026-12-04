# KAI-MIRROR / KAI-LIVE - MASTER TRACKER

**Last Updated:** 2026-10-29
**Purpose:** Single source of truth for what's built, what's working, and what's next. Use this to resume after any context loss.

> **WIN RATE 1 (2026-11-29) — READ `WIN_RATE_1.md` IN THE REPO ROOT BEFORE CHANGING ANY
> LANE THRESHOLD.** The DRY book reached 85 settled at **78.8%** (+$11.99, 872 contracts,
> 1.38c/contract) and the doctrine that produced it is now frozen: the **lottery lane is
> the whole engine** (71 of 83 trades, all the profit) selling **NO at 0.72-0.90** — the
> prices `BAND_POLICY` forbids the main lanes — on rungs **not near the money** (`min_z 0.5`,
> because sigma and price are INVERSE and a 2-sigma rung is the 0.95+ overweight zone),
> gated on the **VACCINE** (measured price-zone expectancy >= 2c), with 1.8x vol pessimism,
> 10s feed tolerance, a 6h rung cooldown and bankroll-% sizing. **The law: for a NO buy at
> price p, EV > 0 only when win rate > p** — entry 0.60-0.80 is +$16.40 while 0.80-1.00 is
> -$10.59 at nearly the *same* win rate. All eight thresholds are pinned in
> `tools/check-server.js`. Same pass: the tape's red now means money LOST and nothing else
> (a negative EV reading, a calibration warning and a HALTED lane were all red; a halted
> lane is the safety system *working*), the Certainty Scan panel stopped painting the
> `z_survivors` **array** into a stat cell (it was dumping a bare ticker list) and now says
> *why* nothing was chosen, and the ledger's `cents_per_contract` was made internally
> reproducible (it printed 1.37c while its own published P&L implied 1.38c). Kalshi's
> **official MCP** (`https://api.elections.kalshi.com/mcp`, 22 tools, verified live) is now
> wired in `.kilo/kilo.jsonc`.

> **LEDGER METRIC FIX (2026-11-29):** the Live settlement ledger's "¢/contract" tile was
> dividing P&L by the number of TRADES, not contracts, and was labelled per-contract —
> showing **+52.28c where the truth was +4.86c** (53 trades / 570 contracts, 10.8x
> overstated). Fixed, and the tile now prints its own denominator so it is auditable.
> Same pass: the "ANALYSIS OF" panel and the whole `/api/monitoring` panel were computed
> from the empty LANES book instead of the union ledger (they reported 0 trades / $0.00
> and blank tables beside a ledger showing 53 / $27.71); dead helpers that could only
> ever return zero (`dryFillsList`/`dryCurve`/`dryTrades`, the `live_*` card fields) and
> a dead `dryBookPayload()` labelled "DRY account - real money" were deleted; and
> `/api/shadow`'s mislabelled `cents_per_contract` (really per-row) was renamed. New
> `check-server` invariants recompute the per-contract figure from the raw contract
> count and force the analysis/monitoring panels to agree with the ledger. 44/44.
>
> **429 PROBLEM SOLVED (2026-11-29) — it was never the rate limit.** The pacer was
> within budget yet the breaker tripped ~27 times per 32 min. Per-route token
> telemetry (`/api/health -> kalshi_rate.pacer.by_route`) found FOUR consumers nobody
> had measured: `fetchOptionsChain` re-fetching each running lane's series on its own
> 5s cache (~90 tokens/s — the entire budget, and pure duplication of what
> `activeQuote` already fetched in the same tick), the `series_kind` discovery sweep
> (~66 tokens/s at a 30s cadence for "within minutes" detection), TWO canon cache keys
> per series (the same 50-token fetch twice), and `quoteForTicker` on a 2s TTL. Also
> closed: the pacer's bypass hole (38 requests had gone out UNPAID), two full-size
> pacer buckets for one real account budget, and a breaker recovery that turned a 3s
> collision into an 80s outage (now uses Kalshi's own `x-ratelimit-reset`; cooloffs are
> 3s -> 6s -> 12s, then it closes). Result: steady spend **85 -> 2.26 tokens/s**, trips
> **0**, overruns **0**, bucket full. Isolation proof: with the mirror stopped, 3 req/s
> (150 tokens/s) succeeded 21/21 — the key was never the problem. Detail: HANDOFF.md
> 2026-11-29 08:45Z addendum.
>
> **DASHBOARD TRUTH AUDIT (2026-11-29):** `dry-home.html` no longer carries ANY data.
> It shipped hardcoded win rates, a fabricated calibration table, ~30 invented
> trades, a fake `$480.76` equity, a frozen October date, a data-inventory panel
> naming six tables that do not exist in this DB, and **31KB of pasted Python log
> output from another project**. All removed; every number is painted from the API,
> and an unknown value renders as an em dash. Server-side: `win_rate` is `null` (not
> `0`) with no sample, `/api/recent-trades` now serves the UNION ledger (it used to
> serve lanes only and disagree with the ledger above it), `/api/calibration` returns
> percentages not fractions, the AI monitoring payload no longer hardcodes
> `win_rate: 0, pnl: 0`, and `ai_cost_today` is real. Three dead endpoints the page
> called (`/api/analysis`, `/api/trades/rtf`) now exist, plus a new real
> `/api/inventory`. `check-server` grew six audits that fail the build if a value
> reappears in the markup. Full detail: HANDOFF.md 2026-11-29 addendum.
>
> **429 BREAKER FIXED (2026-11-28, permanent):** Kalshi market reads are now
> **AUTHENTICATED**. The account's Read bucket refills 200 tokens/s (bucket 600)
> and `/markets` costs **50 tokens, not the documented 10**, so ladder reads
> sustain only **4 req/s** — signing moved us out of the much lower
> unauthenticated per-IP tier, and a **token-weighted pacer** (0.4 x 200 = 80
> tokens/s, ~1.6 fetches/s) now keeps us arithmetically under budget. Plus
> single-flight cache joins and canonical `series:limit` keys (4 -> 2). Result:
> **8-13 breaker trips per 30s -> 1 trip in 177s**, lanes quote again,
> check-server 29/29. Full detail, knobs and the `_last_429` forensics hook:
> HANDOFF.md 2026-11-28 addendum.


> **RETIREMENT NOTE (2026-11-26/27):** The **ALL NO MARKETS** lane, its page
> (`all-no-markets.html`), its scanner and its `/api/no-lanes/*` endpoints were
> surgically removed per operator order. Its winning rules were mined into the
> per-lane band policy and the neutral scanner book (certainty/sniper/lottery).
> ALL NO mentions below are retained as HISTORICAL RECORD only and no longer
> describe live code.

---

## * REPOSITORY STRUCTURE

```
C:\Users\Device\GitReposMine\Kai-Mirror\          # DRY server (port 8787)
|-- server.js                       # Main DRY server (~2715 lines)
|-- brain_dry.js                    # DRY brain (ensemble + 12 signals)
|-- kalshi.js                       # Kalshi HTTP client
|-- kalshi_ws.js                    # Kalshi WebSocket client
|-- coinbase_ws.js                  # Coinbase WebSocket client (authenticated)
|-- kilo.js                         # Kilo AI Gateway client
|-- index.html                      # DRY dashboard
|-- (all-no-markets.html retired 2026-11-26 - see RETIREMENT NOTE)
|-- kai.ps1                         # DRY control script
|-- kai.cmd                         # DRY shortcut
|-- state.json                      # Persisted state (all lanes, books)
|-- Dockerfile                      # Railway deployment
|-- railway.json                    # Railway config
|-- .env                            # Credentials (live/demo keys, Coinbase, Kilo)
|-- package.json / node_modules

C:\Users\Device\GitReposMine\Kai-LIVE\            # LIVE server (port 8788)
|-- server.js                       # Main LIVE server (~2700 lines)
|-- brain_live.js                   # LIVE brain (different weights, 12 signals)
|-- kalshi.js                       # Kalshi HTTP client
|-- kalshi_ws.js                    # Kalshi WebSocket client
|-- coinbase_ws.js                  # Coinbase WebSocket client (authenticated)
|-- kilo.js                         # Kilo AI Gateway client
|-- live-home.html                  # LIVE dashboard
|-- (all-no-markets.html retired 2026-11-26 - see RETIREMENT NOTE)
|-- kai-live.ps1                    # LIVE control script
|-- kai.ps1                         # LIVE shortcut
|-- state.json                      # Persisted state
|-- Dockerfile                      # Railway deployment
|-- railway.json                    # Railway config
|-- .env                            # Credentials (live/demo keys, Coinbase, Kilo)
|-- package.json / node_modules
```

---

## [OK] WHAT'S BUILT & WORKING (HARD INFRASTRUCTURE)

### **Operator Law - Hard-Coded & Enforced**
| Location | Enforcement |
|----------|-------------|
| `server.js:1767-1768` (DRY) / `1829-1830` (LIVE) | Boot: `OPERATOR_LAW.assertNoSupervisor()` + `enforce('boot')` |
| `server.js:1342` (DRY) / `1402` (LIVE) | Toggle endpoint: only writer of `ls.running` |
| `server.js:573` (DRY) / `660` (LIVE) | Engine tick: mid-tick stop is absolute |
| Global `OPERATOR_LAW` object | Forbidden patterns: `supervisor`, `auto.start`, `auto.restart`, `keep.alive`, `watchdog`, `resurrect`, `reenable` |

**Result:** Button push = immediate absolute law. No supervisor, no auto-start, no auto-restart, no resurrection. Lane stays exactly as operator set it forever.

### **Single-Button Toggle (Both Dashboards)**
- Buttons: `<button id="btn-{name}" onclick="toggleStrategy('{name}')">Stop</button>`
- `paintNow()` paints intent instantly -> fetch -> server applies synchronously -> returns `{law: "OPERATOR_LAW_ENFORCED"}`
- On failure: reverts button, logs error to trade feed
- Verified: `curl` toggles return `running: true/false` + `law: "OPERATOR_LAW_ENFORCED"`

### **Bulk ON/OFF via Scripts**
```powershell
# DRY
.\kai.ps1 on    # starts all 9 lanes
.\kai.ps1 off   # stops all 9 lanes

# LIVE
.\kai-live.ps1 on
.\kai-live.ps1 off
```
Persists to `state.json` - survives server restart.

### **ALL NO MARKETS Engine (RETIRED 2026-11-26 - historical record)**
| Function | Purpose |
|----------|---------|
| `runAllNoEngine()` | Every 10s: scans `noBook()`, auto-enters top-K by edge (Kelly-sized, maker at bid) |
| `runAllNoExits()` | Every 5s: monitors open positions, exits on TP/SL/time-decay |
| `noBook()` | Returns NO-side recommendations with real BS fair value, edge, Kelly |
| `createAllNoEntry()` / `closeAllNoPosition()` | Entry/exit with balance tracking |
| `postAllNoOrder()` | LIVE mode: posts real Kalshi NO-side orders |

**Config (`ALL_NO_CONFIG`):**
```javascript
{
  scan_interval_ms: 10000,
  max_concurrent: 10,
  max_exposure_pct: 0.3,
  kelly_cap: 0.4,
  min_edge: 0.001,
  min_vol: 0.00005,
  max_gap: 0.015,
  maker_only: true,
  trail_pct: 0.5,
  max_hold_pct: 0.8,
  stop_loss_pct: 0.25,
  take_profit_mult: 2,
}
```

### **Lane Engine Upgrades (Both Servers)**
| Feature | Code Location |
|---------|---------------|
| Maker entry (use bid not ask) | `engineTick` line 628 (DRY) / 629 (LIVE) |
| Kelly sizing check | `engineTick` line 640-641 |
| Portfolio heat limit (30% max exposure) | `engineTick` line 636-638 |
| Regime filter (skip wide_spread, arbitrage) | `engineTick` line 622-624 |
| Max hold time (5 min default) | `engineTick` line 651-654 |
| Mid-tick operator stop guard | `engineTick` line 573 / 660 |
| **Trailing stops (50% profit lock)** | `engineTick` line 1156 (DRY) / 1026 (LIVE) |
| **Time-decay exit (80% tau)** | `engineTick` line 1149 (DRY) / 1019 (LIVE) |

### **Brain (Ensemble Signals) - 12 SIGNALS ACTIVE**
**Base 6 Signals (both `brain_dry.js` & `brain_live.js`):**
1. **Arbitrage** - risk-free when YES+NO < 1.0 (weight 1.0)
2. **Imbalance** - order book bid/ask size ratio (DRY 0.7 / LIVE 0.85)
3. **Volume** - volume spike momentum (DRY 0.6 / LIVE 0.75)
4. **Cross-Expiry** - per-minute cost across expirations (DRY 0.5 / LIVE 0.55)
5. **Whale** - follow large fills after 30s (DRY 0.3 / LIVE 0.55)
6. **Black-Scholes** - normal CDF fair value (DRY 0.15 / LIVE 0.2)

**Advanced 6 Signals (NEW - High Alpha):**
7. **Order Flow** - bid/ask size ratio + recent fill direction toxicity (DRY 0.65 / LIVE 0.85)
8. **Vol RP** - volatility risk premium: sell high-IV NO when realized < implied (DRY 0.55 / LIVE 0.7)
9. **Term Struct** - term structure arbitrage across expirations using BS fair (DRY 0.45 / LIVE 0.65)
10. **Funding Carry** - crypto carry: forward = spot * exp(r*tau) vs Kalshi price (DRY 0.5 / LIVE 0.6)
11. **Correlation Hedge** - portfolio heat: reduce size when BTC+ETH both signal same side (meta-signal)
12. **Settlement Alpha** - CF BRTI 60s TWAP vs Coinbase spot at settlement (DRY 0.7 / LIVE 0.8, final hour only)

**LIVE weights** emphasize real-time signals; de-emphasize slow/noisy ones.

### **Real BS Fair Value (Replaces 0.5 Prior)**
`noBook()` lines 1025-1030 (DRY) / 1080-1085 (LIVE):
```javascript
if (sp && Number.isFinite(sp.price) && q.strike != null && q.close_time) {
  const perSec = perSecondVol(lane.spot, 900);
  const tau = Math.max(0, (new Date(q.close_time).getTime() - Date.now()) / 1000);
  if (perSec && tau > 20) fair = 1 - normCdf(Math.log(sp.price / q.strike) / (perSec * Math.sqrt(tau)));
}
```

### **Kalshi WebSocket (Real-Time Data)**
- `kalshi_ws.js` in both folders - WebSocket client for markets/fills/orders
- Auto-reconnect, heartbeat, authentication
- Connected in `boot()` - subscribes to all lane series + fills + orders
- Updates `marketCache` with `source: 'ws'` for sub-second freshness

### **Coinbase WebSocket (Real-Time Spot) - NEW**
- `coinbase_ws.js` in both folders - HMAC-authenticated WebSocket client
- Channels: `ticker` for BTC-USD, ETH-USD, XRP-USD, HYPE-USD
- Connected in `boot()` - updates `spot` object in real-time
- Replaces 2s HTTP polling with sub-second spot prices

### **Runtime Config (Both Servers)**
```javascript
runtime: {
  clip: 5,
  min_edge: 0.001,
  max_price: 0.90,
  min_price: 0.05,
  take_profit: 0.90,
  stop_loss: 0.25,
  kelly_cap: 0.4,
  min_hold_sec: 30,
  entry_cooldown_sec: 60,
  max_hold_sec: 300,
  max_exposure_pct: 0.3,
  maker_only: true,
}
```

### **Dashboard Monitoring Panels (6 Panels) - NEW**
| Panel | Metrics | Endpoint |
|-------|---------|----------|
| Edge decay curve | edge at entry vs edge at exit per trade | `/api/monitoring` |
| Regime win rate | Win % by regime (arbitrage, high_vol, normal, etc.) | `/api/monitoring` |
| Signal attribution | Win % per signal source | `/api/monitoring` |
| Kelly efficiency | actual_return / kelly_return per trade | `/api/monitoring` |
| Execution quality | (fill - bid) / (ask - bid) - should be <= 0 for maker | `/api/monitoring` |
| ALL NO heatmap | Edge vs tau vs fair 3D surface | `/api/monitoring` |

### **Data Pipeline Upgrades - NEW**
| Upgrade | Implementation |
|---------|----------------|
| Options chain cache | `fetchOptionsChain(series)` - full chain per series (20 depths), 5s TTL |
| Settlement database | `state.settlement_db` - CF BRTI 60s TWAP proxy (Coinbase spot at settlement) |
| Fill quality tracker | `state.fill_quality_db` - tracks `(fill - bid) / (ask - bid)` at entry, maker <= 0 |

### **API Enhancements - NEW**
- **Rate limiting:** 120 req/min per IP (in-memory, skips health/static)
- **Webhooks:** CRUD at `/api/webhooks`, HMAC-signed payloads, fires on `trade_exit`

### **Railway Deployment Ready - NEW**
| Item | DRY (8787) | LIVE (8788) |
|------|-----------|-------------|
| Dockerfile | [OK] | [OK] |
| railway.json | [OK] | [OK] |
| Health check endpoint | [OK] `/api/health` | [OK] `/api/health` |
| Docker HEALTHCHECK | [OK] | [OK] |

### **Dashboard Buttons**
- All 9 lanes: `<button id="btn-{name}" onclick="toggleStrategy('{name}')">Stop</button>`
- `paintCards()` updates button text from snapshot (`Stop`/`Start`)
- Debug logging removed - clean production code

---

## * IMMEDIATE NEXT STEPS (NEW PRIORITIES)

### **1. Kalshi WebSocket Stabilization**
- Kalshi WS repeatedly disconnects (code 1006) - likely auth/permission issue
- Need to verify Kalshi WebSocket API permissions for market data channels

### **2. Performance Optimizations**
- DB indexing for trades/positions queries
- Connection pooling for Kalshi HTTP client
- Caching layer for frequently accessed endpoints

### **3. Testing & Validation**
- Unit tests for brain signals
- Integration tests for engine tick
- Backtesting framework for strategy validation

### **4. New Trading Strategies**
- Additional signal generators (funding rate arb, basis trading)
- Multi-venue arbitrage (Kalshi vs other prediction markets)
- Options Greeks-based signals

### **5. Operational Improvements**
- Structured logging (JSON) for observability
- Metrics export (Prometheus/Grafana)
- Alerting on critical failures

---

## * RESTART COMMANDS

```powershell
# DRY (port 8787)
cd C:\Users\Device\GitReposMine\Kai-Mirror
.\kai.ps1 start

# LIVE (port 8788)
cd C:\Users\Device\GitReposMine\Kai-LIVE
.\kai-live.ps1 start
```

**URLs:**
- DRY: `http://127.0.0.1:8787/`
- LIVE: `http://127.0.0.1:8788/`

---

## * HOW TO RESUME AFTER CONTEXT LOSS

1. **Read this file** - it's the single source of truth
2. **Check servers:** `curl http://127.0.0.1:8787/api/health` + `:8788/api/health`
3. **Verify buttons:** Open dashboard, click any "Stop" -> flips to "Start" instantly
4. **Check scanner book:** `curl http://127.0.0.1:8787/api/scanner-book`
5. **Check monitoring:** `curl http://127.0.0.1:8787/api/monitoring`

---

## * KEY FILES FOR NEXT WORK

| Task | DRY File | LIVE File |
|------|----------|-----------|
| Kalshi WS fix | `kalshi_ws.js` + `server.js` boot() | same |
| Performance | `server.js`, `kalshi.js` | same |
| Testing | new `test/` folder | same |
| New strategies | `brain_dry.js` | `brain_live.js` |
| Observability | `server.js` logging | same |

---

**This file = your recovery point. Everything in [OK] is done. Everything in * is next. No guessing needed.**
---

## 2026-11-03 THE REAL REASON FOR THE LOSSES: THE MODEL WAS SELLING A FAKE EDGE

Calibration of claimed fair vs ACTUAL Kalshi settlement (LIVE trades):
  claimed fair 0.50-0.55  n=11  actual win 36.4%  (model 15 pts overconfident)
  claimed fair 0.55-0.60  n=8   actual win  0.0%  (pure fiction)
  claimed fair 0.60-0.65  n=13  actual win 69.2%  (honest)
  claimed fair 0.65-0.70  n=60  actual win 61.7%  (honest)
  claimed fair 0.70-0.80  n=38  actual win 71.1%  (honest)
The cheap entries on the tape (in=0.39 fair=0.55) live in the zone where the
gaussian digital model is demonstrably wrong. min_fair 0.58 let them through.

P&L BY PRICE PAID (settled trades, LIVE's real fee 1.15c/contract, held to settle):
  p<.40    n=19  win 21.1% vs 31.5% breakeven -> -$25.69   <- ALL OF THE LOSS
  .40-.50  n=16  win 50.0% vs 46.3%            ->  +$5.19
  .50-.60  n=39  win 71.8% vs 55.4%            -> +$43.99
  .60-.70  n=5   win 80.0% vs 61.1%            ->  +$5.66
LIVE lifetime -$29.46; the sub-40c population alone was -$25.69 of it.
Everything bought above 45c has been positive.

GATE CHOSEN BY COUNTERFACTUAL (hold-to-settle, real fees, LIVE history):
  NOW  .45/.65 fair>=.58 edge<=.18  n=70  win 67.1%  +$47.78
  G    .50/.70 fair>=.62 edge<=.30  n=85  win 70.6%  +$61.28   <- APPLIED
Applied via POST /api/config (RUNTIME - lives in state.json, not git):
  min_entry_price 0.50, max_no_price 0.70, max_yes_price 0.70,
  min_fair 0.62, max_edge 0.30, brain_max_price 0.70

WHY DRY LOOKED PROFITABLE WHILE LIVE LOST - two structural lies in the lab:
  1) FEES. DRY booked 1.75% of exit proceeds only (avg 0.60c/contract). LIVE
     actually pays 1.15c/contract; Kalshi's rule is 0.07*p*(1-p) per contract
     on BOTH legs. FIXED in Kai-Mirror (entry + exit legs, real formula).
  2) FILL REALISM. The paper book credits every resting bid as filled. Real
     post-only bids fill mostly on adverse moves - which is why LIVE's cheap
     entries won 21% while DRY's won 51% in the SAME band. NOT modelled yet;
     it is the next honesty fix for the lab.

STATUS: LIVE gate live (floor .50 caps .70 fair .62), 0 open positions,
crash.log witnessing on both servers (it recorded DRY's 04:09 restart).
n=85 is still small - this gate is evidence-backed, not a promise.
## Addendum 2026-11-03 late: fill_sim is LIVE in the lab, with corrections

- /api/fill-realism reports intents, filled, unfilled, fill_rate, adverse_pct,
  avg_wait_ms; counters persist in state.fill_realism. Logs: sim_intent,
  sim_fill (with adverse flag and the print that hit us), sim_unfilled (reason).
- Crossing direction is side-aware because Kalshi prints in YES cents: a YES bid
  fills on a print <= our level; a NO bid fills on a print >= 1 - our level.
  (My first version had this backwards and produced a fake 0% fill rate.)
- A volume baseline is taken on the intent's FIRST observed quote, so a fill can
  never be proved by volume that already existed when the intent was created.
- First measurement under the corrected rule: 6 intents, 1 fill, and that fill
  was ADVERSE (100%) - the bid was hit because the market had moved through us.
- Confidence ceiling: LIVE enforces fair 0.62-0.75; DRY leaves the ceiling OFF so
  the lab keeps logging the loud-claim zone that calibration proved is fiction.
- Lab totals are still not evidence: fills are now honest, but queue position is
  still approximated (we assume we were next in line at our level).
## 2026-11-03 CRASH/BOOT ROOT CAUSE FIX (found, fixed, and TESTED - not theory)

What actually killed the servers (the "SERVER DOWN / boots 23 / lanes 0 on" tape):
  1. watchdog.ps1 probed /api/health with a 3 SECOND timeout. A merely SLOW
     server read as DOWN -> kctl restart -> taskkill /F = SIGKILL. SIGKILL runs
     no handler, so there was NO crash.log entry, and it could tear state.json.
  2. save() used a raw writeFileSync, so a kill mid-write left a corrupt file.
  3. loadState() swallowed the parse error and returned defaultState(), so the
     next boot silently ran on DEFAULT risk: 9 lanes -> 0, and the price floor,
     fair floor, clip and exposure cap were all gone. That is "lanes 0 on".
  The watchdog was not saving the machine, it was disarming it.

The permanent fix (both repos, every point verified by test):
  * state.json is written ATOMICALLY (temp -> fsync -> rename); a rolling
    state.backup.json keeps the last known good copy.
  * loadState(): primary -> backup -> FAIL CLOSED. If neither parses, the server
    boots with safe_mode=true, every lane off, and NO trading (LIVE order
    placement is hard-blocked in kalshi.js placeOrderV2), and it says so in
    /api/health (safe_mode, state_source) and in crash.log (BOOT ...).
  * config.json (NEW, version controlled) holds the operator risk gates and is
    overlaid on state at every boot, so a torn or deleted state file can never
    loosen the gates. Edit config.json, commit, restart.
  * POST /api/shutdown flushes state atomically and exits cleanly. kctl.ps1 now
    stops servers GRACEFULLY first and force-kills only as a fallback; it also
    rotates server.log/server.err, because a log still held by a dying process
    silently killed the new child with an empty error log.
  * watchdog.ps1 v2: a TCP REFUSED means down; a LISTENING but slow server is
    alive and is NEVER killed; two consecutive refusals before acting; 5 min
    cooldown; graceful stop. It never touches lane flags.
  * crash.log: every line now carries its PID, the exit handler records the
    STACK that ended the process, and the witness is registered at the very top
    of the module so an early boot failure cannot escape unrecorded.
  * ops/watchdog.ps1 and ops/kctl.ps1 are now in git (they used to live only
    in Temp, where a cleanup would have silently removed the fix).

TESTED by deliberately corrupting state.json: it recovered from the backup with
all 9 lanes and all gates intact (source=backup); with BOTH copies destroyed it
came up in safe_mode with trading blocked (source=none) instead of trading on
defaults - and it stayed up for inspection rather than vanishing.

## 2026-11-03 DATA FACTS LAYER (verdict before action + evidence ledger)

THE LIE IT KILLS: a quote payload is a mash of fields fetched at different
moments - a STATIC REST market record plus a live book that arrives separately
over the WebSocket - and the model then adds a probability on top. When those
pieces disagreed, nothing told the machine, so it traded anyway. Worse, the
stream layer silently fell back to the static REST snapshot whenever the live
tick was older than FRESH_MS: that is how stale prices reached the engine.

THE PERMANENT FIX (both repos):
  * data_facts.js verifies EVERY observation before the machine may act on it,
    and REFUSES it if it fails:
      CONSISTENT  yes_bid + no_ask <= 1+tick and no_bid + yes_ask <= 1+tick.
                  A violation proves the payload mixes two different snapshots.
      PRICED      every price inside the exchange band. Dead ladder strikes
                  (0 / 0.01) are refused, not treated as a 0 price.
      PRINTED     a last print AND a volume must both exist, with the SOURCE
                  recorded: a print off the live tape beats a REST snapshot.
      SPREAD      the touch is neither zero-width nor absurdly wide.
      SKEW        the YES-implied mid and the NO-implied mid must agree.
      FRESH       measured against the LIVE tick, not against the static
                  market record: no live tick for 15s, or an unchanged REST
                  book for over 2 minutes, is stale and refused.
  * quote_stream.js now overlays the LATEST known book even when the tick is
    old (the REST record is static, so the newest tick is strictly better
    information) and stamps live_tick_at / live_print / live_volume onto the
    quote. The real trade-tape print now also reaches q.last, so the fill
    simulator proves fills against tape prints rather than a REST snapshot.
  * The verdict is made AT THE MOMENT OF THE DECISION, on exactly the prices
    that would be traded: the scanner re-applies the live book and re-verifies
    before it considers a market. A verdict computed at fetch time and used
    30s later is not a verdict, it is a rumour.
  * Every observation is written to facts.db with its source, timestamp and
    verdict, so any decision can be replayed later: "what did the machine
    actually know when it clicked?".
  * New endpoints: /api/data-health (verdict counts, refusal reasons, live
    coverage) and /api/facts?minutes=N (the ledger itself).
  * The market-implied probability (the mid of the REAL touch) is exported as
    implied_yes - the only probability that is a fact rather than a model
    output, and the anchor the machine must be measured against.

MEASURED AFTER THE CHANGE: the good facts are all `kalshi:ws` with ages of
0.4-1.6 SECONDS (real live books: BTC 0.72/0.73, ETH 0.66/0.67, XRP
0.60/0.61, HYPE 0.36/0.37 with real volume), while dead ladders, zero-width
books and stale books are refused by name. The engine did not stop trading:
DRY maker intents kept advancing, which is the proof that the gate refuses
BAD data without refusing the good stuff.

## 2026-11-03 WATCHDOG/KCTL v4 - the recovery loop was BLIND

The v2/v3 watchdog looked responsible but could not do its one job. Its
liveness test opened an async TCP connect and treated "the wait handle did
not signal within 2s" as ALIVE. On Windows a REFUSED loopback connect does NOT
signal that handle either (the fault only becomes visible when you call
EndConnect), so a dead server was reported as "slow but alive" - forever.
Verified on this machine: with DRY hard-killed, the v3 watchdog logged
"mirror=up" every minute for ten minutes. The same bug lived in kctl, so
every stop fell through to the FORCE path - it even reported "graceful
shutdown did not respond" when the graceful shutdown had worked. Force-kill
is what tore state files and disarmed the machine.

v4:
  * DEAD means an explicit ConnectionRefused (SocketErrorCode). A timeout, a
    slow answer or any unknown error means ALIVE - a slow server is NEVER
    killed. That keeps the "do not kill healthy servers" promise without
    blinding the watchdog.
  * HEARTBEAT every pass, so "it did nothing" can never be confused with "it
    never ran".
  * kctl starts the server DETACHED via Win32_Process.Create, so the new
    server cannot die with the shell that launched it, and kai.pid records the
    real NODE pid.

PROOF (controlled failure test, this machine, 2026-11-03):
  02:08:51  DRY hard-killed (SIGKILL: no shutdown, no crash.log exit line)
  02:15:57  watchdog v4: mirror CONNECTION REFUSED (strike 1/2)
  02:17:00  watchdog v4: mirror CONNECTION REFUSED (strike 2/2)
  02:17:02  watchdog v4: confirmed down - issuing GRACEFUL restart
  02:17:28  watchdog v4: mirror restart issued
  DRY back: boots=28, safe_mode=False, source=primary, ALL 9 LANES RUNNING and
  every risk gate intact (floor 0.50, caps 0.70, fair floor 0.62, edge 0.30,
  clip 3) - a hard death no longer disarms the machine.

WIN/LOSS MINING (2026-11-11, operator order "work on your winning losing
trades") - full ledger sliced by strategy/asset/price/edge/hour/era via
_probe_winloss.js (gitignored probe; re-run after more settles).

  POST-LAW SETTLED FACTS (all_no book n=309 settled + engine book n=415):
  * CERTAINTY is the best strategy on the books: 27 settled, 66.7% WR,
    +$6.59, avg +24.4c/contract. ACTION: certainty.max_concurrent 4 -> 8
    (hot-applied via POST /api/config; per-order size untouched - data-buy
    doctrine intact).
  * hyperliquid_1h_updown REFUTED: 0/6 lifetime; five YES "HYPE above 71.x"
    entries TODAY (03:11-14:02Z) all settled to zero, $-1.87, rode a one-way
    HYPE slide all day. Rehab can't catch it (n=5 too small). ACTION:
    operator-button stop via /api/strategy/toggle (OPERATOR_LAW_ENFORCED,
    running=false persisted; keepalive watchdog unaffected - the toggle's
    exterminator only kills legacy monitor.js supervisors).
  * Engine NO side carries the book: +$21.18 (n=369, 50.1%) vs YES +$0.68
    (n=46, 43.5%) - YES entries are noise, not bleed. Left running.
  * all_no price zones POST-law invert the old evidence-zone lore (old table
    was stop_loss-era contaminated): 0.6-0.7 NO entries 79.7% WR +$14.09
    (n=74) while 0.4-0.6 bleeds (-$11.24 / -$7.87). Claimed edge .10-.20 is
    fiction (-$10.03, 47.5%) - matches the vaccine's 11 overstated buckets.
    all_no stays entry-stopped (operator's maker-edge kill); shadows keep
    collecting. Evidence banked for any future re-arm debate.
  * Hour hole (all_no only): UTC h8-h9 (local midnight-1am) 0-35% WR,
    -$19.54 combined. Moot while all_no is stopped; recheck if re-armed.
  * Lane ladders, settled + last-48h: hyperliquid_updown (HYPE 15m) +$7.55
    (+$6.59 48h) and xrp_updown +$8.12 (+$5.36 48h) lead; btc_updown woke up
    (+$8.52 48h @58.9%); eth lanes recovering post-rehab-halt. REHAB halts
    (eth_updown, btc_1h_updown) stand - rehab owns those buttons.
  * Harvester: 16 filled, 0 settled - EV verdict pending; NO-bid shadows in
    the tape mostly settling WIN. No action until settles exist.

HYPERLIQUID_1H BRAIN REWIRE (2026-11-11, operator order: find the fundamental
flaw, rewire, re-arm). Diagnosis from the 6 losers walked through the code:

  * ROOT CAUSE - HORIZON BLINDNESS. brain_dry.fairValues drift mu comes from
    the last 20 spot ticks (~1-2 min, shrunk 0.5) + a perp tilt that LAGS
    price (positive funding in a grind-down tilts the model INTO the falling
    side). At 15m, drift ~ noise: the driftless gaussian is honest and the
    HYPE 15m sibling wins (+$7.55). At 1h+ on sigma*sqrt(tau), spot barely
    above strike still prices fairYes ~0.60 while the trend-aware market bids
    YES 0.30 - the model called that a 30c "edge" six times; the market was
    right 6/6. evaluate() picks the BEST-edge side, which in a trend is
    always the side the trend is killing (its bid collapsed) - a systematic
    trend-fader, hence 6/6 YES into a one-way slide.
  * AGGRAVATORS: no momentum confirmation on the lane path (the noBook
    2026-11-04 "losers were reversals" law never reached engineTick), maker
    bids resting 180s filled by adverse selection (FILLSIM fills when sellers
    punch through the bid), brand-new KXHYPE series = cold vaccine buckets
    (nothing settled to veto with), lane min_edge 0.0005 = no requirement.

  REWIRE (all four knobs keyed to the LANES registry entry - code-only, so
  state.json cannot shadow them, and every other lane is byte-identical):
    trendGate: true    - block YES when spot fell > 0.5*sigma*sqrt(win) over a
                         horizon-scaled window (25% of tau, clamped 1-15 min),
                         block NO on the mirror case. The transplanted noBook
                         law. server.js engineTick TREND GATE block.
    maxTauSec: 7200    - activeQuote never returns rungs >2h out (KXHYPE
                         lists 5-hour contracts; the old picker scored them).
    minEdgeFloor: 0.01 - real 1c edge minimum overrides the 0.05c config.
    makerTtlSec: 60    - resting bids die in 60s; a slide that starts
                         mid-rest cannot adversely fill a stale bid, and the
                         re-placed bid must re-pass the trend gate.

  RE-ARMED by express operator order (toggle running=true, law enforced).
  Proof of life, first ticks: picks the ~1h rung (inside tau cap), refuses
  it correctly - "probability floor (0.26 < 0.6)" on a below-strike rung the
  old brain would have bought. The verdict that matters: settled outcomes
  from here. node --check clean; server restarted (boots 139, primary,
  safe_mode false). LIVE twin untouched (book idle by law).

MORE GREEN (2026-11-11 evening, operator order "keep working on getting more
GREEN on the .\tapes"). Three moves, all evidence-first:

  * SHADOW-YES ACQUITTED (audit before surgery): the calibration ledger
    (trading.db, _probe_shadows.js) shows all_no YES shadows are the
    GREENEST slice (n=298, 60.4% wr, +$18.55) while the NO twin is net red
    (n=1053, 42.6%, -$5.06). The recent YES losses on the tape are noise in
    a winning slice - allow_yes stays TRUE. (Reverse conclusion of the
    hypothesis; counting first prevented cutting the best organ.)
  * BACKTEST V2 (strategies/near_expiry.js): parent near_expiry_certainty's
    own per-series table convicted KXHYPE-hourly (n=223, ev -0.037, -$8.20
    of the parent's -$8.94) + KXBTC15M/KXXRP15M; ETH15M/HYPE15M/BTCD/ETHD/
    XRPD were positive at avg <= 0.93. v2 = same rules + convicted-series
    exclusion + ask<=0.93 cap. Derived in-window - the strategy file carries
    the honesty note (hypothesis-grade PROVEN, live certainty lane is the
    out-of-sample test). Warm rerun launched (pid 12660, stdout ->
    backtest_progress.log so the tape's BACKTEST RUNNING line finally
    lights; window slid to Oct29->Nov12 = one fresh day beyond derivation).
    Tape BACKTEST line goes Green when >= 1 strategy is PROVEN
    (n>=50 && ev>0 && wilson_lo>avg_price).
  * HARVESTER ZOMBIE SWEEP (server.js): harvester positions settled ONLY
    via the status=open scan - markets finalizing during a scan gap/restart
    were never seen again (16 positions "open" forever, "settled 0",
    EV/contract n/a on the tape). New 60s sweep polls each open position's
    market directly (quoteForTicker, same truth source as the dry book's
    markDryPositions) and settles via HARVEST/CALIB.settleResult. First
    pass settled all 16: 6 wins, net -$0.88 (truth: Nov-10 daily NOs lost;
    the 15m fills mostly won). The harvester's hourly line now prints real
    EV/wr instead of n/a, and every future fill settles ~1min after
    finalize. Verdict before action, red included.

DEATH + AUTOPSY (2026-11-11 ~20:00, "you committed suicide again"): the
uncapped backtest (992s warm run) ran while the mirror was booting its
calibration backfills -> 7.9G box hit the commit limit -> mirror stalled,
keepalive relaunched 3x (boots 140->143) -> BOTH operator tape windows died
in the storm. The backtest itself survived and finished cleanly ("wrote
backtest_results.json in 992s"); the visible deaths were the tapes + the
boot churn. FIXES: (1) ops/backtest.ps1 launcher - heap-caps the backtest
at 1024MB (same law kctl applies to servers: mirror 1536/live 1024) and
tees stdout to backtest_progress.log; future backtests run through it.
(2) Both tapes relaunched detached (visible windows). Server stable since
20:00 (b143, vaccine READY, heap 43m, no strikes). Standing memory note:
chrome ~1.5G + 3 cline IDE procs ~2.5G commit are the resident pigs - my
own processes are the largest fixed cost on this box; run heavy jobs
sequentially, not during server boots.

  BACKTEST V2 VERDICT (the payoff line): near_expiry_certainty_v2 =
  UNPROVEN n=29 (wr 96.5%, ev +$0.076/trade, +$2.21). The 0.93 ask cap
  cut the sample below the n>=50 bar; series filter alone was n=88/ev
  +0.0436/wilson_lo 0.9209 vs avg 0.9234. Direction CONFIRMED positive,
  proof short on sample. Deliberate choice: NOT loosening the cap to
  0.94 just to flip the verdict - that is curve-fitting the bar. The
  window slides; more settled days at 0.93 either prove it honestly or
  kill it. Parent near_expiry_certainty confirmed LOSING (n=410, -$9.74)
  - KXHYPE-hourly conviction holds.

LANE WIN-RATE RECKONING (2026-11-11 night, operator order "deal with your
win rates"). _probe_lanewr.js mined the engine book per lane, whole-life
and post-law:

  * POST-LAW the book is genuinely green: btc_updown +$10.52/104 (53.8%),
    xrp_updown +$8.65/102, hyperliquid_updown +$8.72/60 (58.3%, best ev
    +14.5c), eth_1h_updown +$3.97/78, eth_updown +$2.04/45, xrp_1h_updown
    +$1.10/4 (thin, cheap, left alone). Keepers, untouched.
  * STOPPED: btc_1h_updown (KXBTCD daily) - the ONLY whole-life red lane
    (-$2.93/43, ev -6.8c; post-law +0.9c/36 = statistical zero, se~8c).
    Toggle /api/strategy/btc_1h_updown/toggle -> running=false (LAW
    ENFORCED), zero open positions, no restart. Its 1h-brain siblings on
    ETHD/XRPD print green, so this is a KXBTCD verdict, not a brain
    blanket-verdict. Lane can return with a proven brain (rewire playbook
    exists).
  * hyperliquid_1h_updown post-rewire first blood: 2 settles, net +$0.33
    (YES 0.32 won +$0.68; YES 0.35 lost -$0.35). Old brain's true record:
    -$1.87 on the 5 pre-rewire settles. Rewire verdict so far: alive, not
    bleeding. Stays on trial - settled outcomes decide.
  * Harvester left alone: n=16/- $0.88 is too thin for series surgery and
    state keeps stats only (no closed history). The zombie sweep makes
    every future settle count now.

  Running lanes after the reckoning: btc,eth,xrp_updown + eth,xrp_1h +
    hyperliquid + hyperliquid_1h + certainty (8-concurrent, green engine
    book). Stopped: btc_1h_updown, all_no_markets.

## 2026-11-15 WIN-RATE RECKONING #3 (operator: "green wins are doing better — increase your win rates even more")

Re-read the session memory (zxuh7 leaderboard doctrine: winners harvest the
EXTREMES, fees ~0 at 0.91-0.99, mid-book is the loser zone) and re-ran
_probe_winloss.js on the fresh settled book. The green held (certainty n=56
76.8% wr +$12.67, avg +22.6c/ct; last-48h certainty green on every asset;
0.6-0.7 entries 80.3% wr +$14.74; engine NO side +$38.62). Three convictions,
all executed same hour:

  * HARVESTER KILLED — its own settled record: n=348, 35.9% wr, -$33.02,
    EV -$0.095/ct. Its bids live exactly in the convicted 0.4-0.6 zone
    (price table: 0.4-0.5 -$4.93, 0.5-0.6 -$12.00). New operator button
    POST /api/harvester/toggle (lottery/arb precedent); enabled=false
    persisted. Open positions settle; stats banked for any re-arm debate.
  * UTC h8+h9 BLOCKED — the 11-11 hour hole reconfirmed after the lab
    re-arm: h9 0% wr -$15.25 (n=20), h8 33.3% -$4.87 (n=21). config.json
    trading_hours.blocked_utc [21,23] -> [8,9,21,23]; verified live via
    /api/config. Good hours [13,15,16,20] untouched (h15/h16 = 91.7/89.5%).
  * hyperliquid_1h_updown STOPPED (operator button, LAW ENFORCED) — the
    rewire trial failed: n=8 post-rewire, 12.5% wr, -$1.93; whole-life lane
    -$3.80. Worst engine lane; returns only with a proven brain.

  NOT done, deliberately: no good_utc widening (07Z/09Z "positive cells"
  were the detective's slice; the settled hour table convicts h9 at 0% —
  evidence over hope); certainty caps untouched ($1.05 extremes law);
  #5 post-resolution watcher and #8 parlay quoting remain the unbuilt
  leaderboard items. Boot 168, pid 5292. Git left for the operator ritual.

## 2026-11-15 THE 429 STORM, SOLVED FOREVER (operator: "find a way to solve this forever")

**Incident:** LIVE stalled ~04:45Z (watchdog reboot 05:31:52Z, boots 199); the certainty
lane's heartbeat froze at 04:17Z through the reboot while every other lane ticked.

**Root cause (three layers, all found in code):**
1. `kalshi.js raw()` answered a 429 by sleeping (retry-after, up to 4x5s) **while holding a
   THROTTLE slot** (maxConcurrent=3) — three throttled calls wedged the ENTIRE request
   pipeline, and the blind retries re-ignited the storm they were fleeing.
2. `server.js:4169` ran `runAllNoLive -> runAllNoBrainPass -> runCertaintyPass` as one
   serial await chain — a 429 wedge in the first starved certainty of every tick.
3. Mirror's dormant `portfolio()` twin can issue **9 signed LIVE-key reads per call**
   (4 shards x balance+positions + fills) — nothing calls it today, but any future
   caller would drain the LIVE key's budget from a second process.

**The fix (deployed to BOTH books):**
1. **429 CIRCUIT BREAKER** (`RATE_BREAKER` in both kalshi.js): first 429 opens a
   per-scope breaker — signed routes scope = the API KEY, public reads scope = the
   IP/base — with escalating jittered cooloff (10s -> 2x -> ... -> 5min ceiling).
   While open every caller fails FAST (no network, no throttle slot); negative caches
   absorb them; one probe after cooloff half-opens; success closes and resets.
   NO in-loop 429 retry exists anymore, anywhere.
2. **Scanner family decoupled** (LIVE server.js): `Promise.allSettled([runAllNoLive(),
   runAllNoBrainPass(), runCertaintyPass()])` — independent lanes get independent
   fates — plus a 90s pass deadline so a hung await can never pin the in-flight flag.
3. **LIVE-KEY QUARANTINE** (Mirror kalshi.js): `raw('live', '/portfolio/*')` throws —
   the dry book may never spend the real account's rate budget. Forever.
4. **Observability:** `rate_breaker` card live in LIVE `/api/health` (scope -> open/
   ms_left/trips/cooloff); `[rate-breaker]` lines in server.err on every trip/close.

**Existing armor kept (already correct):** computed cash ledger (anchor + money events,
REST only as validator), WS account stream (fills trigger re-reads; Kalshi WS v2 has NO
balance channel — verified 11-04, dormant handler auto-adopts if they ever add it),
throttle queue cap (OOM law), account watcher 10-min cadence + 15-min backoff.

**Validation:** offline regression test `Kai-LIVE/_test_breaker.js` — 7/7 PASS
(trip, zero-fetch fail-fast, snapshot, scope isolation, half-open recovery, escalation
ceiling, mirror quarantine). Live proof in server.err on deploy: boot burst tripped
public@external-api 5x (cooloff 10->160s), breaker contained it to one probe per
window, then CLOSED on recovery — the old code would have wedged the whole book.
Certainty + all_no now heartbeat in the same second (allSettled). LIVE boots=202
pid 1716, Mirror boot pid 2184, both 10/10 lanes ON.

**Files:** Kai-LIVE/kalshi.js (breaker + exports), Kai-LIVE/server.js (decouple,
90s deadline, health card), Kai-Mirror/kalshi.js (breaker + quarantine + exports),
Kai-LIVE/_test_breaker.js (permanent regression test). Git left for the operator ritual.

## 2026-11-15 EVIDENCE FLIP: THE ENGINE WAS BANNED FROM ITS OWN WINNER BAND (operator: "make FUCKING WINNING TRADES NOW")

**The illogic found:** every engine lane's entry band was 0.30-0.50 — the zone the settled
ledger has CONVICTED (0.4-0.5: 45.1% wr -$4.93 n=144; 0.5-0.6: 46.7% wr -$12.00 n=75) —
while the greenest band on the book, 0.60-0.70 (80.3% wr, +$14.74, +0.194/ct, n=76),
was hard-blocked. All night the lanes skipped live quotes at 0.62/0.63/0.76 "in blocked
band". The band came from the 2026-11-04 evidence zone (n=1983, "<$0.50 +$132") — correct
then, REVERSED by fresh settles now. EXPERIENCE -> LEARN -> ADAPT.

**The trap (three layers, all had to move):** the band lived in (1) lane defaults in
server.js code, (2) config.json runtime, and (3) **state.lane_configs persisted in
state.json — the one that actually wins at runtime** (server.js:2088
`state.lane_configs?.[lane.name] || {}` beats both others). First fix attempt moved code
+ config and was inert; the state patch is the one that bites.

**The flip (both books):** engine band 0.30-0.50 -> **0.60-0.72** (code defaults,
config.json runtime, AND state.lane_configs — patched stop->state->start so the graceful
flush could not resurrect the old values). all_no entry floor 0.50 -> 0.60 (same
evidence; LIVE min_entry_price 0.6). Mirror lab max_order_dollars 0.5 -> 2.0 (sample
rate). LIVE transmission flipped ON per explicit operator order (sanctioned
/api/ops/transmission endpoint) — cash $0.0465 still gates real orders until the
operator funds the account.

**Verified live:** skips flipped semantics within one tick — "entry price 0.54 below
floor" (refusing what it used to BUY) and "entry price 0.72 in blocked band" (refusing
above-cap chases). Entries now only price in the proven winner band. The 429 breaker
simultaneously contained a real Kalshi-side storm (trips 8, escalating cooloff) with
lanes failing fast instead of wedging.

**First settled verdicts (flip window):** in-band entries WON both — 0.71x14 +$3.25,
0.77x12 +$2.66 — while the sub-0.60 stragglers booked during the code-fix-only window
(state lane_configs still pinned the old band then) LOST all — 0.49x20 -$2.60,
0.59x16 -$1.44, 0.55x18 -$2.16, 0.18x55 -$9.90. Same hours, same book: the band
evidence replayed live. Post state-patch: zero sub-0.6 entries, floor refusals on
every lane, storm fully decayed (LIVE breaker trips reset to 1).

## 2026-11-15 (evening) LIVE HOUR-LAW PORT: THE REAL BOOK WAS TRADING THE h8/h9 HOLE

**The carry-over that mattered:** fresh probe reconvicted the hours — h9 0% wr -$15.25
(n=20), h8 33% -$4.87 (n=21), while h15/h16 run 90%+. Mirror blocks them via
state.runtime.trading_hours {blocked_utc:[8,9,21,23]}. LIVE's hourBlockedUtc() (server.js:4240)
reads ONLY state.runtime.trading_hours — the key was absent, so LIVE silently ran the
[21,23] code default with h8/h9 WIDE OPEN on real money. (Third sighting of the
precedence trap: config.json is inert for this law; state.runtime is the operative layer.)

**Fix:** stop -> patch LIVE state.runtime.trading_hours = {blocked:[8,9,21,23],
good:[13,15,16,20]} (+config.json documentation copy) -> start. Verified post-boot:
key persists, transmission=ON, safe_mode=no, pid 6176.

---

## 2026-11-16 — CROWD BRAIN PHASE 1 SHIPPED (C0 + C3 + C1)

Spec: `docs/superpowers/specs/2026-11-16-crowd-brain-design.md` (operator-approved
in chat, commit c20f5d5). Mirror-first; LIVE untouched (spec §6). Boot 177, pid 3556,
all tests green (`mood.test.js` new + alpha_gate/hold_rule/paper_rebase/rehab).

**C0 — scoreboard-driven config refresh (config.json + loader):**
- good_utc [13,15,16,20] -> **[0,4,5,13,16,20,22]** (dropped 15Z -1.3c/ct n=190;
  admitted 22Z +14.0 / 0Z +13.9 / 5Z +11.1 / 4Z +9.7 c/ct, n>=80 each).
- blocked_utc [8,9,21,23] -> **[8,9,17,21,23]** (17Z = worst hour, -9.6c/ct n=238).
- Certainty widening (DRY only): min_z 3 -> 2.5, max_concurrent 10 -> 12
  (settled 95.45% wr deserves sample rate; feed-age gate 2000ms kept).
- Lottery PARKED via `runtime.lottery.enabled=false`: n=72 graded, 94.4% wr,
  pnl -$1.92, avg entry 0.95 — the band overpays; sigma floor was already >=5.
  Operator toggle left ON; `last_skip='disabled in config'`; revive = one
  config flip or POST /api/lottery/toggle.
- XRP lane concurrency +1 (default 3 -> 4): config.json gained a versioned
  `lane_configs` passthrough (per-lane shallow merge at every boot; survives
  state accidents — same doctrine as runtime). Verified in state post-boot.

**C3 — mood.js (crowd-mood state):** pure module, zero API. K=5 rolling
market-outcome ring per (asset,horizon) -> `crowd_streak` -3..+3 +
`dollars_lost_recent` + staleness. Fed by the existing shadow settle sweep;
boot backfill from the graded calibration ledger (12 cells live immediately).
Surface: `GET /api/mood`; persisted in `state.mood`.

**C1 — savant.js (weirdness miner, learn stage):** the interaction cube
(hour x asset x YES-band x side, plus lane and asset-band families) with
pre-close features only (crowd streak from the same K=5 math, whale_present_5m
from the whale log, ladder-cluster prior-entry counts, day-of-week).
Walk-forward: train on days < D, test on day D, last 21 days; READY requires
n_test>=30, wr>=65%, fee-adj edge>=3c, pnl positive EX-BEST-TEST-DAY, both
windows agree, >=3 test days. Max 3 armed (labels only), 14d rolling expiry.
NEVER trades. Regression sentinels always reported: XRP YES@0.4-0.5 (today:
n_test=257, 63.0% wr, +16.7c/ct — the 100%/n=21 legend cooled as it grew) and
the 17Z bleed (-14.7c/ct n=83). Surface: `GET /api/savant` +
`savant_results.json` (gitignored like the detective's) + `savant_pass` tape.

**Zero READY cells on day one is correct:** the book's whole history (~14d)
fits inside the 21d test window, so no cell has a train window to agree with
it yet; the near-miss list (12 cells, all blocked by train-n/ex-best-day)
is the honest state. Cells graduate as history crosses the window edge.

WATCH NEXT: savant near-misses evolving as train windows populate; mood
streaks on first settle sweeps; the C0 hour-mix shift on tomorrow's
scoreboard; certainty sample rate at min_z 2.5. Phase 2 (C2 whale-wake learn
+ C4 radar) per spec build order. Push is the operator's ritual (git manual).

---

## 2026-11-16 (later) — CROWD BRAIN PHASES 2+3 SHIPPED (C2 + C4 + C5 + C6)

Operator order "do them all": the remaining four components of spec c20f5d5,
mirror-only, LIVE untouched (spec §6). All tests green (21/21 unit incl. 17
new), node --check clean, deployed boot 178, all endpoints live-verified.

**C2 — whale-wake LEARN stage:** `whale_wake.js` (pure) + `whale_prints`
table (trading.db). Every whale print the free #4 logger sees is persisted;
a 15m sweep settles prints SPOT-AT-CLOSE (zero API — the whale scan only
ever sees status=open markets, so Kalshi finalize is unobservable there)
and refolds P(win | whale burst at price_ref band R, minutes-to-close band
M, asset A, side S) with side-relative edge vs quote. `act_ready` = n>=40
AND edge>=4c — a LABEL only; the ACT lane does not exist until the operator
builds it. Surface: `GET /api/whale-wake` (day one: cells=0 fed=0 — table is
new; populates as prints settle).

**C4 — cross-venue crowd radar (arb.js extension):** dense crowd_gap series
(kalshi_yes_mid - pm_yes_mid) recorded for EVERY matched pair every 60s pass
(400-ring, separate from the threshold gaps ring); free keyless fear&greed
poll (alternative.me) on a 15m cadence with negative-cache backoff
15/30/45/60m (live: 10 "Extreme Fear"); 30m sweep settles samples
spot-at-close and recomputes the Pearson gap-vs-YES report. PM stays
evidence-only — never trades, no new auth. Surface: `GET /api/radar`
(day one: gaps=0 — PM currently lists only touch contracts; the machinery
records the moment a close-based pair matches).

**C5 — committee of degens:** `committee.js` (pure core: 5 personas —
WHALE/DEGEN/MARKET_MAKER/TOURIST/SAVANT — strict-JSON vote parser,
consensus/spread/degen-divergence ensemble, 48h bench gate, shared tape
builder) + kilo.chat wiring (20s timeout built in, free-tier chain).
Convenes ONLY on certainty-gate survivors, <=10/hour, memoized per market
per 30m, fire-and-forget (never delays an entry). SHADOW LAW: every valid
convention papers `committee:consensus` (+`committee:divergence` when the
blocks split >=15c) as YES-side shadow rows with claimed=ensemble p_yes;
persona votes persist in `committee_conventions`, settle spot-at-close,
and a persona overclaiming >=8c over n>=50 is auto-benched 48h. Gateway
down = silent abstain. Surface: `GET /api/committee` (per-persona
calibration) + `committee` tape line. Config: `runtime.committee`.

**C6 — conviction stacking:** `conviction.js` gains stackMap/stackedPress-
Level/stackAllowed. In runAllNoEntries, five zero-API source lookups run per
candidate (armed savant cell on our side/band, act_ready whale-wake cell on
our side, recent committee consensus >=0.6 implied, good-hour, mood
continuation -2/+2 non-stale); >=3 aligned lift the press ladder (1.5x at
3, 2x at 4+), never above 2x, per-order caps untouched at the booking site
($0.50/$1.05 law). Stacked entries are tagged (`position.stack`, trade row,
`state.lanes.all_no.last_stack`), tallied at every settle
(`state.stack`), and the multiplier AUTO-REVERTS to 1.0 if stacked wr <
unstacked wr over the first 100 stacked settles. Proven armed savant cells
may widen the lane ceiling by at most +2 slots. Surface: `GET /api/stack`.

**Dashboard:** one CROWD BRAIN card (dry-home.html, house card pattern,
own 60s refresh clock — five component states + top savant cells + fg +
stack tallies + last committee consensus).

WATCH NEXT: first committee convention (fires when a certainty candidate
passes; kilo free tier may abstain — that is the honest state);
whale_prints accumulating to the first n>=40 cells; radar gaps when PM
lists close-based contracts again; stack tallies on settled entries (the
five sources rarely align — that is by design, stacking is an AND-gate).
Phase 4 of the spec = watch-and-grade. Push stays the operator's ritual.












---

## 2026-12-02 — DRY THROUGHPUT: the capital wall, not the thresholds

**Operator order:** *"in DRY ONLY lower the bars so we get many more trades to learn from...
speed this learn curve up so we can get actual winning evidence into LIVE."*

**What was actually wrong.** Every lane reported `last_skip: portfolio heat limit` while the
book was a third full. Two defects in that one gate:

1. exposure was compared against `dryCash()`, and `dryCash()` already subtracts `deployed()`,
   so the test was `E > pct*(equity - E)` - with `max_exposure_pct: 0.99` that blocks at
   **33% of equity**. The knob read 99 and enforced 33.
2. it charged LANE entries for the neutral scanner book's inventory (certainty/sniper/lottery),
   which is funded from its own $250. Lottery alone held $155.60 of it.

And the deeper cause: combined paper seed 305 minus scanner 250 left the nine per-asset lanes
**$55 of declared capital** while holding $87.97 - permanently over-committed. 305 is the
legacy real-cash seed `paper_rebase.js` exists to remove (it declares 10000). Capital is now
declared at 2000 for the lane book, every booked trade/pnl/position preserved (delta shift).

**Code:** heat now compares LANE exposure to LANE settled equity; `SCANNER_BOOK_STRATEGIES`
keeps the scanner book out of lane heat; `band_policy.edge_floor` / `edge_floor_good` /
`asset_window_cap` and `lane_max_concurrent` are runtime knobs (frozen defaults unchanged).

**Runtime (DRY only, pinned in config.json):** min_edge .002->.0005, taker_min_edge
.005->.001, min_kelly .0002->.00005, entry_cooldown 30->8s, loss_cooldown 120->30s,
min_tau 10->5s, max_price .92->.97, min_price .10->.05, max_spread .30->.50,
max_market_entries 25->60, anti_stack 6->12, cluster 10->20, scanner caps 4/10->8/20,
lane_max_concurrent 6, asset_window_cap 3->6.

**Deliberately NOT lowered: the vaccine floor.** Settled ledger, in scope (n=1016):
edge 0.00-0.02 **-5.95 c/ct** (n=20), 0.02-0.04 **-3.04** (n=30), 0.04-0.08 +4.45 (n=103),
0.08+ +5.38 (n=863). A 2.5c floor buys volume at negative expectancy. It is back at 0.04/0.03.
This is WIN_RATE_1's own line: *"More trades without edge is faster path to zero."*

**Evidence in scope** (excludes lottery/arb/whales/maker_harvester/all_no): 1016 trades,
58.0% wr, **+4.82 c/ct**, split-half 6.34 -> 3.30 (both positive: the edge survives the split,
unlike lottery's -2.42). Best: hyperliquid_updown +11.62, xrp_updown +8.12, btc_updown +7.05.
Worst with n>=30: btc_1h_updown -3.25 (n=65). Watch: price band 0.55-0.70 is **-9.54 c/ct**
(n=79) while `band_policy.enabled` is false - the highest-value gate to re-enable if it holds.
Run `node lane_evidence.js` (in KaiAnalyze) to re-derive; never trust these prose numbers.

---

> **GATEADJ (2026-12-02)** — every gate/bar change in this book now goes through a
> pre-registered ledger with a mechanical verdict. Read `GATEADJ.md` before touching a
> threshold. Run `node gateadj_run.js report` to see what is under test, and
> `node gateadj_run.js null --key strategy` before crediting any lane with an edge.
>
> First rulings: `lottery-engine` and `no-72-90` **UNSTABLE** (the doctrine band did not
> hold out of sample), `cheap-sub-35` **+2.35 c/ct at a 34.8% win rate** (moronic
> success, queued for more sample), `sub-4c-edge` **REFUTED at −7.40 c/ct** (the vaccine
> floor holds, and it held against me — I was the one who wanted it lowered).


---

> **EXIT LAW (2026-12-02)** - WE HOLD TO EXPIRY. BOTH BOOKS. NO EXCEPTIONS.
> Operator: "irradicate any early exit shit from live we hold to expire as the LAW of
> both books write it down so that never happens again." Enforced in code by
> `exit_law.js`: every close path calls `assertHold()` and any reason that is not a
> terminal exchange event is refused and logged. `stop_loss`, `take_profit`,
> `trail_stop` are stripped from the runtime at every boot, because a version-controlled
> risk config (or a copy from the other book) could otherwise re-arm them - and on
> 2026-12-02 it did. Read `EXIT_LAW.md`. Tests: `node exit_law.test.js`.

---

## 2026-12-04 — THE HOSPITAL (operator law: never close a lane, cure it)

**Operator:** *"in dry we dont close lanes we take the lane to the hospital for code and fix it and
turn it lose to get it profitable not dead, do that now."*

REHAB had halted two lanes with "no DNA replays +EV out-of-sample". That is a diagnosis, not a
verdict, so each halted lane was mined for a DNA that is positive in BOTH halves of its own history
(`rehab_hospital.js`, 10c windows, min 25 trades, ranked by the WEAKER half):

| lane | overall | best window | halves | verdict |
|---|---|---|---|---|
| **btc_1h_updown** | **+11.58 c/ct** (n=306) | 0.30-0.40 **+31.65** | 33.80 / 29.62, t=3.95 | **released** with that DNA |
| **eth_updown** | **+1.79 c/ct** (n=256) | 0.50-0.60 +1.97 | 3.43 / 0.52 | **released** with that DNA |
| maker_harvester | **-10.96 c/ct** (n=269) | every window negative (best -14.99) | -6.39 / -14.99 | probation, no DNA; the LEARN cell policy denies its 0.40-0.50 bands |
| hyperliquid_1h_updown | -2.46 c/ct (n=41) | no window holds 25 trades | - | still learning |

**The headline:** rehab had halted a lane that was making **+11.58 c/ct** across 306 trades, because
its stored DNA was mined on an older tune. A halted lane is a lane you cannot learn from - and in
this case it was a lane that was paying.

Applied in `state.json` (backup `state.json.pre-hospital.bak`): status `probation`, `gen+1`, the DNA
above, `halt_reason` cleared, `hospital_note` naming the evidence, and
`runtime.rehab_dna_enforce = true` so a released lane stays inside the window that proved itself.

**Result after restart:** all nine DRY lanes running with live entries - btc_1h ent=273, eth_updown
ent=199, btc_updown ent=179, hyperliquid ent=181, certainty ent=278 - none halted, none disabled.

**The rule to carry forward:** a losing lane gets a smaller window and a bigger sample, never a
switch. The only things ever removed stay lottery / arb / whale-flow, and only on a measured record.

---

## 2026-12-04 - THE MAKER LANE, CURED (operator: "change its entry logic, now")

`maker_harvester` was the one lane with no honest DNA to prescribe: every 10c window of its 269
settled trades lost (best -14.99 c/ct, -10.96 overall). So the cure was its MEANING, not its
prices. Forensics first (`harvester_forensics.js`), and they were unambiguous:

| cut | n | EV | reading |
|---|---|---|---|
| price 0.30-0.40 | 18 | +4.72 | the only band that pays |
| price 0.40-0.50 | 223 | -12.46 | 83% of its volume |
| claimed edge 0.05-0.10 | 81 | -8.99 | |
| claimed edge 0.10-0.20 | 188 | -11.81 | most wrong where most confident |
| sigma quartile 2 (4.8e-5-7.1e-5) | 67 | +2.48 | a vol window; every other quartile lost |

**Entry logic v2:** bid only inside price 0.30-0.42 and sigma 3e-5-8e-5, and refuse any claimed
edge above 0.12. A maker fill is adversely selected - price reaches your bid because the market is
moving against the contract - so a large quote-time "edge" is the signal that informed flow is
about to hit it. That is the same inversion the certainty lane showed. Every refusal is still
shadowed, so the ledger keeps learning from what it declines.

**Two deeper faults, found on the way:**

1. `HARVEST.run()` had NO CALLER ANYWHERE in the book. The lane was dormant - its 711 intents were
   archaeology, and a sick record could never heal because it never traded. It is now fed from the
   lane candidate path before the lane-level heat/cooldown/concurrency gates, so it harvests the
   breadth the nine lanes refuse. `stats.calls` / `rows_seen` make dormancy visible forever.
2. The book could not reach its own feed: `markDryPositions` spent a 50-token quote on every held
   ticker every cycle (~1,550 tokens against a budget the 429 headers prove is ~17.6 read tokens/s
   - `x-ratelimit-reset=2.84` for a 50-token read, not the 200/s assumed from `/account/limits`).
   Every lane reported `paced out ... needs 50 tokens`, so `activeQuote()` failed and nothing
   downstream ran. Marks now cover the 8 nearest-to-close tickers (`runtime.mark_batch`), and a 429
   no longer pays for two more useless retries on the unsigned and demo hosts.

**After:** 0 breaker trips, ~12 t/s of a ~17.6/s budget, entries climbing (1612 -> 1615 inside a
minute), maker feed live (`calls=9 rows_seen=9 skipped_price=9`). `harvester.test.js` pins eight
behaviours of the new law, including shadow-on-refusal and that widening the knobs restores v1.

**The lesson worth keeping:** a lane can lose for three different reasons - bad prices, bad
meaning, or no wiring - and they look identical on a dashboard. Before changing a threshold, check
that the lane is actually being called.
