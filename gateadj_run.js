'use strict';
// GATEADJ CLI — the loop around gateadj.js (stats) and the settled ledger (truth).
//
//   node gateadj_run.js open  --id cooldown8 --hypothesis "8s re-entry adds trades without losing edge" --expect up --knobs "entry_cooldown_sec=8" --before "entry_cooldown_sec=30"
//   node gateadj_run.js eval  --id cooldown8        (or --all)
//   node gateadj_run.js report
//   node gateadj_run.js curve                       (learn curve, all in-scope trades)
//   node gateadj_run.js null --key strategy         (sterility: is the best lane real?)
//   node gateadj_run.js claim --id no-72-90 --claim "buying NO at 0.72-0.90 is the engine" --where '{"entry_price":{"gte":0.72,"lte":0.90},"side":"NO"}'
//   node gateadj_run.js claim --eval --id no-72-90
//   node gateadj_run.js watch --every 900           (continuous: eval all, append history)
const fs = require('fs');
const path = require('path');
const G = require('./gateadj');

const DIR = __dirname;
const DATA = G.DATA;
const F = G.F;
const DB = path.join(DIR, 'trading.db');

function ensure() {
  if (!fs.existsSync(DATA)) fs.mkdirSync(DATA);
  if (!fs.existsSync(F.exp)) fs.writeFileSync(F.exp, '[]');
  if (!fs.existsSync(F.claims)) fs.writeFileSync(F.claims, '[]');
  if (!fs.existsSync(F.hist)) fs.writeFileSync(F.hist, '');
}
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { return d; } };
const writeJson = (f, o) => fs.writeFileSync(f, JSON.stringify(o, null, 2));
const nowIso = () => new Date().toISOString();

function arg(name, dflt) {
  const i = process.argv.indexOf('--' + name);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith('--') ? process.argv[i + 1] : dflt;
}
const has = name => process.argv.includes('--' + name);

function kv(s) {
  const o = {};
  for (const part of String(s || '').split(',')) {
    const m = part.match(/^\s*([A-Za-z0-9_.]+)\s*=\s*(.+?)\s*$/);
    if (m) o[m[1]] = m[2];
  }
  return o;
}

function allTrades() {
  return new Promise((resolve, reject) => {
    const sqlite3 = require(path.join(DIR, 'node_modules', 'sqlite3'));
    const db = new sqlite3.Database(DB, sqlite3.OPEN_READONLY);
    db.all('SELECT * FROM trades WHERE quantity > 0 ORDER BY created_at ASC', (e, rows) => {
      try { db.close(); } catch (x) { }
      if (e) return reject(e);
      resolve(rows || []);
    });
  });
}

const norm = s => String(s || '').replace(' ', 'T') + (String(s || '').endsWith('Z') ? '' : 'Z');
function inScope(rows, exclude) {
  const ex = new Set(exclude && exclude.length ? exclude : G.EXCLUDE_DEFAULT);
  return rows.filter(t => !ex.has(String(t.strategy || '')));
}
const since = (rows, iso) => rows.filter(t => norm(t.created_at) > iso);

const pct = x => (x * 100).toFixed(2).padStart(7);
const line = (label, s) => label.padEnd(24) + ' n=' + String(s.n).padStart(4) +
  '  wr=' + s.wr.toFixed(1).padStart(5) + '%  ' + pct(s.mean) + ' c/ct  t=' + s.t.toFixed(2).padStart(6);

function countToday() {
  const d = nowIso().slice(0, 10);
  return readJson(F.exp, []).filter(e => String(e.opened_at).slice(0, 10) === d).length;
}
function logHist(o) { ensure(); fs.appendFileSync(F.hist, JSON.stringify(o) + '\n'); }


// ---------------------------------------------------------------------------
async function cmdOpen() {
  ensure();
  const id = arg('id');
  if (!id) throw new Error('--id required');
  const experiments = readJson(F.exp, []);
  if (experiments.some(e => e.id === id)) throw new Error('experiment already registered: ' + id);
  // --at backdates a pre-registration to the moment the knob was flipped. Baseline is then
  // computed from the trades settled BEFORE that instant, so a same-day backfill is still
  // an honest before/after and not a retro-fit to the data it will be judged on.
  const at = arg('at', nowIso());
  const all = inScope(await allTrades());
  const baseRows = since(all, at).length ? all.filter(t => norm(t.created_at) <= at) : all;
  const base = G.stats(baseRows);
  const rec = {
    id,
    opened_at: at,
    registered_at: nowIso(),
    hypothesis: arg('hypothesis', '(none given - this is not a pre-registration)'),
    expect: arg('expect', 'up'),
    knobs: kv(arg('knobs', '')),
    before: kv(arg('before', '')),
    note: arg('note', ''),
    baseline: { n: base.n, cpt: base.mean, wr: base.wr, t: base.t },
    status: 'open',
    evals: [],
  };
  experiments.push(rec);
  writeJson(F.exp, experiments);
  console.log('PRE-REGISTERED ' + id + (at !== rec.registered_at ? '  (backdated to ' + at + ')' : ''));
  console.log('  hypothesis : ' + rec.hypothesis);
  console.log('  expect     : ' + rec.expect);
  console.log('  knobs      : ' + JSON.stringify(rec.knobs));
  console.log('  baseline   : ' + line('before this change', base).trim());
  console.log('  NOTE: eval only counts trades settled AFTER ' + at);
}

