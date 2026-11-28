'use strict';
// POLYWHALER FOLD TESTS. No network: every case is a synthetic print with the
// same shape the PolyWhaler API returns. The point is the DIRECTION MATH and
// the fail-open veto law, because those are what can move a lane.
const assert = require('assert');
const pw = require('./polywhaler.js');

const NOW = 1795900000;
const T = (over) => Object.assign({
  timestamp: NOW - 120, side: 'BUY', size: 1000, price: 0.5, totalValue: 500,
  outcome: 'Yes', title: 'Will Bitcoin be above $100,000 on November 30?',
  slug: 'bitcoin-above-100000', proxyWallet: '0xabc', pseudonym: 'whale1',
  tags: [{ label: 'Crypto' }], traderQuality: { smartMoneyScore: 70, winRate: 0.6, isConfirmedInsider: false, tier: 'smart' },
}, over || {});

// 1. direction: Yes on "above" is bullish; Yes on "below" is bearish; the
//    ambiguous "Up or Down" Yes/No form is refused rather than guessed.
assert.strictEqual(pw.directionOf(T()), 1);
assert.strictEqual(pw.directionOf(T({ title: 'Will Bitcoin be below $90,000?', outcome: 'Yes' })), -1);
assert.strictEqual(pw.directionOf(T({ title: 'Will Bitcoin be below $90,000?', outcome: 'No' })), 1);
assert.strictEqual(pw.directionOf(T({ title: 'Bitcoin Up or Down', outcome: 'Yes' })), 0);
assert.strictEqual(pw.directionOf(T({ title: 'Bitcoin Up or Down', outcome: 'Up' })), 1);

// 2. fold: dust and stale prints are excluded; signed notional and the
//    smart-money-weighted notional both accumulate on the right asset.
const trades = [
  T({ totalValue: 30000, traderQuality: { smartMoneyScore: 80, winRate: 0.7, isConfirmedInsider: false } }),
  T({ totalValue: 20000, outcome: 'Yes', title: 'Will Bitcoin be below $90,000?' }),
  T({ totalValue: 100, title: 'Will Bitcoin be above $1?' }),                    // dust
  T({ totalValue: 50000, timestamp: NOW - 7200 }),                               // stale (2h)
  T({ totalValue: 15000, title: 'Will Ethereum be above $4,000?', proxyWallet: '0xeth' }),
  T({ totalValue: 9000, title: 'Bitcoin Up or Down', outcome: 'Yes' }),          // ambiguous
];
const fold = pw.foldTrades(trades, { now_sec: NOW, window_min: 60, min_usd: 1000, top_n: 10 });
assert.strictEqual(fold.n, 3, 'three countable prints');
assert.strictEqual(fold.assets.BTC.n, 2);
assert.strictEqual(fold.assets.BTC.bias_usd, 10000, '+30k bullish -20k bearish');
assert.strictEqual(fold.assets.BTC.smart_bias_usd, 30000 * 1.8 - 20000 * 1.7, 'both prints carry a smart-money weight');
assert.strictEqual(fold.assets.ETH.n, 1);
assert.strictEqual(fold.assets.ETH.bias_usd, 15000);

// 3. signal: alignment, opposition and the hard veto fence.
const yes = pw.signal(fold, 'BTC', 'YES', { veto_usd: 5000, min_trades: 2 });
assert.ok(yes && yes.aligned && !yes.veto, 'YES is aligned with +$10k flow');
const no = pw.signal(fold, 'BTC', 'NO', { veto_usd: 5000, min_trades: 2 });
assert.ok(no && no.opposed && no.veto, 'NO is vetoed by +$10k opposing flow');
const small = pw.signal(fold, 'BTC', 'NO', { veto_usd: 25000, min_trades: 2 });
assert.ok(small && small.opposed && !small.veto, 'below the veto fence is a warning, not a veto');
const thin = pw.signal(fold, 'BTC', 'NO', { veto_usd: 5000, min_trades: 99 });
assert.ok(thin && thin.opposed && !thin.veto, 'a thin sample can never veto');
assert.strictEqual(pw.signal(fold, 'SOL', 'YES'), null, 'no prints = no opinion');

// 4. whales: one wallet, aggregated volume and net direction, quality kept.
const ws = pw.whales(trades, { now_sec: NOW, window_min: 60, min_usd: 1000 });
assert.strictEqual(ws.length, 2);
assert.strictEqual(ws[0].address, '0xabc');
assert.strictEqual(ws[0].trades, 3, 'the ambiguous print still counts as whale volume');
assert.strictEqual(ws[0].volume_usd, 59000);
assert.strictEqual(ws[0].net_usd, 10000, 'an ambiguous print adds volume but no direction');
assert.strictEqual(ws[0].smart, 80);

// 5. empty input is a valid empty fold, never a throw.
const empty = pw.foldTrades([], { now_sec: NOW });
assert.strictEqual(empty.n, 0);
assert.deepStrictEqual(empty.assets, {});

console.log('polywhaler.test.js: all assertions passed');
