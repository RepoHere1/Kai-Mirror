# HANDOFF.md — READ THIS FIRST (Cline resuming on new hardware)

**Written 2026-11-07 ~16:45 UTC by the previous Cline instance.**
**You are the successor. This file + `TRANSFORMATION.md` (also in repo root) are your
complete memory. Read both top to bottom before touching anything.**

---

## SESSION ADDENDUM 2026-11-29 ~22:30Z — **WIN RATE 1**: what produced the win rate, frozen
and written down

Operator: *"since you have finally gotten an awesome win rate going on do whatever has to be
done to preserve the programming that has produced it... make some kind of notation to you
and AIs why this win rate is now working."*

**READ `WIN_RATE_1.md` IN THE REPO ROOT BEFORE CHANGING ANY LANE THRESHOLD.** It is the
notation: the measured evidence, the law behind it, the eight doctrine values, the two
leaks published rather than patched, and the MCP/methodology survey.

The short version. 85 settled, 78.8% win rate, +$11.99, 872 contracts (1.38c/contract).
**The lottery lane is the entire engine** — 71 of 83 trades and all of the profit; the
certainty lane is roughly flat and the per-asset lanes contribute nothing. It works
because it sells **NO at 0.72-0.90** (the prices `BAND_POLICY` forbids the main lanes to
touch) on rungs **not near the money** (`min_z: 0.5` — sigma and price are INVERSE, a
2-sigma rung *is* the 0.95+ overweight zone), gated on the **VACCINE**: the *measured*
price-zone expectancy clearing 2c, not a raw sigma. Deliberate 1.8x vol pessimism, 10s feed
tolerance (a distance trade, never a latency race), 6h rung cooldown, bankroll-% sizing.

**The law: for a NO buy at price p, EV > 0 only when win rate > p.** The book proves it —
entry 0.60-0.80: 78.6% wr, **+$16.40**; entry 0.80-1.00: 76.9% wr, **-$10.59**. Same win
rate, opposite outcome, because 0.87 demands an 87% win rate. Win rate alone is never the
statement. All eight thresholds are now pinned in `tools/check-server.js`; change one and
the check names this file.

Same pass, truth fixes the operator could see:

* **the tape's red was a lie.** Red meant a *reading*, not a *loss*: a negative
  EV/contract, a calibration warning, and even a **HALTED** lane (which is the safety
  system WORKING) all rendered red, as did flat +/-0.00 closes. Red is now `pnl < 0` and
  nothing else; flat is grey; information is yellow.
