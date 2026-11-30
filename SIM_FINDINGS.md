# SIM FINDINGS — what the real data says (2026-11-30)

**Written for whoever runs `node tools/sim.js` next. The headline is not an edge — it is that the
first headline was a lie, and how it was caught.**

## 1. The method

`tools/sim.js` scores **7,560 candidate rules** (`side × price band × min model edge × min fair
floor × asset`) against this repo's own recorded settlements in `trading.db → trades`, then:

1. **walk-forward** — rows are sorted by time and split 65/35. A rule must be **EV > 0 in train
   AND test**, with n ≥ `--min-n` in both. The split is never shuffled: the future is the thing
   being tested.
2. **bootstrap** — each survivor's own rows are resampled **10,000 times** (`--boot`) to get the
   distribution of EV/contract under a different roll of the same dice. A rule is kept only if
   the **5th percentile is still positive**.

The one law it uses, and it is exact: a contract bought at price `p` pays `1 − p` if it wins and
costs `p` if it loses, so

```
EV per contract  =  winRate × (1 − p) − (1 − winRate) × p  =  winRate − p
```

Everything below is that, minus fees.

## 2. THE FIRST RUN WAS RUBBISH, AND IT LOOKED MAGNIFICENT

Against the raw table it reported ranks like:

| side | band | edge | n | win% | EV/contract | boot p05 |
|---|---|---|---|---|---|---|
| NO | 0.36-0.42 | 0.10 | 3910 | 65.3 | **+26.7c** | +17.9c |
| YES | 0.32-0.40 | 0.05 | 1348 | 80.5 | **+44.8c** | +26.1c |
| YES | 0.32-0.38 | 0.10 | 548 | **100.0** | **+64.7c** | +34.2c |

**A 100% win rate over 548 rows is not an edge, it is an alarm.** Checking the slice instead of
banking it:

```
97,491 settled rows  →  only 1,146 distinct market_ids, 1,312 distinct placements
KXXRP15M-26NOV112245-45 NO:  272 rows, ONE exit_timestamp, exit_price 1.0 on every one
xrp_updown: 313 rows, 313 wins       hyperliquid_1h_updown: 289 rows, 0 wins in 2 hours
eth_1h_updown: 142 rows, all ONE timestamp
```

**The `trades` table is 84× duplicated, and the duplication clusters on winners** — so it inflated
exactly the bands the optimiser was searching, turning one duplicated winning settlement into a
"rule" with a +64c edge. The rule space had found the shape of the `INSERT`, not the shape of the
market. `tools/sim.js` now **dedupes to one row per `(market_id, side)` by default** — a market
settles once, so that is the only honest unit of independence — and prints the duplication factor
in its header. `--no-dedupe` exists to inspect the raw table, never to decide with it.

**The general lesson, which is the one this repo keeps re-learning:** the number was
arithmetically perfect and completely wrong, because the *field* it came from meant something
else. 1,037 "rules" survived on the dirty sample. **50** survived on the clean one. That gap is
the size of the lie.

## 3. THE REAL ANSWER (deduped: 1,158 settled markets, 2026-10-30 → 2026-11-30)

Honest baseline: **win rate 56.2%, +3.33c per contract.**

Every rule that survived **both** walk-forward and the 10,000-resample bootstrap is the same bet:

| rule | full n | win% | avg price | **EV/contract** | boot p05 | boot p50 |
|---|---|---|---|---|---|---|
| **NO 0.44-0.52, edge >= 0.05** | **446** | 53.6% | 0.472 | **+5.90c** | **+2.56c** | +5.26c |
| NO 0.42-0.50, edge >= 0.05 | 484 | 52.3% | 0.464 | +5.45c | +1.32c | +5.10c |
| NO 0.44-0.50, edge >= 0.05 | 421 | 54.2% | 0.470 | +6.75c | +0.37c | +5.80c |
| NO 0.40-0.48, edge >= 0.05 | 327 | 50.5% | 0.445 | +5.54c | +0.40c | +5.02c |
| NO 0.46-0.50, edge >= 0.05 | 325 | 53.2% | 0.478 | +5.06c | +0.26c | +5.37c |
| NO 0.44-0.50, ETH only | 173 | 54.3% | 0.469 | +7.14c | +0.21c | +6.67c |

**Three findings, in order of usefulness:**

1. **The edge is in cheap NO (0.40–0.52), not in the expensive zone we trade.** The live 0.72-0.78
   zone measures **+2.5c**; the cheap zone measures **+5.9c with a +2.6c floor**. The book was
   working the worse half of its own edge — and `BAND_POLICY` was enforcing it: `entry_floor: 0.50`
   and `no.min: 0.50` **refused 0.40-0.50 outright**, and every lane was pinned at `min_price: 0.60`
   in persisted state.
2. **The model edge, not the price, separates signal from noise.** Rules with `edge >= 0.05` had a
   positive bootstrap floor; rules in the same bands *without* an edge requirement mostly did not.
   Cheap NO with no model edge behind it is a coin flip that happens to be priced cheap. And
   `edge >= 0.10` was *worse* than `>= 0.05` — the bar is a filter, not a maximiser.
3. **Nothing above 0.78 survived**, independently confirming the ceiling set earlier from the live
   book. No YES rule survived at all.

## 4. WHAT WAS CHANGED BECAUSE OF IT

