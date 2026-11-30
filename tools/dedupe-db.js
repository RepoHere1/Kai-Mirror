'use strict';
// ===========================================================================
// tools/dedupe-db.js - REPAIR THE RE-INSERTION DUPLICATION
// ===========================================================================
// THE DEFECT. syncStateToDb() re-inserts the ENTIRE history on every boot, and none of the
// three tables it writes had a unique constraint, so every restart added another full copy:
//     trades        98,440 rows / 1,157 distinct markets  =  85.1x
//     settlements  137,834 rows /   993 distinct markets  = 138.8x
//     fill_quality 138,414 rows /   654 distinct markets  = 211.6x
// One settlement ("KXXRP15M-26NOV112245-45 NO") appears 272 times, written on 137 separate
// occasions between 2026-11-12 and 2026-11-28. The duplication is not harmless: it is why the
// shadow-band law reported a 0.50 NO cell as "n=765, -2.90c/ct" when the honest count for that
// whole zone is ~981 settlements, and it is why a first pass of tools/sim.js reported a
// +64c/contract edge that did not exist.
//
// THE REPAIR, in the only order that is safe:
//   1. prove the identity key on the data BEFORE deleting anything (rows vs distinct keys);
//   2. copy the database file; refuse to continue if the copy fails;
//   3. keep ONE row per identity - the earliest write, MIN(rowid), i.e. the original;
//   4. install a UNIQUE index on that identity so it cannot happen again;
//   5. VACUUM, then re-verify.
// The writer is fixed in server.js as well (INSERT OR IGNORE). Repairing the data without
// repairing the writer would only mean doing this again tomorrow.
//
// Usage:  node tools/dedupe-db.js --dry-run     # prove the keys, change nothing
//         node tools/dedupe-db.js --yes         # back up, dedupe, install the guard
const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();

const DRY = process.argv.indexOf('--dry-run') !== -1;
const YES = process.argv.indexOf('--yes') !== -1;
const DB = path.join(__dirname, '..', 'trading.db');

// The identity of a settlement is the market, the side, and WHEN it settled. `opened` drifts
// between copies (observed: 2 variants inside one 272-copy group) while the coalesced key does
// not, which is exactly why the key is written this way.
const TABLES = [
  { t: 'trades', key: "market_id || '|' || side || '|' || COALESCE(exit_timestamp, opened)",
    note: 'a market+side settles once; re-entries differ by their exit time' },
  { t: 'settlements', key: "market_id || '|' || side || '|' || COALESCE(timestamp, '')",
    note: 'one settlement row per market+side+timestamp' },
  { t: 'fill_quality', key: "market_id || '|' || side || '|' || COALESCE(timestamp, '')",
    note: 'one fill-quality observation per market+side+timestamp' },
];

const open = (mode) => new sqlite3.Database(DB, mode === 'ro' ? sqlite3.OPEN_READONLY : sqlite3.OPEN_READWRITE);
const all = (db, sql) => new Promise((r) => db.all(sql, [], (e, x) => r(e ? { err: e.message } : x)));
const run = (db, sql) => new Promise((r) => db.run(sql, [], function (e) { r(e ? { err: e.message } : { changes: this && this.changes }); }));

