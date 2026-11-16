'use strict';
// mood.js — C3 CROWD-MOOD STATE (crowd brain design spec 2026-11-16, §C3).
//
// Purpose: encode the crowd's recent EXPERIENCE as a feature. Humans
// revenge-bet and chase hot hands; the last K settled markets of an
// (asset, horizon) family are the cheapest observable of that experience.
//
// PURE MODULE: no fs, no net, no timers. The server owns the persisted
// object (state.mood = { rings: { 'btc|15m': [...last K settles...] },
// updated_at }); every function here takes that object as its first arg.
// Fed by the EXISTING shadow settle sweep (CALIB.settleResult call sites) —
// zero new API calls by construction.
//
// Ring entry: { market_id, ts (ISO settle time), yes (0|1 MARKET outcome),
//               pnl (our shadow row's realization; outcome ? 1-entry :
//               -entry — the calibration.settleResult convention, fee-free) }
//
// Snapshot row (what /api/mood and the C1 miner see):
//   crowd_streak        -3..+3, +3 = last K all resolved YES/up, -3 = all NO
//   settled_recent      the raw 0/1 market outcomes (oldest..newest)
//   dollars_lost_recent Σ ring pnl (OUR ledger's realization of this mood —
//                       the ledger carries no crowd dollars; documented
//                       proxy, negative = the recent flow lost money)
//   stale               no settle within TTL_MS -> features must abstain

const K = 5;                       // spec: "last K settled markets (K=5)"
const TTL_MS = 2 * 60 * 60 * 1000; // mood without a fresh settle is stale

function keyOf(asset, horizon) {
  const a = String(asset || '').toLowerCase();
  const h = String(horizon || '').toLowerCase();
  if (!a || !h) return null;
  return a + '|' + h;
}

function keyToAssetHorizon(k) {
  const i = k.indexOf('|');
  return { asset: k.slice(0, i), horizon: k.slice(i + 1) };
}

function ensure(st) {
  if (!st || typeof st !== 'object') return null;
  if (!st.rings || typeof st.rings !== 'object') st.rings = {};
  return st;
}

function cellOf(st, k, nowMs) {
  const ring = (st.rings && st.rings[k]) || [];
  if (!ring.length) return null;
  const yesSum = ring.reduce((a, r) => a + (r.yes ? 1 : 0), 0);
  const last = ring[ring.length - 1];
  const lastTs = Date.parse(last.ts);
  const ageMs = Number.isFinite(lastTs) ? nowMs - lastTs : Infinity;
  const ah = keyToAssetHorizon(k);
  return {
    asset: ah.asset,
    horizon: ah.horizon,
    crowd_streak: Number(((yesSum / ring.length) * 6 - 3).toFixed(2)), // 0 yes -> -3, all yes -> +3
    settled_recent: ring.map((r) => r.yes),
    k: ring.length,
    dollars_lost_recent: Number(ring.reduce((a, r) => a + (Number(r.pnl) || 0), 0).toFixed(4)),
    last_settle_at: last.ts,
    last_market_id: last.market_id,
    ttl_ms: TTL_MS,
    stale: !(ageMs >= 0 && ageMs <= TTL_MS),
  };
}

// Feed ONE settled market. ev: { market_id, asset, horizon, resultYes, pnl, ts }.
// Idempotent per market_id (a Kalshi re-finalize never double-counts).
// Returns the updated snapshot row, or null when the event is unusable/a dupe.
function onSettle(st, ev) {
  if (!ensure(st) || !ev) return null;
  const k = keyOf(ev.asset, ev.horizon);
  if (!k) return null;
  const ring = st.rings[k] || (st.rings[k] = []);
  const mk = String(ev.market_id || '');
  if (mk && ring.some((r) => r.market_id === mk)) return null;
  ring.push({
    market_id: mk,
    ts: ev.ts || new Date().toISOString(),
    yes: ev.resultYes ? 1 : 0,
    pnl: Number(Number(ev.pnl).toFixed(4)),
  });
  if (ring.length > K) ring.splice(0, ring.length - K);
  st.updated_at = new Date().toISOString();
  return cellOf(st, k, Date.now());
}

function snapshot(st, nowMs) {
  if (!ensure(st)) return [];
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const out = [];
  for (const k of Object.keys(st.rings)) {
    const row = cellOf(st, k, now);
    if (row) out.push(row);
  }
  out.sort((a, b) => (a.asset + a.horizon).localeCompare(b.asset + b.horizon));
  return out;
}

// Boot backfill: rebuild rings from the graded calibration ledger so a
// restart never starts the mood from zero. rows (from trading.db):
// { market_id, ts (entry ISO), asset, horizon, side ('YES'|'NO'),
//   outcome (0|1 — OUR side's win, side-relative!), pnl, tau_sec }.
// MARKET outcome is recovered as resultYes = (side==='YES') ? outcome===1
// : outcome===0; rows order by CLOSE time (ts + tau_sec), last K per key.
function backfill(st, rows) {
  if (!ensure(st)) return 0;
  st.rings = {};
  const byKey = new Map();
  let usable = 0;
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || (r.outcome !== 0 && r.outcome !== 1)) continue;
    const k = keyOf(r.asset, r.horizon);
    if (!k) continue;
    const entryTs = Date.parse(r.ts);
    if (!Number.isFinite(entryTs)) continue;
    const tau = Number(r.tau_sec);
    const closeTs = entryTs + (Number.isFinite(tau) && tau > 0 ? tau * 1000 : 0);
    const mk = String(r.market_id || '');
    const resultYes = String(r.side || '').toUpperCase() === 'YES' ? r.outcome === 1 : r.outcome === 0;
    const ring = byKey.get(k) || [];
    // dedupe by market (a re-settle replaces the older copy)
    const i = mk ? ring.findIndex((x) => x.market_id === mk) : -1;
    if (i >= 0) ring.splice(i, 1);
    ring.push({ market_id: mk, closeTs, yes: resultYes ? 1 : 0, pnl: Number(r.pnl) || 0 });
    byKey.set(k, ring);
    usable++;
  }
  let cells = 0;
  for (const [k, ring] of byKey) {
    ring.sort((a, b) => a.closeTs - b.closeTs);
    const keep = ring.slice(-K).map((x) => ({
      market_id: x.market_id,
      ts: new Date(x.closeTs).toISOString(),
      yes: x.yes,
      pnl: x.pnl,
    }));
    if (keep.length) { st.rings[k] = keep; cells++; }
  }
  st.updated_at = new Date().toISOString();
  return cells;
}

module.exports = { K, TTL_MS, onSettle, snapshot, backfill };

