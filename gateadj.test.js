'use strict';
// GATEADJ unit tests: the decision maths must be right BEFORE it is allowed to
// judge a live book. Every case below has a known answer by construction.
const assert = require('assert');
const G = require('./gateadj.js');

// helpers: build settled-trade rows. cpt = pnl / quantity, so quantity 1 => pnl is c/ct.
const row = (pnl, over) => Object.assign({ quantity: 1, pnl }, over || {});
const many = (n, pnl, over) => Array.from({ length: n }, () => row(pnl, over));
const mixer = (n, winPnl, losePnl, over) => Array.from({ length: n }, (_, i) => row(i % 2 === 0 ? winPnl : losePnl, over));

// 1) per-contract accounting: sizing must not move the metric.
assert.strictEqual(G.cpt({ quantity: 10, pnl: 2 }), 0.2);
assert.strictEqual(G.cpt({ quantity: 0, pnl: 2 }), null);
assert.strictEqual(G.cpt({ quantity: 5, pnl: null }), null);

// 2) stats on a constant positive series: t is 0 (no variance) - and that must NOT
//    be treated as a strong signal just because every trade won.
let s = G.stats(many(40, 0.01));
assert.strictEqual(s.n, 40);
assert.strictEqual(s.wr, 100);
assert.strictEqual(s.t, 0, 'zero variance must not fabricate significance');

// 3) a real positive edge with variance: t grows with n, as it must.
s = G.stats(mixer(200, 0.10, -0.06));
assert.ok(s.mean > 0 && s.t > 2, 'synthetic +EV should be significant: t=' + s.t);

// 4) insufficient data can never be confirmed, however extreme.
let d = G.decide(G.stats(many(6, 0.50)));
assert.strictEqual(d.verdict, 'insufficient');
assert.strictEqual(d.need, 24);

// 5) unmistakable loss is refuted once n is adequate.
d = G.decide(G.stats(mixer(200, 0.02, -0.10)));
assert.strictEqual(d.verdict, 'refute');

// 6) split-half disagreement downgrades a would-be confirm to 'unstable' - this is the
//    guard against the lottery pattern (great first half, dead second half).
const halfWins = many(60, 0.10).concat(many(60, -0.10));
const sp = G.splitHalf(halfWins);
assert.strictEqual(sp.agree, false);
const pooled = G.stats(halfWins);
assert.strictEqual(G.decide(pooled, { split: sp }).verdict, 'unstable');

// 7) the multiple-comparison bar really is higher when many hypotheses were tested.
const borderline = { n: 100, mean: 0.02, t: 2.2, wr: 55 };
assert.strictEqual(G.decide(borderline, { testsToday: 2 }).verdict, 'confirm');
assert.strictEqual(G.decide(borderline, { testsToday: 40 }).verdict, 'leaning');

// 8) learn curve: blocks partition the sample, and a decaying series is visible.
const decay = many(50, 0.12).concat(many(50, 0.06)).concat(many(50, 0.01));
const blocks = G.curve(decay, 50);
assert.strictEqual(blocks.length, 3);
assert.strictEqual(blocks[0].n, 50);
assert.ok(blocks[0].cpt > blocks[2].cpt, 'curve must expose the decay');

// 9) NULL TEST: pure noise must not crown a winner.
const noise = [];
for (let g = 0; g < 6; g++) for (let i = 0; i < 40; i++) noise.push(row((i % 2 ? 1 : -1) * 0.05, { strategy: 'g' + g }));
const nz = G.permuteBestGroup(noise, 'strategy', { minN: 25, iters: 120 });
assert.ok(nz.p > 0.05, 'noise must be indistinguishable from chance, p=' + nz.p);

// 10) NULL TEST: a real effect must be detected.
const real = [];
for (let g = 0; g < 6; g++) {
  for (let i = 0; i < 40; i++) real.push(row(g === 2 ? 0.20 : 0.0, { strategy: 'g' + g }));
}
const rz = G.permuteBestGroup(real, 'strategy', { minN: 25, iters: 120 });
assert.strictEqual(rz.observed.who, 'g2');
assert.ok(rz.p <= 0.05, 'a real effect must clear the null, p=' + rz.p);

// 11) claim matcher: the safe grammar, including range + list operators.
const m = G.matcher({ entry_price: { gte: 0.72, lte: 0.9 }, side: 'NO' });
assert.strictEqual(m({ entry_price: 0.8, side: 'NO' }), true);
assert.strictEqual(m({ entry_price: 0.8, side: 'YES' }), false);
assert.strictEqual(m({ entry_price: 0.95, side: 'NO' }), false);
assert.strictEqual(G.matcher({ strategy: { not_in: ['lottery'] } })({ strategy: 'lottery' }), false);
assert.throws(() => G.matcher({ x: { nonsense: 1 } })({ x: 1 }), /unknown operator/);

console.log('GATEADJ tests: 11 groups passed');