async function evalOne(rec, rows) {
  const after = since(rows, rec.opened_at);
  const s = G.stats(after);
  const sp = G.splitHalf(after);
  const d = G.decide(s, { split: sp, testsToday: countToday() });
  const delta = s.n ? s.mean - rec.baseline.cpt : 0;
  const out = {
    at: nowIso(), id: rec.id, n: s.n, cpt: s.mean, wr: s.wr, t: s.t,
    verdict: d.verdict, bar: d.bar,
    halves: { h1: sp.h1.mean, h2: sp.h2.mean, agree: sp.agree },
    delta_vs_baseline: delta,
  };
  rec.evals = rec.evals || [];
  rec.evals.push(out);
  rec.last_eval = out;
  if (d.verdict === 'confirm' || d.verdict === 'refute') rec.status = d.verdict;
  console.log(line(rec.id + ' (since open)', s));
  console.log('  halves: ' + pct(sp.h1.mean).trim() + ' / ' + pct(sp.h2.mean).trim() +
    (sp.agree ? '  agree' : '  DISAGREE') +
    '   baseline ' + pct(rec.baseline.cpt).trim() +
    '   delta ' + (delta >= 0 ? '+' : '') + (delta * 100).toFixed(2) + 'c');
  console.log('  VERDICT: ' + d.verdict.toUpperCase() +
    (d.verdict === 'insufficient' ? '  (need ' + d.need + ' more settled trades)' : '') +
    (d.why ? '  [' + d.why + ']' : ''));
  logHist(out);
  return out;
}

async function cmdEval() {
  ensure();
  const rows = inScope(await allTrades());
  const experiments = readJson(F.exp, []);
  const id = arg('id');
  const targets = (has('all') || !id) ? experiments.filter(e => e.status === 'open') : experiments.filter(e => e.id === id);
  if (!targets.length) { console.log('nothing to evaluate'); return; }
  for (const rec of targets) { console.log(''); await evalOne(rec, rows); }
  writeJson(F.exp, experiments);
}

function cmdReport() {
  ensure();
  const experiments = readJson(F.exp, []);
  console.log('GATEADJ — experiments (newest last)');
  if (!experiments.length) {
    console.log('  (none registered yet)');
  } else {
    for (const e of experiments) {
      const L = e.last_eval;
      console.log('  ' + e.id.padEnd(22) + ' ' + String(e.status).padEnd(9) +
        (L ? ('n=' + String(L.n).padStart(4) + '  ' + pct(L.cpt) + ' c/ct  t=' + L.t.toFixed(2).padStart(6) + '  ' + L.verdict) : 'not yet evaluated') +
        (L && L.halves && !L.halves.agree ? '  halves DISAGREE' : ''));
    }
  }
  // The claims register prints whether or not an experiment is open: on a book with no
  // experiments yet (LIVE), the register is the whole point of running `report`.
  const claims = readJson(F.claims, []);
  if (claims.length) {
    console.log('  -- absurdity register (' + claims.length + ' hypotheses) --');
    for (const c of claims) {
      const last = (c.verdicts && c.verdicts.length) ? c.verdicts[c.verdicts.length - 1] : null;
      console.log('  ' + c.id.padEnd(22) + (last
        ? ('n=' + String(last.n).padStart(4) + '  ' + pct(last.cpt) + ' c/ct  ' + last.verdict)
        : 'not yet judged') + '   ' + String(c.claim || '').slice(0, 70));
    }
  }
}

