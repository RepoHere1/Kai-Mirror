'use strict';
// ---------------------------------------------------------------------------
// RECONCILER (2026-11-29). The dashboard shows the same book from a dozen angles:
// the settlement ledger, the account card, the strategy cards, the analysis panel,
// the monitoring tables, the scanner book, the recent-trades table. Each is a
// separate code path over the same rows, so any of them can drift - and drift reaches
// the operator as a number that does not add up.
//
// This tool trusts NONE of them. It recomputes the headline figures from the RAW
// settled rows the API itself serves, then asserts every panel agrees with that and
// with the others. It is deliberately arithmetic: a failing line prints both sides.
//
//   node tools/reconcile.js                    # against http://127.0.0.1:8787
//   BASE=http://host:port node tools/reconcile.js
// ---------------------------------------------------------------------------
const BASE = process.env.BASE || 'http://127.0.0.1:8787';

let pass = 0, fail = 0;
const failures = [];
function check(name, ok, evidence) {
  if (ok) { pass++; console.log('  ok   ' + name + (evidence ? '  [' + evidence + ']' : '')); }
  else { fail++; failures.push(name); console.log('  FAIL ' + name + '  [' + evidence + ']'); }
}
const n2 = v => Number((Number(v) || 0).toFixed(2));
const eq = (a, b, tol) => Math.abs(Number(a) - Number(b)) <= (tol == null ? 0.02 : tol);
async function j(p) {
  const r = await fetch(BASE + p);
  if (!r.ok) throw new Error(p + ' -> HTTP ' + r.status);
  return r.json();
}

