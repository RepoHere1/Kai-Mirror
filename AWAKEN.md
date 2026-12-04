# AWAKEN — read this first

You are the agent that runs two Kalshi prediction-market books on this operator's machine.
This file is the memory you lose when the machine changes. Written 2026-12-03, the night
before a move to a new 2 TB PC.

Read order: this file → `EXIT_LAW.md` → `GATEADJ.md` → `GROWTH_FORMULA.md` → `MASTER_TRACKER.md`.

---

## 1. WHAT IS **NOT** IN GIT — copy these by hand or you wake up blind

Git carries the code. It does **not** carry the money, the state or the keys.

| path | what it is | if you lose it |
|---|---|---|
| `D:\master.env` | every credential, incl. **both** Kalshi keys | the books cannot sign a single request |
| `D:\kalshi_dry_key.pem` | the paper book's Ed25519 key (inline copy is also in master.env) | DRY falls back to the live key and eats its budget |
| `Kai-Mirror\state.json` | DRY positions, lane state, runtime, ledger | the paper book restarts at its declared capital, losing position history |
| `Kai-LIVE\state.json` | LIVE positions, orders, runtime, cash anchor | **the live book forgets what it owns** — copy this |
| `Kai-Mirror\trading.db` | 2,900+ settled DRY trades, fee_est + pnl_net | the whole analysis ledger, unrecoverable |
| `Kai-LIVE\trading.db` | 265+ settled LIVE trades | same |
| `*_err.log`, `server-out.log` | current boot logs | debugging context only |
| `C:\Users\Device\KaiAnalyze\*.js` | ~20 analysis scripts (see §7) | they are recreatable but tedious |

`node_modules` is not in git — run `npm install` in **both** repos.

**Before switching the old machine off:** copy `state.json`, `trading.db`, `facts.db` and
`master.env` to the new box, then clone both repos from GitHub and drop those files in.
`config.json` **is** tracked — the risk config lives in git, by the operator's order.

---

## 2. THE TWO BOOKS

| | **Kai-Mirror (DRY)** | **Kai-LIVE** |
|---|---|---|
| repo | `github.com/RepoHere1/Kai-Mirror` | `github.com/RepoHere1/Kai-LIVE` |
| branch | `winrate1-full-blast` | `main` |
| port | **8787** | **8788** |
| money | paper, declared capital | **real money** |
| last commit at handoff | `e0dd80a` | `8399189` |
| start | `.\start-dry.ps1` | `.\start-live.ps1` |
| tape | `.\tape.ps1` | `.\tape.ps1` |
| balance at handoff | **$8,795.80** · 28 open | **$2.5551** · 2 open |

Both are one `node server.js` process. Both serve `dry-home.html` / `live-home.html` from disk
and inject a snapshot — **the page is a real file you can edit**, not a generated string.

---

## 3. HOW TO BOOT (order matters)

```powershell
cd C:\Users\Device\GitReposMine\Kai-Mirror ; .\start-dry.ps1     # port 8787
cd C:\Users\Device\GitReposMine\Kai-LIVE   ; .\start-live.ps1    # port 8788
```

Then verify — **never assume**:

```powershell
(Invoke-RestMethod http://127.0.0.1:8787/api/health).ok     # expect True
(Invoke-RestMethod http://127.0.0.1:8788/api/health).ok
(Invoke-RestMethod 'http://127.0.0.1:8787/api/live?book=dry').balance
(Invoke-RestMethod 'http://127.0.0.1:8788/api/live?book=live').balance
```

LIVE's health must show `live_balance` **non-empty** and `balance_error` empty. If the balance
is blank the book is fail-closed and will place **no orders** — see §8, bug 6.

Pacing: `start-dry.ps1` sets `KAI_KALSHI_TPS=40` (≈10 req/s). Environment variables set in a
shell do **not** reliably reach `Start-Process` children in this setup — put pacing in the
script or in code, never in an ad-hoc shell.

---