* **and white was a lie too** (operator: *"these tape white losses ... should be red
  now"*). A settled **SHADOW** printed `-eq 'WIN'` against server.js's *boolean* `outcome`
  field, which was true only by PowerShell coercing the non-empty string `'WIN'` to `$true`
  — so a **losing shadow printed WHITE**, the same colour as the hourly banner. And because
  the label was `if ($e.outcome) {..} else {'SWEPT'}`, a loss (which is `false`) was printed
  as **"SWEPT"** — this tape's word for *no recorded result* — while the row carried a real
  `pnl`. The tape reported an unknown where it had a number. Losses are red now, honest
  `LOSS`/`WIN` labels come from the boolean, `pnl` is the tiebreaker when the field is
  absent, and **white survives only for a row that genuinely has no result**.
* **and green meant "healthy", not "won"** (operator: *"make winning be green and losing be
  red and these hourly lines anything else but those 2"*). Three status panels — VACCINE,
  HARVEST and BACKTEST — turned **green** whenever things looked good, which quietly
  redefined green as a *diagnostic* colour and made a green win indistinguishable from a
  green diagnostic. Status lines are **Cyan** (nominal) / **DarkYellow** (warning) now, and
  a guard fails if any tape line uses green or red without talking about money. The tape's
  final colour law: **Green = money won · Red = money lost · DarkGray = flat · Yellow =
  action/notice · DarkYellow = warning · Cyan = nominal/informational · White = genuinely
  unknown or a report banner · Magenta = the server restarted.**
* **the Certainty Scan panel "knew nothing about what's really going on"** because
  `z_survivors` is an **array** and was painted straight into a stat cell — it dumped a
  bare ticker list (`KXBTC15M-26NOV291645-45,KXETH15M-...`) and blanked when empty. Cells
  count scalars now, and the proof line carries the scan's own per-market reasons
  (`why none: 44 outside expiry window`) instead of a bare "no candidate".
* **the ledger lied by inconsistency**: `pnl` was published rounded to 2dp while
  `cents_per_contract` divided the RAW float, so the tile printed **1.37c** while its own
  P&L implied **1.38c**. Every derived figure now comes from the value actually displayed
  (verified live: 1.38 == 1.38).

MCPs found, verified and wired — see `WIN_RATE_1.md` section 6. Kalshi ships an **official**
hosted MCP at `https://api.elections.kalshi.com/mcp` (Streamable HTTP; no auth for public
tools; 22 tools confirmed live), now connected in `.kilo/kilo.jsonc`. Also surveyed:
`kalshi-ai-trading-bot` ("the honest edge layer... measures whether you actually beat the
book instead of claiming it"), `kalshi-mcp.com` (`audit_settlement_rules` as a pre-trade
gate) and `polymarket-mcp` (EV + quarter-Kelly + arbitrage as tools). Their live-trading
lessons — category discipline beats AI confidence, quarter-Kelly not three-quarter, a
drawdown limit that only *logs* is not a limit, concentration = correlated losses, more
trades without edge is the faster path to zero — are extracted beside our own evidence.

Gates: `tools/check-server.js` **54 passed / 0 failed** (5 new guards), `tools/reconcile.js`
**46 ok / 0 failed**, `tape.ps1` parses, server restarted clean.

---

## SESSION ADDENDUM 2026-11-29 ~09:30Z — the ledger's "cents/contract" was an 11x lie (metric audit)

Operator: *"...you have lies everywhere else"* — pointing at the Live settlement ledger.
They were right, and the arithmetic proved it on sight:

    displayed:  +52.28c "per contract"
    reality:     100 x 27.71 pnl / 53 TRADES = 52.28   <- per TRADE
    truth:       100 x 27.71 pnl / 570 CONTRACTS = 4.86 <- per contract

`ledgerStats()` divided by the number of trades while the tile, its caption and the
headline note all said "cents/contract". Average trade size is 10.75 contracts, so the
dashboard overstated the edge by **10.8x** under a label that made it look measured.

**Fixed**
- `ledgerStats()` now returns `contracts` (570), `contracts_per_trade` (10.75),
  `cents_per_contract` (4.86, genuinely per contract) and `cents_per_trade` (52.28,
  under its OWN honest name). The basis is exposed so the figure can always be
  re-derived instead of trusted.
- The dashboard prints the denominator with the tile ("¢/contract · 570 contracts"),
  the headline note reads "43W / 10L · 4.86c/contract · 570 contracts", and the ledger
  footer states "570 contracts settled (10.75 per trade)".
- The stream counter's caption is now "stream # (this boot)" - the counter is
  per-process and resets, so "stream seq" read like a lifetime close count.

**Two more panels were lying for the same underlying reason - they read the LANES book
instead of the union ledger:**
- `analysisPayload()` used `state.dry.closed` for the whole-book case. The lanes hold
  ZERO closed trades, so the "ANALYSIS OF" panel - and the AI monitoring context built
  from it - reported **0 trades / $0.00** beside a ledger showing 53 / $27.71. Now
  `ledgerClosed()`.
- `/api/monitoring` did the same, so edge decay, regime win rate and signal attribution
  were all computed from an EMPTY array: the whole monitoring panel was blank for that
  reason, not because there was nothing to show. Now 55 rows.

**Dead code that could only ever lie, deleted**
- `dryFillsList()`/`dryCurve()`/`dryTrades()` read `state.dry.closed.fills` - but
  `state.dry.closed` is an ARRAY, so `.fills` was always undefined and all three
  returned empty forever. Their only consumer was a card block labelled "real Kalshi
  fills" (a book this server does not have) that therefore always printed a measured
  ZERO. Removed, along with the `live_trades/live_win_rate/live_open/live_realized`
  fields.
- `dryBookPayload()` was dead (exported, never called), read the lanes book for union
  figures, computed equity from `p.qty * p.mark` (fields the dry positions lack, so it
  would have been NaN) and labelled the paper book **"DRY account - real money"**.
  Removed.
- `/api/shadow`: the field named `cents_per_contract` was 100 x pnl / settled ROWS, and
  the calibration table stores no contract count, so that name was false. Renamed to
  `cents_per_row` (with the note and the header comment corrected).

**Everything else in the pasted block was verified TRUE against the raw rows:** trades
53, win rate 81.1% (43W/10L), realized P&L $27.71, closed balance $332.71 (= 305 +
27.71), open 4, today $25.79, fees $1.27 - and `sum((exit-entry) x qty) - pnl` equals
the fees to the cent, so the P&L is correctly NET.

**Guards added to `tools/check-server.js`** so this class cannot come back:
`cents_per_contract` must equal `100 x pnl / contracts` (it prints what a per-trade
figure would have read), the basis must be exposed, `/api/analysis` and `/api/monitoring`
must agree with the ledger's trade count, the shadow scoreboard must not publish a
mislabelled key, and the ledger's paint path must actually read the corrected fields.
**44 passed, 0 failed**; `node --test` 23/23.

LESSON: a statistic is a claim with two halves - the number AND the denominator in its
label. When auditing, recompute from the raw rows and compare BOTH. The 429 work found
the same shape of bug (a cost model assumed rather than measured); this one was a
denominator assumed rather than counted.

---


## SESSION ADDENDUM 2026-11-29 ~08:45Z — THE 429 PROBLEM, actually solved (it was never the rate limit)

Operator: *"think of anything to solve this absurd problem and fix it."* The absurdity
was real: the pacer was arithmetically under budget (80 tokens/s against a 200/s
account Read budget), the breaker was closed most of the time, and yet
`_total_trips` reached **27 in 32 minutes** with `x-ratelimit-remaining` at 14-47 of 600
when it tripped. The fix was NOT a tuning of the pacer. It was **finding who was
spending the budget**, which took telemetry that did not exist.

**First, instrument.** `PACER` now keeps per-route token accounting
(`/api/health -> kalshi_rate.pacer.by_route`) and honours `opts.label`, so a caller can
attribute its own spend. Without this, every previous attempt at this problem was a
guess. The first reading was decisive: **`GET /markets` = 91% of all token spend.**

**Then the four real consumers (all found by that telemetry, in order of size):**

1. **`fetchOptionsChain` (server.js) - ~90 tokens/s, the largest.** `engineTick` runs
   every 2s and called it once per RUNNING LANE, on its OWN 5-second cache. Nine lanes
   x 50 tokens / 5s = the entire budget, continuously - and it was pure duplication:
   `activeQuote` fetches the SAME series in the SAME tick through `marketsForSeries`.
   It now delegates to that shared cached snapshot and costs **zero** extra requests.
2. **`series_kind.js` sweep - ~66 tokens/s.** 10 series per coin x 4 coins every 30s,
   purely for rename detection, whose own doctrine says "found **within minutes**".
   Cadence 30s -> 180s, slice trimmed, per-series cache aligned to the sweep.
3. **Two canon buckets per series.** `series:8` (lane ticks) and `series:300` (ladder
   scans) never shared a cache entry, so every series was fetched TWICE per TTL window
   - and `GET /markets` costs the **same 50 tokens at either limit**. Now ONE canonical
   limit per series (`SERIES_LIMIT = 300`) with per-caller slicing, TTL 30s -> 120s
   (strikes/close times change when a contract ROLLS; the live book comes from the
   WebSocket via `quote_stream`).
4. **`quoteForTicker` - 2-second cache TTL** on a contract-STATUS read, per held
   position, per tick. Now 20s.

**Then the safety holes, so this class of bug cannot recur:**
- **No-bypass pacer.** `take()` used to give up after 20s and let the caller request
  WITHOUT paying a token: **38 such "overruns"** were measured. A request now pays or
  is REJECTED (`e.paced`, fail fast into the caches). Nothing leaves this process
  unpaid. `get()` stops its fallback chain on a paced-out rejection too.
- **One pacer bucket per real endpoint.** Signed (account) and unsigned (per-IP) paths
  each had their own FULL-SIZE bucket, so a signed burst plus an unsigned fallback
  could emit twice the ceiling intended. Now collapsed to `kalshi` / `demo`.
- **Zero-burst cold start.** A new bucket starts EMPTY, so a boot cannot fire an
  instant clump into the shared bucket; the warm-up drains at exactly the refill rate.
- **Proportionate breaker recovery.** `x-ratelimit-reset` (Kalshi's own "seconds until
  the bucket is full", measured ~2.8s) is now preferred over our flat guess, and an
  exchange hint may SHORTEN the cooloff. Cooloffs went from `10s -> 20s -> 40s -> 80s
  -> 160s -> 300s` to **`3s -> 6s -> 12s`, then the scope closes**. A three-second
  collision used to cost an 80-second lane outage; that asymmetry WAS the absurdity.

**Isolation tests (the key was never the problem):** with the mirror STOPPED, 20 signed
`/markets` at 1 req/s => 20/20 OK, and a harder run of 21 at 3 req/s = **150 tokens/s**
=> **21/21 OK**. The account absorbs far more than our ceiling; it was always our own
bursts and our own duplication.

**Result (measured, not asserted):**
- steady spend **~85 tokens/s -> 2.26 tokens/s** (a 35x cut; ~1% of the budget).
- **`_total_trips = 0`** across a full boot and the soak; the breaker snapshot has NO
  scopes open at all; `overruns = 0`; the single `kalshi` bucket sits FULL at 240/240.
- engine unaffected: certainty scans 44 markets, ledger keeps trading (53 closed, 81.1%
  WR), WebSocket holds ~1069 live tickers with a last-good quote 0.6s old.
- `tools/check-server.js` **37/37**, `node --test` **23/23**.

**Knobs:** `KAI_KALSHI_TPS` (200), `KAI_KALSHI_BUCKET` (600), `KAI_KALSHI_SAFETY`
(0.4), `KAI_KALSHI_MAX_WAIT_MS` (45000).
**Diagnostics:** `/api/health -> kalshi_rate` (`pacer.by_route` top spenders,
`breaker._last_429` with the raw rate-limit headers, `hosts` = live bucket levels).
**Before changing any number here, read `by_route` first.**

**One measured non-bug, recorded so nobody "fixes" it again:** a 15-minute series
exposes exactly **ONE** open market at a time (KXBTC15M: fetched=1, strike 59270.75
while spot was ~59368, settling in ~107s). The 15m lanes reporting "no coherent open
market" is the fair-value band [0.05, 0.95] correctly refusing a contract spot has
already decided. It is NOT starvation - do not go looking for a depth bug there (the
first version of this note claimed one; the measurement retracted it).

---


## SESSION ADDENDUM 2026-11-29 ~07:40Z — DASHBOARD TRUTH AUDIT (`dry-home.html`, `server.js`, `tools/check-server.js`)

Operator: *"the html cards charts and stats win percent etc are still lies, audit the
SHIT out of html everything and make it tell the truth from the first line of code
to the last."* The page was serving **fabricated data baked into the markup**, and the
server computed several statistics with the wrong meaning. What was found and fixed:

**Data invented in the HTML (now impossible - the markup ships placeholders only):**
- 9 strategy cards shipped hardcoded win rates (`78.0%`, `74.4%`, `58.0%`, `66.5%`,
  `82.5%`, `63.4%`) plus invented trade counts and P&L. The real lanes had **0**
  closed trades at the time.
- A "Calibration - outcomes by entry fair" table with four invented band rows
  (984 trades / 64.1% / $166.07 ...).
- ~30 invented recent-trade rows (Oct-16 KXETH15M / KXXRP15M tickets).
- A hardcoded equity `$480.76`, "Spot vs target right now: +72.31", "AI spend today
  `$0.00`", "Strategies dry 9 / of 9 available", "up 244m", a frozen
  `Rendered 2026-10-19 11:57:21` stamp and `synced 2026-10-19 11:56:37`.
- A "Data inventory" panel listing **six tables that DO NOT EXIST in this database**
  (`markets`, `trade_logs`, `market_analyses`, `daily_cost_tracking`, `llm_queries`,
  `analysis_reports` inside `/data/trading_system.db` - a different project), with
  hand-typed row counts, plus a "12 (every 6h, keeps 12)" claim for a backup routine
  that was never written. The real DB is `trading.db` here, with 9 tables.
- **31,863 bytes of pasted PYTHON log output from another system** inside the Log tail
  panel (`trading_system.position_tracking - INFO`, ANSI escapes, `spot: 2419.98`),
  which stayed on screen whenever its fetch failed.
- A duplicated `</div>` in the readiness block (over-closed the layout).
- The page copy claimed "server-rendered snapshot ... already correct before any fetch
  runs"; it is a STATIC file, so those values were never rendered - they were typed in.

**Statistics the server computed wrongly:**
- `win_rate` was `0` with no closed trades, so a card read "0%" instead of "no
  sample". Now `null` (the client prints an em dash) - in `cards()`, `ledgerStats()`
  (incl. `today`), `tradesStats()` and `dryAccountPayload()`.
- `/api/recent-trades` served `state.dry.closed` - the LANES book only - while the
  ledger above it counts the UNION: the table said "no closed trades yet" while the
  ledger said 47. It now serves `ledgerClosed()` and returns `lanes_closed` /
  `scanner_closed` so the panel can show the split.
- `/api/calibration`'s `rank()` returned a win rate as a FRACTION (0.783) where every
  other endpoint returns a percentage - a 100x lie for any client appending '%'.
- `POST /api/ai/analyze {query_type:'monitoring'}` HARDCODED `win_rate: 0, pnl: 0` per
  regime row, so "Regime Win Rate" showed fabricated zeros. It now carries the real
  tallies from `byKey`, and `by_exit_reason` gained wins/win_rate/pnl.
- `data.ai_cost_today` was a LITERAL `0` server-side, so the tile showed `$0.00`
  forever. Now `ai_cost_since_boot` from `kilo.usage()` (in-process store; the tile
  note says it resets on restart).
- The certainty registry label asserted `90%+ win rate` while the measured rate was
  75% - the claim is gone (`CERTAINTY (near-expiry)`).

**Dead endpoints the page called (all now real):** `/api/analysis` (404 behind the
"ANALYSIS OF" button) -> `analysisPayload(null)`; `/api/trades/rtf` (404 behind the
advertised "Download RTF" link) -> a real RTF export of the union ledger; and a new
`/api/inventory` returning REAL sqlite table names + counts, real DB/state file sizes,
real LLM totals, real readiness flags and real host names. Both the readiness and
inventory panels render from it.

**Client truth fixes:** `esc()` was a passthrough and now escapes properly (a server
string can no longer break the markup it is injected into); a new `pct()` helper makes
"no sample" render as an em dash everywhere; a failed `loadRecentTrades()` CLEARS the
table instead of leaving stale rows; the band table always renders (an absent field
used to leave the invented rows on screen); cards absent from the payload are CLEARED;
card TITLES are painted from the lane registry (the markup said "BTC 1-Hour Up/Down"
while the registry says "BTC Daily Ladder"); one writer per element
(`recentTradesSummary`, `acctFoot`).

**Regression guard:** `tools/check-server.js` grew real audits - no fabricated value in
any stat position, no pasted foreign output, the row-bearing tables must ship no rows,
every painted element must exist exactly once, no global paint helper called as a
method (that bug silently aborted a whole paint pass during this work), `esc()` never
used with a textContent setter, and **every endpoint the page calls must answer 200**.
It also tolerates the cold-start window on the provenance and marketdata checks (the
pacer rations the boot). **37 passed, 0 failed**; `node --test` **23/23**.

**Verified in a real browser** (headless Chrome over CDP, painted DOM vs the live API):
cards match `/api/live` exactly with `-` for no-sample rates, calibration bands show
`-` for empty bands, all 9 titles equal the registry labels, the trades note reads
`... of 50 closed trades (DRY) - union: 0 lane + 50 scanner` and agrees with the
ledger, the header stamp ticks, and there are **zero** occurrences of `undefined`,
`NaN`, `null`, `&gt;`, `2026-10-19`, `/data/`, `trading_system` or `every 6h` anywhere
in the painted text.

---


## SESSION ADDENDUM 2026-11-28 ~05:30Z — THE 429 BREAKER, PERMANENTLY FIXED (`kalshi.js`)

Operator: *"do whatever you have to forever fix this problem chase the 429 breaker."*
Root-caused and fixed at the client. Five defects (four in `kalshi.js`, one in `server.js`):

1. **We were reading market data UNAUTHENTICATED.** Kalshi meters authenticated
   requests against a per-ACCOUNT token bucket and unauthenticated ones against a
   much lower, shared, per-IP limit. `/account/limits` on this account returns
   `usage_tier: basic`, read `refill_rate: 200` tokens/s, `bucket_capacity: 600`.
   Every `/markets` read now sends the access-key signature (the API accepts auth
   headers on public endpoints). The unsigned request survives only as a
   last-resort strategy if every signing scheme 401s. **Read and Write are
   SEPARATE buckets**, so signed market reads can never starve LIVE order placement.
2. **`/markets` costs 50 tokens, not the documented default of 10.** Proven by the
   `x-ratelimit-cost: 50` header on a real 429, so the true market-ladder budget was
   200/50 = **4 req/s with ~12 in the bucket** — not the 20/s the docs imply.
   `endpointCost()` encodes this.
3. **The pacer counted REQUESTS, not TOKENS.** A 6 req/s count-based pacer spends
   300 tokens/s: a 50% sustained overrun. No amount of call-spacing could work
   while we were over budget. `PACER` is now a token-weighted bucket spending
   <= `KAI_KALSHI_SAFETY` (0.4) x 200 = **80 tokens/s (~1.6 ladder fetches/s)**,
   cap 240 tokens. 80 leaves the LIVE book (same key, own process, port 8788)
   ~120 tokens/s.
4. **No single-flight.** `cached()` only wrote the cache AFTER a response resolved,
   so N concurrent callers for the SAME key (8 lanes + certainty + whale + lottery
   + dashboard inside one 2s tick) each fired their own HTTP request. The first
   caller now fetches; every other caller joins its promise.
5. **One series was fetched under FOUR cache keys** (`series:5`, `:8`, `:40`, `:300`
   in server.js) = 4x the upstream cost for identical data. `marketsForSeries()`
   now snaps the limit to two canonical buckets (8 / 300) and SLICES per caller, so
   every caller of a series shares a single fetch.

**Verification** (mirror pid on 8787; live signal via `/api/health` -> `kalshi_rate`):
- before: **8-13 breaker trips per 30s**, key scope re-opening on 80-300s cooloffs,
  lanes failing fast with "429 breaker open" (0 closed trades, flat card charts).
- after: **1 trip in 177s** (a single boot-burst trip), the scope closes itself,
  the pacer holds ~2900 calls, lanes quote again (`btc_updown`: `last_skip =
  "maker bid 0.66 NO resting 60s"`, `last_edge 0.22`), `/api/provenance`
  `kalshi.source = signed`, 137ms. `tools/check-server.js` **29/29**, `node --test`
  **23/23**.
- Isolation proof: with the mirror STOPPED, 20 signed `/markets` at 1 req/s =>
  20/20 HTTP 200, so the LIVE process is not starving the key on its own.

**TUNING KNOBS (env, no code change):** `KAI_KALSHI_SAFETY` (0.4), `KAI_KALSHI_TPS`
(200), `KAI_KALSHI_BUCKET` (600).
**DIAGNOSTICS:** `/api/health` -> `kalshi_rate.breaker._last_429` keeps the last few
429s WITH their `x-ratelimit-cost/-limit/-remaining/-reset` headers — the only
window Kalshi gives into the real budget, and it is sent ONLY on a 429. Use it
before touching any number.
**STILL OPEN:** one boot-burst trip is expected while ~27 series warm up (the
cold-start demand exceeds the pinky-small bucket). If trips ever resume, lower
`KAI_KALSHI_SAFETY` first — that is the single dial that trades warm-up speed for
headroom.

---


## SESSION ADDENDUM 2026-11-14 ~20:15Z — "do 1 through 7" deployed (boots 163-165, pid 2900)

Operator ordered trade ideas #1-#7 from the leaderboard research. All seven are
LIVE on the dry server (`server.js`, `certainty.js`, new `arb.js`, `config.json`):

1. **Certainty widening** — `CERTAINTY_COINS` now includes KXHYPE (hourly); runtime
   config: max_concurrent 10, |z|≥3, τ 10–180s, NEW feed-age gate ≤2000ms at order
   time (`certainty_feed_stale_refused` events). Config lives in **config.json**
   (it overrides state.runtime at EVERY boot — state.json-only edits get reverted).
2. **Cross-book arb LOGGER** — `arb.js`, every 60s, `/api/arb`. Kalshi KXBTCD/KXETHD
   rungs vs Polymarket gamma. NEVER places orders. Live finding: all 12 open PM
   crypto strike markets are TOUCH contracts ("dip to $X") — different events from
   Kalshi close-based rungs, so they are counted as `pm_touch_style_unpairable`,
   never paired. Zero fake arbs. `matched` will move only if PM lists close-based books.
3. **Lottery lane** — buys NO 0.95–0.985 on ≥5σ far rungs (daily ladders + KXHYPE),
   strategy `lottery`, $1.05 extremes cap (1 contract), 6h per-rung cooldown,
   facts-failures retry instead of burning cooldown, REST-basis quote at order time
   (far rungs have no live print tape; ws-basis STALE would refuse everything).
   `/api/lottery`, toggle POST `/api/lottery/toggle`. FIRST 2 ENTRIES BOOKED:
   KXBTCD-26NOV1416-T66099.99 + 26NOV1417-T66499.99, NO @0.95, qty 1, fee $0.01.
4. **Whale logger** — volume-delta detection over the series scans we already pay
   for (`/markets/{t}/trades` 404s on this host). 7 series, 60s deltas,
   min $5k. `/api/whales`. First hour already caught: 460,840 contracts (~$327k)
   in one 60s delta on KXBTC15M-26NOV141515-15 (the live decision window).
5. **Sniper tier** — inside the certainty pass: |z|≥4 && τ≤150s books as strategy
   `sniper` (separate ledger identity, same $1.05 cap, counted in the lane's cap).
6. **Taker conversion** — bar 5¢→4¢ (`state.runtime.taker_min_edge`), −1¢ more in
   good hours, every conversion logged as `taker_conversion` for the maker/taker ledger.
7. **Hour-cell sizing** — `good_utc [13,15,16,20]` (detective 2026-11-14 refresh;
   21Z is +EV but stays BLOCKED by the trading-hours law, which wins): certainty cap
   ×1.5, lottery +2, taker −1¢ during good hours. Per-order cap laws untouched.

LAW FILE: OPERATOR_LAWS.md 2026-11-14 amendment extended to the extremes-harvest
set {certainty, sniper, lottery} — all "one contract >$0.50 on a decided outcome",
loss bound = one entry cost. Everything else stays $0.50.

WATCH NEXT: lottery settlements (2 open), certainty/sniper entries at the next
15m windows with the widened scan, whale prints as confirmation signal, arb
`matched` if PM ever lists close-based books. Uncommitted (git is manual).

---

## 0. What happened

The operator moved this project off the old PC (it was hard-killing node processes,
rebooting mid-session, and stalling shell spawns). You are on new hardware. The old
box's servers (LIVE pid 12312, Mirror pid 12704) are gone. Everything that matters is
in git (this push) plus the `handoff/` snapshot folder — plus TWO FILES git cannot
carry: see §5 "MANUAL COPY REQUIRED" before you start anything.

## 1. The project in one paragraph

Kai trades Kalshi crypto prediction markets (BTC/ETH/XRP/HYPE 15m + hourly series).
Two repos, two servers:
- **kai-LIVE** → `:8788`, real money, `start-live.ps1`
- **kai-mirror** → `:8787`, dry lab in **report-clamp mode** (same alpha-gate law,
  but verdicts clamp paper size to 1 instead of blocking), `start-dry.ps1`

On 2026-11-06/07 the system was transformed from "asserted edge" (which lost $33.37
over 190 live trades, winrate 33.7%, edge_at_entry with ZERO predictive power) into a
**measured-alpha machine**: trading rights are earned from settled-outcome verdicts.
The full story, law, and runbook are in `TRANSFORMATION.md`. Trust it.

## 2. Verified state at handoff

- **Git**: LIVE `a0143c4`, Mirror `f5e1dad`, both pushed, trees clean (+ this handoff
  commit). All transformation work (hold rule, cash ledger, alpha gate, parallel
  scanner, shadow tape) is committed and deployed on both.
- **Alpha verdicts (live-served, verified)**: midbook **REFUTED** on both repos;
  certainty **UNPROVEN** on both (0 settled — see the bug, §3).
- **Mirror dry certainty ledger**: 8 settled trades, 50% winrate, +$0.73 net. All
  NO-side. Pattern worth knowing: 3 of 4 losses were HYPE cheap-NO (0.21/0.086
  entries); BTC/ETH/XRP NOs at moderate prices won. n=8 << the ≥15 graduation bar.
- **Dry book (retired all_no, archived)**: $358.69 from $303 start, 2014 lifetime entries, honest fill
  simulator (53% fill rate, 91% of misses adverse — no fantasy fills).
- **Kalshi REST was DOWN ALL DAY Nov 7** (balance reads time out at 20s; series/market
  reads return nothing — the settlement sweep's scan tally is empty). Everything
  degraded fail-closed exactly as designed. Coinbase WS was healthy.
- **Cash ledger on LIVE: UNANCHORED** → no orders possible (fail-closed law). The
  moment Kalshi REST recovers: `POST :8788/api/ops/sync-cash {"force":true}` then
  verify `health.cash_ledger.ledger_cash` is non-null.
- **Scanner**: parallel two-stage, 1–7s wall (was >110s serial). Budgets everywhere;
  a hanging REST call resolves as a recorded refusal, never a stall.
- **Shadow tape**: `shadow_open` events log correctly (verified on tape). But
  `shadow_settled` NEVER fires — see §3.

## 3. THE BUG — verified, root-caused, NOT yet fixed. THIS IS YOUR FIRST ACT.

`data_facts.js` line 172 (both repos) prunes the **cert certainty-verdict table**
with `LEDGER_MAX_AGE_MS = 6 * 60 * 60 * 1000` — a retention policy written for the
tick cache (`facts` table) and copy-pasted onto the **verdict ledger**. Consequence,
verified by direct sqlite inspection: **`cert` = 0 rows in BOTH repos** despite a
full day of recorded candidates. Graduation needs ≥15 SETTLED rows; the ledger
forgets everything older than 6 hours while settlements stall for hours behind the
Kalshi REST outage → **the certainty lane can never graduate. Ever.**

Second half of the same jam: shadows settle ONLY via the `noBook()` sweep's REST
reads (`server.js` ~line 2350: `if (q.result === 'yes' || q.result === 'no')
CALIB.settleResult(...)`). With REST blind, nothing settles — 318 pending shadow rows
in Mirror's `trading.db` `calibration` table (136 settled), and the count only grows.

## 4. THE PLAN — presented to operator, direction approved, execution paused before "go"

The operator asked for: purge history that diverts from profitable trading, and
harden high-conviction trades against lying data sources. The plan (7 steps, both
repos, in order):

1. **Fix cert retention** (`data_facts.js`): cert gets its own policy — settled rows
   kept 90 days, pending rows never age-deleted, row cap 50k. (Highest priority:
   every hour the 6h amnesia stays, another 6h of evidence dies.)
2. **Extricate settlement from dead REST** (`calibration.js` + `server.js`): derived
   settlement from Coinbase WS spot-at-expiry vs strike, ONLY when confident
   (|spot−strike| > 2σ of remaining time; boundary cases stay pending for official).
   Later official results reconcile + log disagreements. Plus one budgeted,
   negative-cached REST retry per pending market per 10 min. No storm, ever.
3. **Zombie sweep** (`calibration.js`): pendings whose markets closed >7d ago with no
   resolvable result → `outcome='unknown'`, dropped from memory map, tombstone logged.
4. **High-conviction hardening** (`server.js`/`live_engine.js`/`alpha_gate.js`):
   quote-freshness gate at entry (WS quote >5s old → refuse); **exits become
   gate-exempt** (feed/cash fail-closed gates ENTRIES, never traps an open position —
   stale feed triggers flatten, not freeze); `health.data_quarantine` surfaces every
   quarantined source (stale spot, frozen quote, negative-cached REST).
5. **Dead artifact purge** (after mandatory reference grep): Mirror's
   `quant_*.json`, `cand_*.json`, `cf_*.json`, `quant_state_snapshot.json` (Nov-3
   offline analysis, ~7MB), `kai_sniper.log`, stale push logs. Same for LIVE's logs.
6. **NEVER DELETE** (this is the trap, explained): the 190 losing live trades (they
   ARE the midbook REFUTED verdict — deleting them un-refutes the lane and re-arms
   the exact strategy that lost $33), the 136 settled calibration rows, the 8 settled
   certainty dry trades. Settled evidence is truth. Pending-unresolvable is dead
   weight. That is the whole line.
7. **Restart both, verify, commit, push**: cert rows survive past 6h, first derived
   settlement lands on the next 15m expiry, zombie count drops, quarantine in health,
   `node --check` + tests green.

Operator's exact words driving this: "sweep all historical trades and remove them IF
they are diverting the objective of creating profitable trades... make an enhancement
on HIGH CONVICTION trade possibilities where we can get the poison out of them that
is lying data sources that kill us as soon as the trade is alive."

## 5. NEW-PC BRING-UP (do in this exact order)

**MANUAL COPY REQUIRED — git cannot carry these (gitignored):**
1. `.env` in EACH repo (Kalshi API credentials — servers cannot auth without it).
   The previous instance deliberately did NOT commit secrets.
2. For FULL continuity: `facts.db`, `trading.db`, `state.json` from each repo root
   (stop the old servers first, then copy; sqlite + hot copies don't mix). The new
   repos include a `handoff/` snapshot folder (state.json copy + calibration table
   export at handoff moment) as the FALLBACK if the DBs are lost — verdict evidence
   survives either way, but the DBs carry everything else (80k/27k trades, 93k/101k
   facts, fill quality).

**Then:**
```
git clone both repos; npm install in each
node --check server.js            # both repos, must be clean
# launch DETACHED (command windows tree-kill fresh servers):
Start-Process powershell -ArgumentList '-ExecutionPolicy','Bypass','-File','<repo>\start-live.ps1' -WorkingDirectory '<repo>' -WindowStyle Hidden
# (start-dry.ps1 for Mirror)
# VERIFY (never trust the launcher's own health check — it can pass against a
# stale process): /api/health pid must equal the netstat port-owner pid.
```
If `handoff/state.json` is being used (DBs not carried): copy it to repo root as
`state.json` BEFORE first launch. The boot backfill rebuilds in-memory structures.

**First acts after bring-up, in order:**
1. Confirm both servers healthy (health + a certainty-scan: expect 1–7s wall).
2. Check Kalshi REST: if recovered → `POST :8788/api/ops/sync-cash {"force":true}`,
   verify `health.cash_ledger.ledger_cash` non-null.
3. Execute the §4 plan, step 1 first (the cert retention fix).
4. Confirm with operator before §4 step 5 (artifact deletion is the only
   destructive step) — everything else is additive.

## 6. BOX GOTCHAS (mostly old-PC, keep them in mind anyway)

- Kill servers by pid from `/api/health`; verify port owner after relaunch.
- Launchers detached only; command-window closes tree-kill children.
- Shell commands on slow disks: keep them under ~25s, no long sleeps inline.
- `server.js` contains literal `\"` sequences in comments — editor old_text anchors
  on those lines fail; use .NET line-range splices (`[IO.File]::ReadAllLines`).
- Kalshi WS v2 has NO balance channel (verified, code 8) — balance is computed from
  the ledger, REST is only a validator. Do not "fix" balance by adding reads.

## 7. KEY FILE:LINE INDEX (both repos unless noted)

- `data_facts.js:44` — LEDGER_MAX_AGE_MS = 6h (THE BUG, §3); `:172` cert prune
- `data_facts.js:238-268` — certaintyRecord / flushCert / certaintyOutcome / stats
- `server.js:~2350` — settlement rides noBook() REST sweep only (Mirror; LIVE similar)
- `server.js:~3841-3871` — LIVE certainty pass: scan → record → THEN cash gate (the
  decoupling law, working; the "0 candidates recorded" skip text is just confusing)
- `alpha_gate.js:29-36` — verdict thresholds (PROOF_MIN_TRADES 30, CERT_PROOF_SETTLED 15)
- `calibration.js:42` — SHADOW_PENDING_CAP 2000; `:220` settleResult; `:408` boot reload
- Tables: trading.db{trades,positions,settlements,fill_quality,calibration};
  facts.db{facts,cert}. Mirror row counts at handoff: trades 80692, calibration
  454 (318 pending/136 settled), cert 0. LIVE: trades 27592, calibration 21, cert 0.

## 8. WATCH LIST (what "healthy" looks like after the §4 plan lands)

- `cert` rows survive past 6h; `settled` climbs toward 15 → first certainty verdict
- `shadow_settled` lines on `/api/logs` after each 15m expiry
- pending count drops by zombies (~318 → near-zero live-relevant)
- `health.data_quarantine` present and honest
- Mirror dry certainty winrate on growing n — HYPE cheap-NO is the suspect bucket

Good luck. Don't delete the evidence. The whole machine exists to earn the right to
trade — including the parts of history that hurt.


## 5. NEW-PC BRING-UP (do in this exact order)

**MANUAL COPY REQUIRED — git cannot carry these (gitignored):**
1. `.env` in EACH repo (Kalshi API credentials — servers cannot auth without it).
   The previous instance deliberately did NOT commit secrets.
2. For FULL continuity: `facts.db`, `trading.db`, `state.json` from each repo root
   (stop the old servers first, then copy; sqlite + hot copies don't mix). The new
   repos include a `handoff/` snapshot folder (state.json copy + calibration table
   export at handoff moment) as the FALLBACK if the DBs are lost — verdict evidence
   survives either way, but the DBs carry everything else (80k/27k trades, 93k/101k
   facts, fill quality).

**Then:**
```
git clone both repos; npm install in each
node --check server.js            # both repos, must be clean
# launch DETACHED (command windows tree-kill fresh servers):
Start-Process powershell -ArgumentList '-ExecutionPolicy','Bypass','-File','<repo>\start-live.ps1' -WorkingDirectory '<repo>' -WindowStyle Hidden
# (start-dry.ps1 for Mirror)
# VERIFY (never trust the launcher's own health check — it can pass against a
# stale process): /api/health pid must equal the netstat port-owner pid.
```
If `handoff/state.json` is being used (DBs not carried): copy it to repo root as
`state.json` BEFORE first launch. The boot backfill rebuilds in-memory structures.

**First acts after bring-up, in order:**
1. Confirm both servers healthy (health + a certainty-scan: expect 1–7s wall).
2. Check Kalshi REST: if recovered → `POST :8788/api/ops/sync-cash {"force":true}`,
   verify `health.cash_ledger.ledger_cash` non-null.
3. Execute the §4 plan, step 1 first (the cert retention fix).
4. Confirm with operator before §4 step 5 (artifact deletion is the only
   destructive step) — everything else is additive.

## 6. BOX GOTCHAS (mostly old-PC, keep them in mind anyway)

- Kill servers by pid from `/api/health`; verify port owner after relaunch.
- Launchers detached only; command-window closes tree-kill children.
- Shell commands on slow disks: keep them under ~25s, no long sleeps inline.
- `server.js` contains literal `\"` sequences in comments — editor old_text anchors
  on those lines fail; use .NET line-range splices (`[IO.File]::ReadAllLines`).
- Kalshi WS v2 has NO balance channel (verified, code 8) — balance is computed from
  the ledger, REST is only a validator. Do not "fix" balance by adding reads.

## 7. KEY FILE:LINE INDEX (both repos unless noted)

- `data_facts.js:44` — LEDGER_MAX_AGE_MS = 6h (THE BUG, §3); `:172` cert prune
- `data_facts.js:238-268` — certaintyRecord / flushCert / certaintyOutcome / stats
- `server.js:~2350` — settlement rides noBook() REST sweep only (Mirror; LIVE similar)
- `server.js:~3841-3871` — LIVE certainty pass: scan → record → THEN cash gate (the
  decoupling law, working; the "0 candidates recorded" skip text is just confusing)
- `alpha_gate.js:29-36` — verdict thresholds (PROOF_MIN_TRADES 30, CERT_PROOF_SETTLED 15)
- `calibration.js:42` — SHADOW_PENDING_CAP 2000; `:220` settleResult; `:408` boot reload
- Tables: trading.db{trades,positions,settlements,fill_quality,calibration};
  facts.db{facts,cert}. Mirror row counts at handoff: trades 80692, calibration
  454 (318 pending/136 settled), cert 0. LIVE: trades 27592, calibration 21, cert 0.

## 8. WATCH LIST (what "healthy" looks like after the §4 plan lands)

- `cert` rows survive past 6h; `settled` climbs toward 15 → first certainty verdict
- `shadow_settled` lines on `/api/logs` after each 15m expiry
- pending count drops by zombies (~318 → near-zero live-relevant)
- `health.data_quarantine` present and honest
- Mirror dry certainty winrate on growing n — HYPE cheap-NO is the suspect bucket

Good luck. Don't delete the evidence. The whole machine exists to earn the right to
trade — including the parts of history that hurt.



## 5. NEW-PC BRING-UP (do in this exact order)

**MANUAL COPY REQUIRED - git cannot carry these (gitignored):**
1. `.env` in EACH repo (Kalshi API credentials - servers cannot auth without it).
   The previous instance deliberately did NOT commit secrets.
2. For FULL continuity: `facts.db`, `trading.db`, `state.json` from each repo root
   (stop the old servers first, then copy; sqlite + hot copies dont mix). The new
   repos include a `handoff/` snapshot folder (state.json copy + calibration table
   export at handoff moment) as the FALLBACK if the DBs are lost - verdict evidence
   survives either way, but the DBs carry everything else (80k/27k trades, 93k/101k
   facts, fill quality).

**Then:**
- git clone both repos; npm install in each
- node --check server.js (both repos, must be clean)
- launch DETACHED (command windows tree-kill fresh servers):
  Start-Process powershell -ArgumentList -ExecutionPolicy,Bypass,-File,<repo>\start-live.ps1 -WorkingDirectory <repo> -WindowStyle Hidden
  (start-dry.ps1 for Mirror)
- VERIFY (never trust the launchers own health check - it can pass against a
  stale process): /api/health pid must equal the netstat port-owner pid.
- If handoff/state.json is the fallback path (DBs not carried): copy it to repo
  root as state.json BEFORE first launch. The boot backfill rebuilds memory state.

**First acts after bring-up, in order:**
1. Confirm both servers healthy (health + a certainty-scan: expect 1-7s wall).
2. Check Kalshi REST: if recovered, POST :8788/api/ops/sync-cash {"force":true},
   verify health.cash_ledger.ledger_cash non-null.
3. Execute the section-4 plan, step 1 first (the cert retention fix).
4. Confirm with operator before section-4 step 5 (artifact deletion is the only
   destructive step) - everything else is additive.

## 6. BOX GOTCHAS

See TRANSFORMATION.md section 6 (Ops Runbook) - kill-by-pid, detached launch,
port-owner verify, editor backslash-quote gotcha, no-balance-channel fact.

## 7. KEY FILE:LINE INDEX (both repos unless noted)

- data_facts.js:44 - LEDGER_MAX_AGE_MS = 6h (THE BUG, section 3); :172 cert prune
- data_facts.js:238-268 - certaintyRecord / flushCert / certaintyOutcome / stats
- server.js:~2350 - settlement rides noBook() REST sweep only (Mirror; LIVE similar)
- server.js:~3841-3871 - LIVE certainty pass: scan -> record -> THEN cash gate
- alpha_gate.js:29-36 - verdict thresholds (PROOF_MIN_TRADES 30, CERT_PROOF_SETTLED 15)
- calibration.js:42 - SHADOW_PENDING_CAP 2000; :220 settleResult; :408 boot reload
- Tables: trading.db{trades,positions,settlements,fill_quality,calibration};
  facts.db{facts,cert}. Mirror rows at handoff: trades 80692, calibration 454
  (318 pending / 136 settled), cert 0. LIVE: trades 27592, calibration 21, cert 0.

## 8. WATCH LIST (healthy after the section-4 plan lands)

- cert rows survive past 6h; settled climbs toward 15 -> first certainty verdict
- shadow_settled lines on /api/logs after each 15m expiry
- pending count drops by zombies (~318 -> near-zero live-relevant)
- health.data_quarantine present and honest
- Mirror dry certainty winrate on growing n - HYPE cheap-NO is the suspect bucket

Good luck. Do not delete the evidence. The whole machine exists to earn the right
 to trade - including the parts of history that hurt.
