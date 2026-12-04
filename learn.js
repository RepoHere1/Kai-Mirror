'use strict';
// ===========================================================================
// LEARN — the adaptive layer. Every trade is data; nothing is routine.
//
// Operator's order (2026-12-03): "upgrade the LEARNING ability... proper autopsy on every dry
// and live trade to LEARN more, let nothing be considered routine trading... make these two
// folders smarter... in perfect as possible prediction."
//
// WHAT THIS IS. A cell-level learner that reads every settled trade, keeps online statistics per
// (lane, side, price band), SHRINKS small samples toward the book's own average so a 6-trade cell
// can never masquerade as knowledge, and emits a policy file the servers consult BEFORE every
// entry - so the books adapt without a restart and without a human reading a table.
//
// THE THREE THINGS THAT KEEP IT HONEST
//   1. SHRINKAGE. A cell's expectancy is blended with the book mean using a pseudo-count
//      (SHRINK_K). With n=3 and a lucky start the blended number stays near the mean, so no
//      policy is ever built on a hot streak.
//   2. MIN_N. Nothing is denied or boosted below MIN_N settled trades in that cell. Below it the
//      verdict is 'learning' and the trade is ALLOWED - we cannot learn about a cell we refuse
//      to trade.
//   3. REVERSIBLE + AUDITED. The policy is JSON with a timestamp and the raw counts behind every
//      verdict. Any decision traces to n, expectancy and the shrinkage weight; deleting the file
//      restores the old behaviour.
//
// IT DOES NOT CLOSE LANES. It denies CELLS (a lane at one price band on one side) and boosts
// cells that pay. A lane with one bad cell keeps trading its good ones.
// ===========================================================================
const fs = require('fs');
const path = require('path');

const SHRINK_K = 20;      // pseudo-count pulling a cell toward the book mean
const MIN_N = 40;         // no verdict below this many settled trades in the cell
const MIN_N_BOOST = 60;   // boosts need more evidence than denials - money at stake
const T_DENY = -1.5;      // deny only when the shrunk expectancy is clearly negative
const T_BOOST = 2.0;      // boost only when it is clearly positive

const net = t => Number(t.pnl_net != null ? t.pnl_net : t.pnl);
const ct = t => net(t) / Number(t.quantity);
const priceOf = t => Number(t.cost_basis) / Number(t.quantity);

// Price bands are 5c wide from 0.15 up: fine enough to catch a wall, coarse enough to fill.
function priceBand(p) {
  const x = Number(p);
  if (!Number.isFinite(x) || x <= 0) return 'na';
  // EPSILON: 0.15 / 0.05 is 2.9999999999999996 in binary floating point, so a bare floor() put
  // 0.15 into the 0.10-0.15 band. One tick of slack keeps the boundaries where a human expects.
  const lo = Math.max(0, Math.min(0.95, Math.floor(x / 0.05 + 1e-9) * 0.05));
  return lo.toFixed(2) + '-' + (lo + 0.05).toFixed(2);
}
const cellKey = t => [String(t.strategy || '?'), String(t.side || '?'), priceBand(priceOf(t))].join('|');

// Online statistics: mean and sum of squares, so variance / t come out without storing rows.
function emptyCell() { return { n: 0, sum: 0, sumSq: 0, wins: 0, usd: 0, firstAt: null, lastAt: null }; }
function addTo(c, t) {
  const x = ct(t);
  if (!Number.isFinite(x)) return;
  c.n += 1; c.sum += x; c.sumSq += x * x;
  if (x > 0) c.wins += 1;
  c.usd += net(t);
  const at = String(t.opened || t.created_at || '');
  if (!c.firstAt || at < c.firstAt) c.firstAt = at;
  if (!c.lastAt || at > c.lastAt) c.lastAt = at;
}
function cellStats(c, prior) {
  if (!c || !c.n) return { n: 0, ev: 0, adj: prior, t: 0, wr: 0, usd: 0 };
  const mean = c.sum / c.n;
  const varr = c.n > 1 ? Math.max(0, (c.sumSq - c.n * mean * mean) / (c.n - 1)) : 0;
  const se = varr > 0 ? Math.sqrt(varr / c.n) : 0;
  const adj = (c.sum + SHRINK_K * prior) / (c.n + SHRINK_K);
  const t = se > 0 ? mean / se : 0;
  return { n: c.n, ev: mean, adj, t, wr: 100 * c.wins / c.n, usd: c.usd, firstAt: c.firstAt, lastAt: c.lastAt };
}

function decide(st) {
  if (!st || st.n < MIN_N) return 'learning';
  // ZERO-VARIANCE GUARD (2026-12-03, learned the hard way twice now): a series of identical
  // outcomes has se = 0, which makes t = 0 and would read as "no evidence" for the strongest
  // possible cell. Real settlements always vary, so identical rows mean synthetic/degenerate
  // data - refuse to act on it rather than boost or deny on a formula artefact.
  if (!(st.t !== 0)) return 'neutral';
  if (st.adj <= 0 && st.t <= T_DENY) return 'deny';
  if (st.n >= MIN_N_BOOST && st.adj > 0 && st.t >= T_BOOST) return 'boost';
  return 'neutral';
}

