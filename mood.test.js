'use strict';
// mood.test.js — C3 crowd-mood unit checks (crowd brain Phase 1, 2026-11-16).
// Pure module: run with `node mood.test.js`.
const assert = require('assert');
const mood = require('./mood');

assert.strictEqual(mood.K, 5, 'spec says K=5');

// --- streak arithmetic -------------------------------------------------------
const st = { rings: {}, updated_at: null };
// five YES settles -> +3
for (let i = 0; i < 5; i++) {
  const row = mood.onSettle(st, { market_id: 'M' + i, asset: 'BTC', horizon: '15m', resultYes: true, pnl: -0.4, ts: new Date(Date.now() - (10 - i) * 60000).toISOString() });
  assert.ok(row);
}
let snap = mood.snapshot(st);
assert.strictEqual(snap.length, 1);
assert.strictEqual(snap[0].crowd_streak, 3, 'all YES -> +3');
assert.strictEqual(snap[0].dollars_lost_recent, -2, 'ring pnl sums');
assert.strictEqual(snap[0].stale, false, 'fresh settle -> not stale');

// a NO settle pushes out the oldest YES: 4 YES + 1 NO -> +1.8
const dup = mood.onSettle(st, { market_id: 'M0', asset: 'BTC', horizon: '15m', resultYes: false, pnl: 0.5 });
assert.strictEqual(dup, null, 'same market_id never double-counts');
mood.onSettle(st, { market_id: 'M5', asset: 'BTC', horizon: '15m', resultYes: false, pnl: 0.55 });
snap = mood.snapshot(st);
assert.strictEqual(snap[0].crowd_streak, 1.8, '4 YES + 1 NO -> +1.8');
assert.strictEqual(snap[0].settled_recent.length, 5, 'ring caps at K');

// five NO settles -> -3
for (let i = 6; i < 10; i++) mood.onSettle(st, { market_id: 'M' + i, asset: 'ETH', horizon: '1h', resultYes: false, pnl: -0.3 });
snap = mood.snapshot(st);
const eth = snap.find((c) => c.asset === 'eth');
assert.ok(eth, 'second cell present');
assert.strictEqual(eth.crowd_streak, -3, 'all NO -> -3');

// unusable events are refused
assert.strictEqual(mood.onSettle(st, { asset: 'BTC', resultYes: true }), null, 'no horizon -> null');
assert.strictEqual(mood.onSettle(st, null), null);

// --- staleness ---------------------------------------------------------------
const oldTs = new Date(Date.now() - 3 * 60 * 60 * 1000).toISOString(); // 3h ago > 2h TTL
const st2 = { rings: {}, updated_at: null };
mood.onSettle(st2, { market_id: 'X1', asset: 'btc', horizon: '15m', resultYes: true, pnl: 0.1, ts: oldTs });
assert.strictEqual(mood.snapshot(st2)[0].stale, true, 'old settle -> stale');
assert.strictEqual(mood.snapshot(st2, Date.parse(oldTs) + 1000)[0].stale, false, 'fresh relative to given now');

// --- backfill from the calibration ledger shape ------------------------------
const st3 = { rings: {}, updated_at: null };
const rows = [
  // side-relative outcomes: YES side won => market resolved YES
  { market_id: 'A1', ts: '2026-11-16T10:00:00Z', asset: 'btc', horizon: '15m', side: 'YES', outcome: 1, pnl: 0.4, tau_sec: 900 },
  { market_id: 'A2', ts: '2026-11-16T10:05:00Z', asset: 'btc', horizon: '15m', side: 'NO', outcome: 1, pnl: 0.5, tau_sec: 900 },  // NO won => market NO
  { market_id: 'A3', ts: '2026-11-16T10:10:00Z', asset: 'btc', horizon: '15m', side: 'YES', outcome: 0, pnl: -0.45, tau_sec: 900 }, // YES lost => market NO
  { market_id: 'A4', ts: '2026-11-16T10:15:00Z', asset: 'btc', horizon: '15m', side: 'NO', outcome: 0, pnl: -0.6, tau_sec: 900 },   // NO lost => market YES
  // pending/abandoned rows never enter the ring
  { market_id: 'A5', ts: '2026-11-16T10:20:00Z', asset: 'btc', horizon: '15m', side: 'NO', outcome: null, pnl: null, tau_sec: 900 },
  { market_id: 'A6', ts: '2026-11-16T10:20:00Z', asset: 'btc', horizon: '15m', side: 'NO', outcome: -1, pnl: null, tau_sec: 900 },
];
const cells = mood.backfill(st3, rows);
assert.strictEqual(cells, 1, 'one (asset,horizon) cell');
const b = mood.snapshot(st3)[0];
assert.deepStrictEqual(b.settled_recent, [1, 0, 0, 1], 'side-relative outcome -> market outcome');
assert.strictEqual(b.k, 4, 'ungraded rows excluded');
// backfill then onSettle continues the same ring
mood.onSettle(st3, { market_id: 'A7', asset: 'btc', horizon: '15m', resultYes: false, pnl: 0.5 });
assert.strictEqual(mood.snapshot(st3)[0].k, 5, 'ring still caps at K after backfill');

console.log('mood: all assertions passed');
