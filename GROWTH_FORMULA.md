# THE GROWTH FORMULA — how DRY went from ~$350 to ~$6,000, and how to make it happen on purpose

Written 2026-12-03 for the operator's question: *"analyze the hyper shit out of why DRY MODE
went from $350 to $6000 and write the formula for that here so we can reproduce that on
purpose in live and dry now."*

Every number below is reconstructed from the settled ledger (`trading.db`), not from a panel.
State at time of writing: settled trades 2,527; realized **+$4,022.36**.

---

## 1. The bridge, with nothing hidden

```
$305    legacy combined paper seed (the old real-cash snapshot)
+$1,945  paper capital DECLARED on 2026-12-02 (lane book 55 -> 2,000)   <- BOOKKEEPING
+$4,022  realized by the settled ledger                                <- PROFIT
-------
$6,272  reconstructed balance   (the page shows the same union)
```

**Half of the jump is bookkeeping.** The lane book was seeded with `$305 − $250 scanner = $55`
— the legacy real-cash snapshot `paper_rebase.js` exists to remove — and was holding $87 of
positions against it, which is why every lane reported `portfolio heat limit`. Declaring
$2,000 earned nothing; it removed a capital constraint that was refusing 100% of candidates.

The remaining **+$4,022 is real ledger profit**, of which:

| slice | amount |
|---|---|
| lane book | **+$4,102.93** |
| scanner book (certainty/sniper/lottery) | −$80.57 |
| **fees never booked** (est. 0.07·p·(1−p) per contract) | **−$672.61** |
| **true realized, if fees had been charged** | **≈ $3,349.75** |

2,527 of 2,527 rows book `pnl` gross of fees. Every expectancy in the lab is therefore
optimistic by roughly 1–2 c/ct. Stated here so nobody quotes $4,022 as money.

## 2. The mechanism: fixed edge × growing stake

```
block   n    avg contracts   avg pnl/trade   c/ct
   1   315            1.4          0.006     3.61
   4   315            1.7          0.040    -1.55
   6   315           34.8          2.647     5.38
   7   315           48.3          6.026     7.49
   8   315           49.7          4.053     4.78
```

Edge per contract barely moved (2.4–7.5 c/ct). What changed by 35× is **contracts per trade** —
stake is a percentage of equity (`risk_pct_per_trade 0.05`, `round_risk_pct 0.20`) and the caps
were raised (`anti_stack 12`, `cluster 20`, `max_market_entries 60`, `lane_max_concurrent 6`,
`order_max_dollars 25`).

So: **growth = edge × stake × trade count.** The biggest day was **2026-12-03: +$2,916.21**,
the day the 16 gates were loosened — not a coincidence, that is the formula being fed.

## 3. THE FORMULA

Let `E` = equity, `p` = price paid, `c` = edge in cents per contract, `S` = stake per trade.

```
contracts      q   = floor( S / p )
dollars/trade  D   = q × c/100
stake          S   = min( risk% × E , order_cap , lane_cap )
                     risk%     = 0.05 (DRY) / 0.02 (LIVE)
                     order_cap = max_order_dollars / order_max_dollars

equity step    E'  = E + D
per-trade ROI      = (c/100) / p        e.g. 5c edge at p = 0.50  ->  10% per trade
```

Two regimes, and DRY is in the second:

* **Compounding** (`S = risk% × E`, uncapped): `E' = E (1 + risk% × ROI)` → exponential;
  doubling time `= ln2 / (risk% × ROI × trades/day)`.
* **Capped** (`S = order_cap`): `E' = E + order_cap × ROI` → **linear**. That is DRY now.

The line worth memorising:

```
GAIN/DAY  =  N_fills × stake × (edge_cents / 100) / price
```

## 4. Reproducing it on purpose

| book | N_fills/day | stake | ROI | gain/day |
|---|---|---|---|---|
| DRY | ~1,100 | ~$25 | ~10% | **~$2,750** (2026-12-03 produced $2,916) |
| LIVE | ~2 | ~$2 | ~10% | **~$0.40** |

Same formula, same edge, a ~5,000× gap — entirely `N_fills` and `stake`. The levers, in order
of leverage:

1. **N_fills.** LIVE is capped by the 33–49¢ corridor (edge law, 1,444-trade evidence) and by
   market availability — not by signal quality. Raise N by widening the *universe* (more series
   the model can price honestly) or by permitting more candidates per market. Do **not** raise
   N by lowering the price wall: that is exactly where the −$100.43 lived.
