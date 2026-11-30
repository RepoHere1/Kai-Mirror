'use strict';
// ===========================================================================
// RISK/REWARD BOUND ON SIZE (operator order 2026-11-30):
//
//   "Bound the stake by the DOWNSIDE: stake <= 3x the expected win (so 0.916
//    reverts to qty 1 while cheap contracts keep compounding at 2.5%)."
//
// WHY THE LANE NEEDED IT. A binary contract bought at price p loses p and wins
// (1-p), so the ratio of loss to win is p/(1-p) and it does NOT depend on qty:
// buying more scales both sides. At p=0.916 that ratio is 10.9:1 - the whole
// reason the certainty losses were "always big". Measured over the ledger
// (tools/loss-anatomy.js): 20 losses of qty 5 on 15-minute markets, each one
// costing 5-11 wins, and the lane went from +$12.51 (before the 2026-11-27
// "2.5% of bankroll" sizing order) to -$6.84 after it.
//
// THE ALGEBRA. "stake <= K * win" is qty*p <= K*qty*(1-p), i.e. p <= K/(1+K).
// qty cancels - so this is a PRICE gate on sizing, not a quantity cap. Above
// the cut the bound cannot be satisfied by ANY qty, and the honest reading is
// the operator's: one contract (what the old $1.05 cap gave), so the loss on
// any single expensive print is bounded at ~$1. At or below the cut the
// bankroll sizing rules exactly as before, so cheap contracts compound.
// With K = 3 the cut is 0.75:
//     p=0.916 -> 1 contract      p=0.75 -> full sizing      p=0.40 -> full sizing
//     p=0.97  -> 1 contract      p=0.70 -> full sizing      p=0.21 -> full sizing
//
// Deliberately NOT a refusal. The lane's profitable bands (0.75-0.87 realized
// 100% against 83-87% needed) keep trading; they just stop being 5x oversize.
//
// Pure functions only - no I/O - so both servers share one definition.
// ===========================================================================

const MAX_RISK_REWARD = 3;        // loss may not exceed 3x the win at a given qty
const MIN_QTY = 1;                // the lane always takes at least one contract if it takes the trade

// dollars risked per dollar won at this price: p / (1-p)
function riskReward(price) {
  const p = Number(price);
  if (!Number.isFinite(p) || p <= 0 || p >= 1) return Infinity;
  return p / (1 - p);
}

// May this price carry more than one contract under the bound? (p <= K/(1+K))
function allowsMultipleContracts(price, maxRiskReward) {
  const k = Number.isFinite(Number(maxRiskReward)) ? Number(maxRiskReward) : MAX_RISK_REWARD;
  const rr = riskReward(price);
  if (!Number.isFinite(rr)) return false;      // p<=0 or p>=1: no basis to size up - fail closed
  return rr <= k;
}

// The size. Same shape as the old call sites (floor of the dollar cap divided by
// price, never below 1) with the downside bound layered on top.
//   price      : entry price per contract
//   capDollars : the lane's dollar cap (e.g. certaintyOrderCap())
//   opts       : { absoluteMax, maxRiskReward }
function boundedQty(price, capDollars, opts) {
  const o = opts || {};
  const p = Number(price);
  if (!(p > 0) || p >= 1) return MIN_QTY;                    // undefined price: one contract, never more
  const cap = Number(capDollars);
  const bankrollQty = Number.isFinite(cap) && cap > 0 ? Math.floor(cap / Math.max(0.01, p)) : 0;
  // Above the cut the bound is unsatisfiable at any size, so the trade is single-contract.
  let q = allowsMultipleContracts(p, o.maxRiskReward) ? bankrollQty : Math.min(MIN_QTY, Math.max(0, bankrollQty));
  const absMax = Number(o.absoluteMax);
  if (Number.isFinite(absMax) && absMax > 0) q = Math.min(q, Math.floor(absMax));
  return Math.max(MIN_QTY, q);
}

module.exports = { MAX_RISK_REWARD, MIN_QTY, riskReward, allowsMultipleContracts, boundedQty };