async function cmdCurve() {
  const rows = inScope(await allTrades());
  const blocks = G.curve(rows);
  console.log('GATEADJ — learn curve (in-scope settled trades, blocks of ' + G.RULES.BLOCK + ')');
  for (const b of blocks) console.log('  block ' + String(b.block).padStart(2) + '  n=' + String(b.n).padStart(3) + '  ' + pct(b.cpt) + ' c/ct  wr=' + b.wr.toFixed(1) + '%  t=' + b.t.toFixed(2));
  const am = a => a.length ? a.reduce((x, y) => x + y.cpt, 0) / a.length : 0;
  const early = am(blocks.slice(0, 2)), late = am(blocks.slice(-2));
  const verdict = (early <= 0 && late > 0) ? '(IMPROVING: turned positive)'
    : (early > 0 && late <= 0) ? '(REVERSED: the early edge is gone)'
      : (early > 0 && late > 0) ? (late >= early * 0.6 ? '(holding)' : '(decaying towards zero)')
        : '(still negative - nothing learned yet)';
  console.log('  early blocks ' + pct(early).trim() + '  ->  latest blocks ' + pct(late).trim() + '   ' + verdict);
}

async function cmdNull() {
  const key = arg('key', 'strategy');
  const rows = inScope(await allTrades());
  const r = G.permuteBestGroup(rows, key, { minN: Number(arg('minn', '25')), iters: Number(arg('iters', '400')) });
  console.log('GATEADJ — null test on "' + key + '"');
  if (r.p == null) { console.log('  ' + (r.note || 'no result')); return; }
  console.log('  best group by luck: ' + pct(r.nullMean).trim() + ' c/ct (mean of ' + r.iters + ' shuffles)');
  console.log('  observed best      : ' + pct(r.observed.best).trim() + ' c/ct  (' + r.observed.who + ', n=' + r.observed.n + ')');
  console.log('  p = ' + r.p.toFixed(3) + '  -> ' + (r.p <= 0.05
    ? 'the label carries information'
    : 'INDISTINGUISHABLE FROM CHANCE - naming it is decoration, not evidence'));
}


// ---------------------------------------------------------------------------
// THE ABSURDITY REGISTER: a claim that "should not work" is registered with a
// mechanical filter and then judged by the same rules as everything else. This is
// the operator's instruction made operational - illogical ideas get TESTED, not
// dismissed, and not believed either.
// ---------------------------------------------------------------------------
function cmdClaim() {
  ensure();
  const claims = readJson(F.claims, []);
  const id = arg('id');
  if (has('eval')) {
    const c = claims.find(x => x.id === id);
    if (!c) throw new Error('no such claim: ' + id);
    return applyClaim(c);
  }
  const where = JSON.parse(arg('where', '{}'));
  if (claims.some(c => c.id === id)) throw new Error('claim already registered: ' + id);
  claims.push({ id, claim: arg('claim', ''), where, opened_at: nowIso(), verdicts: [] });
  writeJson(F.claims, claims);
  console.log('CLAIM REGISTERED ' + id + ': ' + arg('claim', ''));
  console.log('  filter: ' + JSON.stringify(where));
}

async function applyClaim(c) {
  const rows = await allTrades();
  const all = rows.filter(G.matcher(c.where));
  const s = G.stats(all);
  const sp = G.splitHalf(all);
  const d = G.decide(s, { split: sp, testsToday: countToday() });
  console.log('');
  console.log('CLAIM ' + c.id + ': ' + c.claim);
  console.log('  ' + line('matches', s));
  console.log('  halves: ' + pct(sp.h1.mean).trim() + ' / ' + pct(sp.h2.mean).trim() + (sp.agree ? '  agree' : '  DISAGREE'));
  console.log('  VERDICT: ' + d.verdict.toUpperCase() + (d.why ? '  [' + d.why + ']' : '') +
    (d.verdict === 'insufficient' ? '  (need ' + d.need + ' more)' : ''));
  console.log('  -> ' + (s.mean > 0 ? 'the moronic thing PAYS so far' : 'the moronic thing does NOT pay'));
  c.verdicts = c.verdicts || [];
  c.verdicts.push({ at: nowIso(), n: s.n, cpt: s.mean, t: s.t, verdict: d.verdict });
  const claims = readJson(F.claims, []);
  const i = claims.findIndex(x => x.id === c.id);
  if (i >= 0) { claims[i] = c; writeJson(F.claims, claims); }
  logHist({ at: nowIso(), claim: c.id, n: s.n, cpt: s.mean, t: s.t, verdict: d.verdict });
}

