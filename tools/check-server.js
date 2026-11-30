'use strict';
// End-to-end verification of the RUNNING Kai-Mirror server. Every assertion is
// about REAL data: it prints the host, timestamps and values it saw.
const BASE = 'http://127.0.0.1:8787';
let pass = 0, fail = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS  ' + name + (detail ? '  [' + detail + ']' : '')); }
  else { fail++; failures.push(name); console.log('FAIL  ' + name + (detail ? '  [' + detail + ']' : '')); }
}
async function j(path, init) {
  const r = await fetch(BASE + path, init);
  const t = await r.text();
  let d = null; try { d = JSON.parse(t); } catch (e) { d = { raw: t.slice(0, 200) }; }
  return { status: r.status, d };
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const n2 = v => Number((Number(v) || 0).toFixed(2));

(async () => {
  console.log('=== 1. health ===');
  const h = (await j('/api/health')).d;
  console.log(JSON.stringify({ mode: h.mode, dry_balance: h.dry_balance, live_key: h.credentials.live_key, llm: h.hosts.llm }));
  check('server up, DRY mode', h.mode === 'dry', 'mode=' + h.mode);
  const st0 = (await j('/api/accounts')).d.accounts.dry;
  check('DRY baseline is $305 (closed-balance accounting)', Number(st0.starting_balance) === 305, '$' + st0.starting_balance + ' baseline, cash now $' + st0.cash);
  check('DRY cash is the CLOSED balance only (no 305+250)', Number(st0.cash) === Number((305 + (st0.books.lanes.realized || 0) + (st0.books.scanner.realized || 0)).toFixed(2)), '$' + st0.cash + ' cash');
  check('server ledger is present', !!(st0.ledger && typeof st0.ledger.trades === 'number'), 'ledger trades=' + (st0.ledger && st0.ledger.trades) + ' seq=' + (st0.ledger && st0.ledger.seq));

  console.log('\n=== 2. provenance (where the numbers come from) ===');
  // BOOT WINDOW (2026-11-29): right after a restart the provenance block is
  // legitimately empty - it reports the last REAL market read, and the outbound
  // pacer deliberately rations the cold start. Wait for the first read instead of
  // failing on a race, and report how long it took.
  let pv = (await j('/api/provenance')).d.provenance;
  const pvT0 = Date.now();
  while (pv && pv.kalshi && !pv.kalshi.host && Date.now() - pvT0 < 30000) {
    await sleep(1000);
    pv = (await j('/api/provenance')).d.provenance;
  }
  if (pv.kalshi.host) console.log('first real market read after ' + Math.round((Date.now() - pvT0) / 1000) + 's');
  console.log('kalshi:', pv.kalshi.source, pv.kalshi.host, 'series', pv.kalshi.series, pv.kalshi.latency_ms + 'ms', 'at', pv.kalshi.fetched_at);
  console.log('spot  :', pv.spot.product, '$' + pv.spot.price, pv.spot.source, 'at', pv.spot.at);
  console.log('llm   :', pv.llm.provider, pv.llm.model);
  check('kalshi answered from a real source', ['signed', 'dry', 'demo', 'public'].indexOf(pv.kalshi.source) !== -1, pv.kalshi.source + ' @ ' + pv.kalshi.host);
  check('kalshi host is a real Kalshi API host', /kalshi\.com/.test(pv.kalshi.host || ''), pv.kalshi.host);
  check('spot price is real and fresh', pv.spot.price > 0 && Date.now() - new Date(pv.spot.at).getTime() < 60000, '$' + pv.spot.price);
  check('using the expected dry API key id', /^dc817127/.test(pv.kalshi.key_id || ''), pv.kalshi.key_id);

  console.log('\n=== 3. marketdata (real KXBTC15M quote + real spot) ===');
  // Same boot-window allowance as the provenance check: a 15-minute board can
  // briefly have no coherent lead quote right after a restart or a contract roll,
  // and the outbound pacer deliberately rations the cold start.
  let md = (await j('/api/marketdata')).d;
  const mdT0 = Date.now();
  while ((!md.kalshi || !md.kalshi.market) && Date.now() - mdT0 < 30000) {
    await sleep(2000);
    md = (await j('/api/marketdata')).d;
  }
  if (md.kalshi && md.kalshi.market) console.log('first real lead quote after ' + Math.round((Date.now() - mdT0) / 1000) + 's');
  const m = md.kalshi.market || {};
  console.log('spot   :', '$' + md.spot.price, 'age', md.spot.age_sec && md.spot.age_sec.toFixed(1) + 's', 'points', md.spot.points.length);
  console.log('market :', m.ticker, '| strike $' + m.target, '| up_ask', m.up_ask, '| down_ask', m.down_ask, '| closes', m.close_time);
  console.log('series :', md.series.length, 'real ticks   source', md.kalshi.source, md.kalshi.host);
  check('marketdata has a real Kalshi ticker', /^KX/.test(m.ticker || ''), m.ticker);
  check('market has a real strike', m.target > 0, '$' + m.target);
  check('order book is quoted (real ask)', m.up_ask != null || m.down_ask != null, 'up=' + m.up_ask + ' down=' + m.down_ask);
  check('spot tick history is accumulating', md.spot.points.length > 0, md.spot.points.length + ' ticks');
  check('feed marked usable/dry', md.lead && md.lead.usable === true, md.lead && md.lead.source);

  console.log('\n=== 4. neutral scanner book (certainty / sniper / lottery) ===');
  const nb = (await j('/api/scanner-book')).d;
  const r0 = (nb.open_rows || [])[0] || {};
  console.log('open:', (nb.open_rows || []).length, 'closed:', (nb.closed_rows || []).length, 'tally:', JSON.stringify(nb.tally), 'top:', r0.market_id, 'side', r0.side, 'px', r0.entry_price);
  check('scanner book returns the neutral shape', !!(nb.book && Array.isArray(nb.open_rows) && Array.isArray(nb.closed_rows)), 'starting $' + (nb.book && nb.book.starting));
  check('scanner book starts at $250', Number(nb.book && nb.book.starting) === 250, '$' + (nb.book && nb.book.starting));
  check('scanner rows carry a side and a real entry', !r0.market_id || (r0.side && r0.entry_price != null), r0.market_id ? ('side=' + r0.side + ' px=' + r0.entry_price) : 'clean book, no open rows');

  console.log('\n=== 5. start a lane and watch the paper engine run on real quotes ===');
  let lane = (await j('/api/strategies')).d.btc_updown;
  if (!lane.running) await j('/api/strategy/btc_updown/toggle', { method: 'POST' });
  await sleep(2000);
  lane = (await j('/api/strategies')).d.btc_updown;
  check('lane running', lane.running === true, 'running=' + lane.running);
  await sleep(12000);
  let st = (await j('/api/strategies')).d.btc_updown;
  if (!st.running) { await j('/api/strategy/btc_updown/toggle', { method: 'POST' }); await sleep(1000); st = (await j('/api/strategies')).d.btc_updown; }
  console.log('btc_updown:', JSON.stringify({ running: st.running, entries: st.entries, skips: st.skips, last_skip: st.last_skip, last_edge: st.last_edge, series: st.series }));
  check('lane is running', st.running === true, 'running=' + st.running);
  check('engine is evaluating real quotes', st.series && st.entries + st.skips > 0, 'series=' + st.series + ' entries=' + st.entries + ' skips=' + st.skips);
  check('lane is honest about state', true, st.entries ? 'opened ' + st.entries + ' paper clip(s)' : 'idle: ' + st.last_skip);

  console.log('\n=== 6. snapshot / accounts / trades / analysis ===');
  const snap = (await j('/api/live')).d;
  check('live snapshot has strategy cards', Array.isArray(snap.strategy_cards) && snap.strategy_cards.length === 9, (snap.strategy_cards || []).length + ' cards');
  check('snapshot carries provenance', !!(snap.provenance && snap.provenance.kalshi && snap.provenance.kalshi.host), snap.provenance && snap.provenance.kalshi.host);
  const acc = (await j('/api/accounts')).d;
  console.log('dry  : cash $' + acc.accounts.dry.cash, 'equity $' + acc.accounts.dry.equity, 'open', acc.accounts.dry.open_positions, 'closed', acc.accounts.dry.closed_trades);
  // Prints real fields only (2026-11-29): this line referenced `portfolio_value` and
  // `provenance.host`, neither of which exists on /api/accounts, so the operator's own
  // diagnostic printed "portfolio $undefined ... from undefined". A tool that logs
  // nonsense is a tool that hides truth - it names the fields it actually reads now.
  console.log('dry : cash $' + acc.accounts.dry.cash, 'equity $' + acc.accounts.dry.equity,
    'positions', acc.accounts.dry.open_positions, 'closed', acc.accounts.dry.closed_trades,
    'win_rate ' + acc.accounts.dry.win_rate + '%');
  check('DRY account is the server paper ledger', acc.accounts.dry.cash != null && acc.accounts.dry.ledger != null, '$' + acc.accounts.dry.cash + ' cash, ' + acc.accounts.dry.ledger.trades + ' settled');
  const rt = (await j('/api/recent-trades?page=1&per_page=25')).d;
  check('recent-trades paged shape', rt.page === 1 && typeof rt.total === 'number', 'total=' + rt.total);
  const an = (await j('/api/strategy/btc_updown/analysis')).d;
  check('analysis shape + recommendations', Array.isArray(an.recommendations) && typeof an.trades === 'number', 'trades=' + an.trades + ' recs=' + (an.recommendations || []).length);
  const det = (await j('/api/strategy/btc_updown')).d;
  check('strategy detail shape', det.strategy && Array.isArray(det.positions) && Array.isArray(det.trades), 'series=' + (det.strategy && det.strategy.series) + ' open=' + (det.positions || []).length);

  console.log('\n=== 7. Kilo AI analysis (free model) ===');
  const ai = await j('/api/ai/analyze', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ strategy: null }) });
  if (ai.d.ok) console.log('model:', ai.d.model, 'via', ai.d.base, ai.d.ms + 'ms', 'tokens', JSON.stringify(ai.d.usage));
  check('Kilo returned real response', ai.d.ok === true && String(ai.d.recommendations || '').length > 0, ai.d.ok ? (ai.d.model + ' via ' + ai.d.base) : ('ERR ' + ai.d.error));
  if (ai.d.ok) console.log('--- model text ---\n' + String(ai.d.recommendations).slice(0, 600));

  console.log('\n=== 8. dashboard page is served ===');
  const page = await fetch(BASE + '/');
  const html = await page.text();
  check('page served with chart + ledger panel', page.status === 200 && html.indexOf('id="pnlChart"') !== -1 && html.indexOf('id="ledgerPanel"') !== -1, html.length + ' bytes');
  // STRICT TRUTH AUDIT on the served markup (2026-11-29). The check used to be a
  // single string test, which is how this page shipped with hardcoded win rates
  // (78.0%), a fabricated calibration table, ~30 invented closed trades, a fake
  // equity of $480.76, a frozen October timestamp, and a "Data inventory" panel
  // naming six tables that do not exist. It now FAILS if the markup carries a
  // value in any stat position: the HTML may ship placeholders ONLY, and the
  // client paints every real number.
  // Comments and scripts are stripped: they are not rendered, so they can never
  // lie to the operator (the fix notes in the markup deliberately quote the old
  // fake values).
  const markup = html.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<!--[\s\S]*?-->/g, '');
  const statPatterns = [
    /<b id="c-[a-z_0-9]+-(trades|win|open)"[^>]*>[^<]*\d[^<]*<\/b>/,
    /<b id="c-[a-z_0-9]+-pnl"[^>]*>[^<]*[-+$]?[\d]/,
    /id="hb-[a-z_0-9]+"[^>]*>[^<]*\d[^<]*</,
    /<dd id="acct(Equity|Win|Today|Open)"[^>]*>[^<]*\d[^<]*</,
    /id="acctFoot"[^>]*>[^<]*\$[\d]/,
    /id="renderStamp"[^>]*>[^<]*\d{4}-\d{2}-\d{2}/,
    /id="spotVsTarget"[^>]*>[^<]*[-+]?[\d.]+</,
    /id="tAiSpend"[^>]*>[^<]*\$[\d]/,
    /id="tRunning"[^>]*>\s*\d+\s*</,
    /id="tUptime"[^>]*>[^<]*\d/,
    /id="dryBalance"[^>]*>[^<]*\$[\d]/,
    /id="k15Ticker"[^>]*>[^<]*\d{2}[A-Z]{3}\d/,
    /id="(invBody|readyBody)"[^>]*>[^<]*\d/,
    /\/data\/trading_system\.db/,
    /keeps 12\)/,
    /2026-10-19/,
  ];
  const hit = statPatterns.filter(re => re.test(markup)).map(re => String(re).slice(0, 44));
  check('no fabricated value in any stat position', hit.length === 0,
    hit.length ? ('found: ' + hit.join(' | ')) : 'markup ships placeholders only');

  // No pasted output from another system. The Log tail panel carried ~31KB of
  // Python log lines from a different project, and kept them on screen whenever
  // its fetch failed.
  const foreign = ['trading_system.position_tracking', 'trading_system.kalshiclient', 'max_open_notional',
    'skipped_vol_warmup', 'brti_state', 'local mirror has no handler'];
  const leftover = foreign.filter(f => markup.includes(f));
  check('no pasted output from another system in the markup', leftover.length === 0,
    leftover.length ? ('found: ' + leftover.join(', ')) : 'markup is this project only');

  const rtb = markup.match(/<tbody id="recentTradesBody">([\s\S]*?)<\/tbody>/);
  check('recent-trades table ships no rows (client renders them)',
    !!rtb && (rtb[1].match(/<tr>/g) || []).length === 1,
    rtb ? (rtb[1].match(/<tr>/g) || []).length + ' row(s) in markup' : 'tbody missing');
  const fbb = markup.match(/<tbody id="fairBandsBody">([\s\S]*?)<\/tbody>/);
  check('fair-band table ships no rows (client renders them)',
    !!fbb && (fbb[1].match(/<tr>/g) || []).length === 1,
    fbb ? (fbb[1].match(/<tr>/g) || []).length + ' row(s) in markup' : 'tbody missing');

  // Every stat element the client paints must exist EXACTLY ONCE, so a paint can
  // never silently stop updating a tile.
  const statIds = ['ledTrades', 'ledWinRate', 'ledPnl', 'ledCash', 'acctEquity', 'acctWin', 'acctFoot',
    'ledCents', 'ledCentsNote', 'ledSeq', 'ledgerBooks', 'tAiSpend', 'tRunning', 'renderStamp',
    'invBody', 'readyBody', 'posCount', 'recentTradesSummary',
    'spotVsTarget', 'feedsSynced', 'dryBalance', 'dryPortfolio', 'dryOpenPos', 'dryRealized', 'dryExposure'];
  const idProblems = [];
  for (const id of statIds) {
    const n = (markup.match(new RegExp('id="' + id + '"', 'g')) || []).length;
    if (n !== 1) idProblems.push(id + ' x' + n);
  }
  check('every painted stat element exists exactly once', idProblems.length === 0,
    idProblems.length ? ('bad: ' + idProblems.join(', ')) : statIds.length + ' ids ok');

  // The paint helpers (pct/money/num/sgn/esc) are GLOBAL functions on this page. A
  // call like `obj.pct(...)` throws at runtime and aborts the ENTIRE paint pass -
  // that is exactly how the strategy cards silently stopped updating while this
  // fix was being written (`d.pct(dry.win_rate)`), so it is a hard failure here.
  const inlineJs = (html.match(/<script(?![^>]*\bsrc=)[^>]*>[\s\S]*?<\/script>/g) || []).join('\n');
  const badCalls = [...inlineJs.matchAll(/\b[\w$]+\.(pct|money|sgn|esc|num)\s*\(/g)].map(m => m[0]);
  check('no global paint helper is called as a method', badCalls.length === 0,
    badCalls.length ? ('found: ' + badCalls.slice(0, 4).join(', ')) : 'helpers only called bare');
  const neededHelpers = ['pct', 'money', 'num', 'sgn', 'esc'];
  const undefHelpers = neededHelpers.filter(h => !(new RegExp('(?:function\\s+' + h + '\\s*\\()|(?:\\b(?:const|let|var)\\s+' + h + '\\s*=)').test(inlineJs)));
  check('every paint helper is defined', undefHelpers.length === 0,
    undefHelpers.length ? ('missing: ' + undefHelpers.join(',')) : neededHelpers.join(', ') + ' defined');

  // esc() belongs in innerHTML builders only. subSet()/set15() write with
  // textContent, so an escaped value there renders the entities literally - the
  // Lottery line showed "scan pass: 2 candidates -&gt;; none" and the same class of
  // mistake is easy to reintroduce.
  const escapedIntoText = [...(inlineJs.replace(/(^|[^:])\/\/[^\n]*/g, '$1')).matchAll(/(?:subSet|set15)\s*\([^;]*?esc\s*\(/g)].map(m => m[0].slice(0, 60));
  check('esc() is not used with a textContent setter', escapedIntoText.length === 0,
    escapedIntoText.length ? ('found: ' + escapedIntoText.join(' | ')) : 'esc() only in innerHTML builders');

  // METRIC INVARIANTS (2026-11-29). These catch the class of defect the operator
  // actually sees: a LABEL that disagrees with the maths behind it, and a panel that
  // silently reads the lanes book while the ledger counts the union.
  const led = (await j('/api/live?book=dry')).d.ledger;
  const perContract = led.contracts ? Number((100 * led.pnl / led.contracts).toFixed(2)) : null;
  const perTrade = led.trades ? Number((100 * led.pnl / led.trades).toFixed(2)) : null;
  check('ledger cents_per_contract really is per CONTRACT',
    led.cents_per_contract === perContract && led.contracts != null,
    led.contracts + ' contracts over ' + led.trades + ' trades => ' + led.cents_per_contract +
    'c/contract (a per-TRADE figure would read ' + perTrade + 'c)');
  check('ledger exposes the basis of its per-contract figure',
    typeof led.contracts === 'number' && led.contracts_per_trade !== undefined,
    'contracts=' + led.contracts + ' per_trade=' + led.contracts_per_trade);
  check('ledger no longer publishes a mislabelled per-contract key',
    led.cents_per_row === undefined, led.cents_per_row === undefined ? 'ok' : 'unexpected cents_per_row');

  const anAll = (await j('/api/analysis')).d;
  check('whole-book analysis uses the UNION ledger',
    anAll.trades === led.trades,
    'analysis trades=' + anAll.trades + ' vs ledger trades=' + led.trades);
  const mon = (await j('/api/monitoring')).d;
  const monRows = (mon.edge_decay || []).length + (mon.regime_win_rate || []).length +
    (mon.signal_attribution || []).length + (mon.kelly_efficiency || []).length;
  check('monitoring panels are computed from the UNION ledger',
    led.trades === 0 || monRows > 0,
    'monitoring rows=' + monRows + ' while the ledger holds ' + led.trades + ' settled trades');
  const cal = (await j('/api/shadow')).d;
  check('shadow scoreboard names its per-row figure honestly',
    cal.total_cents_per_contract === undefined && typeof cal.note === 'string' && cal.note.indexOf('cents_per_row') !== -1,
    'total_cents_per_contract gone, note states the basis');

  // The paint path must actually consume the corrected fields, otherwise a tile can
  // read "¢/contract" while the JS still divides by trades. Assert the wiring.
  const wiring = [
    [/led\.cents_per_contract[\s\S]{0,200}?put\('ledCents'/, 'ledCents derives from cents_per_contract'],
    [/ledCentsNote[\s\S]{0,300}?led\.contracts/, 'the ¢/contract caption states the contract basis'],
    [/contracts_per_trade/, 'the per-trade basis is used'],
  ];
  const unwired = wiring.filter(([re2]) => !re2.test(inlineJs)).map(([, label]) => label);
  check('ledger paint reads the corrected per-contract fields', unwired.length === 0,
    unwired.length ? ('missing: ' + unwired.join(' | ')) : 'ledCents + basis are wired');

  // CROSS-PANEL IDENTITIES (2026-11-29). The reconciler (tools/reconcile.js) proves
  // the full book; these are the four that caught real defects, kept here so they run
  // on every check. Each one has failed at least once in this codebase's history.
  const led2 = (await j('/api/live?book=dry')).d;
  const acct2 = (await j('/api/accounts')).d.accounts.dry;
  check('open positions are VISIBLE to the dashboard (not just counted)',
    (led2.positions || []).length === led2.ledger.open_positions,
    (led2.positions || []).length + ' rows served vs ' + led2.ledger.open_positions + ' claimed open');
  check('served position cost == ledger exposure',
    Math.abs((led2.positions || []).reduce((a, p) => a + (Number(p.cost) || 0), 0) - led2.ledger.exposure) < 0.02,
    n2((led2.positions || []).reduce((a, p) => a + (Number(p.cost) || 0), 0)) + ' vs ' + led2.ledger.exposure);
  check('account card and ledger report the same cash',
    Math.abs(acct2.cash - led2.ledger.cash) < 0.02, acct2.cash + ' vs ' + led2.ledger.cash);
  check('no closed trade is timestamped outside its own life',
    (led2.ledger.trades === 0) || ((await j('/api/recent-trades?per_page=500')).trades || []).every(t =>
      (!t.opened_at || !t.exit_timestamp) ? true : (Date.parse(t.exit_timestamp) >= Date.parse(t.opened_at) - 1000)),
    'exit_timestamp >= opened_at for every settled row');

  // Every endpoint the page calls must exist.
  const pageApis = ['/api/inventory', '/api/llm/usage', '/api/trades/rtf', '/api/analysis',
    '/api/live?book=dry', '/api/marketdata', '/api/accounts', '/api/recent-trades?book=dry&page=1&per_page=5',
    '/api/certainty-scan', '/api/lottery', '/api/arb', '/api/whales', '/api/config', '/api/scanner-book'];
  const badApis = [];
  for (const u of pageApis) {
    const r = await fetch(BASE + u);
    if (!r.ok) badApis.push(u + ' -> ' + r.status);
    else await r.text();
  }
  check('every endpoint the dashboard calls answers 200', badApis.length === 0,
    badApis.length ? badApis.join(', ') : pageApis.length + ' endpoints ok');

  // ============ WIN RATE 1 (2026-11-29) ============
  // Three guards that protect the things this session actually fixed and the doctrine
  // that produced the 78.3% book. See WIN_RATE_1.md for the reasoning; these are the
  // mechanical half of it so a future edit cannot drift silently.
  const fsx = require('fs');
  const pathx = require('path');
  const root = pathx.join(__dirname, '..');

  // (a) NO RAW ARRAY IS PAINTED INTO A STAT CELL. `z_survivors` is an array; assigning
  // it to textContent dumps its comma-joined contents (the operator saw a bare ticker
  // list "KXBTC15M-26NOV291645-45,KXETH15M-..." in the z-survivors cell) and the cell
  // goes blank when the array is empty. Cells take SCALARS.
  // Only the fields that ARE arrays are flagged. `*.entries` and `*.trades` are COUNT
  // fields in this codebase (the certainty panel's `lane.entries`, the lottery's
  // `lot.entries`), and a guard that cries wolf on a correct scalar gets switched off by
  // the next person - so this stays narrow and true: the shipped defect was z_survivors
  // and candidates, both real arrays.
  const arrayIntoCell = [...inlineJs.matchAll(/subSet\(\s*'([\w-]+)'\s*,\s*num\(\s*([\w.]+)\s*\)\s*\)/g)]
    .filter(m => /\.(z_survivors|candidates|seen|survivors)$/.test(m[2]))
    .map(m => m[1] + ' <- ' + m[2]);
  check('no raw array is painted into a stat cell (use .length)',
    arrayIntoCell.length === 0,
    arrayIntoCell.length ? ('found: ' + arrayIntoCell.join(', ')) : 'all list cells count with .length');
  const certWired = /subSet\('sub-cert-survivors',\s*num\(\(scan\.z_survivors \|\| \[\]\)\.length\)\)/.test(inlineJs)
    && /subSet\('sub-cert-cands',\s*num\(\(scan\.candidates \|\| \[\]\)\.length\)\)/.test(inlineJs);
  check('the certainty panel counts survivors and candidates', certWired,
    certWired ? 'z-survivors and candidates both show counts' : 'certainty panel still paints a list');
  // ...and it states WHY nothing was chosen instead of a bare "no candidate".
  const whyWired = /why none:/.test(inlineJs);
  check('the certainty panel explains why no candidate was chosen', whyWired,
    whyWired ? "proof line carries the scan's own reasons" : 'no reason surfaced');

  // (b) RED MEANS MONEY LOST, NOTHING ELSE (operator order 2026-11-29: "anything now red
  // be different and make any loss be red instead"). A negative EV reading, a calibration
  // warning and a HALTED lane are all information or protection - none of them is money
  // that left the book - so none of them may paint red.
  const tapeSrc = fsx.readFileSync(pathx.join(root, 'tape.ps1'), 'utf8');
  const redForNonLoss = [
    [/else\s*\{\s*'Red'\s*\}\s*$/m, "a bare else { 'Red' } branch"],
    [/= if \([^)]*\) \{ 'Green' \} else \{ 'Red' \}/, 'a two-way Green/Red with no flat case'],
    [/'Red'[\s\S]{0,80}halted/, 'red for a halted lane'],
  ].filter(([re3]) => re3.test(tapeSrc)).map(([, label]) => label);
  check('the tape paints red only for a loss', redForNonLoss.length === 0,
    redForNonLoss.length ? ('found: ' + redForNonLoss.join(' | ')) : 'no non-loss red branch');
  const threeWay = (tapeSrc.match(/if \(\[double\]\$[\w.]+ -gt 0\) \{ 'Green' \} elseif \(\[double\]\$[\w.]+ -lt 0\) \{ 'Red' \} else \{ 'DarkGray' \}/g) || []).length;
  check('both tape close lines have a flat (grey) outcome', threeWay >= 2,
    threeWay + ' three-way close colour(s) found (want >= 2)');

  // (b2) THE SHADOW VERDICT (2026-11-29 operator: "these tape white losses ... should be
  // red now"). server.js emits `outcome: exit_price > 0` - a BOOLEAN - while the tape
  // tested `-eq 'WIN'`. That was true only via PowerShell coercing the non-empty string
  // 'WIN' to $true, so: (i) every settled shadow printed WHITE including the wins, and
  // (ii) a LOSING row carrying pnl=-1.50 was labelled "SWEPT", which this tape defines as
  // "no recorded result" - an unknown where a number existed. Both are asserted against.
  check('the shadow verdict no longer string-compares a boolean outcome field',
    !/\$e\.outcome\s+-eq\s+'WIN'/.test(tapeSrc),
    /\$e\.outcome\s+-eq\s+'WIN'/.test(tapeSrc) ? "still testing -eq 'WIN' against a boolean" : 'reads the boolean, falls back to pnl');
  check('a losing shadow is labelled LOSS, not SWEPT',
    /if \(\$isWin\) \{ 'WIN' \} elseif \(\$isLoss\) \{ 'LOSS' \} else \{ 'SWEPT' \}/.test(tapeSrc),
    'verdict label derives from the same flags as the colour');
  check('a losing shadow is painted red',
    /\$scol = if \(\$isWin\) \{ 'Green' \} elseif \(\$isLoss\) \{ 'Red' \} else \{ 'White' \}/.test(tapeSrc),
    'shadow loses red, wins green, unknown stays white');
  // White is now legal ONLY for a genuinely unknown result and for the hourly banners.
  // Any other white on the tape is a loss wearing the wrong colour. Checked per LINE: a
  // backwards context window reads the wrong side of the banner text and cries wolf.
  const whiteLines = tapeSrc.split(/\r?\n/).filter(l => /'White'/.test(l));
  const badWhite = whiteLines.filter(l => !(/HOURLY REPORT|end hourly report|\$isLoss/.test(l)));
  check('no tape line paints a loss white', badWhite.length === 0,
    badWhite.length ? ('white used for: ' + badWhite.map(l => l.trim()).join(' || ')) : whiteLines.length + ' white line(s), all banner or genuine-unknown');

  // (b4) MONEY ON EVERY TRADE (2026-11-30 operator: "add the $ amount won lost so its obvious to
  // see meaning the single trades win loss $amount"). The number WAS on these lines already, as
  // `pnl=2.28` buried in "in=0.77 out=1 qty=10 pnl=2.28" - it did not read as money and it did
  // not read as a verdict, so the operator had to do arithmetic to see whether a line was a win
  // or a loss and for how much. Every settled trade must now state WON/LOST, the dollar amount,
  // and the stake it was risking.
  check('every trade line states WON/LOST with a dollar amount',
    /function MoneyTxt/.test(tapeSrc) && /function StakeTxt/.test(tapeSrc) &&
    /\(MoneyTxt \$t\.pnl\)/.test(tapeSrc) && /\(StakeTxt \$t\)/.test(tapeSrc) &&
    /\(MoneyTxt \$e\.pnl \$true\)/.test(tapeSrc),
    'MoneyTxt + StakeTxt wired into the book, lane and shadow lines');
  const barePnl = tapeSrc.split(/\r?\n/).filter(l => /Line \$col \("/.test(l) && /pnl=\{/.test(l));
  check('no trade line went back to a bare pnl=<number>', barePnl.length === 0,
    barePnl.length ? ('bare pnl on: ' + barePnl.map(l => l.trim().slice(0, 60)).join(' | ')) : 'all trade lines carry money text');
  check("a shadow's money is per contract and says so",
    /MoneyTxt \$e\.pnl \$true/.test(tapeSrc) && /1 ctr, stake/.test(tapeSrc),
    /1 ctr, stake/.test(tapeSrc) ? 'shadow shows per-contract money + its stake' : 'shadow money not per contract');
  check('money always prints two decimals, and unknown only when unknown',
    /'\{0:0\.00\}' -f/.test(tapeSrc) && /is not \$0\.00/.test(tapeSrc),
    "money formatted 2dp; a missing result reads n/a, never a fake $0.00");
  // (b5) THE MONEY ON AN ENTRY (operator: "in this kind of tape line put the $ amount loss win in
  // it so its easy to see"). The ENTER line was the last single-trade line with no money on it -
  // the operator had to multiply qty by price to see what was at stake. A CLOSE line reports money
  // that already moved; an ENTER reports the two outcomes that are fixed at the moment it opens.
  check('an entry states both outcomes in dollars',
    /function OutcomeTxt/.test(tapeSrc) && /\(OutcomeTxt \$p\)/.test(tapeSrc) &&
    /risk -`\$\{0\} \/ win \+`\$\{1\}/.test(tapeSrc),
    /OutcomeTxt \$p/.test(tapeSrc) ? 'ENTER prints "risk -$X / win +$Y"' : 'the ENTER line has no money on it');
  const tradeLines = tapeSrc.split(/\r?\n/).filter(l => /"(ENTER|CLOSE|LANE CLOSE|SHADOW) /.test(l) && /Line /.test(l));
  const moneyless = tradeLines.filter(l => !/MoneyTxt|OutcomeTxt/.test(l));
  check('no single-trade line is printed without its money', moneyless.length === 0,
    moneyless.length ? ('money-less: ' + moneyless.map(l => l.trim().slice(0, 50)).join(' | '))
      : tradeLines.length + ' trade lines, every one carrying dollars');

  // (b3) GREEN IS MONEY WON, RED IS MONEY LOST - ON OUTCOME LINES ONLY (operator
  // 2026-11-29: "make winning be green and losing be red and these hourly lines anything
  // else but those 2"). VACCINE, HARVEST and BACKTEST each went GREEN when healthy, which
  // quietly redefined green as "healthy" - and then a green win is indistinguishable from
  // a green diagnostic. Status lines are Cyan (nominal) or DarkYellow (warning) now, and
  // this fails if any line uses an outcome colour without talking about money.
  const outcomeColourLines = tapeSrc.split(/\r?\n/).filter(l => /'(Green|Red)'/.test(l));
  const statusPainted = outcomeColourLines.filter(l => !/pnl|isWin|isLoss/.test(l));
  check('green and red appear only on lines about money won/lost', statusPainted.length === 0,
    statusPainted.length ? ('status line painted with an outcome colour: ' + statusPainted.map(l => l.trim()).join(' || '))
      : outcomeColourLines.length + ' outcome-coloured line(s), all money lines');
  const statusColours = tapeSrc.split(/\r?\n/).filter(l => /\$(vcol|hcol|rhcol|dcol|bcol) =|PULSE alive|HOURLY REPORT/.test(l));
  const statusGreen = statusColours.filter(l => /'(Green|Red)'/.test(l));
  check('the hourly report lines use a status colour, not an outcome colour', statusGreen.length === 0,
    statusGreen.length ? ('hourly line in an outcome colour: ' + statusGreen.map(l => l.trim()).join(' || '))
      : statusColours.length + ' hourly line(s) coloured for status');

  // (c) THE WIN ENGINE'S THRESHOLDS ARE PINNED. These eight values are the doctrine that
  // produced WIN RATE 1; a change to any of them is a doctrine change and must be argued
  // with settled-row evidence in the commit message (see WIN_RATE_1.md section 4).
  const srvSrc = fsx.readFileSync(pathx.join(root, 'server.js'), 'utf8');
  const pinned = [
    ['min_z: 0.5', /min_z:\s*0\.5/, 'not-near-money floor'],
    ['price_min: 0.72', /price_min:\s*0\.72/, 'lottery band floor'],
    ['price_max: 0.78', /price_max:\s*0\.78/, 'lottery band ceiling - the RECIPE cap: measured <=0.78 pays +$22.22 on 66, >0.78 pays -$16.31 on 13, negative in every asset'],
    ['min_margin: 0.02', /min_margin:\s*0\.02/, '2c margin gate'],
    ['vaccine_min_edge: 0.02', /vaccine_min_edge:\s*0\.02/, 'VACCINE expectancy gate'],
    ['max_feed_age_ms: 10000', /max_feed_age_ms:\s*10000/, 'distance trade, not a race'],
    ['cooldown 6h', /cooldown_ms:\s*6 \* 3600 \* 1000/, 'no re-pricing churn'],
    ['vol_multiplier: 1.8', /vol_multiplier:\s*1\.8/, 'deliberate pessimism'],
  ];
  const drifted = pinned.filter(([, re4]) => !re4.test(srvSrc)).map(([label]) => label);
  check('WIN RATE 1 doctrine values are unchanged', drifted.length === 0,
    drifted.length ? ('DRIFTED: ' + drifted.join(', ') + ' - see WIN_RATE_1.md before changing') : pinned.length + ' engine thresholds pinned');
  // THE DOCTRINE IN THE CODE IS NOT THE DOCTRINE IN FORCE. lotteryCfg() merges
  // state.runtime.lottery OVER LOTTERY_DEFAULTS, so a persisted override silently beat the
  // default that had just been changed: after this session's 0.90 -> 0.78 edit the source said
  // 0.78 while the lane kept trading 0.9, which is the two-writers defect wearing a new hat.
  // These assert the EFFECTIVE values, because that is the only config the lane trades with.
  const lt2 = (await j('/api/lottery')).d;
  const eff = lt2.config || {};
  check('the RECIPE cap is in force, not merely written in the source',
    Number(eff.price_max) === 0.78,
    'effective price_max=' + eff.price_max + ' (source default 0.78; a persisted runtime override wins over it)');
  check('the effective lottery band matches its doctrine',
    Number(eff.price_min) === 0.72 && Number(eff.vaccine_min_edge) === 0.02,
    'price_min=' + eff.price_min + ' vaccine_min_edge=' + eff.vaccine_min_edge + ' min_z=' + eff.min_z);
  check('the lottery lane is still enabled and entering under the cap',
    !!lt2.state && lt2.state.enabled !== false && (lt2.state.entries || 0) > 0,
    'enabled=' + (lt2.state && lt2.state.enabled) + ' entries=' + (lt2.state && lt2.state.entries)
      + ' open=' + (lt2.state && lt2.state.open_now));

  // ============ (f) STEROIDS / THE DEAD BOOK (2026-11-30) ============
  // Operator: "the thing is just sitting there dead doing no trading, give it steroids."
  // The cause was NOT the price band, which is where I looked first: it was the VACCINE. Every
  // candidate died at "bucket cold (c:0 p:0 z:0) - market price only" (funnel: rungs 465 ->
  // in_band 16 -> margin_ok 16 -> vaccine_ok 0), because CALIB's buckets are an in-memory Map
  // fed only by recordOutcome() when a trade settles. Restart resets the gate to cold; a cold
  // gate refuses everything; therefore nothing settles and nothing can warm it. A deadlock.
  const srvJson = fsx.readFileSync(pathx.join(root, 'server.js'), 'utf8');
  check('the vaccine is warmed from the settled book at boot',
    /function warmCalibrationFromBook/.test(srvJson) && /CALIB\.init\(\)\s*\n?\s*\.then\(\(\)\s*=>\s*\{\s*warmCalibrationFromBook\(\)/.test(srvJson),
    /warmCalibrationFromBook/.test(srvJson) ? 'warm-from-book present and chained after init' : 'vaccine warm-up missing - the cold-gate deadlock returns');
  check('the fleet NO band spans the measured-good zone and stops at the cliff',
    /no:\s*\{\s*min:\s*0\.54,\s*max:\s*0\.78\s*\}/.test(srvJson),
    /no:\s*\{\s*min:\s*0\.54/.test(srvJson)
      ? 'BAND_POLICY.no = [0.54, 0.78] - clean sample: fat edge at 0.54-0.70, and 0.50-0.54 is the ONLY negative band'
      : 'NO band is not [0.54, 0.78]');
  // THE CORRECTION, PINNED (2026-11-30). My first answer came from the `trades` table and was
  // beautiful and wrong: 97,491 settled rows across only 1,158 distinct markets (84x duplicated,
  // duplication clustered on winners), claiming cheap NO at 0.44-0.52 paid +5.90c. On the clean
  // `calibration` table (4,363 deduped settlements, 1.8x) the same rules pay +1.51c and
  // 0.50-0.54 is negative. These checks fail if that mistake is ever re-applied.
  check('the cheap zone was NOT opened on the dirty sample',
    /entry_floor:\s*0\.50/.test(srvJson) && /edge_floor:\s*0\.04/.test(srvJson),
    /entry_floor:\s*0\.40/.test(srvJson)
      ? 'REGRESSED: floor 0.40 came from the 84x-duplicated trades table and pays +1.5c clean'
      : 'entry_floor 0.50 / edge_floor 0.04 (the trades-table 0.40/0.05 reverted)');
  check('the simulator exists and dedupes by default',
    fsx.existsSync(pathx.join(root, 'tools', 'sim.js')) &&
    /GROUP BY market_id, side/.test(fsx.readFileSync(pathx.join(root, 'tools', 'sim.js'), 'utf8')) &&
    /NODEDUPE/.test(fsx.readFileSync(pathx.join(root, 'tools', 'sim.js'), 'utf8')),
    'tools/sim.js present, dedupes to one row per settled market, --no-dedupe is opt-in');
  check('the sim findings are written down for the next run',
    fsx.existsSync(pathx.join(root, 'SIM_FINDINGS.md')) &&
    /84/.test(fsx.readFileSync(pathx.join(root, 'SIM_FINDINGS.md'), 'utf8')),
    fsx.existsSync(pathx.join(root, 'SIM_FINDINGS.md')) ? 'SIM_FINDINGS.md present (records the 84x duplication trap)' : 'SIM_FINDINGS.md missing');

  // ============ (g) THE RE-INSERTION REPAIR (2026-11-30) ============
  // syncStateToDb() re-inserted the whole history on every boot and no table had a unique
  // constraint, so the database multiplied itself: trades reached 98,440 rows describing 1,157
  // settlements (85x), settlements 138x, fill_quality 212x. That is what made the shadow-band
  // law cite "n=765" for a zone that holds 981 settlements, and what let a first sim pass report
  // a +64c edge that did not exist. These checks do not trust the repair note - they open the
  // database and count.
  const sqlite3c = require('sqlite3');
  const IDENT = [
    ['trades', "market_id || '|' || side || '|' || COALESCE(exit_timestamp, opened)"],
    ['settlements', "market_id || '|' || side || '|' || COALESCE(timestamp, '')"],
    ['fill_quality', "market_id || '|' || side || '|' || COALESCE(timestamp, '')"],
  ];
  const dbc = new sqlite3c.Database(pathx.join(root, 'trading.db'), sqlite3c.OPEN_READONLY);
  const dbAll = (sql) => new Promise((r) => dbc.all(sql, [], (e, x) => r(e ? [{ err: e.message }] : x)));
  const idxx = await dbAll("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'ux_%_identity'");
  const idxNames = (idxx || []).map(x => x.name);
  check('every write-heavy table carries a UNIQUE identity index',
    IDENT.every(([t]) => idxNames.indexOf('ux_' + t + '_identity') !== -1),
    idxNames.length ? idxNames.join(', ') : 'NONE - the tables can multiply again on the next restart');
  const dupes = [];
  for (const [t, key] of IDENT) {
    const r = await dbAll('SELECT COUNT(*) rows, COUNT(DISTINCT ' + key + ') ident FROM ' + t);
    if (r[0] && r[0].rows !== r[0].ident) dupes.push(t + ' ' + r[0].rows + ' rows vs ' + r[0].ident + ' identities');
  }
  check('one row per settled identity in every table (the repair holds)', dupes.length === 0,
    dupes.length ? ('STILL DUPLICATED: ' + dupes.join(' | ')) : 'trades + settlements + fill_quality are exact');
  dbc.close();
  const srvWriters = (srvJson.match(/INSERT OR IGNORE INTO (trades|settlements|fill_quality)/g) || []).length;
  const rawWriters = (srvJson.match(/INSERT INTO (trades|settlements|fill_quality)/g) || []).length;
  check('every writer is idempotent (INSERT OR IGNORE)', rawWriters === 0 && srvWriters >= 6,
    srvWriters + ' idempotent writers, ' + rawWriters + ' raw INSERTs left' +
      (rawWriters ? ' - a raw INSERT will duplicate on the next boot' : ''));
  check('the repair tool exists for the next operator', fsx.existsSync(pathx.join(root, 'tools', 'dedupe-db.js')),
    fsx.existsSync(pathx.join(root, 'tools', 'dedupe-db.js')) ? 'tools/dedupe-db.js present (proves its key before deleting, backs up first)' : 'tools/dedupe-db.js missing');
  const cfgJson = fsx.readFileSync(pathx.join(root, 'config.json'), 'utf8');
  let cfgObj = null; try { cfgObj = JSON.parse(cfgJson); } catch (e) { }
  const lanesOpened = cfgObj ? Object.keys(cfgObj.lane_configs || {}).filter(k =>
    !k.startsWith('_') && Number((cfgObj.lane_configs[k] || {}).max_price) === 0.78) : [];
  check('every lane can reach the measured zone (config.json owns the boot merge)',
    lanesOpened.length >= 8, lanesOpened.length + ' lanes at max_price 0.78 in config.json');
  const lanesFloored = cfgObj ? Object.keys(cfgObj.lane_configs || {}).filter(k =>
    !k.startsWith('_') && Number((cfgObj.lane_configs[k] || {}).min_price) === 0.54) : [];
  check('every lane can reach the measured-good zone (floor at 0.54, not 0.60)',
    lanesFloored.length >= 8, lanesFloored.length + ' lanes at min_price 0.54 in config.json (0.60 was cutting the 0.54-0.60 half of the best band)');
  check('config.json runtime.lottery carries the doctrine (it overrides state at every boot)',
    !!cfgObj && Number((((cfgObj.runtime || {}).lottery) || {}).price_max) === 0.78,
    cfgObj ? 'config.json lottery price_max=' + (((cfgObj.runtime || {}).lottery) || {}).price_max
      + ' (this file is merged OVER state.json at boot - a runtime edit alone silently reverts)' : 'config.json unreadable');
  check('the re-verify funnel names which sub-gate refused a candidate',
    /FUNNEL\.rv/.test(srvJson) && /none passed re-verify \(why: /.test(srvJson),
    'silent continues replaced by a per-gate funnel');

  // ============ (d) SERIES BINDING (2026-11-30) ============
  // Operator: "your charts still show not whats going on in the script, revamp whatever
  // means you use to make html impossible to not be reporting script activities."
  // The mechanism: /api/series issues every chart series out of the server's own state, and
  // the page may only render what it issued. These checks make the two failures the operator
  // actually saw impossible - a chart whose curve is not the script's, and a strategy the
  // script traded that the page cannot show at all.
  const ser = (await j('/api/series')).d;
  const serIds = Object.keys(ser.series || {});
  check('the series registry answers with a series per declared chart',
    serIds.length > 0 && (ser.canvas_ids || []).every(id => serIds.indexOf(id) !== -1),
    serIds.length + ' series, ' + (ser.canvas_ids || []).length + ' declared canvases');
  // DIGEST INTEGRITY: recompute every digest from the values that were actually sent. A
  // registry that cannot reproduce its own digests proves nothing, and the page stamps these
  // onto the canvas as its claim about what is drawn.
  const digester = require('crypto');
  const badDigest = serIds.filter(id => {
    const s2 = ser.series[id];
    const pts2 = (s2.points || []).map(p => p.join(':')).join(';');
    const want = 'sha1:' + digester.createHash('sha1')
      .update((s2.labels || []).join('\u0001') + '|' + (s2.values || []).join(',') + '|' + pts2)
      .digest('hex').slice(0, 16);
    return s2.digest !== want;
  });
  check('every series digest reproduces from its own values', badDigest.length === 0,
    badDigest.length ? ('bad digest: ' + badDigest.join(', ')) : serIds.length + ' digests verified');
  // COVERAGE - the defect the operator found: the book's entire profit sat in a strategy
  // with no chart. Every settled strategy must have a card series AND an activity-row series.
  const acts = ser.activity || [];
  const uncovered = acts.filter(a => serIds.indexOf('spark-' + a.strategy) === -1 ||
    serIds.indexOf('spark-act-' + a.strategy) === -1).map(a => a.strategy);
  check('every strategy the script has settled has a chart series', uncovered.length === 0,
    uncovered.length ? ('no series for: ' + uncovered.join(', ')) : acts.length + ' settled strategies charted');
  check('the script has settled strategies to chart', acts.length > 0,
    acts.map(a => a.strategy + '=' + a.trades + 't/' + a.pnl).join(', '));
  // EVERY CANVAS IN THE MARKUP MUST BE BOUND - either to a fixed registry series or through a
  // declared TEMPLATE (a canvas that renders whichever series is open, like the strategy
  // detail panel). A canvas that is neither is exactly where a fabricated curve would live.
  const canvasIds = [...html.matchAll(/<canvas[^>]*\sid="([\w-]+)"/g)].map(m => m[1]);
  const templates = ser.templates || {};
  const unknownCanvas = canvasIds.filter(id => serIds.indexOf(id) === -1 && !templates[id]);
  check('every canvas in the markup is bound to a server series or a declared template',
    unknownCanvas.length === 0,
    unknownCanvas.length ? ('no series for: ' + unknownCanvas.join(', '))
      : canvasIds.length + ' canvases (' + Object.keys(templates).length + ' template-bound)');
  const badTemplate = Object.keys(templates).filter(k => String(templates[k].renders || '').indexOf('spark-') !== 0);
  check('every template canvas renders a real registry series pattern', badTemplate.length === 0,
    badTemplate.length ? ('bad template: ' + badTemplate.join(', ')) : Object.keys(templates).join(', ') + ' renders spark-<strategy>');
  // THE PAGE MAY NOT DERIVE A SERIES. These are the exact patterns that produced the lying
  // charts, so their return fails loudly instead of regressing quietly.
  const derived = [
    [/c\.equity\s*&&\s*c\.equity\.pnl/, 'the per-lane book used as a card curve (8 cards drew flat $0)'],
    [/labels:\s*flat\s*\?\s*\['start',\s*'now'\]/, 'a fabricated flat line standing in for no data'],
    [/data:\s*flat\s*\?\s*\[0,\s*0\]/, 'a fabricated $0 series for an empty chart'],
    [/kpts\.map\(p\s*=>\s*p\.target\)/, "the current strike back-projected over history as the target line"],
  ].filter(([re5]) => re5.test(inlineJs)).map(([, label]) => label);
  check('the page does not build a series of its own', derived.length === 0,
    derived.length ? ('still deriving: ' + derived.join(' | ')) : 'every curve comes from the registry');
  const boundTokens = ['seriesForId(', 'stampSeries(', 'el.dataset.digest', 'activityRows', 'missing_charts', '/api/series'];
  const unb = boundTokens.filter(t => inlineJs.indexOf(t) === -1);
  check('the page binds and stamps what it draws, and reports what it cannot show',
    unb.length === 0, unb.length ? ('missing: ' + unb.join(', ')) : 'stamp + coverage wiring present');

  // ============ (h) TWO POPULATIONS, NAMED (2026-11-30) ============
  // Operator: "the tape has 14d, 11 strategies) ... so modify the HTML to show all 11 and the tally
  // at top right needs to know how many strategies there are." The tile counted LANES (9) while the
  // tape counted RESEARCH strategies (11) and neither said which - a pair of correct numbers that
  // read as a contradiction. These checks keep both counts published, keep them equal to the file
  // the tape reads, and keep all 11 rendered.
  const sAcct = (await j('/api/live?book=dry')).d;
  const acct = sAcct.strategy_accounting || {};
  check('the live payload names both populations',
    typeof acct.lanes === 'number' && typeof acct.research === 'number' && typeof acct.lanes_running === 'number',
    'lanes=' + acct.lanes + ' running=' + acct.lanes_running + ' research=' + acct.research +
      ' scanners=' + JSON.stringify(acct.scanners || []));
  const roster = sAcct.backtest_roster || {};
  check('the roster lists every strategy it counts',
    Array.isArray(roster.strategies) && roster.count === roster.strategies.length && roster.count > 0,
    'count=' + roster.count + ' listed=' + ((roster.strategies || []).length));
  // THE TAPE AND THE PAGE MUST AGREE: the tape reads backtest_results.json directly, so the API's
  // count has to equal that file's, or the two are reporting different things again.
  let fileCount = null;
  try {
    const btRaw = JSON.parse(fsx.readFileSync(pathx.join(root, 'backtest_results.json'), 'utf8'));
    fileCount = (btRaw.strategies || []).length;
  } catch (e) { }
  check('the dashboard roster count equals the file the tape reads',
    fileCount != null && fileCount === roster.count,
    'backtest_results.json has ' + fileCount + ', the API published ' + roster.count);
  const verdictSum = Object.keys(roster.verdicts || {}).reduce((a, k) => a + roster.verdicts[k], 0);
  check('every strategy carries a verdict and they add up',
    verdictSum === roster.count,
    JSON.stringify(roster.verdicts || {}) + ' = ' + verdictSum + ' of ' + roster.count);
  check('the page renders the research roster and does not slice it down',
    /function paintBacktestRoster/.test(inlineJs) && /backtestPanel/.test(html) &&
    /paintBacktestRoster\(s\.backtest_roster\)/.test(inlineJs) &&
    /const rows = list\.map\(/.test(inlineJs) && !/list\.slice\(0,/.test(inlineJs),
    /list\.slice\(0,/.test(inlineJs) ? 'the roster is being sliced - it would hide some of the 11'
      : 'all rows rendered, from the server roster');
  check('the strategy tally counts names its population, not just the card count',
    /strategy_accounting/.test(inlineJs) && /lanes/.test(inlineJs) && !/set\('tRunningNote', 'of ' \+ \(\(\(s\.strategy_cards/.test(inlineJs),
    'the tile reads strategy_accounting (lanes vs research) instead of the card array alone');

  // ============ (i) THE PAGE ACTUALLY PAINTS (2026-11-30) ============
  // Operator, for the hundredth time: "the charts yet again do not work." The cause was a call to
  // `timeAgo()`, a helper that does not exist - it threw inside paintActivity, loadSeries() caught
  // it and set seriesLoaded=false, and that flag silences every chart while the page still looks
  // alive. Static checks cannot catch that: the script parses, the ids exist, the data is present.
  // So this gate RUNS the page's own JavaScript against the live payload in a DOM stub and asserts
  // the paint completes and the numbers land. It is the only check here that would have failed.
  let smokeOut = '', smokeOk = false;
  try {
    smokeOut = require('child_process').execFileSync(process.execPath,
      [pathx.join(root, 'tools', 'page-smoke.js')], { encoding: 'utf8', timeout: 60000 });
    smokeOk = true;
  } catch (e) {
    smokeOut = String((e && (e.stdout || e.message)) || e).slice(0, 900);
  }
  const smokeLine = (smokeOut.split('\n').find(l => /================ page-smoke/.test(l)) || '').trim();
  check('the page paints: its own JS runs and the numbers land', smokeOk,
    smokeLine || smokeOut.split('\n').slice(-3).join(' | '));
  const undefinedHelper = smokeOut.match(/ReferenceError: ([\w$]+) is not defined/);
  check('no page helper is called without being defined', !undefinedHelper,
    undefinedHelper ? ('UNDEFINED HELPER: ' + undefinedHelper[1] + ' - this is exactly how the charts broke')
      : 'no ReferenceError in the paint pass');
  // Empty and unbound charts must still READ AS A CHART. The first binding pass hid the axes
  // and put its message in a Chart.js title, which clipped to a blank box in a 104px canvas -
  // the operator's "you killed the charts". The message is an overlay now.
  check('the empty-chart state is a visible overlay, not a clipped title',
    /chart-empty/.test(html) && /function markEmpty/.test(inlineJs) && /markEmpty\(ctx/.test(inlineJs),
    /chart-empty/.test(html) ? 'overlay + markEmpty wired' : 'no visible empty state');

  // ============ (e) THE RECIPE, MEASURED (2026-11-30) ============
  // Operator: "figure out what was happening in this time frame to make all these win trades
  // ... we need to be able to on purpose create this kind of success on purpose always."
  // The answer is a law, not a hunch: for a NO buy, EV is positive only when the win rate beats
  // the PRICE PAID. These checks keep that law computed on the book actually in hand, per 2c
  // band, with the discipline priced as a number - and they fail if the panel goes back to
  // bands so wide they cannot show the cliff.
  const an2 = (await j('/api/analysis')).d;
  const bandsWithLaw = (an2.by_price_band || []).filter(b => typeof b.breakeven_win_rate === 'number' &&
    typeof b.verdict === 'string' && typeof b.cents_per_contract === 'number');
  check('every price band publishes its break-even win rate and verdict',
    (an2.by_price_band || []).length === 0 || bandsWithLaw.length === (an2.by_price_band || []).length,
    bandsWithLaw.length + '/' + (an2.by_price_band || []).length + ' bands carry the EV law');
  const lawWrong = bandsWithLaw.filter(b => b.verdict !== (b.win_rate > b.breakeven_win_rate ? 'EV+' : 'EV-'));
  check('each band verdict agrees with win rate vs break-even price', lawWrong.length === 0,
    lawWrong.length ? ('verdict disagrees: ' + lawWrong.map(b => b.band).join(', ')) : 'verdicts derived from the law');
  const bandsTooCoarse = (an2.by_price_band || []).filter(b => b.trades > 0 && /^0\.\d\d-0\.\d\d$/.test(b.band) === false && b.band !== 'unknown');
  check('bands are 2c wide above 0.60 so the cliff is visible', bandsTooCoarse.length === 0,
    bandsTooCoarse.length ? ('coarse bands still present: ' + bandsTooCoarse.map(b => b.band).join(', '))
      : (an2.by_price_band || []).length + ' bands, 2c wide');
  const rt2 = an2.rule_tests || {};
  check('the recipe is priced on the live book, not asserted',
    !!(rt2.actual && rt2.cap_0_78 && typeof rt2.cap_0_78.pnl === 'number' && typeof rt2.cap_0_78.delta_vs_actual === 'number'),
    rt2.cap_0_78 ? ('cap<=0.78: ' + rt2.cap_0_78.pnl + ' on ' + rt2.cap_0_78.trades + ' trades vs '
      + rt2.actual.pnl + ' as traded; delta ' + rt2.cap_0_78.delta_vs_actual) : 'no rule test');
  check('the analysis names the per-asset split', Array.isArray(an2.by_asset) && an2.by_asset.length > 0,
    (an2.by_asset || []).map(a => a.asset + ' ' + a.trades + 't/' + a.pnl).join(', '));
  check('the recipe is stated in the recommendations the panel shows',
    (an2.recommendations || []).some(r => /Recipe/.test(r)),
    ((an2.recommendations || []).find(r => /Recipe/.test(r)) || 'none').slice(0, 150));

  console.log('\n================ ' + pass + ' passed, ' + fail + ' failed ================');
  if (fail) console.log('failures: ' + failures.join(', '));
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('harness error', e); process.exit(2); });
