'use strict';
// ===========================================================================
// FEE LAW — the DRY book books the fees LIVE would actually pay.
//
// Operator order (2026-12-03): "do something permanent in dry to always book fees we would get
// in live as normal here in dry."
//
// WHY. The paper ledger booked 2,527 of 2,527 settled rows GROSS of fees. At Kalshi's
// 0.07·P·(1−P) per contract that overstates realized profit by roughly $672 on this sample,
// and it flatters every expectancy the lab reports: a +3.87 c/ct book is really about
// +2.1 c/ct. A paper account that does not pay fees is not a rehearsal of the live account,
// it is a fantasy with a plausible-looking P&L.
//
// THE FORMULA IS KALSHI'S, NOT AN INVENTED ONE:
//     fee = ceil( rate × contracts × P × (1 − P) × 100 ) / 100      rate = 0.07
// Kalshi rounds the fee UP to the next whole cent, which is why a 1-contract 0.50 trade costs
// $0.02 and not $0.0175. Rounding up matters: at 1 contract the fee is 11% of a 2c edge.
//
// SETTLEMENT CHARGES NO EXIT FEE. Kalshi pays $1.00 per winning contract and charges nothing
// to settle, so a book that holds to expiry (EXIT LAW) pays the ENTRY fee only. That is the
// second reason the exit law is worth having: every early exit would add a second fee.
//
// This module is deliberately DRY-only. LIVE books the fees the exchange actually reports,
// because it can read them; fabricating them there would overwrite reality with a formula.
// ===========================================================================

const RATE = 0.07;

// Kalshi's per-order fee, rounded up to the cent.
function feeFor(price, contracts, rate) {
  const p = Number(price);
  const q = Number(contracts);
  const r = Number.isFinite(Number(rate)) ? Number(rate) : RATE;
  if (!(p > 0) || !(p < 1) || !(q > 0)) return 0;
  const raw = r * q * p * (1 - p);
  if (!(raw > 0)) return 0;
  return Math.ceil(raw * 100 - 1e-9) / 100;
}

// Book the fee onto a settled trade: entry fee only (settlement is free), pnl becomes net.
// Returns the fee fields so the caller can persist them explicitly.
function book(trade, opts) {
  const o = opts || {};
  if (!trade || typeof trade !== 'object') return { fee_entry: 0, fee_exit: 0, fee_paid: 0, fee_rate: RATE };
  if (o.enabled === false) {
    return { fee_entry: null, fee_exit: null, fee_paid: null, fee_rate: null };
  }
  const price = Number(trade.entry_price);
  const qty = Number(trade.quantity);
  const feeEntry = feeFor(price, qty, o.rate);
  const feeExit = 0;                       // settlement pays $1 and charges nothing
  const feePaid = Number((feeEntry + feeExit).toFixed(2));
  if (feePaid > 0) {
    trade.fee_entry = feeEntry;
    trade.fee_exit = feeExit;
    trade.fee_paid = feePaid;
    trade.fee_rate = Number.isFinite(Number(o.rate)) ? Number(o.rate) : RATE;
    trade.fees = feePaid;
    // pnl becomes NET only if it was gross. Guard against double-charging: if the caller
    // already deducted a fee, `fee_paid` would already be set on the trade.
    if (trade.fee_booked !== true) {
      trade.pnl = Number((Number(trade.pnl) - feePaid).toFixed(4));
      trade.fee_booked = true;
    }
  } else {
    trade.fee_entry = 0;
    trade.fee_exit = 0;
    trade.fee_paid = 0;
    trade.fee_rate = Number.isFinite(Number(o.rate)) ? Number(o.rate) : RATE;
    trade.fees = 0;
    trade.fee_booked = true;
  }
  return { fee_entry: trade.fee_entry, fee_exit: trade.fee_exit, fee_paid: trade.fee_paid, fee_rate: trade.fee_rate };
}

// For auditing history that was booked gross: what the fee WOULD have been.
function estimateGross(rows, rate) {
  let fee = 0, n = 0;
  for (const t of rows) {
    const booked = (Number(t.proceeds) - Number(t.cost_basis)) - Number(t.pnl);
    if (booked > 1e-9) continue;           // a real fee is already in there
    fee += feeFor(Number(t.entry_price), Number(t.quantity), rate);
    n++;
  }
  return { rows_gross: n, fee_estimate: Number(fee.toFixed(2)) };
}

module.exports = { RATE, feeFor, book, estimateGross };