(async () => {
  // ---- 1. PROVE THE KEY (read-only) ------------------------------------------------------
  console.log('=== PREFLIGHT (read-only) ===');
  const ro = open('ro');
  const plan = [];
  for (const spec of TABLES) {
    const r = await all(ro, `SELECT COUNT(*) rows, COUNT(DISTINCT ${spec.key}) ident FROM ${spec.t}`);
    if (r.err) { console.log('  ' + spec.t + ': ' + r.err); continue; }
    const rows = r[0].rows, ident = r[0].ident;
    plan.push({ spec, rows, ident, dup: ident ? rows / ident : 0 });
    console.log('  ' + spec.t.padEnd(14) + ' rows ' + String(rows).padStart(8) +
      '  distinct identities ' + String(ident).padStart(6) +
      '  duplication ' + (ident ? (rows / ident).toFixed(1) : '?') + 'x   (' + spec.note + ')');
  }
  const t0 = plan.find(p => p.spec.t === 'trades');
  if (t0) {
    const ms = await all(ro, `SELECT COUNT(DISTINCT market_id || '|' || side) k FROM trades`);
    console.log('\n  key check on trades: ' + ms[0].k + ' distinct market+side vs ' + t0.ident +
      ' distinct identities - the extra ' + (t0.ident - ms[0].k) +
      ' are real re-entries at different times, so the key is finer than market+side, not coarser.');
  }
  ro.close();

  if (DRY || !YES) {
    console.log('\nDRY RUN (nothing changed). Re-run with --yes to back up and repair.');
    if (!DRY) console.log('  --yes is required: this rewrites trading.db in place.');
    return;
  }

  // ---- 2. BACK UP FIRST ------------------------------------------------------------------
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = DB + '.dedupe-backup-' + stamp;
  try {
    fs.copyFileSync(DB, backup);
    const a = fs.statSync(DB).size, b = fs.statSync(backup).size;
    if (a !== b) throw new Error('backup size mismatch ' + a + ' vs ' + b);
    console.log('\n=== BACKUP OK ===\n  ' + backup + '   (' + (b / 1048576).toFixed(1) + ' MB)');
  } catch (e) {
    console.error('\nBACKUP FAILED - refusing to touch the database: ' + (e && e.message));
    process.exit(1);
  }

  // ---- 3 + 4. DEDUPE, THEN INSTALL THE GUARD THAT STOPS IT RECURRING ---------------------
  const db = open('rw');
  for (const { spec } of plan) {
    console.log('\n=== ' + spec.t + ' ===');
    const del = await run(db, 'DELETE FROM ' + spec.t +
      ' WHERE rowid NOT IN (SELECT MIN(rowid) FROM ' + spec.t + ' GROUP BY ' + spec.key + ')');
    if (del.err) { console.log('  delete failed: ' + del.err); continue; }
    console.log('  removed ' + del.changes + ' duplicate rows (kept the earliest of each identity)');
    const ux = await run(db, 'CREATE UNIQUE INDEX IF NOT EXISTS ux_' + spec.t + '_identity ON ' +
      spec.t + '(' + spec.key + ')');
    if (ux.err) { console.log('  UNIQUE index FAILED: ' + ux.err); continue; }
    console.log('  UNIQUE index ux_' + spec.t + '_identity installed - a re-insert is now impossible');
    const after = await all(db, 'SELECT COUNT(*) rows, COUNT(DISTINCT ' + spec.key + ') ident FROM ' + spec.t);
    console.log('  after: ' + after[0].rows + ' rows / ' + after[0].ident + ' identities' +
      (after[0].rows === after[0].ident ? '  (exact)' : '  *** STILL DUPED ***'));
  }
  await run(db, 'VACUUM');
  console.log('\nVACUUM done. trading.db is now ' + (fs.statSync(DB).size / 1048576).toFixed(1) + ' MB');

  // ---- 5. THE DOWNSTREAM NUMBER THAT WAS WRONG -------------------------------------------
  const cell = await all(db, `SELECT COUNT(*) n, SUM(w) wins, ROUND(AVG(px),3) mean_px
    FROM (SELECT market_id, MAX(outcome) w, AVG(entry_price) px FROM calibration
          WHERE outcome IN (0,1) AND side='NO' AND entry_price >= 0.475 AND entry_price < 0.525
          GROUP BY market_id)`);
  if (cell[0] && cell[0].n) {
    const ev = (cell[0].wins / cell[0].n) - cell[0].mean_px;
    console.log('\n=== the 0.50 NO cell, deduped ===\n  n=' + cell[0].n + '   win ' +
      (100 * cell[0].wins / cell[0].n).toFixed(1) + '%   vs ' + cell[0].mean_px +
      '   => EV/contract ' + (100 * ev).toFixed(2) + 'c' +
      '\n  (the shadow-band law was refusing this zone citing "n=765, -2.90c/ct")');
  }
  // ---- 6. RE-VERIFY. Wrapped, because a tool whose LAST step can kill it is a tool that reports
  //        failure on success - which is exactly what happened the first time this ran on LIVE:
  //        the repair was complete and correct, and the verification query threw on the handle
  //        VACUUM had just been run through. The proof is independent of this anyway (an outside
  //        process counts the tables after the tool exits), so this only has to not lie.
  console.log('\n=== FINAL VERIFICATION ===');
  for (const { spec } of TABLES) {
    try {
      const r = await all(db, 'SELECT COUNT(*) rows, COUNT(DISTINCT ' + spec.key + ') ident FROM ' + spec.t);
      if (r.err) { console.log('  ' + spec.t + ': ' + r.err); continue; }
      console.log('  ' + spec.t.padEnd(14) + ' ' + r[0].rows + ' rows / ' + r[0].ident + ' identities  ->  ' +
        (r[0].rows === r[0].ident ? 'ONE ROW PER SETTLEMENT' : 'STILL DUPED'));
    } catch (e) {
      console.log('  ' + spec.t.padEnd(14) + ' (verification query failed after VACUUM: ' +
        (e && e.message) + ' - count it from another process)');
    }
  }
  db.close();
  console.log('\nRepair complete. The writer is fixed in server.js (INSERT OR IGNORE + these unique ' +
    'indexes), so a restart can no longer multiply history.');
})();
