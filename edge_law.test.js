'use strict';
// Proof that the price wall refuses the trades that actually lost money.
// Convention matches hold_rule.test.js: plain asserts, run with `node edge_law.test.js`.
const assert = require('assert');
const law = require('./edge_law');

// --- the wall itself -------------------------------------------------------
// The 0.60-0.70 band is where Kai-Mirror lost $37.87 on 29 settled trades at a
// 44.8% win rate against a 67.7% breakeven. It must be refused, full stop.
assert.strictEqual(law.check('btc_updown', 'NO', 0.62).ok, false, '0.62 NO must be refused');
assert.strictEqual(law.check('eth_updown', 'YES', 0.68).ok, false, '0.68 YES must be refused');
assert.strictEqual(law.check('xrp_updown', 'NO', 0.71).ok, false, '0.71 NO must be refused');
assert.strictEqual(law.check('hyperliquid_updown', 'NO', 0.85).ok, false, '0.85 NO must be refused');
// certainty is not exempt: its own record is -$42.13 at >=0.60.
assert.strictEqual(law.check('certainty', 'NO', 0.82).ok, false, '0.82 certainty NO must be refused');
assert.strictEqual(law.check('certainty', 'YES', 0.95).ok, false, '0.95 certainty YES must be refused');
// the wall is exactly at 0.50: 0.49 passes, 0.50 does not.
assert.strictEqual(law.check('btc_updown', 'NO', 0.49).ok, true, '0.49 must pass');
assert.strictEqual(law.check('btc_updown', 'NO', 0.50).ok, false, '0.50 must be refused');

// --- the floor (penny tickets) ---------------------------------------------
assert.strictEqual(law.check('btc_updown', 'YES', 0.03).ok, false, '0.03 must be refused');
assert.strictEqual(law.check('btc_updown', 'YES', 0.15).ok, true, '0.15 must pass');

// --- the paying zone passes ------------------------------------------------
assert.strictEqual(law.check('btc_updown', 'NO', 0.35).ok, true, '0.35 must pass');
assert.strictEqual(law.check('xrp_updown', 'NO', 0.45).ok, true, '0.45 must pass');
assert.strictEqual(law.check('eth_1h_updown', 'YES', 0.22).ok, true, '0.22 must pass');

// --- retired on settled evidence ------------------------------------------
const lot = law.check('lottery', 'NO', 0.40);
assert.strictEqual(lot.ok, false, 'lottery is retired');
assert.strictEqual(lot.retired, true, 'lottery reports retired');
assert.strictEqual(law.check('maker_harvester', 'NO', 0.40).ok, false, 'maker_harvester is retired');

// --- an unknown strategy inherits the core wall (no silent exemption) ------
assert.strictEqual(law.check('brand_new_lane', 'NO', 0.70).ok, false, 'unknown lanes inherit the wall');
assert.strictEqual(law.check('brand_new_lane', 'NO', 0.40).ok, true, 'unknown lanes can trade cheap');

// --- breakeven math --------------------------------------------------------
// fee is 0.07 * min(p, 1-p): at 0.40 that is 0.028, so breakeven is 0.428
assert.ok(Math.abs(law.breakeven(0.40) - 0.428) < 1e-9, 'breakeven(0.40)');
// fee at 0.70 is 0.07 * 0.30 = 0.021, so a 0.70 price must win 72.1%
assert.ok(Math.abs(law.breakeven(0.70) - 0.721) < 1e-9, 'breakeven(0.70)');
assert.strictEqual(law.breakeven('garbage'), null, 'breakeven of garbage is null');

// --- paysAt: the arithmetic form of the wall -------------------------------
// a claimed 55% at a 0.70 price still loses money (needs 71.5%)
assert.strictEqual(law.paysAt(0.70, 0.55).ok, false, '55% at 0.70 does not pay');
// a claimed 55% at a 0.40 price pays
assert.strictEqual(law.paysAt(0.40, 0.55).ok, true, '55% at 0.40 pays');

// --- edge floors -----------------------------------------------------------
assert.strictEqual(law.minEdgeFor('all_no_markets'), 0.05, 'all_no floor');
assert.strictEqual(law.minEdgeFor('btc_updown'), law.DEFAULT_EDGE_FLOOR, 'default floor');

console.log('edge_law: all assertions passed (v' + law.VERSION + ')');