// Build the whole policy from settled rows.
function build(rows, opts) {
  const o = opts || {};
  const cells = {};
  let total = 0, cnt = 0;
  for (const t of rows) {
    if (!(Number(t.quantity) > 0)) continue;
    if (t.pnl == null && t.pnl_net == null) continue;
    const k = cellKey(t);
    (cells[k] = cells[k] || emptyCell());
    addTo(cells[k], t);
    total += ct(t); cnt++;
  }
  const prior = cnt ? total / cnt : 0;

  const out = {};
  const deny = [], boost = [];
  for (const k of Object.keys(cells)) {
    const st = cellStats(cells[k], prior);
    const verdict = decide(st);
    out[k] = {
      n: st.n,
      ev: Number((st.ev * 100).toFixed(3)),
      adj: Number((st.adj * 100).toFixed(3)),
      t: Number(st.t.toFixed(2)),
      wr: Number(st.wr.toFixed(1)),
      usd: Number(st.usd.toFixed(2)),
      verdict,
    };
    if (verdict === 'deny') deny.push(k);
    if (verdict === 'boost') boost.push(k);
  }
  return {
    at: new Date().toISOString(),
    source: o.source || 'book',
    rows: cnt,
    prior_cpt: Number((prior * 100).toFixed(3)),
    params: { SHRINK_K, MIN_N, MIN_N_BOOST, T_DENY, T_BOOST },
    deny, boost, cells: out,
  };
}

// CALIBRATION — how good are the model's claimed probabilities? Brier score plus a bucketed
// curve. This is the "is the prediction actually predictive" instrument, and the reason every
// trade is recorded rather than treated as routine.
function calibration(rows) {
  const withFair = rows.filter(t => t.fair_at_entry != null && Number(t.quantity) > 0);
  if (!withFair.length) return { n: 0 };
  let brier = 0;
  const buckets = {};
  for (const t of withFair) {
    const p = Number(t.fair_at_entry);
    const won = net(t) > 0 ? 1 : 0;
    brier += (p - won) * (p - won);
    const b = (Math.floor(p * 10) / 10).toFixed(1);
    (buckets[b] = buckets[b] || { n: 0, wins: 0, p: 0 });
    buckets[b].n++; buckets[b].wins += won; buckets[b].p += p;
  }
  const curve = {};
  for (const b of Object.keys(buckets).sort()) {
    const c = buckets[b];
    curve[b] = {
      n: c.n,
      claimed: Number((100 * c.p / c.n).toFixed(1)),
      realized: Number((100 * c.wins / c.n).toFixed(1)),
      gap: Number((100 * (c.wins - c.p) / c.n).toFixed(1)),
    };
  }
  return { n: withFair.length, brier: Number((brier / withFair.length).toFixed(4)), curve };
}

// ---- persistence -----------------------------------------------------------
function ensureDir(dir) { if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true }); }
function writePolicy(dir, policy) {
  ensureDir(dir);
  const f = path.join(dir, 'policy.json');
  fs.writeFileSync(f, JSON.stringify(policy, null, 1));
  return f;
}
// Servers call this per entry; mtime-cached so it costs a stat() per tick, not a read.
let _cache = { at: 0, policy: null, file: null };
function loadPolicy(file) {
  try {
    const st = fs.statSync(file);
    if (_cache.file === file && _cache.policy && st.mtimeMs === _cache.at) return _cache.policy;
    _cache = { at: st.mtimeMs, policy: JSON.parse(fs.readFileSync(file, 'utf8')), file };
    return _cache.policy;
  } catch (e) { return null; }
}
// The server-side question: may this candidate trade, and should it be boosted?
function consult(policy, lane, side, price) {
  if (!policy) return { allow: true, boost: false, why: 'no policy' };
  const k = [String(lane), String(side), priceBand(price)].join('|');
  const c = policy.cells && policy.cells[k];
  if (!c) return { allow: true, boost: false, why: 'unknown cell', key: k };
  if (c.verdict === 'deny') return { allow: false, boost: false, why: 'learn: cell denied (n=' + c.n + ', adj=' + c.adj + 'c)', key: k, cell: c };
  return { allow: true, boost: c.verdict === 'boost', why: 'learn: ' + c.verdict, key: k, cell: c };
}

module.exports = {
  SHRINK_K, MIN_N, MIN_N_BOOST, T_DENY, T_BOOST,
  priceBand, cellKey, emptyCell, addTo, cellStats, decide, build, calibration,
  ensureDir, writePolicy, loadPolicy, consult,
};

