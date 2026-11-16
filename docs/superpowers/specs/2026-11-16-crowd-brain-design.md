# THE CROWD BRAIN - Design Spec (all six components approved 2026-11-16)

- **Date:** 2026-11-16
- **Status:** APPROVED IN CHAT - pending spec review
- **Repo:** Kai-Mirror (the lab). All work Mirror-first; LIVE receives twin ports
  only after promotion evidence, per the standing twin-repo doctrine.
- **Operator intent (verbatim):** "find a way to get more winning trades, bigger
  money... humans that have the money are making the market so we need human
  illogical intuitiveness 'brain' that can superpower these scripts."

## 0. Thesis

The current brain (`brain_dry.js`) predicts the PRICE (GBM fair value + perp
tilt). The Crowd Brain predicts the CROWD. On near-expiry binaries, order flow
IS the price: the humans with the money leave fingerprints (whale prints, hour
moods, ladder clustering, longshot buying), and those fingerprints are already
visible in our own ledgers. Every component below is a crowd-prediction signal
that must EARN trading rights through the shadow scoreboard, exactly like every
existing lane. No component bypasses the alpha gate, the fences, or operator law.

## 1. Evidence base (from this machine's ledgers, 2026-11-16)

| Finding | Human quirk exposed |
|---|---|
| Lottery 94.4% wr yet -$1.92; Polymarket NO@0.0-0.1 settles 95.8% (n=96) | longshot bias - people overpay for hope |
| Certainty lane 95.45% wr (21/22), calib gap 1.5c | harvesting the same bias from the sell side works |
| Hours 0Z/22Z/4Z/5Z pay +9 to +14c/ct; 17Z/9Z/23Z bleed -6 to -10c; good_utc still blesses 15Z (-1.3c/ct) | mood-by-clock; config lags scoreboard |
| Detective: XRP YES@0.4-0.5 = 100% wr (n=21), XRP NO@0.5-0.6 = 86.8% (n=190); BTC YES@0.4-0.5 = 0% wr (n=25) | per-asset crowds misprice in OPPOSITE directions |
| Whale logger: 3,433 prints, $44k-$155k bursts/60s on BTC 15m | humans-with-money leave tradable fingerprints |
| 8/8 KXBTCD barrier-ladder loss cluster (ops log) | herd clustering on the same story |

## 2. Laws that stay sacred (non-negotiable)

1. OPERATOR_LAWS.md: no fee-attached exits, ever; per-order cap $0.50 general /
   $1.05 extremes set {certainty, sniper, lottery}; size is the loss limit.
2. Evidence religion: every new signal records shadows from day one via
   `CALIB.shadowOpen({ ticker, side, strategy, claimed, price, ... })`; nothing
   trades size until its own settled rows pass an arm-gate (>=14d or >=5000
   graded rows, pnl positive ex-best-day, bands realizing >= claimed).
3. Rate budget: every new scanner obeys the 429 circuit breaker, memoization,
   and scan budgets. No new unbounded loops.
4. Hygiene: new modules are committed files; one-off probes stay untracked.

## 3. Components

### C0. Quick wins - scoreboard-driven config refresh (no new code paths)

- Refresh `good_utc`/`blocked_utc` from the CURRENT shadow table: drop 15Z,
  admit 22Z/0Z/4Z/5Z candidates (keep the trading-hours law mechanism as-is).
- Certainty harvest widening IN DRY ONLY: min_z 3 -> 2.5, feed-age gate 2000ms
  kept, max_concurrent 10 -> 12 (95.45% wr deserves more sample rate).
- XRP lane concurrency +1 (its cells are the best in the book: 100%/86.8% wr).
- Lottery pricing audit: 94.4% wr but negative pnl means entry prices 0.95-0.985
  overpay; either tighten sigma floor to >=5 or park the lane (evidence decides).
- Acceptance: config diff only, `/api/config` reflects it, next-day scoreboard
  shows the hour-band mix shifted; no law file changes.

### C1. Weirdness Miner - the savant-cell interaction cube

- **Purpose:** generalize the detective's 2-D cells (lane x band) to the full
  interaction cube where illogical-but-paying patterns live.
