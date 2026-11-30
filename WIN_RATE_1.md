# WIN RATE 1

**Written 2026-11-29 for every AI and human who touches this repo after me. Read this
before you change a lane threshold.**

The DRY book crossed a mark worth freezing: **83 settled trades at 78.3% win rate,
+$5.81, 0.68c per contract, 849 contracts settled.** At 78.3% on 0.72–0.90 NO contracts
the book is doing the hard thing: winning more often than the price it pays implies.

That is the event this file commemorates and, more importantly, the state this file is
here to protect. The code that produced it is fragile in a specific way — not technically
fragile, *doctrinally* fragile. Every number below is load-bearing, and every number below
was also, at some point, tuned by an operator reading a tape at 3am. If you change one
without new evidence, you are not improving the bot; you are deleting a measurement.

---

## 1. What actually produced the win rate

**Snapshot note:** the table below was measured when the ledger held **83 settled trades**
(the moment this file was commissioned). The book keeps running, so it has moved since —
at the time of the WIN RATE 1 commit it was **85 settled / 78.8% / +$11.99 / 872 contracts
(1.38c/contract)**, and by the end of that session **86 settled / 79.1% / +$14.61 / 883
contracts (1.65c/contract)**. Every figure is a snapshot of a live book; re-derive from
`/api/analysis` rather than trusting any number written in prose, including these.

Measured from the raw settled rows the API serves (`/api/analysis`), not from any panel:

| Slice | Trades | Win rate | P&L |
|---|---|---|---|
| **lottery** | 71 | 77.5% | **+$5.79** |
| certainty | 11 | 81.8% | −$1.13 |
| sniper | 1 | 100% | +$1.15 |
| **NO side** | 76 | 77.6% | **+$6.69** |
| YES side | 7 | 85.7% | −$0.88 |
| **entry 0.60–0.80** | 70 | 78.6% | **+$16.40** |
| entry 0.80–1.00 | 13 | 76.9% | **−$10.59** |

Read that honestly and the whole system is legible in two lines:

* **The lottery lane is the entire engine.** It is not the certainty lane, not the
  per-asset lanes, not the harvester. 71 of 83 trades and all of the profit come from one
  lane that most people would look at and dismiss as "buying lottery tickets".
* **Profit lives in the 0.60–0.80 entry band (+$16.40); the 0.80–1.00 band is where the
  book bleeds (−$10.59).** Same win rate in both (78.6% vs 76.9%) — *that is the point*.

## 2. The law that explains all of it: for a NO buy, you need win rate > price

A NO contract bought at price `p` pays `1 − p` and loses `p`. Its expectancy is:

```
EV = w·(1 − p) − (1 − w)·p        ->   positive only when  w > p
```

Everything above follows from that one line:

| Band | Win rate `w` | Break-even `p` | Verdict |
|---|---|---|---|
| 0.60-0.80 | 78.6% | needs `p` < 78.6c | **+EV** - average entry sits under break-even |
| 0.80-1.00 | 76.9% | needs `p` < 76.9c | **-EV** - entries at 0.81-0.90 pay as if `w` were 81-90% |

This is why a 78% win rate is not automatically good: **win rate is only half the
statement.** The bot is winning 78% of its trades and the 0.80+ entries still lose money,
because at 0.87 the market demands an 87% win rate. The lane that understands this - the
one pricing into the right half of the band - carries the book.

**So: `w > p`, not `w` alone. Any future claim of edge must be expressed against the price
paid, and any future tactic that raises the win rate by buying short odds has made things
worse, not better.**

## 3. The eight rules that make the lottery lane work

Verbatim from `server.js -> LOTTERY_DEFAULTS`, with the operator's own reasoning in the
comments. Do not read these as tunables. They are a doctrine.

1. **Sell NO, not YES.** 76 NO trades at +$6.69 vs 7 YES trades at -$0.88. The NO side is
   structurally the late-window favourite on the rungs the scanners admit.
