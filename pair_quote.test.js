'use strict';
// pair_quote.test.js - the two-sided maker's arithmetic, pinned.
const assert = require('assert');
const pq = require('./pair_quote');

function mk(opts) {
  const o = opts || {};
  const intents = [];
  const trades = [];
  const state = {};
  const h = pq.create({
    FILLSIM: { intent: it => intents.push(it) },
    getState: () => state,
    log: () => { },
    persistTrade: t => trades.push(t),
    enabled: true,
  });
  return { h, intents, trades, state };
}
const q = (yb, nb, ticker) => ({ ticker: ticker || 'KXT-1', yes_bid: yb, no_bid: nb, close_time: new Date(Date.now() + 9e5).toISOString() });

let pass = 0;
const ok = (name, fn) => { fn(); pass++; console.log('  ok  ' + name); };

ok('refuses a book with no room (edge < 5c)', () => {
  const t = mk();
  t.h.run([q(0.50, 0.48)]);           // 1 - 0.98 = 2c, below the 3.5c of pair fees
  assert.equal(t.intents.length, 0);
  assert.equal(t.h.snapshot().stats.refused_thin, 1);
});

ok('posts BOTH sides when the pair locks >= 5c', () => {
  const t = mk();
  t.h.run([q(0.48, 0.45)]);           // edge 7c
  assert.equal(t.intents.length, 2, 'expected a YES bid and a NO bid');
  const yes = t.intents.find(i => i.side === 'YES'), no = t.intents.find(i => i.side === 'NO');
  assert.equal(yes.bid, 0.48);
  assert.equal(no.bid, 0.45);
  assert.equal(yes.book.extra.pair_maker, true);
});

ok('does not re-quote inside the TTL', () => {
  const t = mk();
  t.h.run([q(0.48, 0.45)]);
  const before = t.intents.length;
  t.h.run([q(0.48, 0.45)]);
  assert.equal(t.intents.length, before, 'repeat scan must not stack orders');
});

ok('two fills lock the pair and the sum is 1 - (yb+nb)', () => {
  const t = mk();
  t.h.run([q(0.48, 0.45)]);
  t.h.bookFill({ market_id: 'KXT-1', entry: 0.48, qty: 1, extra: { side: 'YES', pair_edge: 0.07 } });
  t.h.bookFill({ market_id: 'KXT-1', entry: 0.45, qty: 1, extra: { side: 'NO', pair_edge: 0.07 } });
  const s = t.h.snapshot().stats;
  assert.equal(s.pairs_locked, 1);
  // settle either way: exactly one leg pays $1
  const pnl = t.h.settleResult('KXT-1', true);
  assert.ok(Math.abs(pnl - 0.07) < 1e-9, 'expected +0.07, got ' + pnl);
  assert.equal(t.h.snapshot().stats.pairs_settled, 1);
  assert.ok(Math.abs(t.h.snapshot().stats.paired_pnl - 0.07) < 1e-9);
});

ok('a one-legged fill is directional and is booked as unpaired', () => {
  const t = mk();
  t.h.run([q(0.48, 0.45)]);
  t.h.bookFill({ market_id: 'KXT-1', entry: 0.48, qty: 1, extra: { side: 'YES' } });
  const won = t.h.settleResult('KXT-1', true);       // YES wins, only YES held
  assert.ok(Math.abs(won - 0.52) < 1e-9, 'expected 1-0.48, got ' + won);
  assert.equal(t.h.snapshot().stats.unpaired, 1);

  const t2 = mk();
  t2.h.run([q(0.48, 0.45)]);
  t2.h.bookFill({ market_id: 'KXT-1', entry: 0.48, qty: 1, extra: { side: 'YES' } });
  const lost = t2.h.settleResult('KXT-1', false);    // YES loses
  assert.ok(Math.abs(lost + 0.48) < 1e-9, 'expected -0.48, got ' + lost);
});

ok('settlement writes one trade row per leg for the ledger', () => {
  const t = mk();
  t.h.run([q(0.48, 0.45)]);
  t.h.bookFill({ market_id: 'KXT-1', entry: 0.48, qty: 1, extra: { side: 'YES' } });
  t.h.bookFill({ market_id: 'KXT-1', entry: 0.45, qty: 1, extra: { side: 'NO' } });
  t.h.settleResult('KXT-1', false);
  assert.equal(t.trades.length, 2);
  assert.equal(t.trades.filter(x => x.result === 'won').length, 1, 'exactly one leg wins');
  assert.equal(t.trades[0].strategy, 'pair_maker');
});

console.log('\npair_quote.test.js: ' + pass + ' checks passed');
process.exit(0);
