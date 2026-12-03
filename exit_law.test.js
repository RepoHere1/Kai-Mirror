'use strict';
// EXIT LAW unit tests: the law must REFUSE, not warn.
const assert = require('assert');
const L = require('./exit_law.js');

// 1) Terminal reasons pass - these are the only ways a position may ever leave the book.
for (const r of ['settled', 'SETTLED', ' settled_no_result ', 'void', 'refund', 'cancelled', 'expired']) {
  assert.strictEqual(L.allows(r), true, 'must allow terminal reason: ' + r);
}

// 2) Every discretionary exit is refused - the exact reasons found in LIVE's ledger plus
//    the ones a future refactor is most likely to invent.
for (const r of ['stop_loss', 'take_profit', 'trail_stop', 'time_decay', 'manual', 'flatten',
  'risk_off', 'kill_switch', '', null, undefined, 'settle']) {
  assert.strictEqual(L.allows(r), false, 'must refuse discretionary reason: ' + r);
  assert.strictEqual(L.assertHold(r, { t: 1 }), false, 'assertHold must return false: ' + r);
}

// 3) A refusal is counted, so /api/health can prove the law is working.
const before = L.stats().refusals;
L.assertHold('take_profit', { market_id: 'X' });
assert.strictEqual(L.stats().refusals, before + 1);
assert.strictEqual(L.stats().recent[L.stats().recent.length - 1].reason, 'take_profit');

// 4) Neutralisation: the config copy that landed stop_loss 0.2 in LIVE must be erased.
const rt = { stop_loss: 0.2, take_profit: 0.5, trail_stop: true, min_edge: 0.0005 };
const changed = L.neutralize(rt);
assert.strictEqual(rt.stop_loss, null);
assert.strictEqual(rt.take_profit, null);
assert.strictEqual(rt.trail_stop, false);
assert.strictEqual(rt.min_edge, 0.0005, 'neutralize must not touch anything else');
assert.strictEqual(changed.length, 3);

// 5) Neutralising an already-clean runtime is a no-op (idempotent, boots stays 0 changes).
const clean = { stop_loss: null, take_profit: null, trail_stop: false };
assert.deepStrictEqual(L.neutralize(clean), []);
assert.deepStrictEqual(L.neutralize(null), []);

console.log('EXIT_LAW tests: allow-list, refusal, counter, neutralise, idempotence passed');
