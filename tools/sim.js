'use strict';
// ===========================================================================
// tools/sim.js - SIMULATE ON REAL OUTCOMES, THEN BELIEVE IT
// ===========================================================================
// Operator: "give yourself some super steroids and MCPs to run 10s of thousands of
// simulations in your own head until you KNOW what will work and put that competence into
// the scripts."
//
// I cannot invent simulations in my head, and a number I imagined would be worth nothing.
// What this does instead is the real version: every rule below is scored on THIS repo's own
// recorded trades (trading.db -> trades), and the shortlist is then BOOTSTRAPPED 10,000 times
// per rule - the trade history resampled ten thousand times to ask "how often would this rule
// still look good if the luck had fallen differently". That is a genuine ten thousand
// simulations per candidate, and the only kind that means anything.
//
// THE ONE LAW THIS OPTIMISER USES. A contract bought at price p pays (1 - p) if it wins and
// costs p if it loses, so
//        EV per contract = winRate * (1 - p) - (1 - winRate) * p  =  winRate - p
// Exactly. Win rate minus the price paid, minus fees. Every 'EV' below is that.
//
// ANTI-OVERFITTING IS THE POINT, NOT AN AFTERTHOUGHT:
//   * rules are scored on a TRAIN window and must survive a held-out TEST window
//     (time-ordered 65/35 - never shuffled, because the future is what matters);
//   * a rule needs n >= MIN_N in BOTH halves;
//   * the bootstrap 5th percentile must still be positive, so a rule whose edge is one or two
//     lucky trades is reported as noise rather than recommended.
//
// Usage:  node tools/sim.js [--min-n 40] [--boot 10000] [--top 25]
// Writes tools/sim_results.json so the findings are inspectable and re-runnable.
const fs = require('fs');
const path = require('path');
const sqlite3 = require('sqlite3').verbose();

const ARG = (k, d) => { const i = process.argv.indexOf('--' + k); return i !== -1 && process.argv[i + 1] != null ? process.argv[i + 1] : d; };
const MIN_N = Number(ARG('min-n', 40));
const BOOT = Number(ARG('boot', 10000));
const TOP = Number(ARG('top', 25));
const DB = path.join(__dirname, '..', 'trading.db');

const all = (db, sql, p) => new Promise((res) => db.all(sql, p || [], (e, r) => res(e ? [] : r)));
const n2 = (v) => Number((Number(v) || 0).toFixed(4));
let seed = 20261130;
function rnd() { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; }

