# GATEADJ — the Gate Adjustment Ledger & Loop

**What it is:** the standing mechanism for changing a gate/bar in the DRY book and
finding out whether the change was real. It replaces opinion with a pre-registered
record and a mechanical verdict.

**Name:** you asked for "something akin to adj-ing the gates". This is **GATEADJ** —
`gate` + `adj(ustment)`. Say "gate-adj". Files: `gateadj.js` (the maths),
`gateadj_run.js` (the loop), `gateadj.test.js` (proof the maths is right),
`gateadj/` (the ledgers), this document (the law).

**Why it exists, in the operator's words (2026-12-02):**
> *"call this thing something akin to adj-ing the gates and write it down so there is
> some continuous mechanism to analyze the experiments with the gates bars etc in dry
> here so we can get to spectacular results faster... you know not to do something
> statistically stupid so you will need a learn curve too so you can analyze seemingly
> moronic successes and sterilize the human out of it so even with illogical things that
> should not work we do them and analyze until the human stupidity to make absurd bets
> in prediction markets starts to make formulized sense to us."*

Translated into an engineering contract: **every hunch gets tested, nothing gets
believed, and my own priors are subject to the same court as the operator's.**

---

## 1. The three laws

1. **PRE-REGISTER.** `open` runs *before* the knob is flipped. Hypothesis, expected
   direction and baseline are written down then. A hypothesis invented after the data
   is a memory, not a prediction — and it is recorded as "backdated" when it is.
2. **OUTCOMES ONLY.** The verdict comes from settled trades, in **cents per contract**
   (`pnl / quantity`). No parameter, intention, doctrine or lane name may justify
   itself. If it did not pay, it did not work.
3. **NULL FIRST.** Before "X works" is accepted, the same statistic is recomputed with
   the labels shuffled. If naming the group matters no more than chance, the finding is
   a coincidence with a name attached. This is the *sterilize the human out of it* step.

---

## 2. The daily loop

```powershell
cd C:\Users\Device\GitReposMine\Kai-Mirror

# before you touch a knob
node gateadj_run.js open --id cooldown8 `
  --hypothesis "8s re-entry adds trades without losing edge per contract" `
  --expect up --knobs "entry_cooldown_sec=8" --before "entry_cooldown_sec=30"

# ... flip the knob (dashboard Config editor or POST /api/config) ...

# afterwards - as often as you like; each run appends to gateadj/history.jsonl
node gateadj_run.js eval --all
node gateadj_run.js report
```

Continuously (leave it running, or schedule it):

```powershell
node gateadj_run.js watch --every 900
```

The learn curve, and the sterility test:

```powershell
node gateadj_run.js curve                 # expectancy per 50 settled trades
node gateadj_run.js null --key strategy   # is the best lane real, or the luckiest label?
```

Prove the maths still holds after any edit to `gateadj.js`:

```powershell
node gateadj.test.js      # 11 groups, known answers, synthetic data
```

---

## 3. The decision rules (pre-registered — changing them is itself a gate change)

| Rule | Value | Why |
|---|---|---|
| `MIN_N` | **30** | below this, the answer is `insufficient`. 11-trade ghosts are how accounts die. |
| `T_CONFIRM` | **2.0** | with ≤5 hypotheses in flight |
| `T_CONFIRM_BUSY` | **2.5** | more hypotheses tested → higher bar (multiple-comparisons guard) |
| split-half | must agree in sign | the lottery pattern: great first half, dead second half |
| `BLOCK` | 50 | learn-curve block size |

Verdicts: `insufficient` · `leaning` · `unstable` (halves disagree) · `confirm` ·
`refute`. **Only `confirm`/`refute` may change doctrine**, and only after the split-half
agrees.

---

## 4. The absurdity register

Every claim that "should" be true or false by narrative gets a mechanical filter and the
same court. Register (all six are already registered):

| id | claim | where (filter) |
|---|---|---|
| `lottery-engine` | lottery is the entire engine | `strategy = lottery` |
| `no-72-90` | NO at 0.72–0.90 is where the money is | `side=NO, 0.72 ≤ price ≤ 0.90` |
| `cheap-sub-35` | buying under 35c is stupid | `price ≤ 0.35` |
| `sub-4c-edge` | below 4c calibrated edge loses (my veto) | `edge_at_entry < 0.04` |
| `high-prob-90` | >90% model probability is the trap | `fair_at_entry ≥ 0.90` |
| `yes-vs-no` | NO is the only side that pays | `side = YES` |

```powershell
node gateadj_run.js claim --eval --id cheap-sub-35
```


## 5. First rulings — 2026-12-02 (the register's opening session)

