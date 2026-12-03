# EXIT LAW — WE HOLD TO EXPIRY. BOTH BOOKS. NO EXCEPTIONS.

**Operator order, 2026-12-02:** *"irradicate any early exit shit from live we hold to
expire as the LAW of both books write it down so that never happens again."*

## The law

> **A position leaves the book in exactly two ways: it settles, or the exchange voids or
> refunds the market. Nothing else. No stop loss. No take profit. No trailing stop. No
> time-decay exit. No manual flatten. No kill-switch liquidation.**

Enforced in code, in both books, by `exit_law.js`. Every close path calls
`assertHold(reason, ctx)` **before** it touches a position. A non-terminal reason is
refused, logged as `[EXIT_LAW] REFUSED early exit (...)`, and counted.

## Why a module and not a comment

Both books already *said* this. LIVE's `server.js` carries
`feeExitDecree: 'NO stop_loss, NO take_profit, NO trail_stop (2026-11-07)'`, sets
`stop_loss: 0` and `take_profit: null` on every position, and has an `OPERATOR_LAW`
assertion. And it still happened:

| exit_reason | n | settled | early | P&L |
|---|---|---|---|---|
| `stop_loss` | 119 | 0 | **119** | **−$175.34** |
| `take_profit` | 38 | 0 | **38** | +$120.87 |
| `trail_stop` | 21 | 0 | **21** | +$28.28 |
| `time_decay` | 3 | 0 | **3** | +$0.52 |

181 fee exits against 9 settlements. The stop-loss leg alone gave back **$175**. A rule
that lives in a comment is a rule that already lost once.

**One correction worth recording:** all 190 of those LIVE rows were opened
2026-10-31 → 2026-11-03 and share a single `created_at` of `2026-11-07T19:46:06Z` — they
are a pre-law migration batch, not current behaviour. LIVE has opened nothing since. So
the correct reading is *"the old build churned the account and the money went to fees"*,
not *"the current build is doing it"*. The law below exists so the current build can
never start.

## Enforcement points (all of them)

**Kai-LIVE / server.js**
- `bookLiveExit(pos, qty, exitPrice, feePerContract, reason)` — the **partial-sell** path
- `closeLivePosition(pos, exitPrice, reason, result)` — full close
- `closeAllNoPosition(position_id, exit_price, exit_reason)` — the all_no book
- boot: `EXIT_LAW.neutralize(state.runtime)`

**Kai-Mirror / server.js**
- `closeDryPosition(pos, exitPrice, reason, result)`
- `closeScannerPosition(position_id, exit_price, exit_reason)`
- boot: `EXIT_LAW.neutralize(state.runtime)`

If you add a close path, call `assertHold` first. The test suite (`exit_law.test.js`)
covers the allow-list, the refusals, the counter and boot neutralisation.

## Allowed reasons (terminal, non-discretionary)

```
settled   settled_no_result   void   refund   cancelled   expired
```

Nothing else. `stop_loss`, `take_profit`, `trail_stop`, `time_decay`, `manual`,
`flatten`, `risk_off`, `kill_switch` — refused. Adding a new allowed reason is a code
change with a commit message explaining why it is terminal, never a call-site decision.

## Boot neutralisation

`stop_loss`, `take_profit` and `trail_stop` are **stripped from `state.runtime` at every
boot** and the change is printed:

```
[EXIT_LAW] config asked for early exits - stripped: stop_loss=0.2 -> null
```

This exists because it already happened once: on 2026-12-02 the paper book's config was
copied into LIVE and it carried `stop_loss: 0.2`. A version-controlled risk config sits in
git and is merged over state at boot, so without this the file could re-arm a stop loss
that no one asked for on that book. Now it cannot.

## Why holding is also the better trade, not just the rule

- Settlement pays `qty × $1.00` and **charges no exit fee**; an early exit pays a second
  taker fee, which is a guaranteed loss on every trade you touch.
- The autopsy ledger decomposes every win as `gross = claim edge + outcome`. Selling early
  truncates the outcome atom — the exact part of the payout the model does not control and
  the part that has been paying.
- A book that cannot exit early cannot panic-exit a position before its own thesis
  resolves, which is the whole difference between a measured strategy and a mood.

## If you think you need an early exit

You probably need a smaller position, or a better entry. Register the idea in the GATEADJ
absurdity register (`node gateadj_run.js claim ...`) and let the settled ledger judge it.
The ledger is the only thing here allowed to change the law, and it changes it by evidence,
in a commit, with `ALLOWED` edited — not by a caller passing a string at 3am.
