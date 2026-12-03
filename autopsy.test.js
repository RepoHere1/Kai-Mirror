'use strict';
// AUTOPSY unit tests: the molecule identity must close exactly, the fee must be
// recovered from money that moved (never invented), and the taxonomy must separate.
const assert = require('assert');
const A = require('./autopsy.js');

// A winning NO bought at 0.42, fair 0.80, 10 contracts, no fee booked.
const win = {
  id: 1, strategy: 'l1', side: 'NO', quantity: 10, entry_price: 0.42,
  cost_basis: 4.2, proceeds: 10, pnl: 5.8, fair_at_entry: 0.8, hold_seconds: 600,
};
let m = A.molecule(win);
assert.strictEqual(m.won, true);
assert.ok(Math.abs(m.gross_ct - 0.58) < 1e-9, 'gross = (proceeds-cost)/qty');
assert.ok(Math.abs(m.claim_edge - 0.38) < 1e-9, 'claim edge = fair - price');
assert.ok(Math.abs(m.improb - 0.20) < 1e-9, 'improbability = 1 - fair');
assert.ok(Math.abs(m.identity_err) < 1e-9, 'claim + improb must equal gross exactly');
assert.ok(Math.abs(m.concession_usd - 3.8) < 1e-9, 'concession is per-contract x qty');
assert.strictEqual(m.fee_missing, true, 'no booked fee must be flagged, not assumed zero');

// Same trade WITH a fee booked: pnl is net, so the fee is recoverable exactly.
const netted = Object.assign({}, win, { pnl: 5.3 });      // 0.50/contract fee
m = A.molecule(netted);
assert.ok(Math.abs(m.fee_ct - 0.05) < 1e-9, 'fee = (gross - net)/qty');
assert.ok(Math.abs(m.net_ct - 0.53) < 1e-9);
assert.strictEqual(m.fee_missing, false);

// A LOSER: gross is negative cost, and the identity is not asserted (only wins split).
const lose = { id: 2, side: 'NO', quantity: 10, entry_price: 0.42, cost_basis: 4.2, proceeds: 0, pnl: -4.2, fair_at_entry: 0.8 };
m = A.molecule(lose);
assert.strictEqual(m.won, false);
assert.ok(Math.abs(m.gross_ct + 0.42) < 1e-9);

// ROUNDING: entry_price has 3 decimals but cost_basis is whole cents. The atoms must
// use the money that moved, or the identity leaks half a cent (this was 24 real trades).
const rounded = { id: 3, side: 'NO', quantity: 1, entry_price: 0.948, cost_basis: 0.95, proceeds: 1, pnl: 0.05, fair_at_entry: 0.97 };
m = A.molecule(rounded);
assert.ok(Math.abs(m.price_eff - 0.95) < 1e-9, 'price basis must come from cost/qty');
assert.ok(Math.abs(m.identity_err) < 1e-9, 'identity must still close: err=' + m.identity_err);

// Taxonomy: dominant atom, then fair band. Concession-dominant needs claim >= premium.
assert.strictEqual(A.classify(win), 'CONCESSION');                                     // 0.38 vs 0.20
assert.strictEqual(A.classify({ fair_at_entry: 0.6, entry_price: 0.58, quantity: 1, cost_basis: 0.58 }), 'RISK_PREMIUM'); // 0.02 vs 0.40
assert.strictEqual(A.classify({ fair_at_entry: 0.3, entry_price: 0.2, quantity: 1, cost_basis: 0.2 }), 'LUCK_LONGSHOT');
assert.strictEqual(A.classify({ fair_at_entry: null, entry_price: 0.5 }), 'UNKNOWN');
assert.strictEqual(A.bandOf(0.75), 'HIGH');
assert.strictEqual(A.bandOf(0.60), 'MID');
assert.strictEqual(A.bandOf(0.30), 'LOW');

// Summary aggregates: winners' atoms average, concession sums, classes bucket.
const many = [];
for (let i = 0; i < 40; i++) many.push(Object.assign({}, win, { id: 100 + i }));
const s = A.summarize(many);
assert.strictEqual(s.trades, 40);
assert.strictEqual(s.winners, 40);
assert.strictEqual(s.identity_checked, 40);
assert.strictEqual(s.identity_ok, 40, 'every synthetic identity must close');
assert.ok(Math.abs(s.winner_atoms.mean_claim_edge - 0.38) < 1e-9);
assert.ok(Math.abs(s.winner_atoms.concession_usd - 3.8 * 40) < 1e-6);
assert.strictEqual(s.by_class.CONCESSION.n, 40);
assert.strictEqual(s.by_band.HIGH.n, 40);

// Fallback path: no proceeds/cost recorded still yields a gross from price + win flag.
m = A.molecule({ id: 9, side: 'YES', quantity: 5, entry_price: 0.4, pnl: 3, fair_at_entry: 0.7 });
assert.ok(Math.abs(m.gross_ct - 0.6) < 1e-9);

// EARLY EXIT (found on LIVE 2026-12-02): a winner SOLD before settlement gets proceeds at
// a sale price, not 1. The identity must still close, with "outcome" = exit - fair.
const sold = { id: 4, side: 'YES', quantity: 1, entry_price: 0.64, cost_basis: 0.64, proceeds: 0.963, pnl: 0.3205, fair_at_entry: 0.669 };
m = A.molecule(sold);
assert.strictEqual(m.settled, false, 'proceeds 0.963/contract is a sale, not a settlement');
assert.ok(Math.abs(m.exit_ct - 0.963) < 1e-9);
assert.ok(Math.abs(m.gross_ct - 0.323) < 1e-9);
assert.ok(Math.abs(m.claim_edge - 0.029) < 1e-9);
assert.ok(Math.abs(m.outcome - (0.963 - 0.669)) < 1e-9, 'outcome = exit - fair');
assert.ok(Math.abs(m.identity_err) < 1e-9, 'exit-aware identity must close: err=' + m.identity_err);
assert.strictEqual(m.improb, null, 'improbability is only defined at settlement');

// A settled winner keeps the old reading: outcome == 1 - fair.
m = A.molecule(win);
assert.strictEqual(m.settled, true);
assert.ok(Math.abs(m.outcome - (1 - 0.8)) < 1e-9);
assert.ok(Math.abs(m.improb - 0.2) < 1e-9);

console.log('AUTOPSY tests: identity, fee recovery, rounding, taxonomy, aggregation, early-exit passed');