```
lottery-engine   n=268  wr 74.6%   -2.01 c/ct  t=-0.77   halves  +0.47 / -4.49  DISAGREE  -> UNSTABLE
no-72-90         n=184  wr 79.3%   +0.44 c/ct  t=+0.15   halves  +4.84 / -3.96  DISAGREE  -> UNSTABLE
cheap-sub-35     n= 69  wr 34.8%   +2.35 c/ct  t=+0.40   halves  -0.18 / +4.80  DISAGREE  -> UNSTABLE
sub-4c-edge      n=379  wr 50.1%   -7.40 c/ct  t=-3.30   halves  -7.46 / -7.33  AGREE     -> REFUTE
high-prob-90     n=492  wr 76.8%   -0.16 c/ct  t=-0.08   halves  +4.53 / -4.84  DISAGREE  -> UNSTABLE
yes-vs-no        n=227  wr 64.3%   +4.10 c/ct  t=+1.37   halves  +8.00 / +0.24  AGREE     -> LEANING
```

Read that honestly:

* **`lottery-engine` is dead, and the halves show why.** +0.47 c/ct in the first half,
  −4.49 in the second. A doctrine that was true when written and stopped being true -
  exactly what a split-half test exists to catch.
* **`no-72-90` is unstable in the same direction** (+4.84 -> -3.96). The band the doctrine
  called the engine does not hold out of sample. Not refuted; also not usable.
* **`cheap-sub-35` is the "moronic success" you asked for.** Buying under 35c, 34.8% win
  rate, **+2.35 c/ct**. It looks stupid by win rate and pays by expectancy - the `w > p`
  law is why it can. n=69, halves disagree: **not believed, not dismissed, queued for
  more sample.** That is the point of the register - this observation can no longer be
  lost, and it cannot be acted on prematurely either.
* **`sub-4c-edge` is my own veto, and the court upheld it** with the strongest result in
  the ledger: n=379, -7.40 c/ct, t=-3.30, halves in agreement. Registered so my logic is
  judged by the same rules as yours. That is what "your logic is your barrier" looks like
  when it is *right*: a measurement, not a preference.
* **`yes-vs-no` leans the opposite way from doctrine** (+4.10 for YES). Not confirmed.

---

## 6. The contract (read before arguing with the tool)

* **I may not veto a change with intuition.** If I think something is statistically
  stupid, I register it as a claim and let the court rule. `sub-4c-edge` is the model:
  the veto stood because the numbers said so, not because I said so.
* **The operator may not promote a hunch to doctrine.** Same court, same bar. The tool
  does not care who wants it.
* **A `confirm` is not a licence for size.** It is a licence for the next experiment.
  Expectancy is per contract; staking law stays separate and conservative.
* **Every verdict is append-only.** `gateadj/history.jsonl` keeps every evaluation, so a
  later reversal is visible as a reversal and never quietly rewritten.
* **Dead subsystems stay in the ledger.** `lottery`, `arb`, `whales`, `maker_harvester`,
  `all_no_markets` are excluded from lab aggregates (so a dead subsystem's lucky streak
  cannot flatter a live claim) but never deleted - they stay auditable, and
  `lottery-engine` above is the proof that keeping them pays.

---

## 7. Current gate inventory (DRY, 2026-12-02)

Changed today, pre-registered as `gates-2026-12-02` (a batch cannot attribute to a single
knob, so individual attribution is a follow-up experiment, not a claim):

| gate | was | now |
|---|---|---|
| `entry_cooldown_sec` | 30 | 8 |
| `loss_cooldown_sec` | 120 | 30 |
| `min_edge` | 0.002 | 0.0005 |
| `taker_min_edge` | 0.005 | 0.001 |
| `min_kelly` | 0.0002 | 0.00005 |
| `min_tau_sec` | 10 | 5 |
| `max_price` / `min_price` | 0.92 / 0.10 | 0.97 / 0.05 |
| `max_spread` | 0.30 | 0.50 |
| `max_market_entries` | 25 | 60 |
| `anti_stack_cap` / `cluster_cap` | 6 / 10 | 12 / 20 |
| `scanner_anti_stack` / `scanner_cluster_cap` | 4 / 10 | 8 / 20 |
| `lane_max_concurrent` | 3 | 6 |
| `band_policy.asset_window_cap` | 3 | 6 |
| **`band_policy.edge_floor`** | **0.04** | **0.04 - deliberately unchanged** (`sub-4c-edge`) |
| heat denominator | free cash (effectively ≥33% of equity) | lane settled equity (honest 99%) |
| lane paper capital | $55 | $2,000 (declared, delta-shifted) |

Also live but NOT yet registered: `certainty` loosened (`min_prob` 0.65->0.55, `min_z`
2.5->1.8, `cooldown_ms` 30s->10s, `min_margin` 0.005->0.002, `max_concurrent` 30->60).
**Open an experiment for it before the next change.** This table is a record, not a
permission slip.

---

## 8. Change log

| date | change |
|---|---|
| 2026-12-02 | created: `gateadj.js`, `gateadj_run.js`, `gateadj.test.js`, this document, `gateadj/` ledgers, 6 claims, experiment `gates-2026-12-02`. The tests caught two real bugs before first use: NULL pnl counted as break-even, and floating-point dust producing `t = 1.2e16` on a zero-variance series. |
