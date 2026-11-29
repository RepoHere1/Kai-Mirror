'use strict';
// ---------------------------------------------------------------------------
// BACKFILL EXIT TIMES (2026-11-29 - one-off repair, safe to re-run).
//
// WHY: every closed trade used to be stamped `exit_timestamp = now` at the moment the
// harvester noticed the settlement. One pass settled ~50 positions whose market
// windows spanned twelve hours and stamped them all "00:14:55", so today's P&L
// swallowed 93% of all-time P&L, the hourly buckets collapsed into one bar, and the
// equity curve drew a vertical cliff. The writer is fixed; this repairs the rows that
// already exist, using Kalshi's OWN close_time for each market (authoritative, and the
// same value the fixed writer now uses).
//
// SAFETY: fetches first (server may be running), then stops the mirror through
// kctl.ps1 (the sanctioned path, which disarms the watchdog), backs up state.json to
// state.backup.exit-times.json, rewrites only `exit_timestamp` (preserving the old
// value as `harvested_at`), and restarts the mirror.
//
//   node tools/backfill-exit-times.js            # dry run: report only
//   node tools/backfill-exit-times.js --apply    # fetch, stop, rewrite, restart
// ---------------------------------------------------------------------------
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const HERE = path.resolve(__dirname, '..');
const STATE = path.join(HERE, 'state.json');
const APPLY = process.argv.includes('--apply');

const kalshi = require(path.join(HERE, 'kalshi.js'));

function loadBooks() {
  const st = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  const sb = (st.scanner_book && st.scanner_book.dry) || {};
  const rows = [];
  for (const t of (sb.closed_trades || [])) rows.push({ where: 'scanner', t });
  if (Array.isArray(st.dry && st.dry.closed)) for (const t of st.dry.closed) rows.push({ where: 'lanes', t });
  return { st, rows };
}

(async () => {
  const { st, rows } = loadBooks();
  const tickers = [...new Set(rows.map(r => r.t && r.t.market_id).filter(Boolean))];
  console.log('closed rows: ' + rows.length + '  distinct markets: ' + tickers.length);

  // Fetch the authoritative close time for every settled market (paced by the client).
  const closeOf = new Map();
  let fetched = 0, missing = 0;
  for (const tk of tickers) {
    try {
      const r = await kalshi.get('/markets/' + tk, { ttlMs: 1000, label: 'backfill ' + tk });
      const m = r.data && r.data.market;
      if (m && m.close_time) { closeOf.set(tk, new Date(m.close_time).toISOString()); fetched++; }
      else missing++;
    } catch (e) { missing++; }
  }
  console.log('close_time resolved: ' + fetched + '/' + tickers.length + ' (unresolved ' + missing + ')');

  // Plan the rewrite.
  const plan = [];
  for (const { where, t } of rows) {
    if (!t || !t.market_id) continue;
    const ct = closeOf.get(t.market_id);
    if (!ct) continue;
    if (String(t.exit_timestamp) === ct) continue;
    plan.push({ where, id: t.id || t.market_id, market_id: t.market_id, was: t.exit_timestamp, now: ct });
  }
  const distinctWas = [...new Set(plan.map(p => p.was))];
  console.log('rows to rewrite: ' + plan.length);
  if (plan.length) {
    const byWas = {};
    for (const p of plan) byWas[p.was] = (byWas[p.was] || 0) + 1;
    const worst = Object.entries(byWas).sort((a, b) => b[1] - a[1]).slice(0, 3);
    console.log('  worst clusters in the CURRENT data: ' + worst.map(([k, v]) => v + ' rows at ' + k).join(' | '));
    console.log('  distinct harvest instants being replaced: ' + distinctWas.length);
  }
  for (const p of plan.slice(0, 5)) console.log('  e.g. ' + p.market_id + ': ' + p.was + ' -> ' + p.now);

  if (!APPLY) { console.log('\nDRY RUN - pass --apply to rewrite state.json and restart the mirror.'); process.exit(0); }

  // Stop the mirror through the sanctioned control script (disarms the watchdog).
  const kctl = path.join(HERE, 'ops', 'kctl.ps1');
  console.log('\nstopping the mirror...');
  try { execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', kctl, 'mirror', 'stop'], { stdio: 'inherit' }); }
  catch (e) { console.error('could not stop the mirror - aborting, nothing written'); process.exit(3); }

  fs.copyFileSync(STATE, path.join(HERE, 'state.backup.exit-times.json'));
  for (const { t } of rows) {
    if (!t || !t.market_id) continue;
    const ct = closeOf.get(t.market_id);
    if (!ct || String(t.exit_timestamp) === ct) continue;
    if (t.harvested_at == null) t.harvested_at = t.exit_timestamp;   // preserve the old value
    t.exit_timestamp = ct;
  }
  const tmp = STATE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(st));
  fs.renameSync(tmp, STATE);
  console.log('state.json rewritten (' + plan.length + ' rows); backup at state.backup.exit-times.json');

  console.log('restarting the mirror...');
  try { execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', kctl, 'mirror', 'start'], { stdio: 'inherit' }); }
  catch (e) { console.error('restart FAILED - start it manually: ops/kctl.ps1 mirror start'); process.exit(4); }
  console.log('done. Verify with: node tools/reconcile.js');
})();
