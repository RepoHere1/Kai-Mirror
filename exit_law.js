'use strict';
// ===========================================================================
// EXIT LAW — WE HOLD TO EXPIRY. BOTH BOOKS. NO EXCEPTIONS.
//
// Operator order (2026-12-02): "irradicate any early exit shit from live we hold to
// expire as the LAW of both books write it down so that never happens again."
//
// WHY THIS FILE EXISTS RATHER THAN A COMMENT. The books already carried the rule as a
// comment and as per-position `stop_loss: 0` / `take_profit: null`. That is not
// enforcement - it is a default that any caller, any config merge, or any future
// refactor can step around. The evidence is in LIVE's ledger: 119 stop_loss + 38
// take_profit + 21 trail_stop + 3 time_decay exits, all opened 2026-10-31..11-03 and all
// migrated in one batch stamped 2026-11-07T19:46:06Z. Those exits cost -175.34 on the
// stop_loss leg alone while take_profit booked +120.87 - the fee-exit machinery churned
// a book and gave the money back. A rule that only exists in a comment is a rule that
// already lost once.
//
// SO: every close path in both servers calls assertHold() BEFORE it removes a position.
// Any reason that is not a terminal, exchange-driven event is REFUSED, logged, and
// counted. The position stays open and rides to settlement, which is the only outcome
// that pays qty x $1 with no exit fee.
//
// ALLOWED reasons are terminal and non-discretionary:
//   settled / settled_no_result  - the market resolved
//   void / refund / cancelled    - the exchange voided or refunded the market
// NOTHING else. stop_loss, take_profit, trail_stop, time_decay, manual, flatten,
// risk_off, kill_switch - all refused. If a legitimate terminal reason is ever added,
// it goes in ALLOWED here, in a commit, with a reason - not in a call site.
// ===========================================================================

const ALLOWED = new Set(['settled', 'settled_no_result', 'void', 'refund', 'cancelled', 'expired']);

// Config keys that mean "close before expiry". They are neutralised at boot: a
// version-controlled risk config (or a copy from the paper book) can carry them, and the
// book must not care. This is the difference between holding to expiry and hoping to.
const FORBIDDEN_CONFIG = ['stop_loss', 'take_profit', 'trail_stop'];

let refusalCount = 0;
const recent = [];

function allows(reason) {
  return ALLOWED.has(String(reason == null ? '' : reason).trim().toLowerCase());
}

// Returns true if the close may proceed. Callers MUST honour false by returning without
// touching the position. Refusals are logged and kept so /api/health can show them.
function assertHold(reason, ctx) {
  if (allows(reason)) return true;
  refusalCount++;
  const rec = {
    at: new Date().toISOString(),
    reason: String(reason == null ? '' : reason),
    ctx: ctx || null,
  };
  recent.push(rec);
  if (recent.length > 50) recent.shift();
  try { console.error('[EXIT_LAW] REFUSED early exit (' + rec.reason + ') ' + JSON.stringify(rec.ctx || {})); } catch (e) { }
  return false;
}

// Strip the forbidden config at boot. Returns what it changed, so the boot log can say
// out loud that the file asked for something the law forbids.
function neutralize(runtime) {
  const changed = [];
  if (!runtime || typeof runtime !== 'object') return changed;
  for (const k of FORBIDDEN_CONFIG) {
    if (!(k in runtime)) continue;
    const v = runtime[k];
    if (k === 'trail_stop') {
      if (v === true) { runtime[k] = false; changed.push(k + '=true -> false'); }
    } else if (v !== null && v !== 0 && v !== undefined) {
      runtime[k] = null;
      changed.push(k + '=' + JSON.stringify(v) + ' -> null');
    }
  }
  return changed;
}

function stats() {
  return { refusals: refusalCount, allowed: Array.from(ALLOWED), recent: recent.slice(-10) };
}

module.exports = { ALLOWED, FORBIDDEN_CONFIG, allows, assertHold, neutralize, stats };