2. **stake.** `risk% × E` on $9.94 is $0.50, which is why the tiny-account minimum was needed —
   at $0.50 the arithmetic rounded every 85¢ contract to zero. Capital is the one lever no code
   can pull.
3. **edge per contract.** Measured at +3.87 c/ct in-scope (t=2.72, halves 1.54 / 6.20 agreeing).
   Real, thin, and fees eat 1–2 of those 3.87 cents.

## 5. Caveats, so the formula is used rather than worshipped

* The curve is **not monotone**: blocks 4 and 5 were negative (−1.55, −4.42 c/ct). Growth came
  from two strong blocks, not a straight line.
* The 2026-12-03 bonanza rests on a config whose GATEADJ verdict was **confirm at n=141,
  t=2.01** — it cleared the bar by 0.01. Provisional, not proven.
* Fees are unbilled on every row (−$672 estimated). `c` in the formula is gross.
* `certainty` was the only losing lane (−5.34 c/ct). Fixed at the gate, never by closing it.

## 6. STANDING LAW — NEVER CLOSE A LANE

**Operator order (2026-12-03): "never close a lane ever esp in dry we need diagnosis and fix
always."**

A losing lane is a diagnostic, not a verdict. The response is always: find the cell that loses,
gate it; find the cell that pays, keep it. Never switch the lane off.

* `certainty` lost −5.34 c/ct and was **not** closed. The loss was localised to claimed margin
  ≥ 0.15 (−9.68 c/ct, n=119 — essentially the entire loss) while 0.05–0.15 ran break-even.
  `certainty.max_margin = 0.15` removes the overconfident cell; the lane lands at −1.73.
* BTC looked like the culprit (−10.12 c/ct, n=114) and was **not** banned: 93% of that loss
  (−$54.39 of −$58.32) sat inside the same capped band, and after the cap BTC is −1.06. Same
  fix, no asset closed.
* The only things ever removed were lottery / arb / whale-flow — at code level, after
  −2.42 c/ct over 265 settled trades with no surviving out-of-sample edge. A measurement, not a
  mood, and their rows stay in the ledger as audit.

---

## 7. THE FUNDING LADDER (2026-12-03) — what capital actually buys

`stake = min(risk% × E, order_cap)`. On LIVE `risk% = 0.02`, so stake is 2% of equity until a
cap binds. That gives a clean answer to "how much do I need" — not as advice, as arithmetic:

| LIVE equity | stake @2% | contracts @0.25 | est. $/trade @10% ROI | trades to +100% |
|---|---|---|---|---|
| **$10 (now)** | $0.20 | **1** (floor) | ~$0.02 | ~5,000 |
| $100 | $2.00 | 8 | ~$0.20 | ~500 |
| $500 | $10.00 | 40 | ~$1.00 | ~500 |
| $2,000 | $25 (capped) | 100 | ~$2.50 | ~800 |

Three things this table makes obvious:

1. **At $10 the account is arithmetic-bound, not judgement-bound.** 2% of $9.94 is $0.20, and
   $0.20 buys one 20¢ contract. That is why the tiny-account minimum had to exist, and it is
   why the "growth" on LIVE is measured in cents while DRY measures in thousands.
2. **$100 is the first size where the engine behaves normally** — 8 contracts at 25¢, no
   rounding to zero, no 1-contract minimum needed.
3. **$2,000 is where the order cap binds** and growth goes linear by design. Beyond that,
   raising `max_order_dollars` is a separate decision with its own evidence requirement.

The honest sequencing: **N_fills first, capital second.** Capital multiplies the stake on
trades that exist; it does not create trades. A funded account on a thin universe just loses
its money slower, in bigger pieces.

**Where N comes from (the 2026-12-03 change):** the edge-law floor dropped 0.33 → 0.15 for
every lane, because the measured ledger said the bands it was blocking were the best in the
book:

```
px 0.15-0.25   n= 59   +16.59 c/ct   (was blocked)
px 0.25-0.33   n= 67   +23.79 c/ct   (was blocked)
px 0.33-0.40   n=209    +8.71 c/ct
px 0.40-0.49   n=894    +0.05 c/ct   (what the wall admitted: flat)
```

The 0.49 ceiling did **not** move: above 50¢ the 1,444-trade table is −$100.43 and no reading
of the data supports touching it.


