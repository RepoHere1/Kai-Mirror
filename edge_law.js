'use strict';
// ===========================================================================
// EDGE LAW - THE PRICE WALL (2026-12-01)
// ===========================================================================
// WHY THIS FILE EXISTS. Two books, 1,444 settled trades, one monotone fact:
//
//   Kai-Mirror - SETTLED-ONLY trades (no stops, no early exits), by entry price:
//     0.10-0.20   n=   1   win  100.0%   breakeven  20.3%   +$  1.58
//     0.20-0.30   n=   3   win  100.0%   breakeven  27.8%   +$  2.87
//     0.30-0.40   n= 157   win   46.5%   breakeven  38.6%   +$ 16.25  (+$0.104/trade)
//     0.40-0.50   n= 876   win   47.4%   breakeven  49.1%   +$ 10.14  (+$0.012/trade)
//     0.50-0.60   n=  72   win   43.1%   breakeven  54.8%   -$ 14.11
//     0.60-0.70   n=  29   win   44.8%   breakeven  67.7%   -$ 37.87  (-$1.306/trade)
//     0.70-0.80   n= 133   win   74.4%   breakeven  77.3%   -$ 31.97  (-$0.240/trade)
//     0.80-0.90   n=  60   win   86.7%   breakeven  85.8%   -$  8.15
//     0.90-1.00   n= 104   win   89.4%   breakeven  94.3%   -$  8.33
//
//         below 0.50 : 1,037 trades  +$ 30.84
//         at/above.50:   398 trades  -$100.43
//
// The book never lost because the model was wrong about DIRECTION. It lost
// because it BOUGHT EXPENSIVE CONTRACTS. At 0.60-0.70 the price alone demands a
// 67.7% win rate and the realized rate was 44.8%: 23 points of win rate that no
// filter, lane, or sizing trick can invent. Win rate is bought with PRICE, so
// the only honest fix is to stop paying those prices. That is this file.
//
// IT IS ALSO WHY THE OLD "EVIDENCE FLIP" WAS WRONG. On 2026-11-15 both books
// were re-tuned to min_price 0.60 / max_price 0.72 on a 76-row sample that
// looked like 80.3% wins. The 5x-larger sample above reverses it. Worse, the
// gate that was supposed to catch this (`shadowBandGate`) queried
// `WHERE outcome IN (0,1)` while the column actually stores -1 / 0 / +1, so it
// excluded every real loss and could never refuse a band. Both are fixed.
//
// THE LAW, in one sentence: no lane may BUY a contract at or above $0.50, and
// no lane may buy below $0.15 (penny tickets: the LIVE ledger claimed 69% on
// 0.00-0.15 and realized 39.7%). Certainty is NOT exempt - its own settled
// record is 161 trades at >=0.60 for -$42.13 versus 51 trades under 0.60 for
// +$1.40. It earns its win rate cheap or it does not trade.
// ===========================================================================

const FEE_RATE = 0.07;   // Kalshi taker fee: 0.07 * min(P, 1-P)
const FEE_FLOOR = 0.005; // never assume a fee below half a cent

function fee(price) {
  const p = Number(price);
  if (!Number.isFinite(p)) return FEE_FLOOR;
  return Math.max(FEE_FLOOR, FEE_RATE * Math.min(p, 1 - p));
}
// The win rate a price MUST achieve to break even, fee included.
function breakeven(price) {
  const p = Number(price);
  if (!Number.isFinite(p)) return null;
  return p + fee(p);
}

const CORE = Object.freeze({ min: 0.15, max: 0.49 });

