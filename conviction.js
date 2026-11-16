'use strict';
// CONVICTION PRESS - evidence-gated size escalation.
//
// Doctrine: the brain may FEEL 88% confident, but feelings don't add size -
// SETTLED TRADES do. This module grades the model's actual track record per
// (asset, entry-price bucket) from closed trades and only then lets the
// engine press harder:
//   level 1.0  default - normal clip, one position per market
//   level 1.5  proven  - >=15 settled trades in the bucket AND >=80% of them
//                        actually won -> +50% qty, second same-market add ok
//   level 2.0  crushed - >=30 settled trades AND >=85% won -> double qty
// If the record decays (losses), the level drops automatically. No vibes,
// no brain confidence - only verified outcomes. Additive by design: every
// existing gate (fair floor, price cap, min edge, exposure caps) still runs.

function assetOf(ticker) {
  const t = String(ticker || '');
  if (/^KXBTC/i.test(t)) return 'btc';
  if (/^KXETH/i.test(t)) return 'eth';
  if (/^KXXRP/i.test(t)) return 'xrp';
  if (/^KXHYPE/i.test(t)) return 'hype';
  return 'other';
}

function bucketOf(entryPrice) {
  const p = Number(entryPrice);
  if (!Number.isFinite(p)) return 'na';
  return (Math.round(p / 0.05) * 0.05).toFixed(2); // 5c buckets
}

// trades: array of closed trades {market_id|ticker, entry_price, pnl}
function grade(trades) {
  const stats = {}; // key -> { n, wins }
  for (const t of trades || []) {
    const asset = assetOf(t.market_id || t.ticker);
    if (asset === 'other') continue;
    const pnl = Number(t.pnl);
    const entry = Number(t.entry_price);
    if (!Number.isFinite(pnl) || !Number.isFinite(entry)) continue;
    // Only settled economics count: a 1c fee-adjusted win is still a win;
    // exits at 0 with pnl ~ -cost are full losses.
    const key = asset + ':' + bucketOf(entry);
    const s = stats[key] || (stats[key] = { n: 0, wins: 0 });
    s.n++;
    if (pnl > 0) s.wins++;
  }
  return stats;
}

// The press level for a prospective trade (1 = no press).
function pressLevel(stats, ticker, entryPrice) {
  const asset = assetOf(ticker);
  const s = stats[asset + ':' + bucketOf(entryPrice)];
  if (!s) return { level: 1, n: 0, winRate: null };
  const winRate = s.wins / s.n;
  if (s.n >= 30 && winRate >= 0.85) return { level: 2, n: s.n, winRate };
  if (s.n >= 15 && winRate >= 0.80) return { level: 1.5, n: s.n, winRate };
  return { level: 1, n: s.n, winRate };
}

// ---------------------------------------------------------------------------
// C6 CONVICTION STACKING (crowd brain spec 2026-11-16, §C6).
// When >= 3 INDEPENDENT evidence sources align on one candidate (armed savant
// cell, whale-wake signal, committee consensus, good-hour, crowd mood) the
// press level climbs the EXISTING ladder — the ladder itself is unchanged,
// only its inputs multiply. Caps are absolute: never above level 2, and the
// per-order dollar caps ($0.50 data-buy / $1.05 extremes) still run at the
// booking site — stacking may never breach them.
// ---------------------------------------------------------------------------
const STACK_SOURCES = ['savant_cell', 'whale_wake', 'committee', 'good_hour', 'mood'];

// sources: array of true-aligned source names (from STACK_SOURCES).
// >=4 sources -> level 2, >=3 -> level 1.5, else no lift.
function stackMap(sources) {
  const n = (Array.isArray(sources) ? sources : []).filter(
    (s) => STACK_SOURCES.includes(s)).length;
  if (n >= 4) return 2;
  if (n >= 3) return 1.5;
  return 1;
}

// The effective press level: the stack may LIFT the settled-trade level, never
// lower it, and never above 2.
function stackedPressLevel(press, sources) {
  const base = press && Number.isFinite(Number(press.level)) ? Number(press.level) : 1;
  return Math.min(2, Math.max(base, stackMap(sources)));
}

// AUTO-REVERT GATE (spec §C6): if stacked entries underperform unstacked over
// the first >=100 stacked settles, the multiplier reverts to 1.0 until the
// operator resets it. tallies: {stacked:{n,wins}, unstacked:{n,wins}}.
function stackAllowed(tallies) {
  const t = tallies || {};
  const s = t.stacked || {}, u = t.unstacked || {};
  if (!(Number(s.n) >= 100)) return { ok: true, n: Number(s.n) || 0 };
  const sWr = s.wins / s.n;
  const uWr = (u.n > 0) ? (u.wins / u.n) : null;
  if (uWr == null) return { ok: true, n: s.n }; // no control group yet: keep watching
  return { ok: sWr >= uWr, n: s.n,
    stacked_wr: Number(sWr.toFixed(4)), unstacked_wr: Number(uWr.toFixed(4)),
    reason: sWr >= uWr ? null : 'stacked wr ' + sWr.toFixed(3) + ' < unstacked ' + uWr.toFixed(3) + ' over n=' + s.n };
}

module.exports = { assetOf, bucketOf, grade, pressLevel,
  STACK_SOURCES, stackMap, stackedPressLevel, stackAllowed };