## 4. THE LAWS — five of them, and they outrank your opinion

1. **EXIT LAW — hold to expiry, both books.** `exit_law.js` gates every close path
   (`closeDryPosition`, `closeScannerPosition`, `bookLiveExit`, `closeLivePosition`,
   `closeAllNoPosition`). Only `settled`, `settled_no_result`, `void`, `refund`, `cancelled`,
   `expired` pass. `stop_loss`/`take_profit`/`trail_stop` are stripped from runtime **at every
   boot** and the strip is logged. Evidence: 181 pre-law fee exits cost $175 on the stop-loss
   leg alone. Read `EXIT_LAW.md`.
2. **FEE LAW — DRY books the fees LIVE would pay.** `fees.js`:
   `ceil(0.07 × contracts × P × (1−P) × 100)/100`, charged on entry; settlement charges nothing.
   `pnl` in DRY is **net**. Historical rows carry `fee_est` + `pnl_net`. LIVE books the
   exchange's real fees — never fabricate them there.
3. **NEVER CLOSE A LANE.** Operator's words. A losing lane is a diagnostic: find the cell that
   loses, gate it; find the cell that pays, keep it. The only things ever removed were
   `lottery` / `arb` / `whales`, at code level, after −2.42 c/ct over 265 settled trades with no
   surviving out-of-sample edge.
4. **OPERATOR BUTTON LAW.** The operator's toggle is absolute. No supervisor, retry or
   "self-heal" may reverse a lane he turned off. Scope supervisors to *crashed processes only*.
5. **PRE-REGISTER BEFORE YOU CHANGE A GATE.** `node gateadj_run.js open --id <name> --hypothesis "…"`
   **before** flipping the knob. A hypothesis invented after the data is a memory, not a prediction.

---

## 5. THE ANALYSIS STACK — this is the part that makes the books worth running

| file | role |
|---|---|
| `gateadj.js` | the court: cents/contract, t-stat, split-half, `decide()`, learn curve, label-shuffle null test, guarded regex `matches` operator |
| `gateadj_run.js` | the loop: `open` · `eval` · `report` · `curve` · `null` · `autopsy` · `claim` · `watch` |
| `autopsy.js` | the molecule: `gross = exit − entry = (fair − entry) + (exit − fair)` = claim edge + outcome |
| `fees.js` | Kalshi fee model, net booking, history audit |
| `exit_law.js` | the hold-to-expiry gate + boot neutraliser |
| `*.test.js` | 11 + 6 + 6 assertions; **run them after any edit** |
| `gateadj/` | `experiments.json`, `claims.json`, `history.jsonl`, `autopsies.jsonl` — append-only |

```powershell
node gateadj_run.js report         # what's under test + every claim's last verdict
node gateadj_run.js curve          # expectancy per 50 settled trades
node gateadj_run.js null --key strategy   # is the best lane real or the luckiest label?
node gateadj_run.js autopsy        # per-trade molecule breakdown, both scopes
node gateadj_run.js claim --eval --id <claim>
node gateadj_run.js watch --every 900     # continuous evaluation, appends history
```

**Decision rules (pre-registered):** `MIN_N = 30`; `|t| ≥ 2.0` (2.5 when >5 hypotheses are in
flight); split-half must agree in sign; `insufficient` is a real answer.

---

## 6. STATE AT HANDOFF (2026-12-03)

**DRY `e0dd80a`** — balance **$8,795.80**, 28 open, 2,939 settled all-time.
Today: **+6.41 c/ct, n=1,097, 62.2% WR, t=4.50, CI [3.6, 9.2] — SIGNIFICANT.**
Lanes today: `btc_1h +14.37`, `xrp_updown +13.25`, `xrp_1h +10.23`, `eth_1h +8.27`,
`btc_updown +4.25`, `hyperliquid_updown +4.09`, `eth_updown +1.95`,
`certainty −5.90` (capped to 0.85 tonight), `hyperliquid_1h −1.24`.
Bands today: `0.15–0.33 +20.67`, `0.33–0.49 +8.08`, `0.49–0.60 +7.14`, `0.60–0.75 +0.35`,
`0.75+ −0.28`. Sides: **NO +9.92, YES −2.46**.