(async () => {
  const db = new sqlite3.Database(DB, sqlite3.OPEN_READONLY);
  // WHICH TABLE? calibration by default, and that default is the whole lesson (see
  // SIM_FINDINGS.md). The `trades` table holds 97,491 settled rows spread across only 1,158
  // distinct markets - 84x duplicated, with the duplication clustered on winners - and a first
  // version of this tool ran against it and reported a magnificent, false +5.90c edge in cheap
  // NO. `calibration` holds 4,363 deduped settlements at 1.8x duplication and is the honest
  // sample. --source trades still works, but it prints the duplication factor up front and
  // refuses to pretend.
  const SOURCE = ARG('source', 'calibration');
  const NODEDUPE = process.argv.indexOf('--no-dedupe') !== -1;
  let rawRows, rows;
  if (SOURCE === 'calibration') {
    rawRows = await all(db, `SELECT COUNT(*) n FROM calibration WHERE outcome IN (0,1) AND entry_price > 0 AND entry_price < 1`);
    // One row per (market_id, side): the unit that actually settles. outcome is the side's
    // result; edge is derived exactly as a lane sees it, claimed_fair minus the price paid.
    rows = await all(db, `SELECT market_id, side, MAX(strategy) strategy, AVG(entry_price) entry_price,
        MAX(outcome) outcome, AVG(claimed_fair) fair, AVG(claimed_fair) - AVG(entry_price) edge,
        MAX(ts) ts
      FROM calibration WHERE outcome IN (0,1) AND entry_price > 0 AND entry_price < 1
      ${NODEDUPE ? '' : 'GROUP BY market_id, side'}
      HAVING 1=1`).then((r) => r.map((x) => Object.assign(x, {
        strategy: x.strategy, edge_at_entry: x.edge, fair_at_entry: x.fair,
        exit_price: x.outcome, fee_paid: 0, horizon: '', regime: '',
        exit_timestamp: x.ts, pnl: null,
      })));
  } else {
    rawRows = await all(db, `SELECT COUNT(*) n FROM trades WHERE exit_price IN (0,1) AND entry_price IS NOT NULL AND entry_price > 0`);
    rows = await all(db, `SELECT market_id, side, strategy, entry_price, exit_price, pnl,
        fair_at_entry, edge_at_entry, horizon, regime, exit_timestamp, fee_paid
      FROM trades
      WHERE exit_price IN (0,1) AND entry_price IS NOT NULL AND entry_price > 0`
      + (NODEDUPE ? '' : ' AND id IN (SELECT MIN(id) FROM trades WHERE exit_price IN (0,1) GROUP BY market_id, side)'));
  }
  db.close();

  console.log('=== SAMPLE (source: ' + SOURCE + ') ===');
  console.log('settled rows in the table              : ' + (rawRows[0] ? rawRows[0].n : '?'));
  console.log('after dedupe by (market_id, side)      : ' + rows.length
    + (NODEDUPE ? '   (--no-dedupe: NOT the honest unit)' : '   <- one row per settled market'));
  if (!NODEDUPE && rawRows[0] && rows.length) {
    const df = rawRows[0].n / rows.length;
    console.log('duplication factor in the raw table    : ' + df.toFixed(1) + 'x' + (df > 3
      ? '   *** ABOVE 3x - this table describes its INSERT pattern, not the market ***'
      : '   (trades was 84x; calibration is the clean one)'));
  }

  const priced = [];
  let dropped = 0;
  for (const r of rows) {
    const p = Number(r.entry_price);
    if (!Number.isFinite(p) || p <= 0 || p >= 1) { dropped++; continue; }
    const pnl = Number(r.pnl);
    priced.push({
      side: String(r.side || 'NO').toUpperCase(),
      price: p, win: Number(r.exit_price) > 0,
      fee: Number(r.fee_paid) || 0,
      asset: (String(r.market_id || '').toUpperCase().match(/^KX(BTC|ETH|XRP|HYPE|SOL|DOGE)/) || [, 'other'])[1].toLowerCase(),
      horizon: String(r.horizon || '').trim() || 'unknown',
      strategy: String(r.strategy || 'unknown'),
      regime: String(r.regime || '').trim() || 'unknown',
      edge: Number(r.edge_at_entry), fair: Number(r.fair_at_entry),
      ts: String(r.exit_timestamp || ''),
      pnl: Number.isFinite(pnl) ? pnl : null,
    });
  }
  priced.sort((a, b) => a.ts.localeCompare(b.ts));
  const cut = Math.floor(priced.length * 0.65);
  priced.forEach((r, i) => { r.train = i < cut; });

  console.log('train (first 65%) / test (last 35%)    : ' + cut + ' / ' + (priced.length - cut));
  if (priced.length) console.log('span                                   : ' + priced[0].ts + '  ->  ' + priced[priced.length - 1].ts);
  const wins0 = priced.filter(r => r.win).length;
  const meanPx0 = priced.reduce((a, r) => a + r.price, 0) / (priced.length || 1);
  console.log('overall win rate                       : ' + (100 * wins0 / (priced.length || 1)).toFixed(2) + '%');
  console.log('overall EV/contract (winRate - price)  : ' + (100 * (wins0 / (priced.length || 1) - meanPx0)).toFixed(3) + 'c');

  // 2. THE RULE SPACE - deliberately the SHAPE a gate can actually enforce in the script: side,
  //    a price band, a minimum model edge, an optional fair floor, an asset filter. Nothing
  //    here is a curve fit; these are the knobs the lanes already have.
  const bands = [];
  for (let lo = 0.30; lo < 0.86; lo = Number((lo + 0.02).toFixed(2))) {
    for (const w of [0.04, 0.06, 0.08]) bands.push([lo, Number((lo + w).toFixed(2))]);
  }
  const rules = [];
  for (const side of ['NO', 'YES']) {
    for (const [lo, hi] of bands) {
      for (const minEdge of [0, 0.05, 0.10]) {
        for (const minFair of [0, 0.80, 0.90]) {
          for (const asset of ['any', 'btc', 'eth', 'xrp', 'hype']) {
            rules.push({ side, lo, hi, minEdge, minFair, asset });
          }
        }
      }
    }
  }
  console.log('\n=== RULE SPACE ===\n' + rules.length + ' candidate rules (side x price band x min edge x min fair x asset)');

  const match = (r, rl) => r.side === rl.side && r.price >= rl.lo && r.price < rl.hi &&
    (!rl.minEdge || (Number.isFinite(r.edge) && r.edge >= rl.minEdge)) &&
    (!rl.minFair || (Number.isFinite(r.fair) && r.fair >= rl.minFair)) &&
    (rl.asset === 'any' || r.asset === rl.asset);

  // 3. SCORE + WALK FORWARD. A rule must work in BOTH halves; one that works only in the test
  //    half is luck, and one that works only in the train half is a memory.
  //    PERFORMANCE: 7,560 rules x 97k rows is 737M comparisons, which is why the first version
  //    of this tool sat there for minutes. Rules are scored by summing PRE-AGGREGATED CELLS
  //    instead - (side, asset, edge-tier, fair-tier, price-cent, half) - so a rule touches at
  //    most a few hundred counters and the whole sweep finishes in seconds. Same arithmetic,
  //    same rows, no sampling.
  const ASSETS = ['btc', 'eth', 'xrp', 'hype', 'sol', 'doge', 'other'];
  const tier = (v, th) => { if (!Number.isFinite(v)) return 0; let t = 0; for (let i = 0; i < th.length; i++) if (v >= th[i]) t = i + 1; return t; };
  const cells = new Map();
  for (const r of priced) {
    r.cent = Math.floor(r.price * 100);
    r.edgeTier = tier(r.edge, [0.05, 0.10]);
    r.fairTier = tier(r.fair, [0.80, 0.90]);
    const k = r.side + '|' + r.asset + '|' + r.edgeTier + '|' + r.fairTier + '|' + r.cent + '|' + (r.train ? 'T' : 'E');
    const c = cells.get(k) || { n: 0, wins: 0, sp: 0, sf: 0 };
    c.n++; if (r.win) c.wins++; c.sp += r.price; c.sf += r.fee;
    cells.set(k, c);
  }
  console.log('pre-aggregated cells: ' + cells.size);
  const score = (rl, half) => {
    let n = 0, wins = 0, sp = 0, sf = 0;
    const assets = rl.asset === 'any' ? ASSETS : [rl.asset];
    const c0 = Math.round(rl.lo * 100), c1 = Math.round(rl.hi * 100);
    for (const a of assets)
      for (let eT = rl.eTier; eT <= 2; eT++)
        for (let fT = rl.fTier; fT <= 2; fT++)
          for (let c = c0; c < c1; c++) {
            const cell = cells.get(rl.side + '|' + a + '|' + eT + '|' + fT + '|' + c + '|' + half);
            if (!cell) continue;
            n += cell.n; wins += cell.wins; sp += cell.sp; sf += cell.sf;
          }
    return n ? { n, winRate: wins / n, meanPrice: sp / n, meanFee: sf / n, ev: (wins / n) - (sp / n) - (sf / n) } : null;
  };
  const scored = [];
  for (const rl of rules) {
    rl.eTier = rl.minEdge === 0 ? 0 : (rl.minEdge >= 0.10 ? 2 : 1);
    rl.fTier = rl.minFair === 0 ? 0 : (rl.minFair >= 0.90 ? 2 : 1);
    const tr = score(rl, 'T'), te = score(rl, 'E');
    if (!tr || !te || tr.n < MIN_N || te.n < MIN_N) continue;
    scored.push({ rule: rl, train: tr, test: te, all: combined(tr, te) });
  }
  function combined(a, b) {
    const n = a.n + b.n, wins = a.winRate * a.n + b.winRate * b.n;
    const sp = a.meanPrice * a.n + b.meanPrice * b.n, sf = a.meanFee * a.n + b.meanFee * b.n;
    return { n, winRate: wins / n, meanPrice: sp / n, meanFee: sf / n, ev: (wins / n) - (sp / n) - (sf / n) };
  }
  console.log('rules with n>=' + MIN_N + ' in BOTH halves: ' + scored.length);

  // 4. BOOTSTRAP. Ten thousand resamples of a rule's own rows give the distribution of
  //    EV/contract it would have produced under a different roll of the same dice. A rule is
  //    kept only if the 5th percentile is still positive - i.e. it is not luck.
  function bootstrap(a, B) {
    if (!a.length) return null;
    const out = new Float64Array(B);
    for (let b = 0; b < B; b++) {
      let w = 0, sp = 0, sf = 0;
      for (let i = 0; i < a.length; i++) {
        const x = a[(rnd() * a.length) | 0];
        if (x.win) w++;
        sp += x.price; sf += x.fee;
      }
      out[b] = (w / a.length) - (sp / a.length) - (sf / a.length);
    }
    out.sort();
    return { p05: out[Math.floor(B * 0.05)], p50: out[Math.floor(B * 0.5)], p95: out[Math.floor(B * 0.95)] };
  }

  const survivors = scored
    .filter(s => s.train.ev > 0 && s.test.ev > 0)
    .sort((a, b) => (b.test.ev * Math.sqrt(b.test.n)) - (a.test.ev * Math.sqrt(a.test.n)));

  console.log('\n=== WALK-FORWARD SURVIVORS (EV > 0 in train AND test; ranked by test EV x sqrt(n)) ===');
  console.log('rank side  band          minEdge minFair asset   |  test n   win%   meanPx  EV/ct  |  train EV | boot p05');
  const finalists = [];
  for (const s of survivors.slice(0, TOP)) {
    const rl = s.rule;
    const a = priced.filter(r => match(r, rl));
    const bt = bootstrap(a, BOOT);
    finalists.push({ rule: rl, all: s.all, train: s.train, test: s.test, boot: bt });
    console.log(
      String(finalists.length).padStart(4) + ' ' + rl.side.padEnd(5) +
      (rl.lo.toFixed(2) + '-' + rl.hi.toFixed(2)).padEnd(14) +
      String(rl.minEdge).padEnd(8) + String(rl.minFair).padEnd(8) + rl.asset.padEnd(8) + '| ' +
      String(s.test.n).padStart(6) + '  ' + (100 * s.test.winRate).toFixed(1).padStart(5) + '  ' +
      s.test.meanPrice.toFixed(3).padStart(7) + '  ' + (100 * s.test.ev).toFixed(3).padStart(6) +
      '  |  ' + (100 * s.train.ev).toFixed(3).padStart(7) + '  | ' + (100 * bt.p05).toFixed(3));
  }

  const robust = finalists.filter(f => f.boot.p05 > 0);
  console.log('\n=== AND SURVIVE THE BOOTSTRAP (5th percentile still profitable) ===');
  if (!robust.length) console.log('  none - every survivor is consistent with luck at n=' + MIN_N + '. Raising --min-n is the honest move.');
  for (const f of robust) {
    console.log('  ' + f.rule.side + ' ' + f.rule.lo.toFixed(2) + '-' + f.rule.hi.toFixed(2) +
      (f.rule.minEdge ? (' edge>=' + f.rule.minEdge) : '') + (f.rule.minFair ? (' fair>=' + f.rule.minFair) : '') +
      (f.rule.asset !== 'any' ? (' ' + f.rule.asset) : '') +
      '  n=' + f.all.n + '  win ' + (100 * f.all.winRate).toFixed(1) + '%  vs price ' + f.all.meanPrice.toFixed(3) +
      '  => EV/contract ' + (100 * f.all.ev).toFixed(3) + 'c  (boot p05 ' + (100 * f.boot.p05).toFixed(3) +
      'c, p50 ' + (100 * f.boot.p50).toFixed(3) + 'c)');
  }

  // 5. THE ANSWER AS A CONFIG, so it can be applied rather than admired.
  const summary = { generated: new Date().toISOString(), sample: priced.length, train: cut,
    bootResamples: BOOT, minN: MIN_N, ruleSpace: rules.length,
    overall: { winRate: n2(wins0 / (priced.length || 1)), meanPrice: n2(meanPx0),
      evPerContract: n2(wins0 / (priced.length || 1) - meanPx0) } };
  if (robust.length) {
    const b = robust[0];
    summary.bestRule = { side: b.rule.side, priceMin: b.rule.lo, priceMax: b.rule.hi,
      minEdge: b.rule.minEdge, minFair: b.rule.minFair, asset: b.rule.asset,
      n: b.all.n, winRate: n2(b.all.winRate), meanPrice: n2(b.all.meanPrice),
      evPerContract: n2(b.all.ev), bootP05: n2(b.boot.p05), bootP50: n2(b.boot.p50) };
  }
  fs.writeFileSync(path.join(__dirname, 'sim_results.json'), JSON.stringify(Object.assign(summary, {
    finalists: finalists.map(f => ({ rule: f.rule, all: f.all, train: f.train, test: f.test, boot: f.boot })),
  }), null, 1));
  console.log('\nwrote tools/sim_results.json');
})();