// Price bands per strategy. `null` = the lane is retired on settled evidence.
const BANDS = Object.freeze({
  // --- the eight series lanes + all no: the paying zone only -----------------
  btc_updown: CORE,
  eth_updown: CORE,
  xrp_updown: CORE,
  btc_1h_updown: CORE,
  eth_1h_updown: CORE,
  xrp_1h_updown: CORE,
  hyperliquid_updown: CORE,
  hyperliquid_1h_updown: CORE,
  all_no_markets: CORE,
  // certainty: SAME wall. Its settled record: >=0.60 -$42.13 on 161 trades,
  // <0.60 +$1.40 on 51. A near-expiry 0.85 the model likes is a coin flip with
  // 15c of downside; the "certain" side only pays when it is UNDERPRICED.
  certainty: CORE,
  sniper: CORE,
  // maker_harvester: 269 settled, 36.4% win vs a 48.6% breakeven, -$24.11. It
  // does not lose to price - it loses to being wrong - so the wall cannot save
  // it and it is retired instead.
  maker_harvester: null,
  // lottery: 153 settled, 79.7% win vs an 84.2% breakeven, -$43.74. Selling
  // 83c tickets needs an 84.2% hit rate; it delivered 79.7%. Retired.
  lottery: null,
});

// Per-strategy MINIMUM EDGE (probability advantage over price, after fee).
// The 0.0003-0.0008 floors these lanes ran on 2026-11-30 accepted a 0.03%
// advantage on a contract carrying a ~2c fee - i.e. they accepted nothing and
// called it an edge. These floors are the measured shortfalls, rounded up.
const EDGE_FLOORS = Object.freeze({
  all_no_markets: 0.05,        // realized shortfall -8.3pp
  maker_harvester: 0.06,       // realized shortfall -12.1pp (retired anyway)
  btc_1h_updown: 0.05,         // realized shortfall -10.1pp
  hyperliquid_1h_updown: 0.05, // realized shortfall -26.7pp
  eth_updown: 0.04,            // realized shortfall -3.6pp at 0.15-0.49
});
const DEFAULT_EDGE_FLOOR = 0.03;

function bandFor(strategy) {
  const s = String(strategy || '');
  if (Object.prototype.hasOwnProperty.call(BANDS, s)) return BANDS[s];
  return CORE;
}
function minEdgeFor(strategy) {
  const s = String(strategy || '');
  if (Object.prototype.hasOwnProperty.call(EDGE_FLOORS, s)) return EDGE_FLOORS[s];
  return DEFAULT_EDGE_FLOOR;
}

// The one gate every entry path calls.
//   check('btc_updown', 'NO', 0.62) -> { ok:false, reason:'edge_law: 0.62 ...' }
function check(strategy, side, price) {
  const px = Number(price);
  if (!Number.isFinite(px)) return { ok: false, reason: 'edge_law: no price' };
  const band = bandFor(strategy);
  if (band === null) {
    return {
      ok: false, retired: true,
      reason: 'edge_law: ' + strategy + ' is retired on settled evidence (see edge_law.js)',
    };
  }
  if (px < band.min) {
    return {
      ok: false, band,
      reason: 'edge_law: ' + px.toFixed(2) + ' below the ' + band.min.toFixed(2) + ' floor (penny tickets do not pay)',
    };
  }
  if (px > band.max) {
    return {
      ok: false, band,
      reason: 'edge_law: ' + px.toFixed(2) + ' is above the ' + band.max.toFixed(2) + ' wall - that price needs a ' +
        (100 * breakeven(px)).toFixed(1) + '% win rate to break even',
    };
  }
  return { ok: true, band, breakeven: breakeven(px) };
}

// A contract is worth buying only when the probability we believe beats the
// breakeven the PRICE demands. This is the arithmetic form of the wall.
function paysAt(price, prob) {
  const be = breakeven(price);
  const p = Number(prob);
  if (be == null || !Number.isFinite(p)) return { ok: false, margin: null };
  const margin = Number((p - be).toFixed(4));
  return { ok: margin > 0, margin, breakeven: be };
}

module.exports = {
  VERSION: '2026-12-01.1',
  CORE, BANDS, EDGE_FLOORS, DEFAULT_EDGE_FLOOR,
  FEE_RATE, FEE_FLOOR,
  fee, breakeven, bandFor, minEdgeFor, check, paysAt,
};
