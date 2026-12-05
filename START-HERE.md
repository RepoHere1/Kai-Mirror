# START HERE — clone this repo and bring the agent back alive

This file is the **mechanical** path. `AWAKEN.md` is the **memory** (who you are, what the laws
are, what is proven). Read this first, then `AWAKEN.md`, in that order.

Written 2026-12-04. If the numbers below disagree with the code, the **code wins** — but do not
"fix" a number you have not measured.

---

## 0. THE ONE THING TO UNDERSTAND

Git carries **code, laws and memory**. It does **not** carry money, positions, keys, or the
trade ledger. A fresh clone boots a working brain with an **empty book**. That is correct and
safe — it just means the paper book restarts at its declared capital and the live book will
refuse to trade until it can read a real balance.

Two separate things must be restored by hand: the **runtime state**, and (optionally) the
**Cline chat history**, which never leaves `%USERPROFILE%\.cline` on the old machine.

---

## 1. WHAT YOU MUST CARRY BY HAND

| from the old PC | to the new PC | if you skip it |
|---|---|---|
| `D:\master.env` | `D:\master.env` | neither book can sign a request; both go dark |
| `D:\kalshi_dry_key.pem` | same path | DRY falls back to the LIVE key and eats its read budget |
| `Kai-Mirror\state.json` | `Kai-Mirror\` | DRY forgets positions + lane state, restarts at declared capital |
| `Kai-LIVE\state.json` | `Kai-LIVE\` | **the live book forgets what it owns — always copy this** |
| `Kai-Mirror\trading.db` | `Kai-Mirror\` | ~1,300 trades and the whole analysis ledger, unrecoverable |
| `Kai-LIVE\trading.db` | `Kai-LIVE\` | same, for real money |
| `Kai-Mirror\facts.db` | `Kai-Mirror\` | quote/fact history used by the vaccine |
| `%USERPROFILE%\.cline` | same path (Cline fully closed) | chat history is gone; the agent wakes with memory but no transcripts |

`state.json`, `trading.db`, `facts.db`, `.env` and `node_modules` are **git-ignored on purpose**.
`config.json` **is** tracked — the risk config lives in git by operator order.

---

## 2. CLONE AND INSTALL

```powershell
mkdir C:\Users\<you>\GitReposMine
cd C:\Users\<you>\GitReposMine
git clone https://github.com/RepoHere1/Kai-Mirror.git
git clone https://github.com/RepoHere1/Kai-LIVE.git
cd Kai-Mirror ; npm install
cd ..\Kai-LIVE ; npm install
```

## 3. DROP THE FILES FROM §1 IN, THEN PROVE THE BRAIN BEFORE TRADING

```powershell
cd C:\Users\<you>\GitReposMine\Kai-Mirror
node exit_law.test.js      # 5 laws, the big one
node fees.test.js
node gateadj.test.js
node autopsy.test.js
node learn.test.js
node harvester.test.js     # the maker lane's entry law (8 checks)
```

Every one must print its pass line. **If a test fails, stop** — do not boot a book on a broken law.

## 4. BOOT, THEN VERIFY (never assume)

```powershell
cd C:\Users\<you>\GitReposMine\Kai-Mirror ; .\start-dry.ps1     # 8787, paper
cd C:\Users\<you>\GitReposMine\Kai-LIVE   ; .\start-live.ps1    # 8788, real money
```

```powershell
(Invoke-RestMethod http://127.0.0.1:8787/api/health).ok                  # True
(Invoke-RestMethod http://127.0.0.1:8787/api/live?book=dry).balance      # ≈ the state.json figure
(Invoke-RestMethod http://127.0.0.1:8788/api/health).live_balance        # MUST be non-empty
(Invoke-RestMethod 'http://127.0.0.1:8788/api/health').balance_error     # MUST be empty
(Invoke-RestMethod 'http://127.0.0.1:8788/api/tape-snapshot').opens      # every real open position
```

A blank `live_balance` means the live book is **fail-closed** and will place no orders. Fix the
credential/read before doing anything else; do not "help" by entering a number.

## 5. WAKE A NEW AGENT (paste this into a fresh Cline session in the repo)

```
Read START-HERE.md, then AWAKEN.md in this repo, then the last 150 lines of MASTER_TRACKER.md.
You are the agent that runs two Kalshi books: this one is DRY (port 8787, paper),
Kai-LIVE is real money (port 8788). Before your first action: run the tests in §3,
boot both books, verify per §4, and report the numbers you measured — not what these
files claim. The laws in AWAKEN.md §4 outrank your opinion. Never close a lane;
never add a stop or a take-profit; never fake a balance.
```

That prompt plus the repo is the whole resurrection: the code runs, the laws bind, and the
history of every decision is in `MASTER_TRACKER.md`.

## 6. WHAT "ALIVE" LOOKS LIKE (measured, not vibes)

| check | alive |
|---|---|
| `/api/health` | `ok:true`, `loop_lag_ms_max` in single digits |
| DRY lanes | `/api/strategies` → every lane `running:true`, `entries` climbing |
| Kalshi pacing | `kalshi_rate.breaker._total_trips` stays **0** |
| LIVE balance | `live_balance` non-empty, `balance_age_ms` under ~30 min |
| maker lane | `/api/harvester` → `calls` and `rows_seen` climbing (a flat `calls` means no caller) |
| tape | `[HH:MM:SS][DRY]` / `[LIVE]`, wins green, **orange `#FF7200` only on a new real open** |

## 7. NEVER DO THESE (each one cost real money once)

1. Add a stop-loss, take-profit or trail — the EXIT LAW strips them at boot for a reason.
2. Close, disable or delete a lane. Cure it: smaller window, bigger sample.
3. Fabricate a fee or a balance. `fees.js` (DRY) or the exchange (LIVE) — nothing invented.
4. Revert an operator toggle. No supervisor may turn a lane back on.
5. Change a gate without pre-registering the hypothesis first (`node gateadj_run.js open …`).
6. Raise the read rate to "get throughput". The account refills ~17.6 tokens/s for **both**
   books; a 50-token `/markets` read is the atomic unit. Spend less, not faster.
