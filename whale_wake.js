'use strict';
// whale_wake.js — C2 WHALE-WAKE REFLEX, LEARN STAGE ONLY
// (crowd brain design spec 2026-11-16, §C2, operator-approved).
//
// Doctrine: a whale burst is the crowd's loudest confession. The learn stage
// joins whale prints (already logged free by the #4 whale logger) with the
// market's settle and computes P(win | whale burst at price_ref R,
// minutes-to-close M, asset A, side S) — "win" meaning the market resolved to
// the side the whale was leaning on (price_ref >= 0.5 => YES side).
//
// PURE MODULE: no fs, no net, no timers. The server owns persistence
// (trading.db whale_prints table) and the settle sweep (spot-at-close, the
// same zero-API law the shadow fast-settle uses). This file only folds rows
// into cells.
//
// THE ACT LANE DOES NOT EXIST YET (spec build order): arming requires
// n >= 40 prints in a cell AND conditional edge >= 4c vs the quoted price,
// and even then the operator flips the lane — nothing here can order.

const MIN_N = 40;      // spec: cells act-ready only at n >= 40
const MIN_EDGE = 0.04; // spec: conditional edge >= 4c vs quoted price

function assetOf(marketId) {
  const t = String(marketId || '');
  if (/^KXBTC/i.test(t)) return 'btc';
  if (/^KXETH/i.test(t)) return 'eth';
  if (/^KXXRP/i.test(t)) return 'xrp';
  if (/^KXHYPE/i.test(t)) return 'hype';
  return null; // learnable assets only — no 'other' bucket
}

// The side the whale is leaning on: a burst at price_ref 0.85 is the crowd
// paying up for YES; at 0.15 it is the NO side being loaded.
function sideOf(priceRef) {
  if (priceRef == null) return null; // Number(null)===0 trap: reject explicitly
  const p = Number(priceRef);
  if (!Number.isFinite(p)) return null;
  return p >= 0.5 ? 'YES' : 'NO';
}

function priceBand(p) {
  if (p == null) return null;
  const x = Number(p);
  if (!Number.isFinite(x)) return null;
  if (x < 0.35) return 'lo';        // deep NO territory
  if (x <= 0.65) return 'mid';      // contested
  return 'hi';                      // deep YES territory
}

function minutesBand(min) {
  if (min == null) return null;
  const m = Number(min);
  if (!Number.isFinite(m) || m < 0) return null;
  if (m <= 2) return 'final';       // last gasp
  if (m <= 15) return 'near';       // the 15m window
  if (m <= 60) return 'hour';
  return 'far';
}

// minutes from the print to market close, floored at 0
function minutesToClose(printAtMs, closeMs) {
  if (printAtMs == null || closeMs == null) return null;
  const a = Number(printAtMs), b = Number(closeMs);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return Math.max(0, (b - a) / 60000);
}

// Cell key for a whale print, or null when the print is not learnable
// (unknown asset / missing price_ref / missing close_time).
function cellKey(print) {
  const asset = print.asset || assetOf(print.market_id);
  const side = sideOf(print.price_ref);
  const pb = priceBand(print.price_ref);
  const min = minutesBand(minutesToClose(print.at_ms, print.close_ms));
  if (!asset || !side || !pb || !min) return null;
  return { asset, side, price_band: pb, minutes_band: min,
    key: asset + '|' + pb + '|' + min + '|' + side };
}

// Fold SETTLED prints ({market_id, at_ms, close_ms, price_ref, result_yes 0|1})
// into cells. A print's win = market resolved to the whale's side. Dedupe per
// market+minute so a re-sweep never double-counts.
function learn(rows) {
  const cells = new Map();
  const seen = new Set();
  let usable = 0;
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || r.result_yes !== 0 && r.result_yes !== 1) continue;
    const k = cellKey(r);
    if (!k) continue;
    const dedupe = String(r.market_id || '') + '@' + Math.floor(Number(r.at_ms || 0) / 60000);
    if (seen.has(dedupe)) continue;
    seen.add(dedupe);
    const ref = Number(r.price_ref);
    const whaleSide = k.side;
    const won = (whaleSide === 'YES') === (r.result_yes === 1);
    const acc = cells.get(k.key) || (cells.set(k.key, {
      cell: k.key, asset: k.asset, side: k.side,
      price_band: k.price_band, minutes_band: k.minutes_band,
      n: 0, wins: 0, ref_sum: 0,
    }), cells.get(k.key));
    acc.n++;
    acc.wins += won ? 1 : 0;
    if (Number.isFinite(ref)) acc.ref_sum += ref;
    usable++;
  }
  const out = [];
  for (const acc of cells.values()) {
    const pWin = acc.n ? acc.wins / acc.n : 0;
    const meanRef = acc.n ? acc.ref_sum / acc.n : 0;
    // Conditional edge vs the quoted price at whale time: did following the
    // whale beat the price the crowd was paying? (for YES side vs ref; for NO
    // side vs 1-ref — the side-relative quote.)
    const quote = acc.side === 'YES' ? meanRef : 1 - meanRef;
    const edge = pWin - quote;
    out.push(Object.assign(acc, {
      p_win: Number(pWin.toFixed(4)),
      mean_price_ref: Number(meanRef.toFixed(4)),
      edge_vs_quote: Number(edge.toFixed(4)),
      act_ready: acc.n >= MIN_N && edge >= MIN_EDGE, // LABEL ONLY — no lane exists
    }));
  }
  out.sort((a, b) => b.n - a.n);
  return { cells: out, rows_fed: usable, min_n: MIN_N, min_edge: MIN_EDGE };
}

// C6 stack source: does a learned cell support this prospective entry?
// entry: {asset, side ('YES'|'NO'), price} — the cell must be act_ready and
// on the SAME side as the entry.
function supports(cells, entry) {
  if (!entry || !entry.asset || !entry.side) return null;
  for (const c of Array.isArray(cells) ? cells : []) {
    if (!c || !c.act_ready) continue;
    if (c.asset !== String(entry.asset).toLowerCase()) continue;
    if (String(c.side).toUpperCase() !== String(entry.side).toUpperCase()) continue;
    return c;
  }
  return null;
}

module.exports = { MIN_N, MIN_EDGE, assetOf, sideOf, priceBand, minutesBand,
  minutesToClose, cellKey, learn, supports };
