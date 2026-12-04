'use strict';
// ===========================================================================
// AUTOPSY — the molecule breakdown of a settled trade.
//
// Operator's order (2026-12-02): "we need to do ripping apart the molecules of
// every winning trade no matter where its from and be able to quantify and
// formulize WHY IT SPECIFICALLY won... if the conclusion on some trades is it won
// because humans are stupid then that is the answer actually but we need to have
// every winning trade get an autopsy so we can extract the truth even if the truth
// is stupid."
//
// THE EXACT IDENTITY THIS RESTS ON. For a bought contract at price p that settles
// in our favour, one contract pays 1 and cost p, so gross cents/contract are:
//
//     gross = 1 - p
//
// Split that cent by cent, with no approximation, into what we CLAIMED and what we
// were GIVEN for free:
//
//     1 - p  =  (fair - p)  +  (1 - fair)
//               ^^^^^^^^^     ^^^^^^^^^^^^
//               CLAIM EDGE    IMPROBABILITY DISCOUNT
//               (market sold it under our model's value: a concession we took)
//                             (payout our own model did not predict: the outcome it
//                              called unlikely happened - luck, by our own numbers)
//
// Neither atom is opinion: fair is what the bot recorded at entry, p is what it
// paid, 1 is what settlement paid. The identity closes to floating-point zero, and
// `identity_err` is reported per trade so a broken row is visible instead of silent.
//
// FEES ARE NOT UNIFORM IN THIS LEDGER (2026-12-02): 1,070 settled rows book pnl gross
// of fees and 660 book it net. The booked fee is recovered exactly as
// (proceeds - cost_basis) - pnl, so no fee is ever invented. Rows with no booked fee
// are flagged `fee_missing` and their net figure is an UPPER bound.
//
// "HUMANS ARE STUPID" IS MEASURABLE. It is the concession: cents per contract by which
// a counterparty accepted less than the model's value, summed over contracts, reported
// as `concession_usd`. When the concession is what made a trade pay, the autopsy says
// so in those words; when the payout came from an outcome we called unlikely, it says
// LUCK - because a luck win credited as edge is how a book talks itself into size it
// cannot survive.
// ===========================================================================
const G = require('./gateadj.js');

// ---- atoms -----------------------------------------------------------------
// Terminal value per contract: 1 when held to settlement, the sale price when sold early.
function exitCt(t) {
  const q = num(t.quantity);
  const proceeds = num(t.proceeds);
  if (q == null || !(q > 0) || proceeds == null) return null;
  return proceeds / q;
}

function grossCt(t) {
  const q = Number(t.quantity);
  if (!(q > 0)) return null;
  const proceeds = Number(t.proceeds);
  const cost = Number(t.cost_basis);
  if (Number.isFinite(proceeds) && Number.isFinite(cost)) return (proceeds - cost) / q;
  const p = Number(t.entry_price);
  if (!Number.isFinite(p)) return null;
  return Number(t.pnl) > 0 ? 1 - p : -p;
}

function feeCt(t) {
  const q = Number(t.quantity);
  if (!(q > 0)) return { fee: 0, missing: true };
  // BACKFILLED FEES COUNT (2026-12-03): historical rows carry fee_est, new rows carry a real
  // fee_paid. Both are fees that were actually (or would actually have been) paid, so the
  // autopsy no longer has to flag every old row as "fee missing" and treat its net as an
  // upper bound.
  if (t.fee_est != null && Number(t.fee_est) > 0) return { fee: Number(t.fee_est) / q, missing: false };
  const gross = Number(t.proceeds) - Number(t.cost_basis);
  const net = Number(t.pnl);
  if (!Number.isFinite(gross) || !Number.isFinite(net)) return { fee: 0, missing: true };
  const fee = (gross - net) / q;
  if (!(fee > 1e-9)) return { fee: 0, missing: true };  // negative fee = inconsistent row
  return { fee, missing: false };
}

// Pre-registered taxonomy. Two axes, both mechanical:
//   DOMINANT ATOM - was this win mostly a concession we took from the other side
//                   (claim_edge >= risk premium) or mostly the risk we accepted
//                   being paid off (risk premium > claim_edge)?
//   FAIR BAND     - what did our own model say the odds were? A "concession" on a
//                   0.55-fair is a different animal from one on a 0.90-fair.
// The old single-axis rule tagged 94% of trades EDGE, because the 4c vaccine floor is
// satisfied by almost everything the book takes: a class that contains nearly
// everything separates nothing, so it was replaced.
const CLASS_RULES = Object.freeze({
  LUCK_MAX_FAIR: 0.40,  // payout came from an outcome our model also called unlikely
  BAND_HIGH: 0.70,
  BAND_MID: 0.55,
});

// NULL IS NOT ZERO, PART 2 (2026-12-02): Number(null) === 0 made a missing fair value
// look like a 0% probability, which classified the trade LUCK_LONGshot and priced its
// claim edge as -price. Missing inputs return null here so callers must decide.
function num(v) {
  if (v == null || v === '') return null;
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
}

function classify(t) {
  const fair = num(t.fair_at_entry);
  const q = num(t.quantity);
  const cost = num(t.cost_basis);
  const price = num(t.entry_price);
  if (fair == null) return 'UNKNOWN';
  const p = (cost != null && q != null && q > 0) ? cost / q : price;
  if (p == null) return 'UNKNOWN';
  if (fair <= CLASS_RULES.LUCK_MAX_FAIR) return 'LUCK_LONGSHOT';
  const claim = fair - p;
  const premium = 1 - fair;
  return claim >= premium ? 'CONCESSION' : 'RISK_PREMIUM';
}

