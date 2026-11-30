// tools/loss-anatomy.js - WHY ARE THE CERTAINTY LOSSES ALWAYS BIG?
//
// Operator, 2026-11-30: "figure out why these loses are always big" with the line
//   [12:30:35][DRY] CLOSE KXHYPE15M-26NOV301530-30 in=0.916 out=0 qty=5 LOST -$4.63  stake $4.58
//
// THE ANSWER IN ONE LINE: the stake is 91.6% of the notional and the win is 8.4%, so a loss is ~11x
// a win BY CONSTRUCTION - and on 2026-11-27 the lane's size was raised from a fixed $1.05 (qty 1) to
// 2.5% of bankroll (~$4.58, qty 5), which multiplied every loss by 4.7 while the wins stayed cents.
//
// Run: node tools/loss-anatomy.js
const path = require('path');
const sqlite3 = require('sqlite3');
const db = new sqlite3.Database(path.resolve(__dirname, '..', 'trading.db'));
const all = (sql) => new Promise((res, rej) => db.all(sql, [], (e, r) => e ? rej(e) : res(r)));
const pad = (s, n) => String(s).padEnd(n);
const f2 = (v) => v == null ? '-' : (Math.round(v * 100) / 100).toFixed(2);
const f3 = (v) => v == null ? '-' : (Math.round(v * 1000) / 1000).toFixed(3);