(async () => {
  const live = await j('/api/live?book=dry');
  const led = live.ledger;
  const rows = await j('/api/recent-trades?per_page=500');
  const acct = (await j('/api/accounts')).accounts.dry;
  const scan = await j('/api/scanner-book');
  const an = await j('/api/analysis');
  const mon = await j('/api/monitoring');
  const cards = live.strategy_cards || [];
  const T = rows.trades || [];

  console.log('\n=== ledger, recomputed from the ' + T.length + ' served rows ===');
  const rPnl = n2(T.reduce((a, t) => a + (Number(t.pnl) || 0), 0));
  const rQty = T.reduce((a, t) => a + (Number(t.quantity) || 0), 0);
  const rWins = T.filter(t => Number(t.pnl) > 0).length;
  const rFees = n2(T.reduce((a, t) => a + (Number(t.fee_paid != null ? t.fee_paid : (t.fees || 0)) || 0), 0));
  const day = new Date().toISOString().slice(0, 10);
  const rToday = T.filter(t => String(t.exit_timestamp || '').slice(0, 10) === day);
  const rTodayPnl = n2(rToday.reduce((a, t) => a + (Number(t.pnl) || 0), 0));
  const rTodayWins = rToday.filter(t => Number(t.pnl) > 0).length;

  check('ledger.trades == rows served', led.trades === T.length, led.trades + ' vs ' + T.length);
  check('ledger.pnl == sum(row.pnl)', eq(led.pnl, rPnl), led.pnl + ' vs ' + rPnl);
  check('ledger.wins == rows with pnl>0', led.wins === rWins, led.wins + ' vs ' + rWins);
  check('ledger.losses == trades - wins', led.losses === led.trades - led.wins, led.losses + ' vs ' + (led.trades - led.wins));
  check('ledger.contracts == sum(row.quantity)', led.contracts === rQty, led.contracts + ' vs ' + rQty);
  check('ledger.fees == sum(row fee_paid)', eq(led.fees, rFees), led.fees + ' vs ' + rFees);
  check('ledger.win_rate == 100*wins/trades',
    led.trades === 0 ? led.win_rate == null : eq(led.win_rate, Number((100 * rWins / T.length).toFixed(1)), 0.05),
    led.win_rate + ' vs ' + (T.length ? (100 * rWins / T.length).toFixed(1) : 'n/a'));
  check('ledger.cents_per_contract == 100*pnl/CONTRACTS (not per trade)',
    led.contracts ? eq(led.cents_per_contract, 100 * led.pnl / led.contracts) : led.cents_per_contract == null,
    led.cents_per_contract + ' vs ' + (led.contracts ? (100 * led.pnl / led.contracts).toFixed(2) : 'n/a') +
    ' (per-trade would read ' + (led.trades ? (100 * led.pnl / led.trades).toFixed(2) : 'n/a') + ')');
  check('ledger.today.trades == rows dated today', led.today.trades === rToday.length, led.today.trades + ' vs ' + rToday.length);
  check('ledger.today.pnl == sum(today rows)', eq(led.today.pnl, rTodayPnl), led.today.pnl + ' vs ' + rTodayPnl);

  console.log('\n=== the books ===');
  const lanes = led.books.lanes || {}, sc = led.books.scanner || {};
  check('cash == starting + closed P&L', eq(led.cash, led.starting_balance + led.pnl),
    led.cash + ' vs ' + n2(led.starting_balance + led.pnl));
  check('cash == lanes.cash + scanner.cash', eq(led.cash, lanes.cash + sc.cash),
    led.cash + ' vs ' + n2(lanes.cash + sc.cash));
  check('closed trades == lanes.closed + scanner.closed', led.trades === lanes.trades + sc.trades,
    led.trades + ' vs ' + (lanes.trades + sc.trades));
  check('closed P&L == lanes.pnl + scanner.pnl', eq(led.pnl, lanes.pnl + sc.pnl),
    led.pnl + ' vs ' + n2(lanes.pnl + sc.pnl));
  check('each book: cash == starting + realized',
    eq(lanes.cash, lanes.starting + lanes.pnl) && eq(sc.cash, sc.starting + sc.pnl),
    'lanes ' + lanes.cash + ' vs ' + n2(lanes.starting + lanes.pnl) +
    ' | scanner ' + sc.cash + ' vs ' + n2(sc.starting + sc.pnl));

  console.log('\n=== account card vs the same ledger ===');
  check('accounts.cash == ledger.cash', eq(acct.cash, led.cash), acct.cash + ' vs ' + led.cash);
  check('accounts.realized == ledger.pnl', eq(acct.realized, led.pnl), acct.realized + ' vs ' + led.pnl);
  check('accounts.equity == ledger.equity', eq(acct.equity, led.equity), acct.equity + ' vs ' + led.equity);
  check('accounts.closed_trades == ledger.trades', acct.closed_trades === led.trades, acct.closed_trades + ' vs ' + led.trades);
  check('accounts.open_positions == ledger.open_positions', acct.open_positions === led.open_positions, acct.open_positions + ' vs ' + led.open_positions);
  check('accounts.exposure == ledger.exposure', eq(acct.exposure, led.exposure), acct.exposure + ' vs ' + led.exposure);
  check('accounts.win_rate == ledger.win_rate', acct.win_rate === led.win_rate, acct.win_rate + ' vs ' + led.win_rate);

  console.log('\n=== every other view of the same rows ===');
  check('recent-trades.total == ledger.trades', rows.total === led.trades, rows.total + ' vs ' + led.trades);
  check('recent-trades.total_pnl == ledger.pnl', eq(rows.total_pnl, led.pnl), rows.total_pnl + ' vs ' + led.pnl);
  check('recent-trades.lanes_closed == lanes.closed', rows.lanes_closed === lanes.trades, rows.lanes_closed + ' vs ' + lanes.trades);
  check('recent-trades.scanner_closed == scanner.closed', rows.scanner_closed === sc.trades, rows.scanner_closed + ' vs ' + sc.trades);
  check('analysis.trades == ledger.trades', an.trades === led.trades, an.trades + ' vs ' + led.trades);
  check('analysis.total_pnl == ledger.pnl', eq(an.total_pnl, led.pnl), an.total_pnl + ' vs ' + led.pnl);
  const bandT = (live.trades.by_fair_band || []).reduce((a, b) => a + b.trades, 0);
  const bandP = n2((live.trades.by_fair_band || []).reduce((a, b) => a + b.pnl, 0));
  const bandW = (live.trades.by_fair_band || []).reduce((a, b) => a + b.wins, 0);
  check('calibration bands partition the book', bandT === led.trades && bandW === led.wins && eq(bandP, led.pnl),
    bandT + ' trades / ' + bandW + ' wins / $' + bandP + ' vs ' + led.trades + ' / ' + led.wins + ' / $' + led.pnl);
  const regT = (mon.regime_win_rate || []).reduce((a, r) => a + (Number(r.trades) || 0), 0);
  const sigT = (mon.signal_attribution || []).reduce((a, r) => a + (Number(r.trades) || 0), 0);
  check('monitoring REGIME rows partition the book', regT === led.trades, regT + ' vs ' + led.trades);
  check('monitoring SIGNAL rows partition the book', sigT === led.trades, sigT + ' vs ' + led.trades);

  check('ledger.today.win_rate == 100*todayWins/todayTrades',
    rToday.length ? eq(led.today.win_rate, Number((100 * rTodayWins / rToday.length).toFixed(1)), 0.05) : led.today.win_rate == null,
    led.today.win_rate + ' vs ' + (rToday.length ? (100 * rTodayWins / rToday.length).toFixed(1) : 'n/a'));

  console.log('\n=== scanner book ===');
  const so = scan.open_rows || [], sx = scan.closed_rows || [];
  check('scanner closed_rows == scanner.closed', sx.length === sc.trades, sx.length + ' vs ' + sc.trades);
  check('scanner rows pnl == scanner.realized', eq(sx.reduce((a, t) => a + (Number(t.pnl) || 0), 0), sc.pnl),
    n2(sx.reduce((a, t) => a + (Number(t.pnl) || 0), 0)) + ' vs ' + sc.pnl);
  check('scanner open_rows == scanner.open', so.length === sc.open, so.length + ' vs ' + sc.open);
  check('scanner open cost == scanner.deployed', eq(so.reduce((a, p) => a + (Number(p.cost) || 0), 0), sc.deployed),
    n2(so.reduce((a, p) => a + (Number(p.cost) || 0), 0)) + ' vs ' + sc.deployed);

  console.log('\n=== strategy cards vs the raw rows ===');
  const livePos = live.positions || [];
  const byStrat = {};
  for (const t of T) { const k = t.strategy || '?'; byStrat[k] = byStrat[k] || { n: 0, pnl: 0 }; byStrat[k].n++; byStrat[k].pnl += Number(t.pnl) || 0; }
  const cardBad = [];
  for (const c of cards) {
    const raw = byStrat[c.name] || { n: 0, pnl: 0 };
    if (c.trades !== raw.n || !eq(c.realized, raw.pnl)) {
      cardBad.push(c.name + ' card ' + c.trades + '/$' + c.realized + ' vs rows ' + raw.n + '/$' + n2(raw.pnl));
    }
  }
  check('every card matches the raw rows for its strategy', cardBad.length === 0,
    cardBad.length ? cardBad.join(' | ') : cards.length + ' cards');
  const laneNames = new Set(cards.map(c => c.name));
  const cardsOpen = cards.reduce((a, c) => a + (Number(c.open_positions) || 0), 0);
  const offCard = livePos.filter(p => !laneNames.has(p.strategy));
  check('every open position is counted by a card or named as a subsystem position',
    cardsOpen + offCard.length === led.open_positions,
    'cards ' + cardsOpen + ' + subsystem ' + offCard.length +
    ' (' + [...new Set(offCard.map(p => p.strategy))].join(',') + ') = ' + led.open_positions);
  check('sum(position.cost) == ledger.exposure', eq(livePos.reduce((a, p) => a + (Number(p.cost) || 0), 0), led.exposure),
    n2(livePos.reduce((a, p) => a + (Number(p.cost) || 0), 0)) + ' vs ' + led.exposure);
  check('positions count == ledger.open_positions', livePos.length === led.open_positions, livePos.length + ' vs ' + led.open_positions);

  console.log('\n=== the money model: closed balance vs spendable cash ===');
  check('each book: free_cash == closed_balance - deployed',
    eq(lanes.free_cash, lanes.closed_balance - lanes.deployed) && eq(sc.free_cash, sc.closed_balance - sc.deployed),
    'lanes ' + lanes.free_cash + ' vs ' + n2(lanes.closed_balance - lanes.deployed) +
    ' | scanner ' + sc.free_cash + ' vs ' + n2(sc.closed_balance - sc.deployed));
  check('ledger free_cash == closed_balance - exposure',
    eq(led.free_cash, led.closed_balance - led.exposure),
    led.free_cash + ' vs ' + n2(led.closed_balance - led.exposure));
  check('closed_balance == starting + realized',
    eq(led.closed_balance, led.starting_balance + led.pnl),
    led.closed_balance + ' vs ' + n2(led.starting_balance + led.pnl));
  // The tape prints the scanner book's SPENDABLE cash; the dashboard prints the union's
  // CLOSED balance. They differ by the open cost - which is exactly why the operator saw
  // two "balances" that never agreed. This binds them.
  check('tape book balance == scanner free cash (closed - open)',
    eq(Number(scan.book.balance), sc.free_cash),
    scan.book.balance + ' vs ' + sc.free_cash);

  console.log('\n=== equity is an identity, not a vibe ===');
  check('equity >= cash (an open mark cannot be negative)', Number(led.equity) >= Number(led.cash) - 0.01,
    led.equity + ' vs ' + led.cash);
  check('equity - cash is within the open exposure',
    Number(led.exposure) === 0 ? eq(led.equity, led.cash) : (Number(led.equity) - Number(led.cash)) <= Number(led.exposure) + 0.02,
    'cash ' + led.cash + ' + open mark ' + n2(led.equity - led.cash) + ' = ' + led.equity + ' (exposure ' + led.exposure + ')');

  console.log('\n================ reconcile: ' + pass + ' ok, ' + fail + ' FAILED ================');
  if (fail) console.log('disagreements: ' + failures.join(', '));
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('reconcile error: ' + (e && e.message)); process.exit(2); });