// ---------------------------------------------------------------------------
// AUTOPSY: the molecule breakdown of every settled trade - winners get one whether
// or not they belong to a live lane, because the operator wants the truth even when
// the truth comes from a lane we would rather not credit.
// ---------------------------------------------------------------------------
async function cmdAutopsy() {
  const A = require('./autopsy.js');
  ensure();
  const all = await allTrades();
  const lab = inScope(all);

  function report(rows, title) {
    const s = A.summarize(rows);
    console.log('\n' + title);
    console.log('  settled ' + s.trades + '   winners ' + s.winners +
      '   identity closed ' + s.identity_ok + '/' + s.identity_checked);
    if (s.winner_atoms) {
      const w = s.winner_atoms;
      console.log('  WINNER ATOMS (per contract): gross ' + w.mean_gross_ct.toFixed(3) +
        ' = claim-edge ' + w.mean_claim_edge.toFixed(3) + ' + outcome ' + w.mean_outcome.toFixed(3) +
        '   [' + w.settled_winners + '/' + s.winners + ' held to settlement]');
      console.log('  concession extracted from counterparties: $' + w.concession_usd.toFixed(2) +
        '   (fee not booked on ' + w.fee_missing + ' of ' + s.winners + ' winners -> net is an upper bound there)');
    }
    console.log('  class           n     wr      gross    net   concession$  share claimed');
    for (const k of ['CONCESSION', 'RISK_PREMIUM', 'LUCK_LONGSHOT', 'UNKNOWN']) {
      const c = s.by_class[k];
      if (!c) continue;
      console.log('  ' + k.padEnd(13) + String(c.n).padStart(5) + '  ' + c.wr.toFixed(1).padStart(5) + '%  ' +
        c.gross_ct.toFixed(3).padStart(7) + ' ' + c.net_ct.toFixed(3).padStart(7) + '  ' +
        c.concession_usd.toFixed(2).padStart(11) + '  ' +
        (c.mean_share == null ? '   -' : (100 * c.mean_share).toFixed(0) + '%'));
    }
    // Fair band x class: the molecule grid.
    console.log('  band    n     wr      net   mean concession');
    for (const b of ['HIGH', 'MID', 'LOW', 'UNK']) {
      const g = s.by_band[b];
      if (!g) continue;
      console.log('  ' + b.padEnd(6) + String(g.n).padStart(5) + '  ' + g.wr.toFixed(1).padStart(5) + '%  ' +
        g.net_ct.toFixed(3).padStart(7) + '  $' + g.concession_usd.toFixed(2).padStart(9));
    }
    return s;
  }

  const sAll = report(all, 'AUTOPSY - EVERY settled trade (all lanes, all subsystems)');
  const sLab = report(lab, 'AUTOPSY - lab scope (dead subsystems excluded)');

  // Persist one line per settled trade, append-only and idempotent by trade id.
  const file = path.join(DATA, 'autopsies.jsonl');
  const seen = new Set();
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      if (!line.trim()) continue;
      try { seen.add(JSON.parse(line).id); } catch (e) { }
    }
  }
  let added = 0;
  const buf = [];
  for (const t of all) {
    const m = A.molecule(t);
    if (!m || seen.has(m.id)) continue;
    buf.push(JSON.stringify(m));
    added++;
  }
  if (buf.length) fs.appendFileSync(file, buf.join('\n') + '\n');
  console.log('\n  autopsies appended: ' + added + '  (ledger ' + path.basename(file) + ')');

  // The verdict that matters: does the classification PREDICT anything?
  const byClass = sLab.by_class;
  const edge = byClass.EDGE, luck = byClass.LUCK;
  if (edge && luck) {
    console.log('\n  DOES THE CLASSIFIER PREDICT?  EDGE ' + edge.net_ct.toFixed(2) +
      ' c/ct net (n=' + edge.n + ') vs LUCK ' + luck.net_ct.toFixed(2) + ' c/ct net (n=' + luck.n + ')');
    console.log('  -> ' + (edge.net_ct > luck.net_ct
      ? 'yes: trades where we took a concession outperform trades where we were simply right about a longshot'
      : 'NO: the concession is not buying anything - the "edge" label is decoration until it separates'));
  }
  return sAll;
}

// CONTINUOUS: evaluates every open experiment on an interval and appends history,
// so the ledger accumulates its own audit trail whether or not anyone is watching.
async function cmdWatch() {
  const every = Number(arg('every', '900')) * 1000;
  console.log('GATEADJ watch: evaluating open experiments every ' + (every / 1000) + 's. Ctrl+C to stop.');
  for (; ;) {
    try { await cmdEval(); } catch (e) { console.error('eval error: ' + e.message); }
    await new Promise(r => setTimeout(r, every));
  }
}

(async () => {
  ensure();
  const cmd = process.argv[2];
  if (cmd === 'open') return cmdOpen();
  if (cmd === 'eval') return cmdEval();
  if (cmd === 'report') return cmdReport();
  if (cmd === 'curve') return cmdCurve();
  if (cmd === 'null') return cmdNull();
  if (cmd === 'autopsy') return cmdAutopsy();
  if (cmd === 'claim') return cmdClaim();
  if (cmd === 'watch') return cmdWatch();
  console.log('usage: node gateadj_run.js open|eval|report|curve|null|claim|watch [args]');
})().catch(e => { console.error('GATEADJ ERROR: ' + e.message); process.exit(1); });