- **Mechanism:** new module `savant.js`, run inside the detective's pass cadence
  (NEVER trades). Features: `hour_utc x asset x price-band x side x
  crowd_recent_streak (from C3) x whale_present_5m (from C2 log) x
  ladder_cluster x day_of_week`. Walk-forward verified exactly like the
  detective: train on t-1, test on t; keep cells with n_test >= 30, wr >= 65%,
  pnl positive EX-BEST-DAY (never arm on a heater), fee-adjusted edge >= 3c.
- **Output:** proposed "SAVANT CELLS" exposed at `/api/savant` with full stats
  and an arm-gate verdict each (same verdict shape as `/api/shadow` arm_gate).
- **Integration:** reads settled rows from `trading.db` + calibration ledger +
  whale log; pure read-only mining; dashboard card `SAVANT`.
- **Fences:** cells auto-expire when rolling 14d stats decay below thresholds;
  max 3 armed cells at once (mirror only).
- **Acceptance:** within 7 days, >= 10 mined cells with n_test >= 30; the XRP
  100%-wr cell and the 17Z bleed must be rediscovered by the miner unprompted
  (regression sanity); zero trades placed by the miner itself.

### C2. Whale-Wake Reflex - trade the fingerprints

- **Purpose:** convert the existing whale logger (state.whales.log, 3,433
  prints) from passive log into a measured conditional edge.
- **Mechanism (two stages):**
  1. **Learn:** nightly join whale prints -> market settle: compute
     `P(win | whale burst at price_ref R, minutes-to-close M, asset A, side S)`.
     Persist to a whale-wake table (state or trading.db) with n per cell.
  2. **Act:** once a cell has n >= 40 and conditional edge >= 4c vs quoted
     price, open a dry lane `whale_wake` that, on a qualifying print, re-checks
     the live book (quote-freshness gate, same as certainty feed-age law) and
     books either FOLLOW (join the steam) or FADE (offer exit liquidity) per the
     learned sign. Every entry double-booked: dry position + shadow row
     strategy `whale_wake` (anti_model precedent).
- **Fences:** per-asset cooldown 120s after any whale_wake entry; max 2
  concurrent; the 429 breaker owns the re-check reads; hard price band 0.55-0.97.
- **Acceptance:** learn stage ships first and reports P(win|whale) cells with
  n >= 40 within 5 days; the act lane stays OFF until its own arm-gate verdict
  says READY (operator flips it, one button, harvester precedent).

### C3. Crowd-Mood State - revenge and hot-hand features

- **Purpose:** encode the crowd's recent EXPERIENCE as features the miner (C1)
  and personas (C5) can condition on. Humans revenge-bet and chase hot hands.
- **Mechanism:** new pure module `mood.js`: for each (asset, horizon) maintain
  rolling crowd streak = volume-weighted outcome of the last K settled markets
  (K=5): `{ asset, horizon, crowd_streak: -3..+3, dollars_lost_recent, ttl }`.
  Updated from the existing settle sweep - zero new API calls. Exposed at
  `/api/mood` and injected into C1's cube and C5's context tape.
- **Acceptance:** mood features present in >= 1 mined savant cell or shown
  non-predictive with numbers (either outcome is evidence); no behavior change
  to existing lanes.

### C4. Cross-Venue Crowd Radar

- **Purpose:** two crowds price the same events; the disagreement is signal.
- **Mechanism:** extend the existing arb logger (already polls Polymarket
  gamma, zero-cost) to ALSO record a `crowd_gap` series: kalshi_yes_mid -
  pm_yes_mid per matched pair, timestamped, into a whale-log-style ring
  buffer. Add free sentiment priors polled at most every 15m with negative
  caching + breaker: crypto fear&greed index (public, keyless). Funding/OI
  already flow via perp_feed. New read-only endpoint `/api/radar`.
- **Fences:** PM remains evidence-only (never trades); no new auth keys.
- **Acceptance:** crowd_gap series recorded for >= 80% of matched daily rungs;
  a nightly correlation report crowd_gap vs settle. Feeds C1's cube.

### C5. Committee of Degens - LLM persona ensemble (THE crystal ball)

- **Purpose:** LLMs are trained on humanity's text - they hold human priors,
  moods and stupid patterns as pattern-completion. Use them as human-intuition
  simulators, graded like any other signal.
