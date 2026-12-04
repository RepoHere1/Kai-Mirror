'use strict';
// ---------------------------------------------------------------------------------------
// harvester entry-law test (2026-12-04). The maker lane sat DORMANT (HARVEST.run() had no
// caller) and, before that, lost -10.96 c/ct because it bid anywhere its posterior claimed
// 6c of edge. Its own 269 settled trades say that rule was wrong: 0.30-0.40 paid +4.72
// c/ct while 0.40-0.50 (83% of volume) lost -12.46, and the BIGGER the claimed edge the
// worse the result. v2 refuses outside the proven price and vol windows and refuses the
// over-confident claims. This test pins that law down so it cannot silently regress.
// Run: node harvester.test.js
// ---------------------------------------------------------------------------------------
const assert = require('assert');
const harvester = require('./harvester');

function mk(opts) {
  const o = opts || {};
  const intents = [];
  const shadows = [];
  const state = {
    runtime: Object.assign({
      maker_price_min: 0.30, maker_price_max: 0.42,
      maker_sigma_min: 3e-5, maker_sigma_max: 8e-5, maker_max_edge: 0.12,
    }, o.runtime || {}),
    harvester: null,
  };
  const FILLSIM = { intent: it => intents.push(it) };
  const CALIB = {
    gate: g => ({ ok: (Number(g.claimed) - Number(g.price)) >= Number(g.minEdge), n: o.n == null ? 100 : o.n, adjusted: g.claimed }),
    shadowOpen: s => shadows.push(s),
  };
  const h = harvester.create({ CALIB, FILLSIM, getState: () => state, log: () => {} });
  return { h, intents, shadows, state };
}

const row = over => Object.assign({
  market_id: 'KXBTC15M-T90000', side: 'NO', limit_entry: 0.35, qty: 1, fair: 0.45,
  edge: 0.10, confidence: 0.6, expiration: '2026-12-04T23:00:00Z', sigma: 5e-5,
  strike: 90000, spot_product: 'BTC-USD', spread: 0.02,
}, over || {});

let pass = 0;
function ok(name, fn) { fn(); pass++; console.log('  ok  ' + name); }

// 1. The proven window bids: price 0.35, sigma 5e-5, edge 0.10 -> one resting intent.
ok('bids inside the proven price/sigma window', () => {
  const t = mk();
  t.h.run([row()]);
  assert.equal(t.intents.length, 1, 'expected one intent');
  assert.equal(t.intents[0].bid, 0.35);
  assert.equal(t.intents[0].book.extra.harvester, true);
});

// 2. The band that carried 83% of the losing volume is refused.
ok('refuses 0.40-0.50 where 223 trades lost -12.46 c/ct', () => {
  const t = mk();
  t.h.run([row({ limit_entry: 0.50, fair: 0.62 })]);
  assert.equal(t.intents.length, 0);
  assert.equal(t.h.snapshot().stats.skipped_price, 1, 'skipped_price should count it');
});

// 3. Toxic fast tape is refused; so is dead-quiet tape.
ok('refuses sigma above and below the honest window', () => {
  const hi = mk(); hi.h.run([row({ sigma: 2.0e-4 })]);
  assert.equal(hi.intents.length, 0);
  assert.equal(hi.h.snapshot().stats.skipped_sigma, 1);
  const lo = mk(); lo.h.run([row({ sigma: 9.0e-6 })]);
  assert.equal(lo.intents.length, 0);
  assert.equal(lo.h.snapshot().stats.skipped_sigma, 1);
});

// 4. The over-confidence cap: a huge claimed edge on a maker bid IS adverse selection.
//    It must not post, and it must still teach the ledger (shadow row).
ok('refuses overconfident claims and shadows the lesson', () => {
  const t = mk();
  t.h.run([row({ fair: 0.60 })]);
  assert.equal(t.intents.length, 0, 'no bid at a 0.25 claimed edge');
  assert.equal(t.h.snapshot().stats.skipped_edge, 1);
  assert.equal(t.shadows.length, 1, 'refusal must still be recorded as a shadow');
  assert.ok(/overconfident/.test(t.shadows[0].gate.reason));
});

// 5. Instrumentation: the dormant-lane failure mode must stay visible forever.
ok('counts calls and rows_seen', () => {
  const t = mk();
  t.h.run([row(), row()]);
  const s = t.h.snapshot().stats;
  assert.equal(s.calls, 1);
  assert.equal(s.rows_seen, 2);
});

// 6. Every limit is a runtime knob: widen them and v1 behaviour returns exactly.
ok('runtime knobs restore v1 (bid anywhere)', () => {
  const t = mk({ runtime: { maker_price_min: 0, maker_price_max: 1, maker_sigma_min: 0, maker_sigma_max: 1, maker_max_edge: 1 } });
  t.h.run([row({ limit_entry: 0.55, fair: 0.70, sigma: 2.0e-4 })]);
  assert.equal(t.intents.length, 1, 'wide knobs must post the same bid v1 would have');
});

// 7. The empirical gate still governs: a thin bucket refuses even inside the window.
ok('thin sample still refused by the calibration gate', () => {
  const t = mk({ n: 10 });   // HARVEST_MIN_N is 50
  t.h.run([row()]);
  assert.equal(t.intents.length, 0);
  assert.equal(t.shadows.length, 1, 'refused candidate still shadowed for learning');
});

// 8. A wide spread is refused before the law is even consulted.
ok('refuses a wide spread', () => {
  const t = mk();
  t.h.run([row({ spread: 0.20 })]);
  assert.equal(t.intents.length, 0);
});

console.log('\nharvester.test.js: ' + pass + ' checks passed');
process.exit(0);