function bandOf(fairRaw) {
  const fair = num(fairRaw);
  if (fair == null) return 'UNK';
  if (fair >= CLASS_RULES.BAND_HIGH) return 'HIGH';
  if (fair >= CLASS_RULES.BAND_MID) return 'MID';
  return 'LOW';
}

function molecule(t) {
  const fair = num(t.fair_at_entry);
  const q = num(t.quantity);
  const cost = num(t.cost_basis);
  const price = num(t.entry_price);
  // ONE PRICE BASIS (2026-12-02): cost_basis is money rounded to the cent while
  // entry_price carries three decimals, so mixing them left the identity open by up to
  // half a cent on 24 of 967 winners. The atoms are computed from the money that moved.
  const p = (cost != null && q != null && q > 0) ? cost / q : price;
  const gross = grossCt(t);
  if (gross == null || p == null) return null;
  const f = feeCt(t);
  const m = {
    id: t.id,
    strategy: t.strategy,
    side: t.side,
    qty: q,
    price: price,
    price_eff: p,
    fair: fair,
    won: num(t.pnl) != null && Number(t.pnl) > 0,
    gross_ct: gross,
    fee_ct: f.fee,
    fee_missing: f.missing,
    net_ct: gross - f.fee,
    edge_recorded: t.edge_at_entry == null ? null : Number(t.edge_at_entry),
    hold_sec: t.hold_seconds == null ? null : Number(t.hold_seconds),
    at: t.created_at,
    cls: classify(t),
    band: bandOf(fair),
  };
  if (m.fair != null) {
    // EXIT-AWARE IDENTITY (2026-12-02, found on LIVE): a trade that is SOLD before
    // settlement never pays the 1 that the settlement identity assumes - its proceeds are
    // a sale price (0.48, 0.68, 0.96 ...). The general form works for both:
    //     gross = exit - p = (fair - p) + (exit - fair)
    //                        ^claim edge   ^outcome vs our claim
    // At settlement exit = 1, so the second atom becomes exactly the old 1 - fair.
    m.exit_ct = exitCt(t);
    m.settled = m.exit_ct != null && m.exit_ct > 0.995;
    m.claim_edge = m.fair - p;
    m.outcome = m.exit_ct == null ? null : m.exit_ct - m.fair;
    m.improb = m.settled ? 1 - m.fair : null;          // only defined when held to settlement
    m.identity_err = (m.outcome == null) ? null : (m.claim_edge + m.outcome) - gross;
    m.concession_usd = Math.max(0, m.claim_edge) * q;
    m.share = gross !== 0 ? m.claim_edge / gross : null;   // how much of the win we claimed
  }
  return m;
}

// ---- summary ---------------------------------------------------------------
function summarize(rows) {
  const mols = rows.map(molecule).filter(Boolean);
  const bucket = () => ({ n: 0, won: 0, gross: 0, net: 0, concession: 0, share: 0, outcome: 0, known: 0, fee_missing: 0 });
  const cls = {};
  const band = {};
  for (const m of mols) {
    const c = cls[m.cls] = cls[m.cls] || bucket();
    const b = band[m.band] = band[m.band] || bucket();
    for (const g of [c, b]) {
      g.n++;
      if (m.won) g.won++;
      g.gross += m.gross_ct;
      g.net += m.net_ct;
      if (m.fee_missing) g.fee_missing++;
      if (m.claim_edge != null) {
        g.known++;
        g.concession += m.concession_usd;
        g.outcome += (m.outcome == null ? 0 : m.outcome);
        if (m.share != null) g.share += m.share;
      }
    }
  }
  const render = g => ({
    n: g.n,
    wr: g.n ? 100 * g.won / g.n : 0,
    gross_ct: g.n ? g.gross / g.n : 0,
    net_ct: g.n ? g.net / g.n : 0,
    concession_usd: g.concession,
    mean_outcome: g.known ? g.outcome / g.known : null,
    mean_share: g.known ? g.share / g.known : null,
    fee_missing: g.fee_missing,
  });
  const by_class = {}, by_band = {};
  for (const k of Object.keys(cls)) by_class[k] = render(cls[k]);
  for (const k of Object.keys(band)) by_band[k] = render(band[k]);

  const winners = mols.filter(m => m.won && m.identity_err != null);
  const identityOk = winners.filter(m => Math.abs(m.identity_err) < 1e-9).length;
  return {
    trades: mols.length,
    winners: mols.filter(m => m.won).length,
    identity_ok: identityOk,
    identity_checked: winners.length,
    winner_atoms: winners.length ? {
      mean_gross_ct: winners.reduce((a, m) => a + m.gross_ct, 0) / winners.length,
      mean_claim_edge: winners.reduce((a, m) => a + m.claim_edge, 0) / winners.length,
      mean_outcome: winners.reduce((a, m) => a + (m.outcome || 0), 0) / winners.length,
      mean_improb: (() => {
        const st = winners.filter(m => m.improb != null);
        return st.length ? st.reduce((a, m) => a + m.improb, 0) / st.length : null;
      })(),
      settled_winners: winners.filter(m => m.settled).length,
      concession_usd: winners.reduce((a, m) => a + m.concession_usd, 0),
      fee_missing: winners.filter(m => m.fee_missing).length,
    } : null,
    by_class,
    by_band,
  };
}

module.exports = { CLASS_RULES, grossCt, exitCt, feeCt, classify, bandOf, molecule, summarize };