| change | from → to | file |
|---|---|---|
| `BAND_POLICY.entry_floor` | 0.50 → **0.40** | `server.js` |
| `BAND_POLICY.no.min` | 0.50 → **0.40** | `server.js` |
| `BAND_POLICY.edge_floor` / `_good` | 0.04/0.03 → **0.05/0.04** | `server.js` |
| every lane `min_price` | 0.60 → **0.40** | `config.json` (merged over state at boot) |
| `BAND_POLICY.no.max` | 0.70 → 0.78 (earlier, live-book evidence) | `server.js` |
| lane `max_price` | 0.72 → 0.78 | `config.json` |

The ceiling stays at 0.78, `hard_ban_above: 0.90` stays, and the asset-window cap, hour law and
shadow-band law all still bind. The cheap-NO bet is the **lanes'** shape (model side + model edge),
not the lottery's (sell the overpriced favourite in 0.72-0.78), so the lottery's band was left
alone.

## 6. CORRECTION — I optimised the wrong table first, and caught it by re-testing

Everything in section 3 came from the `trades` table. **It is the wrong table**, and the tell was
cheap to follow: the shadow-band law was refusing `0.50 NO — proven −2.90c/ct over n=765` while my
sim called the same zone +5.90c. Two answers for one question means one of them is measuring
something else. Counting:

| table | settled rows | distinct markets | duplication |
|---|---|---|---|
| `trades` | 97,491 | **1,158** | **84.2×** |
| `calibration` | 6,973 | **4,363** | **1.6×** |

`calibration` is the clean sample *and* the bigger one — 4,363 deduped settlements against 1,158.
Re-testing the same recommended rules on it:

| rule | trades table (dirty) | **calibration (clean)** |
|---|---|---|
| NO 0.44-0.52 edge ≥ 0.05 | +5.90c | **+1.51c** |
| NO 0.42-0.50 edge ≥ 0.05 | +5.45c | +2.17c |
| NO 0.44-0.50 edge ≥ 0.05 | +6.75c | +3.02c |
| NO 0.40-0.48 edge ≥ 0.05 | +5.54c | +2.31c |

**My first applied change — opening the cheap zone to 0.40 — was wrong**, and it was wrong in the
most expensive way: it looked rigorous. The clean answer, deduped, NO by 4c band:

| band | n | win% | price | EV/ct |
|---|---|---|---|---|
| 0.50-0.54 | 459 | 50.1 | 0.513 | **−1.23** ← the only negative band |
| **0.54-0.58** | 291 | 59.5 | 0.553 | **+4.18** |
| **0.58-0.62** | 267 | 64.4 | 0.595 | **+4.91** |
| **0.62-0.66** | 175 | 69.1 | 0.635 | **+5.62** |
| **0.66-0.70** | 236 | 72.9 | 0.678 | **+5.13** |
| 0.72-0.78 | 81 | 77.8 | 0.752 | +2.56 |

And the clean full run (`node tools/sim.js` — it now defaults to `calibration`, 4,363 deduped,
1.6× duplication, 544 rules surviving walk-forward) agrees:

```
NO 0.56-0.60   test n=136   win 69.1% vs 0.576   EV +11.56c   bootstrap p05 +4.55c
NO 0.32-0.40   test n= 37   win 64.9% vs 0.381   EV +26.77c   bootstrap p05 +6.22c
```

**What was reverted and what stands:**

* `BAND_POLICY.entry_floor` **back to 0.50** and `edge_floor` **back to 0.04** — the 0.40/0.05
  pair came from the dirty table.
* `BAND_POLICY.no.min` = **0.54** (not 0.50, not 0.40). 0.50-0.54 is the single negative band and
  0.54-0.70 is the fat edge; the old floor of 0.50 admitted the loss-making band.
* Lane `min_price` = **0.54** (was 0.60). The old floor was cutting the best band in half.
* Ceiling stays 0.78.

**One honest lead, not yet a position:** cheap NO at 0.32-0.40 shows +26.8c with a bootstrap floor
of +6.2c — but on **37** test rows, and the adjacent 0.38-0.42 band wins only **43.1%**, which is a
coin flip priced like an edge. Erratic at small n is exactly what a false positive looks like, so
`no.min` stays at 0.54 until those bands grow a sample. It is written down here so the next run
checks it rather than rediscovering it.


```
node tools/sim.js --min-n 40 --boot 10000 --top 25      # writes tools/sim_results.json
```

* **Re-run as settlements accumulate.** 446 rows is a decent sample, not a large one, and the
  cheap-NO floor is only **+2.56c at the 5th percentile**. If the live book's own cheap-NO rows come
  in below that, the rule is refuted and the floor goes back up.
* **The simulator is only as honest as its dedupe.** Watch the header. If the duplication factor
  ever stops looking like 84×, the table was cleaned or re-broken and comparisons against older
  runs are invalid.
* **The duplicated tables are REPAIRED (2026-11-30, commit after this one).** `tools/dedupe-db.js`
  proved the identity key on the data before deleting anything, backed up the 102 MB database,
  then reduced `trades` **98,440 → 1,351** rows, `settlements` **137,834 → 1,328** and
  `fill_quality` **138,414 → 785**, and installed a UNIQUE index on each identity so it cannot
  recur. `trading.db` went from **102.1 MB to 7.3 MB**. The writer is fixed too - all six
  `syncStateToDb()` inserts are now `INSERT OR IGNORE` - and the proof is the restart test:
  before the repair every boot multiplied the history (that is how it reached 98,440 rows); after
  it, a restart moved trades 1,352 → 1,353, i.e. one genuinely new trade and nothing else.
  **The 0.50 NO cell the shadow-band law was refusing read `n=765, -2.90c/ct`; deduped it is
  `n=981, +0.24c`-** - so the law was rejecting a zone that measures *break-even*, not a loss.
  Re-run `tools/sim.js` after this repair: its numbers now come from a table that is honest.

