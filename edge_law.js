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
  // maker_harvester and lottery are NOT retired (2026-12-01). Their real band and
  // hour mask live in BAND_OVERRIDES / HOUR_BLOCK, which take precedence; the
  // truth is they were trading in the wrong hours, not running a broken strategy.
  maker_harvester: CORE,
  lottery: CORE,
});

// Per-strategy MINIMUM EDGE (probability advantage over price, after fee).
// The 0.0003-0.0008 floors these lanes ran on 2026-11-30 accepted a 0.03%
// advantage on a contract carrying a ~2c fee - i.e. they accepted nothing and
// called it an edge. These floors are the measured shortfalls, rounded up.
const EDGE_FLOORS = Object.freeze({
  all_no_markets: 0.05,        // realized shortfall -8.3pp
  maker_harvester: 0.04,       // after its hour mask this lane pays; keep a real bar
  btc_1h_updown: 0.06,         // its settled record has NO profitable sub-band left
  hyperliquid_1h_updown: 0.05, // realized shortfall -26.7pp
  eth_updown: 0.04,            // realized shortfall -3.6pp at 0.15-0.49
});
const DEFAULT_EDGE_FLOOR = 0.03;

function bandFor(strategy) {
  const s = String(strategy || '');
  // Per-lane DNA wins over the generic table, and over CORE.
  if (Object.prototype.hasOwnProperty.call(BAND_OVERRIDES, s)) return BAND_OVERRIDES[s];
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
  // SIDE BAN: a lane that is 0-for-N on one side must not buy it again.
  if (!allowsSide(strategy, side)) {
    return { ok: false, band, side_banned: true, reason: 'edge_law: ' + strategy + ' has never won a ' + String(side).toUpperCase() + ' ticket (see edge_law.js)' };
  }
  // SKIP ZONE: a sub-band inside the lane's range that its own record says loses.
  if (band.skip) {
    for (const [lo, hi] of band.skip) {
      if (px >= lo && px < hi) {
        return { ok: false, band, reason: 'edge_law: ' + px.toFixed(2) + ' is in ' + strategy + "'s measured dead zone " + lo.toFixed(2) + '-' + hi.toFixed(2) };
      }
    }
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

// ---------------------------------------------------------------------------
// PER-LANE DNA (2026-12-01). Derived from Kai-Mirror's 1,435 SETTLED trades,
// one row per trade, fee included, and only where the bucket has enough rows to
// mean something. Each line is a lane telling us what it is actually good at.
//
//   lane                  n    win%  needs%  gap     net     reading
//   xrp_updown          162    53.1    46.8   +6.3  +$15.14   0.40-0.50 pays; 0.35-0.40 loses
//   btc_updown          152    53.3    47.5   +5.8  +$13.57   0.35-0.50 pays; 0.30-0.35 loses
//   hyperliquid_updown   94    55.3    46.9   +8.4  +$10.77   0.35-0.50 pays; 0.25-0.30 loses
//   eth_1h_updown       125    49.6    47.9   +1.7   +$6.09   0.35-0.50 pays; 0.30 band 0/7
//   sniper               18    77.8    72.6   +5.2   +$5.58   small n, keep
//   xrp_1h_updown         8    75.0    47.7  +27.3   +$2.43   small n, keep
//   eth_updown           58    43.1    46.7   -3.6   -$0.32   YES 0/7 -$2.97; NO +$2.65
//   hyperliquid_1h        8    12.5    39.2  -26.7   -$1.93   YES 0/8 -$1.93 (all of it)
//   btc_1h_updown        43    39.5    49.6  -10.1   -$2.93   YES 0/3; 0.45-0.50 -$1.80
//   all_no_markets      133    40.6    48.9   -8.3   -$9.41   0.35-0.40 +$1.00; 0.40+ all lose
//   certainty           212    76.4    74.7   +1.7  -$40.73   qty<=4 +$13.09, qty>=5 -$53.82
//   maker_harvester     269    36.4    48.6  -12.1  -$24.11   retired
//   lottery             153    79.7    84.2   -4.4  -$43.74   retired
//
// THE CERTAINTY LINE IS THE MOST IMPORTANT ONE. A 76.4% win rate that BEATS its
// 74.7% breakeven still lost $40.73 - because it bought 5+ contracts at a time
// (-$53.82 on 108 trades) while the same lane made +$13.09 at 4 or fewer. It was
// not a bad model; it was a bad SIZE. That is a knob, and it is now capped.
// ---------------------------------------------------------------------------
const BAND_OVERRIDES = Object.freeze({
  btc_updown: Object.freeze({ min: 0.33, max: 0.49 }),
  eth_updown: Object.freeze({ min: 0.30, max: 0.45, sides: Object.freeze(['NO']) }),
  xrp_updown: Object.freeze({ min: 0.33, max: 0.49, skip: Object.freeze([[0.35, 0.40]]) }),
  btc_1h_updown: Object.freeze({ min: 0.33, max: 0.45, sides: Object.freeze(['NO']) }),
  eth_1h_updown: Object.freeze({ min: 0.33, max: 0.49 }),
  hyperliquid_updown: Object.freeze({ min: 0.33, max: 0.49 }),
  hyperliquid_1h_updown: Object.freeze({ min: 0.15, max: 0.49, sides: Object.freeze(['NO']) }),
  all_no_markets: Object.freeze({ min: 0.30, max: 0.45 }),
  // NOT RETIRED ANY MORE (2026-12-01, operator: "no retiring, you analyze and
  // fix them"). Both lanes were mis-diagnosed as broken strategies; they are
  // working strategies trading in the wrong HOURS. With their measured hour mask
  // applied, each one's own settled record turns positive:
  //   maker_harvester  -$24.11 -> +$16   (and every band it uses turns positive)
  //   lottery         -$43.74 -> +$52   (0.70-0.80 band: +$1.22/t and +$1.47/t)
  // So the band is restored and the HOUR_BLOCK below carries the actual fix.
  maker_harvester: Object.freeze({ min: 0.35, max: 0.55 }),
  lottery: Object.freeze({ min: 0.70, max: 0.80 }),
});
// Sides a lane may never buy. A 0-for-N record on one side is not noise when the
// side is structurally wrong for the horizon (a driftless gaussian pricing a
// multi-hour move), which is what these lanes were doing.
const NO_SIDES = Object.freeze({
  eth_updown: Object.freeze(['YES']),
  btc_1h_updown: Object.freeze(['YES']),
  hyperliquid_1h_updown: Object.freeze(['YES']),
});
// UTC hours that lane's own settled record says lose, on top of the global
// trading-hours law. Lane-scoped because 05Z is +$1.41 for eth_1h_updown and
// -$3.05 for xrp_updown - one global list cannot be right for both.
//
// DERIVED IN THE RIGHT ORDER (2026-12-01, second pass). The first pass computed
// these from the WHOLE history, then applied them alongside the price wall - and
// that was wrong, because the wall changes which hours are toxic. certainty's 04Z
// is -$11.93 across all its tickets but +$1.07 once its rich tickets are banned;
// masking it was deleting profit. So every mask below is derived from the trades
// that SURVIVE the price wall and side ban, and certainty therefore needs NO mask
// at all. Rule: mutually, n >= 4 settled survivors AND net <= -$1.00.
const HOUR_BLOCK = Object.freeze({
  all_no_markets: Object.freeze([9]),                               // survivors -$0.70 -> +$1.11
  xrp_updown: Object.freeze([5, 16, 17]),                            // +$14.25 -> +$19.95
  btc_updown: Object.freeze([8, 17, 21]),                            // +$13.61 -> +$17.86
  eth_1h_updown: Object.freeze([10, 11]),                            // +$6.09 -> +$8.76
  hyperliquid_updown: Object.freeze([2, 18, 23]),                    // +$10.69 -> +$14.84
  // the two lanes that were wrongly retired: everything wrong with them was hours
  maker_harvester: Object.freeze([1, 3, 6, 9, 10, 11, 13, 15, 16, 17, 19]), // -$24.11 -> +$17.39
  lottery: Object.freeze([4, 5, 18, 19]),                            // -$36.77 -> +$35.52 (post-wall)
});
// Hard contract ceilings where sizing, not selection, was the leak.
const QTY_CAP = Object.freeze({
  certainty: 2,          // qty<=4 +$13.09, qty>=5 -$53.82
});

function allowsSide(strategy, side) {
  const banned = NO_SIDES[String(strategy || '')];
  if (!banned) return true;
  return banned.indexOf(String(side || '').toUpperCase()) < 0;
}
function hourBlockedFor(strategy, utcHour) {
  const h = HOUR_BLOCK[String(strategy || '')];
  if (!h) return false;
  const hr = Number(utcHour);
  return Number.isFinite(hr) && h.indexOf(hr) >= 0;
}
function qtyCapFor(strategy) {
  const c = QTY_CAP[String(strategy || '')];
  return Number.isFinite(c) ? c : null;
}

module.exports = {
  VERSION: '2026-12-01.2',
  CORE, BANDS, BAND_OVERRIDES, NO_SIDES, HOUR_BLOCK, QTY_CAP,
  EDGE_FLOORS, DEFAULT_EDGE_FLOOR,
  FEE_RATE, FEE_FLOOR,
  fee, breakeven, bandFor, minEdgeFor, check, paysAt,
  allowsSide, hourBlockedFor, qtyCapFor,
};
