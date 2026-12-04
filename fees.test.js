'use strict';
// FEE LAW tests — the numbers below are checkable by hand against Kalshi's schedule.
const assert = require('assert');
const F = require('./fees.js');

// fee = ceil(0.07 * q * p * (1-p) * 100)/100
assert.strictEqual(F.feeFor(0.50, 1), 0.02);            // 0.07*1*0.25 = 0.0175 -> 0.02
assert.strictEqual(F.feeFor(0.50, 10), 0.18);           // 0.175 -> 0.18
assert.strictEqual(F.feeFor(0.90, 4), 0.03);            // 0.07*4*0.09 = 0.0252 -> 0.03
assert.strictEqual(F.feeFor(0.90, 100), 0.63);          // 0.63 exactly
assert.strictEqual(F.feeFor(0.10, 100), 0.63);          // symmetric in p and 1-p
assert.strictEqual(F.feeFor(0.05, 200), 0.67);          // 0.07*200*0.0475 = 0.665 -> 0.67
assert.strictEqual(F.feeFor(0.99, 50), 0.04);           // 0.07*50*0.0099 = 0.03465 -> 0.04
assert.strictEqual(F.feeFor(0, 10), 0);                 // degenerate inputs cost nothing
assert.strictEqual(F.feeFor(1, 10), 0);
assert.strictEqual(F.feeFor(0.5, 0), 0);

// A settled win is charged the ENTRY fee only: settlement pays $1 and charges nothing.
const win = { entry_price: 0.60, quantity: 10, pnl: 4.00, market_id: 'X' };
const r = F.book(win);
assert.strictEqual(r.fee_exit, 0);
assert.strictEqual(r.fee_entry, 0.17);                  // 0.07*10*0.24 = 0.168 -> 0.17
assert.strictEqual(win.pnl, 3.83, 'pnl must be net of the entry fee');
assert.strictEqual(win.fee_booked, true);

// Idempotent: booking twice must not charge twice.
F.book(win);
assert.strictEqual(win.pnl, 3.83);

// A losing settlement still pays the entry fee (the fee is paid on the way in).
const loss = { entry_price: 0.40, quantity: 25, pnl: -10.00 };
F.book(loss);
assert.ok(Math.abs(loss.pnl - (-10.42)) < 1e-9, '0.07*25*0.4*0.6 = 0.42 exactly, so -10.42; got ' + loss.pnl);

// Off switch leaves the row untouched and marks the fee fields null (not zero - zero lies).
const off = { entry_price: 0.5, quantity: 10, pnl: 2 };
const offr = F.book(off, { enabled: false });
assert.strictEqual(off.pnl, 2);
assert.strictEqual(offr.fee_entry, null);

// History audit: rows booked gross get an estimate, rows with a real fee are skipped.
const est = F.estimateGross([
  { entry_price: 0.5, quantity: 10, proceeds: 10, cost_basis: 5, pnl: 5 },        // gross -> counted
  { entry_price: 0.5, quantity: 10, proceeds: 10, cost_basis: 5, pnl: 4.82 },     // fee booked -> skipped
]);
assert.strictEqual(est.rows_gross, 1);
assert.strictEqual(est.fee_estimate, 0.18);

console.log('FEE LAW tests: rate, rounding-up, entry-only, idempotence, off-switch, audit passed');
