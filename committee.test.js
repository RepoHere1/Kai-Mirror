'use strict';
// committee.test.js — C5 pure-core proofs (crowd brain spec §C5).
const test = require('node:test');
const assert = require('node:assert');
const C = require('./committee');

test('C5 parseVote: strict JSON, prose-wrapped JSON, percent form, garbage abstains', () => {
  const a = C.parseVote('{"p_yes": 0.62, "confidence": "medium", "one_line_reason": "size leans yes"}');
  assert.deepStrictEqual(a, { p_yes: 0.62, confidence: 'medium', one_line_reason: 'size leans yes' });
  const b = C.parseVote('Sure! Here you go: {"p_yes": 0.31, "confidence": "high", "one_line_reason": "fade"} hope that helps');
  assert.strictEqual(b.p_yes, 0.31);
  const pct = C.parseVote('{"p_yes": "62%", "confidence": "low", "one_line_reason": "x"}');
  assert.strictEqual(pct.p_yes, 0.62);
  assert.strictEqual(C.parseVote('I think yes probably'), null);
  assert.strictEqual(C.parseVote('{"p_yes": "maybe"}'), null);
  // out-of-range clamps instead of abstaining (an overconfident vote is data)
  const cl = C.parseVote('{"p_yes": 1.4, "confidence": "high", "one_line_reason": "x"}');
  assert.strictEqual(cl.p_yes, 1);
});

test('C5 ensemble: consensus/spread/divergence, <3 votes abstains', () => {
  const e = C.ensemble({ whale: { p_yes: 0.7 }, degen: { p_yes: 0.8 }, mm: { p_yes: 0.35 },
    tourist: { p_yes: 0.65 }, savant: { p_yes: 0.4 } });
  assert.strictEqual(e.abstain, false);
  assert.strictEqual(e.consensus, 0.58);
  assert.ok(e.spread > 0.15);
  // divergence = mean(degen,whale)=0.75 - mean(mm,savant)=0.375 => +0.375
  assert.ok(Math.abs(e.divergence - 0.375) < 1e-9);
  const few = C.ensemble({ whale: { p_yes: 0.6 }, degen: null, mm: { p_yes: 0.4 }, tourist: null, savant: null });
  assert.strictEqual(few.abstain, true);
  assert.strictEqual(few.voted.length, 2);
});

test('C5 benchCheck: liars benched at n>=50 bias>=8c, honest/small sample walk', () => {
  const now = Date.parse('2026-11-20T12:00:00Z');
  const grades = {
    degen: { n: 60, bias: 0.11 },   // liar, benched
    whale: { n: 60, bias: 0.02 },   // honest
    mm: { n: 20, bias: 0.3 },       // small sample: walks
    tourist: { n: 51, bias: 0.09 }, // liar, benched
  };
  const benched = C.benchCheck(grades, now);
  assert.ok(benched.degen && !benched.whale && !benched.mm && benched.tourist);
  // bench is a 48h window
  assert.strictEqual(benched.degen, new Date(now + C.BENCH_MS).toISOString());
});

test('C5 buildTape: same tape for every persona, sections compose', () => {
  const tape = C.buildTape({
    market: { ticker: 'KXBTCD-26NOV2017-T68499.99', asset: 'btc', horizon: '1d', strike: 68499.99,
      spot: 68100.2, gapPct: -0.59, tau: 600, hour_utc: 17 },
    math: { p_yes: 0.42, z: 3.1, yes_quote: 0.57 },
    mood: { asset: 'btc', horizon: '1d', crowd_streak: -1.2, dollars_lost_recent: -0.84, stale: false },
    whales: [{ m: 4, contracts: 950, price_ref: 0.61 }],
    ladder: [{ ticker: 'KXBTCD-26NOV2017-T68000', strike: 68000 }],
  });
  assert.ok(tape.includes('KXBTCD-26NOV2017-T68499.99'));
  assert.ok(tape.includes('MATH BRAIN fair p_yes 0.42'));
  assert.ok(tape.includes('CROWD MOOD btc|1d: streak -1.2'));
  assert.ok(tape.includes('WHALE PRINTS last 1'));
  assert.ok(tape.includes('LADDER'));
  assert.ok(tape.endsWith('"}\n') || tape.includes('STRICT JSON'));
});

test('C5 create().convene: parallel chat calls, parse-fail abstains, ensemble out', async () => {
  const calls = [];
  const committee = C.create({ chat: async (msgs, opts) => {
    calls.push(opts.query_type);
    if (opts.query_type === 'tourist') return { text: 'as a tourist I say YES!', model: 'free/x' };
    return { text: JSON.stringify({ p_yes: opts.query_type === 'degen' ? 0.8 : 0.4,
      confidence: 'medium', one_line_reason: 'r' }), model: 'free/x', ms: 12 };
  } });
  const out = await committee.convene('TAPE');
  assert.strictEqual(calls.length, 5);          // every persona asked, same tape
  assert.strictEqual(out.ensemble.abstain, false);
  assert.strictEqual(out.ensemble.voted.length, 4); // tourist abstained
  assert.strictEqual(out.votes.tourist.vote, null);
  // gateway down entirely => silent abstain, never a throw
  const down = C.create({ chat: async () => { throw new Error('gateway down'); } });
  const out2 = await down.convene('TAPE');
  assert.strictEqual(out2.ensemble.abstain, true);
});