2. **Trade only the 0.72-0.90 band** (`price_min: 0.72`, `price_max: 0.90`). This is
   deliberate: `BAND_POLICY` caps NO at 0.70 and bans 0.90+, so **0.72-0.90 is the lot the
   main lanes cannot touch** — the lottery owns its own zone instead of crowding the lanes
   that were already doing fine.
3. **`min_z: 0.5` — "not near-money", not "high confidence".** Sigma and price are
   inverse here: a >=2-sigma rung is ~0.95+ NO, the overweight zone. Requiring 2-sigma would
   have forced the lane into exactly the prices that lose. Lowering this is the single
   easiest way to break this lane.
4. **The VACCINE is the real gate, not sigma** (`vaccine_min_edge: 0.02`,
   `min_margin: 0.02`). The lane refuses any rung whose *measured price-zone expectancy*
   (adjusted model probability - price - fee) does not clear **2 cents**. This is the rule
   that turns a sigma screen into an edge screen, and it is the reason the win rate is real
   rather than lucky: **the lane is gated on outcomes that already happened at that price,
   not on how clever the model feels today.**
5. **A distance trade, not a latency race** (`max_feed_age_ms: 10000`). 10 seconds of
   feed staleness is acceptable because the lane is trading a distance, not a millisecond.
   It deliberately never competes where speed decides who wins.
6. **`cooldown_ms: 6h` per refused rung.** A rung the lane declined is re-priced *hours*
   later, not minutes. There is no revenge re-pricing loop.
7. **`vol_multiplier: 1.8` — deliberate pessimism.** The model's fair value is inflated
   against itself, same doctrine as certainty.js. The lane would rather skip a good trade
   than book a bad one.
8. **Percentage sizing off the shared bankroll** (`order_pct 0.025`, ceiling 0.05,
   `lane_budget_pct 0.33`), `max_concurrent: 6`. Not fixed dollars, so the lane scales
   with the book and cannot be turned into a single all-in bet.

## 4. The preservation contract

**Freeze, do not "improve".** `tools/check-server.js` now pins all eight values above.
If you believe one is wrong, the burden of proof is not an opinion — it is a settled-row
sample that beats the current configuration, showing `w > p` per band with n large enough
to matter. Put the numbers in the commit message.

Specifically, these are the changes that would silently destroy this book:

* raising `min_z` "for safety" -> pushes the lane into 0.95+ NO, the overweight zone;
* raising `price_max` past 0.90 -> moves entries into the band measured at -$10.59;
* dropping `vaccine_min_edge` below 0.02 -> removes the only outcome-based gate;
* shortening `cooldown_ms` -> reintroduces re-pricing churn with no new information;
* replacing % sizing with fixed size -> unbounded loss per rung (see section 5).

## 5. What is genuinely leaking — published, not yet acted on

Honesty cuts both ways. The book is profitable *and* it has three measurable leaks. I am
writing them down rather than changing them, because the operator's instruction was to
preserve what works, and none of them is currently fatal:

1. **The 0.80-0.90 sub-band of the lane is the loss.** The lane's own upper half sits
   inside the -$10.59 band. Fixing it is the highest-value change available, and the
   evidence is already in section 1.
2. **Percentage sizing at high price is why individual losses are large.** At
   `order_pct 0.025` on a ~$305 book, a 0.87 entry risks ~$7.63 to win ~$1.30 — which is
   exactly the -$8.71 / -$7.94 / -$7.52 losses in the tape. **A -$8.71 loss at 0.87 is the
   maths of section 2 arriving on schedule, not bad luck.** Sizing by *risk dollars* rather
   than *bankroll percent* would cap that; it is a change the next operator can justify
   with this file.
3. **All open positions tend to settle on the same 15-minute window.** One outcome decides
   the whole book. That is correlation, not diversification.

## 6. What the wider ecosystem says — MCP servers for prediction markets

Surveyed 2026-11-29. These are the real ones; each was checked against its own docs.