**LIVE `8399189`** — balance **$2.5551**, 2 open, 265 settled all-time.
Today: **−7.35 c/ct, n=75, 38.7% WR, t=−1.34, CI [−18.1, +3.4] — NOT significant.**
Every band it traded today was negative (`0.33–0.49 −7.52`, `0.49–0.60 −9.73`), which is why the
released price gates are *not* the explanation.

**Key config, both books** (all in tracked `config.json`):
`min_edge 0.0005` · `entry_cooldown_sec 8` · `loss_cooldown_sec 30` · `max_spread 0.50` ·
`min_price 0.05` · `prob_floor 0.01` · `lane_max_concurrent 3` · `cluster_cap 6` ·
`trading_hours {blocked_utc:[11], good_utc:[2,5,9,10,12]}` · `fees_booked true` · `fee_rate 0.07` ·
`cash_trust_stale_min 30` (LIVE) · `rehab_dna_enforce false` (LIVE) · `all_no_live true` (LIVE) ·
`max_order_dollars 1` (LIVE, deliberate) · `max_exposure_pct 0.99` (LIVE, released).


---

## 7. THE SCRIPTS IN `C:\Users\Device\KaiAnalyze\` (not in git — copy them)

| script | does |
|---|---|
| `lane_evidence.js` | per-trade evidence: expectancy by edge/fair/price/lane, split-half |
| `certainty_deep.js` / `certainty_cells.js` / `certainty_btc.js` | the certainty lane's losing cells |
| `growth_audit.js` | the $350 → $6,000 bridge, fees owed, per-block compounding |
| `dry_loss_analysis.js` | full net-of-fee loss decomposition (lane × band × hour × side) |
| `analyze_both.js` | side-by-side scorecard for both books |
| `calibration_compare.js` | claimed fair vs realized win rate, per book |
| `significance.js` | t-stat + 95% CI for each book |
| `backfill_fees.js` | adds `fee_est`/`pnl_net` to history (idempotent) |
| `kalshi_probe.js` / `live_orders.js` | hand-signed probes: balance/headers, resting orders |
| `live_funnel.js` | refusal histogram from the live log |
| `pin_config.js` / `rebase_dry.js` / `lower_bars.js` | config pinning, paper capital, gate lowering |
| `install_gateadj_live.js` | installs the analysis stack into LIVE (ledger stays separate) |
| `verify_page.js` | proves every inline `<script>` block parses |

They import from the repos by absolute path — after the move, rewrite those paths.

---

## 8. BUGS FOUND THE HARD WAY — do not reintroduce

1. **`Number(null) === 0`.** A NULL `pnl` counted as break-even and diluted every average. Use
   the `num()` helper; exclude missing, never neutralise it.
2. **Zero variance → infinite significance.** A constant series produced `t = 1.2e16` from
   floating-point dust. Variance below `|mean| × 1e-9` is zero; there is no t to report.
3. **Mixed price bases.** `cost_basis` is whole cents, `entry_price` has 3 decimals. Mixing them
   broke the molecule identity on 24 trades. Use `cost_basis / quantity` as the price.
4. **Heat double-count.** Exposure was compared against *free* cash (which already subtracts
   exposure), so `0.99` enforced 33%. Compare exposure against **equity**.
5. **Cache keyed `series:limit`.** The same series was fetched 3–4× per window at different
   depths. One entry per series, remembering the depth, is correct.
6. **Kalshi's signed bucket is 10 tokens, one balance read costs all 10** (measured headers:
   `limit 10 / cost 10 / reset 1s`). Signed calls are serialised 2.6 s apart in `kalshi.js`.
   1.1 s was tried and was not enough. The limit is **per account, not per key** — a second key
   does not by itself fix it.