- **Mechanism:** new module `committee.js` wrapping the existing `kilo.chat()`
  (free-tier model chain, 20s timeout guard, usage log already built in).
  Five personas - THE WHALE (cold, size-aware), THE DEGEN (momentum chaser,
  revenge-bets), THE MARKET MAKER (fades overreaction), THE TOURIST (buys the
  obvious story), THE SAVANT (pure pattern-match, explicitly allowed to be
  illogical) - each receives the same CONTEXT TAPE: last 30 prints, whale
  bursts (C2), price path vs strike + tau, hour + mood state (C3), ladder
  clustering, the math brain's fair value, recent crowd results. Each returns
  strict JSON `{ p_yes, confidence, one_line_reason }` (parse-fail = abstain).
- **Signal shape:** ensemble mean (consensus), spread (agreement), and
  degenerate-divergence (degen+whale vs mm+savant) become FEATURES. Cadence:
  committee convenes ONLY on candidate markets that already pass the cheap
  gates (rate budget: <= 10 conventions/hour, memoized per market per window).
- **Shadow law:** every convention writes shadow rows strategy
  `committee:consensus` / `committee:divergence` with claimed = ensemble p.
  Per-persona grades accumulate for the scoreboard; personas that lie
  (claimed - realized >= 8c over n >= 50) are auto-benched for 48h
  (updateWeights precedent).
- **Fences:** LLM NEVER orders, never sizes, never touches state.lanes. It is
  a feature factory. If the Kilo gateway is down, committee abstains silently.
- **Acceptance:** >= 200 graded shadow rows within 7 days; scoreboard table at
  `/api/committee` with per-persona claimed-vs-realized calibration.

### C6. Conviction Stacking - bigger money without breaking laws

- **Purpose:** more money per winning setup, strictly evidence-gated.
- **Mechanism:** extend `conviction.js` press levels with a STACK MULTIPLIER:
  when >= 3 independent evidence sources align on one candidate (armed savant
  cell + whale-wake signal + committee consensus + good-hour + mood), press
  level climbs the EXISTING ladder (1.0 -> 1.5 -> 2.0) - the ladder itself is
  unchanged, only its inputs multiply. Additive: every existing gate still
  runs. Cap: press never exceeds level 2 and never breaches the $0.50 / $1.05
  order caps; concurrency scales with proven cells (max +2).
- **Acceptance:** stack reasons logged per entry (`state.lanes.*.last_stack`);
  stacked entries tagged so the scoreboard grades stacked-vs-unstacked
  separately; stacked wr >= unstacked wr over the first 100 stacked settles,
  else the multiplier auto-reverts to 1.0 (evidence over hope).

## 4. Build order and phases

- **Phase 1 (day 0-2):** C0 config refresh + C3 mood.js (pure, zero API) +
  C1 learn-stage miner. Commit + push each.
- **Phase 2 (day 2-5):** C2 learn stage (whale x settle join), C4 radar series.
- **Phase 3 (day 5-8):** C5 committee (feature factory) + C6 stacking inputs.
- **Gate between every phase:** node --check, existing tests green, boot
  healthy, scoreboard rows accumulating. LIVE gets NOTHING until a component's
  own arm-gate verdict says READY and the operator orders the twin.

## 5. Risks and guards

- **Overfitting (the big one):** walk-forward only, ex-best-day pnl, n_test
  >= 30, fee-adjusted, auto-expiry on decay, max 3 armed cells.
- **LLM hallucination/latency:** strict JSON parse or abstain; 20s timeout
  already in kilo.js; features-only (never orders); per-persona firing.
- **Rate budget:** committee cadence caps + memos; radar 15m negative-cached;
  whale re-checks under the 429 breaker.
- **Law drift:** no changes to OPERATOR_LAWS.md, caps, or the transmission
  gate in this work; extremes-set amendments only by operator order.

## 6. Out of scope

- LIVE repo changes (twin ports are a separate operator decision per phase).
- Real-money transmission flip. Sizing above the caps. New paid API keys.
- The dream-simulator (agent-based prospect-theory agents) - noted as a
  future phase 4 if C1-C5 show the crowd is priced wrong systematically.

## 7. Observability

- New endpoints: `/api/savant`, `/api/mood`, `/api/radar`, `/api/committee`,
  `/api/whale-wake`.
- Dashboard: one CROWD BRAIN card (mirror `dry-home.html`) with the five
  component states + top savant cells; tape lines for committee conventions
  (DarkCyan notice precedent) and whale-wake learns.
- MASTER_TRACKER.md gets a dated addendum per phase (house convention).

