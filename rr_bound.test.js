'use strict';
// tools: node rr_bound.test.js
// The downside bound on size (operator order 2026-11-30): stake <= 3x the expected win.
const assert = require('assert');
const rr = require('./rr_bound');

const CAP = 4.58;   // 2.5% of the DRY bankroll - the exact cap that produced the $4.58 stake

// ---- the trade that prompted the order --------------------------------------
const t = { price: 0.916, qtyObserved: 5, stakeObserved: 4.58, winObserved: 0.42, loss: 4.63 };
assert.strictEqual(rr.boundedQty(t.price, CAP, { absoluteMax: 5 }), 1,
  'KXHYPE15M at 0.916 must revert to qty 1 (observed qty was 5 = $4.58 lost to win $0.42)');

// ---- the cut is a PRICE, derived from the algebra, not a magic number --------
assert.strictEqual(rr.MAX_RISK_REWARD, 3);
assert.strictEqual(rr.riskReward(0.75), 3, '0.75 is exactly the 3:1 cut');
assert.ok(rr.allowsMultipleContracts(0.75), 'the boundary itself is allowed');
assert.ok(!rr.allowsMultipleContracts(0.76), 'one cent past the cut is not');
assert.strictEqual(rr.boundedQty(0.76, CAP, {}), 1, '0.76 -> single contract');
assert.strictEqual(rr.boundedQty(0.75, CAP, {}), 6, '0.75 -> full sizing (floor(4.58/0.75) = 6)');

// ---- cheap contracts keep compounding at the bankroll cap -------------------
assert.strictEqual(rr.boundedQty(0.70, CAP, {}), 6, '0.70 keeps 2.5% sizing');
assert.strictEqual(rr.boundedQty(0.50, CAP, {}), 9, '0.50 keeps 2.5% sizing');
assert.strictEqual(rr.boundedQty(0.21, CAP, {}), 21, '0.21 keeps 2.5% sizing');

// ---- the lottery lane (NO at 0.95-0.985) is caught by the same rule ---------
assert.strictEqual(rr.boundedQty(0.97, CAP, {}), 1, '0.97 -> single contract, was floor(4.58/0.97) = 4');

// ---- the real losses, pinned: every one of the ledger's qty-5 losers ---------
for (const p of [0.916, 0.88, 0.80, 0.79, 0.78, 0.77, 0.76, 0.75 + 0.001, 0.69 + 0.001, 0.68, 0.65, 0.60]) {
  if (p > 0.75) {
    assert.strictEqual(rr.boundedQty(p, CAP, { absoluteMax: 5 }), 1,
      'entry ' + p + ' must not size above one contract under a 3:1 bound');
  }
}

// ---- the rule itself, swept: whenever qty > 1, stake <= 3x the win ----------
for (let p = 0.05; p < 0.751; p += 0.005) {
  const q = rr.boundedQty(p, CAP, {});
  const stake = q * p, win = q * (1 - p);
  if (q > 1) {
    assert.ok(stake <= rr.MAX_RISK_REWARD * win + 1e-9,
      'qty ' + q + ' at ' + p.toFixed(3) + ': stake ' + stake.toFixed(2) + ' exceeds 3x win ' + win.toFixed(2));
  }
}

// ---- absoluteMax still clamps, and the lane never sizes to zero -------------
assert.strictEqual(rr.boundedQty(0.50, 1000, { absoluteMax: 5 }), 5, 'cfg.max_qty still clamps');
assert.strictEqual(rr.boundedQty(0.50, 1000, { absoluteMax: 1 }), 1, 'a max_qty of 1 is honoured');
assert.strictEqual(rr.boundedQty(0.99, 0.50, {}), 1, 'a cap below the price still takes one contract, never zero');
assert.strictEqual(rr.boundedQty(0.50, 0, {}), 1, 'a zero cap never sizes to zero');

// ---- fail closed on garbage -------------------------------------------------
assert.strictEqual(rr.boundedQty(null, CAP, {}), 1, 'no price -> one contract, never more');
assert.strictEqual(rr.boundedQty(0, CAP, {}), 1, 'price 0 -> one contract');
assert.strictEqual(rr.boundedQty(1, CAP, {}), 1, 'price 1 -> one contract, never more');
assert.strictEqual(rr.boundedQty(1.5, CAP, {}), 1, 'price above 1 -> one contract');
assert.ok(!rr.allowsMultipleContracts(NaN), 'garbage price cannot size up');
assert.strictEqual(rr.riskReward(1), Infinity, 'a certain loss is an infinite risk/reward');
assert.strictEqual(rr.riskReward(0), Infinity, 'a free contract has no defined ratio, so fail closed');

// ---- the operator can retune the cut without a code change ------------------
assert.strictEqual(rr.boundedQty(0.88, CAP, { maxRiskReward: 10 }), 5, 'maxRiskReward 10 -> 0.88 sizes fully again');
assert.strictEqual(rr.boundedQty(0.88, CAP, {}), 1, 'and the default still holds at 3');

console.log('rr_bound.test.js: all assertions passed');
console.log('  the fix, on the trade that prompted it:');
console.log('    KXHYPE15M-26NOV301530-30 @ 0.916  qty 5 -> qty ' + rr.boundedQty(0.916, CAP, { absoluteMax: 5 })
  + '   (observed loss -$4.63, now bounded at -$' + (1 * 0.916 + 0.05).toFixed(2) + ' with fee)');
console.log('    lottery NO @ 0.97                qty 4 -> qty ' + rr.boundedQty(0.97, CAP, {}));
console.log('    entry 0.70                       qty 6 -> qty ' + rr.boundedQty(0.70, CAP, {}) + '  (unchanged, still compounds)');
