'use strict';
// radar.test.js — C4 pure-math proofs (crowd brain spec §C4).
const test = require('node:test');
const assert = require('node:assert');
const { pearson, makeRadarSample } = require('./arb');

test('C4 pearson: perfect positive, perfect negative, degenerate refuses', () => {
  assert.ok(Math.abs(pearson([1, 2, 3, 4], [1, 2, 3, 4]) - 1) < 1e-9);
  assert.ok(Math.abs(pearson([1, 2, 3, 4], [4, 3, 2, 1]) + 1) < 1e-9);
  assert.strictEqual(pearson([1, 2], [1, 2]), null);      // n < 3
  assert.strictEqual(pearson([1, 1, 1], [1, 2, 3]), null); // zero variance
  // gap that tracks outcome: positive gaps -> YES settles
  const r = pearson([0.05, 0.04, -0.03, -0.04], [1, 1, 0, 0]);
  assert.ok(r > 0.8, 'gap should track YES outcomes, got ' + r);
});

test('C4 makeRadarSample: dense-series row shape for the ring', () => {
  const s = makeRadarSample('BTC',
    { ticker: 'KXBTCD-26NOV20-T90000', strike: 90000, mid: 0.46, close_time: '2026-11-20T17:00:00Z' },
    { id: 'pm1', yes: 0.5, end_day: '2026-11-20' }, 0.46 - 0.5);
  assert.strictEqual(s.kalshi_ticker, 'KXBTCD-26NOV20-T90000');
  assert.strictEqual(s.kalshi_yes_mid, 0.46);
  assert.strictEqual(s.pm_yes_mid, 0.5);
  assert.strictEqual(s.gap, -0.04);
  assert.strictEqual(s.result, null); // settled later by the sweep
  assert.ok(s.at);
});

test('C4 settleRadar: resolver settles rows and the correlation report computes', async () => {
  const state = { arb: { radar: [
    Object.assign(makeRadarSample('BTC', { ticker: 'A', strike: 1, mid: 0.6, close_time: 'x' }, { id: 'p1', yes: 0.5 }, 0.1), {}),
    Object.assign(makeRadarSample('BTC', { ticker: 'B', strike: 1, mid: 0.4, close_time: 'x' }, { id: 'p2', yes: 0.5 }, -0.1), {}),
    Object.assign(makeRadarSample('BTC', { ticker: 'C', strike: 1, mid: 0.55, close_time: 'x' }, { id: 'p3', yes: 0.5 }, 0.05), {}),
  ] } };
  const { create } = require('./arb');
  const arb = create({ marketsForSeries: async () => ({ markets: [] }), log: () => {}, getState: () => state, withBudget: (x) => x });
  const rep = arb.settleRadar((s) => (s.gap > 0 ? 1 : s.gap < 0 ? 0 : null));
  assert.strictEqual(rep.settled, 3);
  assert.strictEqual(rep.settled_now, 3);
  assert.ok(rep.corr_gap_vs_yes > 0.95, 'gap should track YES outcomes, got ' + rep.corr_gap_vs_yes);
  assert.strictEqual(state.arb.radar[0].result, 1);
  // idempotent: second sweep settles nothing new
  const rep2 = arb.settleRadar(() => 1);
  assert.strictEqual(rep2.settled_now, 0);
});
