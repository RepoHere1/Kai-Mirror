'use strict';
// ===========================================================================
// EDGE LAW REPLAY - what would this book have done under the price wall?
// ===========================================================================
// Reads trading.db (read-only) and replays every SETTLED trade through
// edge_law.check(). A trade the law refuses is removed from the book; the
// remaining rows are summed. This is the only honest way to claim a filter
// "makes the book win" - apply it to the money that was already lost.
//
//   node tools/edge-law-replay.js            # this repo's trading.db
//   node tools/edge-law-replay.js <db path>
//
// Read-only. Never writes.
// ===========================================================================
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const law = require('../edge_law');

const dbFile = process.argv[2] || path.join(__dirname, '..', 'trading.db');
const db = new DatabaseSync(dbFile, { readOnly: true });

const rows = db.prepare("SELECT strategy, side, entry_price, pnl, quantity, exit_reason, opened, exit_timestamp, edge_at_entry FROM trades WHERE exit_reason='settled'").all();

const money = (n) => (n < 0 ? '-$' : '+$') + Math.abs(n).toFixed(2);
const sum = (rs) => rs.reduce((a, r) => a + Number(r.pnl || 0), 0);

console.log('\n=== EDGE LAW REPLAY (law v' + law.VERSION + ') ===');
console.log('db: ' + dbFile);
console.log('settled trades: ' + rows.length);

let allowed = [], refused = [];
const byReason = new Map();
for (const r of rows) {
  const v = law.check(r.strategy, r.side, r.entry_price);
  // second gate: the measured edge floor for this lane
  const floor = law.minEdgeFor(r.strategy);
  const edge = r.edge_at_entry == null ? null : Number(r.edge_at_entry);
  const edgeOk = (edge == null) ? true : (edge >= floor);
  // third gate: the lane's own measured toxic hours (from `opened`)
  const hr = String(r.opened || r.exit_timestamp || '').slice(11, 13);
  const hourOk = !law.hourBlockedFor(r.strategy, hr);
  if (v.ok && edgeOk && hourOk) {
    // fourth gate: the law's contract ceiling. P&L is linear in quantity, so a
    // capped ticket is scaled - it is an approximation, and it is labelled.
    const cap = law.qtyCapFor(r.strategy);
    const qty = Number(r.quantity) || 1;
    const scaled = (cap != null && qty > cap) ? Number(r.pnl) * (cap / qty) : Number(r.pnl);
    allowed.push({ ...r, pnl: scaled, _capped: (cap != null && qty > cap) });
  } else {
    refused.push(r);
    let why;
    if (v.retired) why = 'RETIRED';
    else if (!v.ok) why = (v.side_banned ? 'side banned' : 'price wall/floor');
    else if (!edgeOk) why = 'edge floor ' + floor;
    else why = 'lane hour law ' + hr + 'Z';
    const key = (r.strategy || '?') + '  ' + why;
    byReason.set(key, (byReason.get(key) || 0) + Number(r.pnl || 0));
  }
}

const before = sum(rows), after = sum(allowed);
console.log('\nBEFORE : ' + rows.length + ' trades  ' + money(before));
console.log('AFTER  : ' + allowed.length + ' trades  ' + money(after));
console.log('REMOVED: ' + refused.length + ' trades  ' + money(sum(refused)));
console.log('SWING  : ' + money(after - before));

const wins = (rs) => rs.filter(r => Number(r.pnl) > 0).length;
console.log('\nwin rate  before ' + (100 * wins(rows) / (rows.length || 1)).toFixed(1) +
  '%   after ' + (100 * wins(allowed) / (allowed.length || 1)).toFixed(1) + '%');

console.log('\n-- what the law removed, by lane and reason --');
for (const [k, pnl] of [...byReason.entries()].sort((a, b) => a[1] - b[1])) {
  console.log('  ' + k.padEnd(46) + money(pnl).padStart(10));
}

if (allowed.length) {
  console.log('\n-- surviving book, by lane --');
  const g = new Map();
  for (const r of allowed) {
    const k = r.strategy || '(null)';
    const c = g.get(k) || { n: 0, pnl: 0, w: 0 };
    c.n++; c.pnl += Number(r.pnl || 0); if (Number(r.pnl) > 0) c.w++;
    g.set(k, c);
  }
  for (const [k, c] of [...g.entries()].sort((a, b) => b[1].pnl - a[1].pnl)) {
    console.log('  ' + k.padEnd(26) + String(c.n).padStart(5) + ' trades  ' +
      (100 * c.w / c.n).toFixed(1).padStart(5) + '% win  ' + money(c.pnl).padStart(10));
  }
}
console.log('');