| MCP | Where | Transport / auth | Why it matters here |
|---|---|---|---|
| **Kalshi official MCP** | `https://api.elections.kalshi.com/mcp` | **Streamable HTTP**; public tools need no auth, portfolio tools use OAuth | Vendor-run. `search_markets`, `get_event_odds`, `get_market`, **`get_market_orderbook`** (10 YES + 10 NO levels), `get_market_links`; OAuth adds `get_balance`, `get_positions`, `get_orders`, `get_fills`, `get_settlements`. Wired into `.kilo/kilo.jsonc` by this commit. |
| **kalshi-ai-trading-bot** (ryanfrigo, 666 stars) | github | CLI + MCP + skill, MIT | Calls itself *"the honest edge layer... measures whether you actually beat the book instead of claiming it"* — the same thesis as this repo's audit work. |
| **kalshi-mcp.com** | hosted | your own Kalshi key | 51 tools, incl. **`audit_settlement_rules`** (a structured settlement-rule audit *before* trading) and `get_event_forecast_history` (probability distributions). |
| **Miles0sage/polymarket-mcp** | github, MIT | no key needed | EV + **quarter-Kelly** sizing + **arbitrage scan** + paper trading as first-class tools. |

### The genius worth borrowing (extracted, with attribution)

**From `kalshi-ai-trading-bot` — "Lessons From Live Trading"** (their words, condensed):

1. *"Market-implied probabilities on highly-watched economic releases are already
   efficient."* -> **Do not hunt edge in CPI/FOMC.** Our 15-minute crypto rungs are short
   and mechanical, which is exactly where a stale book can be beaten — **independent
   confirmation that the lottery lane is pointed at the right kind of market.**
2. *"Kelly fraction matters enormously... at a 45% win rate, three-quarter Kelly compounds
   losses catastrophically. Quarter-Kelly is what the example strategies use."* -> the
   `% of bankroll` sizing in section 3.8 is the same instinct; **cap it at quarter-Kelly.**
3. *"A 50% drawdown limit isn't a limit."* -> they enforce **20% (15% under CLI run) with
   the circuit breaker in the order path**, so it halts trades instead of logging a
   complaint. **Open question: do we halt, or do we log?**
4. *"Concentration creates correlated losses."* -> the section 5.3 risk, stated by someone
   who paid for it.
5. *"More trades without edge is faster path to zero... default scan interval 60s, not
   30s."* -> independent confirmation of this repo's own 429 work: the pacer rewrite from
   85 tok/s to 2-8 tok/s cost us nothing real, because scan rate was never edge.
6. Their ingestion note: `/markets` returns parlay (`KXMVE*`) tickers and real markets come
   from the **Events API with nested markets** — a direct lead for the 50-token
   `GET /markets` cost measured in this repo's pacer work.

**From `polymarket-mcp`:** EV and **quarter-Kelly** exposed as tools an agent calls
directly; arbitrage detected arithmetically (buy YES 0.45 + NO 0.43 = $0.88 for a
guaranteed $1.00). -> our `cents_per_contract` work is the same arithmetic, and the arb
scan is worth keeping in `/api/arb` exactly as a mechanical check.

**From `kalshi-mcp.com`:** `audit_settlement_rules` as a *pre-trade* gate. -> this is
`tools/reconcile.js` and `tools/backfill-exit-times.js` arriving from the other direction;
keep auditing settlement semantics, because a settled row is the only ground truth we have.

## 7. The one-paragraph version, for the next AI

The win rate is not the model being clever. It is a lane that sells **NO** in the
**0.72-0.90** prices the main lanes are forbidden to touch, only on rungs **not near the
money**, gated on **measured price-zone expectancy clearing 2 cents**, with **deliberate
vol pessimism**, **no speed race**, **no re-pricing churn**, and **bankroll-percentage
sizing**. Its profit lives below 0.80 and it bleeds above 0.80, because for a NO buy the
only thing that matters is **`w > p`**. Preserve those rules until you have settled rows
that beat them; publish the evidence when you do; and never let a metric be red unless
money was actually lost.

## 8. The measured recipe (2026-11-30) — what that winning window actually was

Operator: *"figure out what was happening in this time frame to make all these win trades …
we need to be able to on purpose create this kind of success on purpose always."*

