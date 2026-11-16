'use strict';
// conviction.test.js — C6 stacking proofs (crowd brain spec §C6) + press ladder regression.
const test = require('node:test');
const assert = require('node:assert');
const V = require('./conviction');

test('C6 press ladder regression: settled-trade evidence still gates the base levels', () => {
  const stats = {
    'btc:0.60': { n: 20, wins: 17 },   // 85% at n=20 -> 1.5
    'eth:0.55': { n: 35, wins: 31 },   // 88.6% at n=35 -> 2
    'xrp:0.50': { n: 10, wins: 9 },    // thin -> 1
  };
  assert.strictEqual(V.pressLevel(stats, 'KXBTCD-26NOV20-T68000', 0.6).level, 1.5);
  assert.strictEqual(V.pressLevel(stats, 'KXETHD-26NOV20-T3000', 0.55).level, 2);
  assert.strictEqual(V.pressLevel(stats, 'KXXRPD-26NOV20-T2', 0.5).level, 1);
  assert.strictEqual(V.pressLevel(stats, 'KXBTCD-26NOV20-T68000', 0.9).level, 1);
});

test('C6 stackMap: 3 sources lift to 1.5, 4 to 2.0, unknown names never count', () => {
  assert.strictEqual(V.stackMap(['savant_cell', 'whale_wake', 'committee']), 1.5);
  assert.strictEqual(V.stackMap(['savant_cell', 'whale_wake', 'committee', 'good_hour']), 2);
  assert.strictEqual(V.stackMap(V.STACK_SOURCES), 2);
  assert.strictEqual(V.stackMap(['savant_cell', 'whale_wake']), 1);
  assert.strictEqual(V.stackMap(['savant_cell', 'whale_wake', 'vibes']), 1); // 'vibes' is not a source
  assert.strictEqual(V.stackMap(null), 1);
});

test('C6 stackedPressLevel: lifts, never lowers, never exceeds 2', () => {
  const l1 = { level: 1, n: 0, winRate: null };
  const l15 = { level: 1.5, n: 20, winRate: 0.85 };
  const l2 = { level: 2, n: 35, winRate: 0.9 };
  assert.strictEqual(V.stackedPressLevel(l1, ['savant_cell', 'whale_wake', 'mood']), 1.5);
  assert.strictEqual(V.stackedPressLevel(l15, ['savant_cell', 'whale_wake', 'mood']), 1.5);
  assert.strictEqual(V.stackedPressLevel(l2, ['savant_cell', 'whale_wake']), 2);
  // stacking may not LOWER a proven level
  assert.strictEqual(V.stackedPressLevel(l2, []), 2);
  assert.strictEqual(V.stackedPressLevel(l15, []), 1.5);
});

test('C6 stackAllowed: auto-revert only after 100 stacked settles vs a control group', () => {
  // under n=100: always allowed (still gathering)
  assert.strictEqual(V.stackAllowed({ stacked: { n: 99, wins: 40 }, unstacked: { n: 500, wins: 300 } }).ok, true);
  // n=100, stacked better: allowed
  assert.strictEqual(V.stackAllowed({ stacked: { n: 100, wins: 80 }, unstacked: { n: 400, wins: 300 } }).ok, true);
  // n=100, stacked worse: REVERT with a reason
  const bad = V.stackAllowed({ stacked: { n: 100, wins: 60 }, unstacked: { n: 400, wins: 320 } });
  assert.strictEqual(bad.ok, false);
  assert.ok(bad.reason.includes('stacked wr'));
  // no control group yet: keep watching
  assert.strictEqual(V.stackAllowed({ stacked: { n: 150, wins: 60 }, unstacked: { n: 0, wins: 0 } }).ok, true);
});
