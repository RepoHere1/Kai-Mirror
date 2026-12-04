'use strict';
// LEARN unit tests. The learner is allowed to change how money is spent, so it earns its keep
// against synthetic books with known answers before it ever touches a live tick.
const assert = require('assert');
const L = require('./learn.js');

const mk = (strategy, side, px, perContract, qty, over) => {
  const q = qty || 10;
  return Object.assign({
    strategy, side, quantity: q, cost_basis: q * px, entry_price: px,
    proceeds: q * (px + perContract), pnl: q * perContract,
    opened: '2026-12-03T01:00:00Z', fair_at_entry: 0.6,
  }, over || {});
};

// 1) price bands are 5c wide and clamped
assert.strictEqual(L.priceBand(0.42), '0.40-0.45');
assert.strictEqual(L.priceBand(0.15), '0.15-0.20');
assert.strictEqual(L.priceBand(0.99), '0.95-1.00');
assert.strictEqual(L.priceBand(0), 'na');

// 2) cell key is lane|side|band
assert.strictEqual(L.cellKey(mk('btc_updown', 'NO', 0.42, 1)), 'btc_updown|NO|0.40-0.45');

// 3) A SMALL LUCKY CELL MUST NOT BECOME POLICY. 3 huge wins cannot trigger 'boost'.
const lucky = [];
for (let i = 0; i < 3; i++) lucky.push(mk('tiny', 'NO', 0.42, 10, 10));
let pol = L.build(lucky, { source: 'test' });
assert.strictEqual(pol.cells['tiny|NO|0.40-0.45'].verdict, 'learning', 'n<MIN_N can never boost or deny');
assert.deepStrictEqual(pol.boost, []);
assert.deepStrictEqual(pol.deny, []);

// 4) shrinkage really pulls, and the boost threshold is real: 45 trades = neutral, 60 = boost.
const big = [];
for (let i = 0; i < 45; i++) big.push(mk('good', 'NO', 0.42, 0.08, 100));
for (let i = 0; i < 45; i++) big.push(mk('flat', 'NO', 0.42, 0, 100));
pol = L.build(big, { source: 'test' });
let g = pol.cells['good|NO|0.40-0.45'];
assert.strictEqual(g.n, 45);
assert.ok(Math.abs(g.ev - 8) < 0.01, 'raw ev is 8c, got ' + g.ev);
assert.ok(g.adj < g.ev, 'adjusted must be shrunk toward the prior: ' + g.adj);
assert.strictEqual(g.verdict, 'neutral', 'n=45 is above MIN_N but below MIN_N_BOOST');

const big2 = [];
// REALISTIC variance: real settlements alternate win/loss, so the cell has a real t-statistic.
// 0.70 / -0.30 per contract = mean +20c with sd 0.50 -> t ~ 3 at n=60 -> a genuine boost.
for (let i = 0; i < 30; i++) big2.push(mk('good', 'NO', 0.42, 0.70, 1));
for (let i = 0; i < 30; i++) big2.push(mk('good', 'NO', 0.42, -0.30, 1));
for (let i = 0; i < 30; i++) big2.push(mk('flat', 'NO', 0.42, 0.05, 1));
for (let i = 0; i < 30; i++) big2.push(mk('flat', 'NO', 0.42, -0.05, 1));
pol = L.build(big2, { source: 'test' });
g = pol.cells['good|NO|0.40-0.45'];
assert.strictEqual(g.n, 60);
assert.ok(g.t >= 2, 'a real distribution gives a real t: ' + g.t);
assert.strictEqual(g.verdict, 'boost', 'n=60 with a consistent positive edge earns a boost');

// 5) A LARGE LOSING CELL IS DENIED, and its lane keeps its other cells.
// Realistic variance: alternating +2c / -14c per contract = mean -6c, sd 8c, t ~ -5 at n=60.
const bad = [];
for (let i = 0; i < 30; i++) bad.push(mk('mixed', 'YES', 0.85, 0.02, 1));
for (let i = 0; i < 30; i++) bad.push(mk('mixed', 'YES', 0.85, -0.14, 1));
for (let i = 0; i < 30; i++) bad.push(mk('mixed', 'YES', 0.45, 0.20, 1));
for (let i = 0; i < 30; i++) bad.push(mk('mixed', 'YES', 0.45, -0.12, 1));
pol = L.build(bad, { source: 'test' });
assert.strictEqual(pol.cells['mixed|YES|0.85-0.90'].verdict, 'deny', 'losing cell is denied');
assert.notStrictEqual(pol.cells['mixed|YES|0.45-0.50'].verdict, 'deny', 'the same lane at a paying price is untouched');
assert.deepStrictEqual(pol.deny, ['mixed|YES|0.85-0.90']);

// 6) consult() answers the server's question and defaults to ALLOW on anything unknown.
assert.strictEqual(L.consult(pol, 'mixed', 'YES', 0.86).allow, false);
assert.strictEqual(L.consult(pol, 'mixed', 'YES', 0.46).allow, true);
assert.strictEqual(L.consult(pol, 'never-seen', 'NO', 0.30).allow, true, 'unknown cell must be allowed');
assert.strictEqual(L.consult(null, 'x', 'NO', 0.3).allow, true, 'no policy means no interference');

// 7) calibration: perfect predictions score Brier 0, a systematically optimistic model shows a
//    negative gap exactly where it is overconfident.
const cal = L.calibration([
  { quantity: 10, pnl: 5, fair_at_entry: 0.99 }, { quantity: 10, pnl: 5, fair_at_entry: 0.99 },
]);
assert.ok(cal.brier < 0.02, 'brier near zero for correct certainties: ' + cal.brier);
const over = L.calibration([
  { quantity: 10, pnl: -5, fair_at_entry: 0.9 }, { quantity: 10, pnl: -5, fair_at_entry: 0.9 },
]);
assert.ok(over.curve['0.9'].gap < -50, 'overconfidence shows as a large negative gap: ' + over.curve['0.9'].gap);

console.log('LEARN tests: bands, keys, small-sample immunity, shrinkage, deny/boost, consult, calibration passed');