**The answer is a law, and one band.** A NO contract bought at price `p` pays `1 − p` and
loses `p`, so expectancy is positive **only when the win rate beats the price paid**. Measured
on this book's own settled rows, in 2c bands (the old 40c-wide bands could not show this):

| band | n | win rate | needs > | gap | cents/contract | P&L | verdict |
|---|---|---|---|---|---|---|---|
| 0.72-0.74 | 19 | 73.7% | 72.4% | +1.3 | +0.87c | +$1.89 | EV+ |
| **0.74-0.76** | 22 | **81.8%** | 74.7% | +7.1 | +5.34c | **+$12.72** | EV+ |
| **0.76-0.78** | 16 | **81.3%** | 76.6% | +4.7 | +5.53c | **+$9.13** | EV+ |
| 0.78-0.80 | 20 | 75.0% | 78.3% | **−3.3** | −3.99c | **−$8.62** | EV− |
| 0.80-0.82 | 4 | 75.0% | 80.3% | −5.3 | −6.00c | −$2.58 | EV− |
| 0.86-0.88 | 3 | 66.7% | 86.7% | −20.0 | −37.3c | −$7.46 | EV− |

**The cliff is at 0.78.** Below it the lane wins 74-82% against prices of 72-78c; above it the
win rate *stops rising* (75%) while the price keeps going - paying more for the same thing. The
0.82-0.86 rows read EV+ on n=2 each, which is noise, not evidence.

**And a second, independent split - by asset:**

| asset | n | win rate | P&L |
|---|---|---|---|
| **HYPE** | 21 | **95.2%** | **+$39.01** |
| XRP | 16 | 81.3% | +$9.69 |
| BTC | 40 | 77.5% | −$1.47 |
| **ETH** | 20 | **60.0%** | **−$40.48** |

HYPE and XRP carry the book (+$48.70). ETH at the *same* prices wins **60%** where HYPE wins
95% - it is not the same trade, and at ~77c an entry needs a 77% win rate.

**So this is what the winning window was: HYPE NO rungs bought at 0.72-0.78.** The losers in
the same window were ETH NO rungs at the same prices, plus a handful of entries above 0.78
(negative in all four assets).

**What was changed on purpose** (`server.js → LOTTERY_DEFAULTS`): the band ceiling
**0.90 → 0.78**, with the table above in the comment. Nothing else. The rule is priced live on
the book by `/api/analysis`:

| rule | trades | win rate | P&L | delta |
|---|---|---|---|---|
| as traded | 97 | 78.4% | +$6.75 | — |
| **entry <= 0.78** | 73 | 78.1% | **+$21.97** | **+$15.22** |
| entry <= 0.78 and not ETH | 56 | 83.9% | +$56.22 | +$49.47 |

**THE CAP HAD TO BE SET IN TWO PLACES, AND THAT IS ITSELF A DEFECT.** `lotteryCfg()` merges
`state.runtime.lottery` **over** `LOTTERY_DEFAULTS`, so the persisted override in `state.json`
(`price_max: 0.9`) silently beat the new default: after the edit the source said 0.78 while the
lane **kept trading 0.9**. The runtime value is now 0.78 as well (set through
`POST /api/config`, the sanctioned path), and `tools/check-server.js` asserts the **effective**
value read back from `/api/lottery` instead of the source text. The doctrine in the code and the
doctrine in force are different things, and only one of them trades.

**ETH is published, not blocked - deliberately.** n=20 at 60% has a confidence interval wide
enough to include break-even, so a permanent asset ban is not yet justified; the band rule
rests on n=73 vs 24 and on the law itself. The `rule_tests` block recomputes both numbers every
time a trade settles, so the ETH decision gets made on a growing sample rather than on today's.

**The panel now teaches this**: `/api/analysis → by_price_band` carries `mean_entry`,
`breakeven_win_rate`, `edge_vs_breakeven`, `cents_per_contract` and a per-band `verdict`, and
`recommendations` states the recipe as a number. `tools/check-server.js` fails if a band stops
publishing the law, if a verdict contradicts win-rate-vs-price, or if the bands go coarse again.

— WIN RATE 1, 2026-11-29 (recipe added 2026-11-30)