(async () => {
  console.log('==========================================================');
  console.log(' THE TRADE THAT PROMPTED THIS');
  console.log('==========================================================');
  for (const r of await all(`SELECT market_id, side, strategy, entry_price, quantity, cost_basis, exit_price, pnl,
      fee_paid, fair_at_entry, edge_at_entry, exit_reason FROM trades WHERE market_id LIKE '%KXHYPE15M-26NOV301530-30%'`)) {
    console.log('  ' + r.market_id + '  ' + r.side + '  strategy=' + r.strategy);
    console.log('  entry=' + r.entry_price + '  qty=' + r.quantity + '  stake=$' + f2(r.cost_basis)
      + '  settled at ' + r.exit_price + '  pnl=' + f2(r.pnl) + '  fee=$' + f2(r.fee_paid) + '  (' + r.exit_reason + ')');
    console.log('  claimed fair=' + r.fair_at_entry + '  recorded "edge"=' + r.edge_at_entry);
    console.log('  --> the WIN would have been $' + f2(r.quantity * (1 - r.entry_price))
      + '; the LOSS is $' + f2(r.quantity * r.entry_price) + '. Ratio ' + f2(r.entry_price / (1 - r.entry_price)) + ' : 1 against.');
    console.log('  --> break-even win rate at this price is ' + f2(r.entry_price * 100) + '%.');
  }

  console.log('\n==========================================================');
  console.log(' 1. WHY IS THE LOSS BIG AT ALL? because the price IS the loss');
  console.log('    (a bet at price p loses p and wins 1-p; break-even WR = p)');
  console.log('==========================================================');
  console.log('  ' + pad('entry', 7) + pad('n', 5) + pad('realizedWR', 12) + pad('NEEDED', 8) + pad('shortfall', 11) + pad('avgWIN', 8) + pad('avgLOSS', 8) + pad('P&L', 8));
  for (const r of await all(`SELECT ROUND(entry_price,2) e, COUNT(*) n, SUM(result='won')*100.0/COUNT(*) wr,
      AVG(CASE WHEN pnl>0 THEN pnl END) aw, AVG(CASE WHEN pnl<0 THEN pnl END) al, SUM(pnl) tp
    FROM trades WHERE strategy='certainty' AND result IN ('won','lost') AND entry_price >= 0.75
    GROUP BY e HAVING n >= 2 ORDER BY e DESC`)) {
    console.log('  ' + pad(f2(r.e), 7) + pad(r.n, 5) + pad(f2(r.wr) + '%', 12) + pad(f2(r.e * 100) + '%', 8)
      + pad(f2(r.wr - r.e * 100) + 'pts', 11) + pad(f2(r.aw), 8) + pad(f2(r.al), 8) + pad(f2(r.tp), 8));
  }

  console.log('\n==========================================================');
  console.log(' 2. WHY DID IT GET BIGGER? the 2026-11-27 sizing order');
  console.log('    $1.05 fixed (qty 1)  ->  2.5% of bankroll (qty 5)');
  console.log('==========================================================');
  for (const [lbl, cond] of [['BEFORE 2026-11-27', "opened < '2026-11-27'"], ['AFTER 2026-11-27', "opened >= '2026-11-27'"]]) {
    const r = (await all(`SELECT COUNT(*) n, AVG(quantity) aq, AVG(cost_basis) as_, MAX(cost_basis) mx,
        SUM(result='won')*100.0/COUNT(*) wr, AVG(CASE WHEN pnl>0 THEN pnl END) aw,
        AVG(CASE WHEN pnl<0 THEN pnl END) al, SUM(pnl) tp, AVG(entry_price) ae
      FROM trades WHERE strategy='certainty' AND result IN ('won','lost') AND ${cond}`))[0];
    console.log('  ' + pad(lbl, 18) + 'n=' + pad(r.n, 4) + 'avgQty=' + pad(f2(r.aq), 7) + 'avgStake=$' + pad(f2(r.as_), 7)
      + 'maxStake=$' + pad(f2(r.mx), 7) + 'wr=' + pad(f2(r.wr) + '%', 8) + 'avgWIN=+' + pad(f2(r.aw), 6)
      + 'avgLOSS=' + pad(f2(r.al), 7) + 'P&L=' + f2(r.tp));
  }
  console.log('  -> same lane, same rules: the SIZE changed 4.7x and the lane went from +$12.51 to -$6.84.');

  console.log('\n==========================================================');
  console.log(' 3. WHY DID THE MODEL KEEP APPROVING THEM? its "fair" is a CONSTANT');
  console.log('    p = pGauss * 0.97 (certainty.js:298) saturates near 1.0 for far rungs,');
  console.log('    so fair_at_entry is 0.97 at EVERY price - the "edge" is just 0.97 - price.');
  console.log('==========================================================');
  for (const r of await all(`SELECT ROUND(fair_at_entry,3) f, COUNT(*) n FROM trades
      WHERE strategy='certainty' AND fair_at_entry IS NOT NULL GROUP BY f ORDER BY n DESC`)) {
    console.log('  fair_at_entry=' + pad(f3(r.f), 7) + ' x' + r.n);
  }
  console.log('  And so the claimed edge GROWS as the contract gets CHEAPER:');
  for (const r of await all(`SELECT entry_price e, fair_at_entry f, edge_at_entry x FROM trades
      WHERE strategy='certainty' AND entry_price < 0.4 LIMIT 3`)) {
    console.log('    entry=' + pad(r.e, 5) + ' claimed fair=' + pad(r.f, 5) + ' -> "edge" ' + pad(r.x, 6) + '  <- absurd: a 0.21 contract is NOT a 97% surety');
  }
  console.log('    entry=0.916 claimed fair=0.970 -> "edge" 0.044   <- but 0.916 needs 91.6% accuracy to break even');

  console.log('\n==========================================================');
  console.log(' 4. THE ACTUAL BIG LOSSES - every one is qty 5 on a 15-MINUTE market');
  console.log('==========================================================');
  for (const r of await all(`SELECT market_id, side, entry_price, quantity, cost_basis, pnl, opened
    FROM trades WHERE strategy='certainty' AND pnl < -1 ORDER BY pnl ASC`)) {
    console.log('  ' + pad(r.market_id, 30) + ' ' + pad(r.side, 4) + ' in=' + pad(r.entry_price, 6) + ' qty=' + pad(r.quantity, 3)
      + ' stake=$' + pad(f2(r.cost_basis), 6) + ' pnl=' + pad(f2(r.pnl), 7) + '  ' + String(r.opened).slice(0, 10));
  }

  console.log('\n==========================================================');
  console.log(' 5. IS THE LOSS EVER CUT SHORT? no - no stop, every one settles');
  console.log('==========================================================');
  for (const r of await all(`SELECT exit_reason, COUNT(*) n, ROUND(SUM(pnl),2) pnl, ROUND(AVG(pnl),2) avg
    FROM trades WHERE strategy='certainty' AND result IN ('won','lost') GROUP BY exit_reason ORDER BY n DESC`)) {
    console.log('  ' + pad(r.exit_reason, 14) + ' n=' + pad(r.n, 5) + ' totalPnL=' + pad(f2(r.pnl), 9) + ' avg=' + f2(r.avg));
  }

  console.log('\n==========================================================');
  console.log(' 6. THE FEE IS NOT THE CAUSE');
  console.log('==========================================================');
  const fee = (await all(`SELECT AVG(fee_paid) f, AVG(cost_basis) c FROM trades WHERE strategy='certainty' AND result='lost'`))[0];
  console.log('  avg fee on a losing certainty trade = $' + f2(fee.f) + ' against an avg stake of $' + f2(fee.c)
    + '  -> ' + f2(fee.f / fee.c * 100) + '% of the loss.');
  db.close();
})().catch(e => { console.error('ERR ' + e.message); process.exit(1); });
