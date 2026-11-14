# OPERATOR_LAWS.md — ABSOLUTE. Not suggestions, not preferences. LAWS.
# Any AI (Cline, successor, or future agent) reading this file is BOUND by it.
# Changing or removing a law requires the operator's EXPRESS written say-so.

## LAW 2026-11-07 — NO FEE-ATTACHED EXITS. EVER. (operator express order)

`stop_loss`, `take_profit`, and `trail_stop` exits are FORBIDDEN on every
book (LIVE and dry/mirror). No AI may add, re-add, revive, or re-enable any
of them — in this repo or any future edit — without the operator's EXPRESS
written say-so recorded in this file first.

**The evidence that made this law** (LIVE book, 190 trades through 2026-11-07):

| exit type      | n   | wins | PnL      |
|----------------|-----|------|----------|
| take_profit+trail | 59 | 59   | +$149.17 |
| stop_loss      | 119 | 0    | -$175.36 |

Stop exits paid a second taker fee to sell noise at the worst moment and
converted bounded 15-minute positions into realized losses. Positions now
RIDE TO SETTLEMENT. The per-order size is the loss limit.

**Runtime enforcement:** `OPERATOR_LAW.assertNoFeeExit(reason)` (server.js)
throws on any exit reason outside: `settled`, `manual`, `hold_rule*`,
`flatten_feed_death`. The paper book mirrors the live law exactly (stops are
stored as null and no code path fires one).

## LAW 2026-11-07 — DATA-BUY DOCTRINE (operator express order)

The book is a DATA-COLLECTION instrument. Entries are intelligent small buys
that are non-painful to lose entirely: per-order cap $0.50 (OPERATOR ORDER
2026-11-04, `effectiveClip()`), hold to settlement, total loss bounded by
entry cost. The product is EVIDENCE — settled facts that calibrate the
vaccine, graduate the certainty lane, and feed the super-detective. Wins are
the byproduct of knowing what not to do.

## LAW 2026-11-14 — CERTAINTY-ONLY ORDER CAP: $1.05 (operator express order)

Amends the DATA-BUY per-order cap for exactly ONE strategy. The certainty lane
buys near-certain contracts priced $0.65–$0.99 (min_prob 0.65, max_price 0.99);
no such contract can ever fit the $0.50 cap (`floor(0.50/0.89) = 0`), so every
certainty booking was refused "no contract fits" and the lane was structurally
dead at the booking site while its alpha verdict said 1 contract allowed.
The operator ordered:

- `strategy: 'certainty'` entries may spend up to **$1.05 per order** — one
  contract at up to $0.99 plus the cent-rounded entry fee.
- EVERY other strategy stays under the $0.50 cap (2026-11-04 order unchanged).
- Quantity is still `floor(cap / price)` — a price above the cap still refuses;
  qty is never forced.

Runtime enforcement: `CERTAINTY_ORDER_CAP_DOLLARS` in server.js, applied at the
`createAllNoEntry` booking site only (`x.strategy === 'certainty'`).

### Amendment (same day, operator order "do 1 through 7"): extremes-harvest family

The $1.05 cap is extended from the single certainty strategy to the whole
**extremes-harvest set** `{certainty, sniper, lottery}` — all three are "one
contract at a price above $0.50 on an outcome the passage of time or distance
has already decided", with the identical loss bound of one entry cost:

- `sniper` — the decided tier of the certainty lane (|z| ≥ 4, ≤ 150s left).
- `lottery` — far-rung NO purchases at 0.95–0.985 on strikes ≥ 5 pessimistic
  sigmas away (order #3: "sell-the-lottery" lane).

Enforcement is unchanged in kind: `EXTREMES_CAP_STRATEGIES` in
`createAllNoEntry`; qty still `floor($1.05 / price)` = 1; every other strategy
still capped at $0.50. The arb logger (#2) and whale logger (#4) book nothing
and are unaffected.

## Pre-existing standing laws (unchanged)

- **Operator button law (2026-10-27):** lane button push is immediate,
  absolute, forever. No supervisor/auto-restart/watchdog may contravene.
  See `OPERATOR_LAW` in server.js.
- **Evidence law (TRANSFORMATION.md):** trading rights are EARNED from
  settled-outcome verdicts. Settled evidence is NEVER deleted.
- **Git is manual (2026-11-07):** no auto-push tasks. Pushes are an operator-
  supervised ritual, both repos together.