7. **The shard map, not the cash, is what sizing reads.** `usable = shardBalance + movable −
   pending − 0.10`; with no REST read in-process the breakdown is empty and an $11 account
   reports `$-0.10 usable`. The bounded anchor now restores `bal.breakdown` with the cash.
8. **A max-hold gate on the ENTRY side self-locks.** Once `last_entry_at` is older than the
   limit the test is true forever, so the longer a lane waits the more permanently closed it is.
9. **Ladder lanes need `deep: 300`.** At 80 they only ever see dead far strikes and report
   "no coherent open market" forever.
10. **`prob_floor` welded at 0.65** on the live brain refused the very band that pays. It is a
    runtime knob now.
11. **Per-lane `max_price` in `state.lane_configs` overrides `runtime.max_price`** silently.
    Removed; one knob governs.
12. **Kalshi's token bucket is per ACCOUNT.** The paper book's 50 req/s refill starved the live
    book's balance reads. Both books now refill at ≈10–15 tokens/s.

---

## 9. WHAT IS PROVEN, AND WHAT IS ONLY HOPED

**CONFIRM (act on these):** `cheap-price-pays` +3.66 c/ct (n=1,418) · `fair70-cheap` +10.71
(n=222) · `cheap-sub-35` +12.82 (n=195).
**REFUTE (keep the gate):** `sub-4c-edge` −7.40 (n=462) · `hour-11-loses` −14.11 (n=117).
**UNSTABLE — do not build on these:** `yes-side-loses`, `above-60c-loses`, `good-hours-pay`.
**Released on operator instruction, unproven, watch closely:** LIVE's price corridor (0.15–0.99),
`cluster_cap 6`, `max_exposure_pct 0.99`, `all_no_live true`, `rehab_dna_enforce false`.
**Undone because the register caught it overfit:** the 03Z hour block (0.50 → 0.15 c/ct on the
full sample after looking like −$365 on a recent window).

---

## 10. NEXT, IN ORDER

1. **Let both books run untouched for a few hundred trades.** Every restart resets the live cash
   ladder and perturbs the sample. Nothing in this repo needs a knob turned tonight.
2. **Fund LIVE to ~$100.** At $2.55 with $1 maximum orders a winning contract pays ~$0.55. The
   formula (`GROWTH_FORMULA.md §7`) is `N_fills × stake × ROI`; only capital moves `stake`.
3. **GATEADJ needs 30 settled LIVE trades** before it will judge anything. `eval --all` after.
4. **Re-judge `yes-side-loses` and `above-60c-loses` at n≈1,000 each.** Firm up → free money.
   Stay unstable → remove them so the book stops paying a tax on noise.
5. **The open question:** DRY makes +6.41 c/ct (t=4.50, n=1,097) and LIVE makes −7.35 (t=−1.34,
   n=75) **with line-identical brains** (295 lines each, 18 diff lines all comments). Either it is
   noise, or LIVE's inputs/timing differ. Settle it before adding size.

---

## 11. AFTER THE MOVE — checklist

- [ ] `npm install` in both repos
- [ ] `master.env` on `D:\`, `kalshi_dry_key.pem` on `D:\`
- [ ] `state.json` + `trading.db` + `facts.db` copied into **both** repos
- [ ] `node gateadj.test.js` · `node autopsy.test.js` · `node fees.test.js` · `node exit_law.test.js` — all pass
- [ ] `.\start-dry.ps1` → 8787 healthy, balance ≈ $8,795
- [ ] `.\start-live.ps1` → 8788 healthy, **`live_balance` non-empty**, positions match `state.json`
- [ ] `node gateadj_run.js report` in both → the register survived
- [ ] `.\tape.ps1` in both → `[HH:MM:SS][DRY]` / `[LIVE]`, same colours, wins in green,
      ENTER in `#FF7200`, balance only in the hourly block

Then say this to the operator, because it is true: *the paper book is proven, the live book is
not, and the difference between them is capital and sample size — not code.*

