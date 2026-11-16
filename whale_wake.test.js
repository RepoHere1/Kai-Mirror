'use strict';
// whale_wake.test.js — C2 learn-stage unit proofs (crowd brain spec §C2).
const test = require('node:test');
const assert = require('node:assert');
const WW = require('./whale_wake');

test('C2 side/band math: price_ref maps to whale side and bands', () => {
  assert.strictEqual(WW.sideOf(0.85), 'YES');
  assert.strictEqual(WW.sideOf(0.15), 'NO');
  assert.strictEqual(WW.sideOf(null), null);
  assert.strictEqual(WW.priceBand(0.10), 'lo');
  assert.strictEqual(WW.priceBand(0.50), 'mid');
  assert.strictEqual(WW.priceBand(0.90), 'hi');
  assert.strictEqual(WW.minutesBand(1), 'final');
  assert.strictEqual(WW.minutesBand(10), 'near');
  assert.strictEqual(WW.minutesBand(30), 'hour');
  assert.strictEqual(WW.minutesBand(300), 'far');
});

test('C2 cellKey: KXBTCD print lands in a full cell; bad rows refuse', () => {
  const k = WW.cellKey({ market_id: 'KXBTCD-26NOV2017-T68499.99',
    at_ms: Date.parse('2026-11-20T17:00:00Z'),
    close_ms: Date.parse('2026-11-20T17:10:00Z'), price_ref: 0.88 });
  assert.ok(k);
  assert.strictEqual(k.asset, 'btc');
  assert.strictEqual(k.side, 'YES');
  assert.strictEqual(k.price_band, 'hi');
  assert.strictEqual(k.minutes_band, 'near');
  assert.strictEqual(WW.cellKey({ market_id: 'KXBTCD-...', price_ref: null }), null);
  assert.strictEqual(WW.cellKey({ market_id: 'KZZZZ-1', price_ref: 0.5,
    at_ms: 1, close_ms: 2 }), null); // unlearnable asset
});

test('C2 learn: whale-side wins aggregate, edge is side-relative, dedupe holds', () => {
  const at = Date.parse('2026-11-20T16:00:00Z');
  const close = Date.parse('2026-11-20T16:10:00Z');
  const rows = [];
  // 8 prints at ref 0.80 (YES side): 7 markets resolved YES, 1 NO.
  for (let i = 0; i < 8; i++) {
    rows.push({ market_id: 'KXETHD-26NOV20' + i + '-T3000', at_ms: at, close_ms: close,
      price_ref: 0.80, result_yes: i < 7 ? 1 : 0 });
  }
  // exact duplicate market+minute must not double-count
  rows.push(Object.assign({}, rows[0]));
  const r = WW.learn(rows);
  assert.strictEqual(r.rows_fed, 8);
  const c = r.cells[0];
  assert.strictEqual(c.n, 8);
  assert.strictEqual(c.side, 'YES');
  assert.strictEqual(c.p_win, 0.875);
  // edge vs quote: p_win 0.875 - ref 0.80 = +0.075 (whale was right)
  assert.ok(Math.abs(c.edge_vs_quote - 0.075) < 1e-9);
  // n=8 < MIN_N(40): never act_ready no matter the edge
  assert.strictEqual(c.act_ready, false);
});

test('C2 learn: NO-side cells quote against 1-ref', () => {
  const at = Date.parse('2026-11-21T16:00:00Z');
  const close = Date.parse('2026-11-21T16:05:00Z');
  const rows = [];
  for (let i = 0; i < 5; i++) {
    rows.push({ market_id: 'KXXRPD-26NOV21' + i + '-T2', at_ms: at, close_ms: close,
      price_ref: 0.10, result_yes: i < 4 ? 0 : 1 });
  }
  const c = WW.learn(rows).cells[0];
  assert.strictEqual(c.side, 'NO');
  assert.strictEqual(c.p_win, 0.8);
  // quote for the NO side = 1 - 0.10 = 0.90; edge = 0.8 - 0.9 = -0.1 (paid too much)
  assert.ok(Math.abs(c.edge_vs_quote - -0.1) < 1e-9);
  assert.strictEqual(c.act_ready, false);
});

test('C2 supports: only act_ready cells on the entry side count (C6 source)', () => {
  const ready = { cell: 'btc|hi|near|YES', asset: 'btc', side: 'YES', n: 50,
    p_win: 0.8, mean_price_ref: 0.7, edge_vs_quote: 0.1, act_ready: true };
  assert.ok(WW.supports([ready], { asset: 'btc', side: 'YES', price: 0.72 }));
  assert.strictEqual(WW.supports([ready], { asset: 'btc', side: 'NO', price: 0.72 }), null);
  assert.strictEqual(WW.supports([ready], { asset: 'eth', side: 'YES', price: 0.72 }), null);
  const notReady = Object.assign({}, ready, { act_ready: false });
  assert.strictEqual(WW.supports([notReady], { asset: 'btc', side: 'YES', price: 0.72 }), null);
});
