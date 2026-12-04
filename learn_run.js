'use strict';
// LEARN CLI — feeds the learner from the book's own ledger and publishes the policy.
//
//   node learn_run.js update            # rebuild policy.json from every settled trade
//   node learn_run.js report            # top/bottom cells + calibration curve
//   node learn_run.js predict --lane btc_1h_updown --side NO --price 0.42
//
// `update` is idempotent and cheap: it reads the settled rows, builds the cells and writes
// learn/policy.json. The server re-reads that file by mtime, so the books adapt WITHOUT A
// RESTART - and deleting the file returns them to pre-learn behaviour instantly.
const fs = require('fs');
const path = require('path');
const L = require('./learn.js');

const DIR = __dirname;
const DB = path.join(DIR, 'trading.db');
const OUT = path.join(DIR, 'learn');

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}
function rows() {
  return new Promise((res, rej) => {
    const sqlite3 = require(path.join(DIR, 'node_modules', 'sqlite3'));
    const db = new sqlite3.Database(DB, sqlite3.OPEN_READONLY);
    db.all('SELECT * FROM trades WHERE quantity > 0 AND pnl IS NOT NULL', (e, r) => {
      try { db.close(); } catch (x) { }
      if (e) return rej(e);
      res(r || []);
    });
  });
}
const pct = x => (x >= 0 ? '+' : '') + x.toFixed(2) + 'c';
const pad = (s, n) => String(s).padEnd(n);

(async () => {
  const cmd = process.argv[2] || 'report';
  const all = await rows();

  if (cmd === 'predict') {
    const pol = L.loadPolicy(path.join(OUT, 'policy.json'));
    const v = L.consult(pol, arg('lane'), arg('side', 'NO'), Number(arg('price', '0.5')));
    console.log(JSON.stringify(v, null, 2));
    return;
  }

  const pol = L.build(all, { source: path.basename(DIR) });
  const cal = L.calibration(all);

  if (cmd === 'update') {
    const f = L.writePolicy(OUT, pol);
    console.log('policy written: ' + f);
    console.log('  rows=' + pol.rows + '  prior=' + pct(pol.prior_cpt) +
      '  cells=' + Object.keys(pol.cells).length +
      '  deny=' + pol.deny.length + '  boost=' + pol.boost.length);
    for (const k of pol.deny) console.log('  DENY  ' + pad(k, 34) + 'n=' + pol.cells[k].n + ' adj=' + pct(pol.cells[k].adj) + ' t=' + pol.cells[k].t);
    for (const k of pol.boost) console.log('  BOOST ' + pad(k, 34) + 'n=' + pol.cells[k].n + ' adj=' + pct(pol.cells[k].adj) + ' t=' + pol.cells[k].t);
    return;
  }

  // report
  console.log('LEARN REPORT — ' + path.basename(DIR) + '  (' + pol.rows + ' settled, book prior ' + pct(pol.prior_cpt) + ')');
  const cells = Object.entries(pol.cells).filter(([, c]) => c.n >= L.MIN_N);
  cells.sort((a, b) => a[1].adj - b[1].adj);
  console.log('\n  WORST CELLS (n>=' + L.MIN_N + ', shrunk):');
  for (const [k, c] of cells.slice(0, 8)) console.log('    ' + pad(k, 34) + 'n=' + String(c.n).padStart(4) + '  ev=' + pct(c.ev).padStart(8) + '  adj=' + pct(c.adj).padStart(8) + '  t=' + String(c.t).padStart(6) + '  ' + c.verdict);
  console.log('\n  BEST CELLS:');
  for (const [k, c] of cells.slice(-8).reverse()) console.log('    ' + pad(k, 34) + 'n=' + String(c.n).padStart(4) + '  ev=' + pct(c.ev).padStart(8) + '  adj=' + pct(c.adj).padStart(8) + '  t=' + String(c.t).padStart(6) + '  ' + c.verdict);
  console.log('\n  CELLS STILL LEARNING (n<' + L.MIN_N + '): ' + Object.values(pol.cells).filter(c => c.n < L.MIN_N).length +
    ' of ' + Object.keys(pol.cells).length);

  if (cal.n) {
    console.log('\n  CALIBRATION (Brier ' + cal.brier + ' over ' + cal.n + ' trades — lower is better):');
    console.log('    claimed   n     realized   gap');
    for (const b of Object.keys(cal.curve)) {
      const c = cal.curve[b];
      console.log('    ' + pad(b, 8) + pad(c.n, 5) + pad(c.claimed + '%', 11) + (c.gap >= 0 ? '+' : '') + c.gap + 'pp');
    }
  }
})().catch(e => { console.error('LEARN ERROR: ' + e.message); process.exit(1); });
