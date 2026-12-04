'use strict';
// ===========================================================================
// GATEADJ — the GATE ADJUSTMENT LEDGER & LOOP.
//
// Operator's order (2026-12-02): "call this thing something akin to adj-ing the
// gates and write it down so there is some continuous mechanism to analyze the
// experiments with the gates bars etc in dry here so we can get to spectacular
// results faster... you know not to do something statistically stupid so you will
// need a learn curve too so you can analyze seemingly moronic successes and
// sterilize the human out of it so even with illogical things that should not work
// we do them and analyze until the human stupidity to make absurd bets in
// prediction markets starts to make formulized sense to us."
//
// WHAT THIS IS. A pre-registration ledger for every gate/bar change in the DRY
// book, plus a mechanical court that decides, from settled outcomes alone,
// whether the change did anything. It exists because the expensive failure mode
// here is not a bad gate - it is a story told after the fact about a good run.
//
// THE THREE RULES THAT MAKE IT HONEST
//   1. PRE-REGISTER. `open` is run BEFORE the knob is flipped: hypothesis,
//      expected direction and baseline are recorded then, not later. A hypothesis
//      added after the data is a memory, not a prediction.
//   2. OUTCOMES ONLY. Verdicts come from settled trades (pnl/quantity, cents per
//      contract). No parameter, intention or lane name may justify itself; only
//      what the book paid out.
//   3. NULL FIRST. Before any "X works" claim is accepted, the same statistic is
//      recomputed with labels shuffled. If naming the group matters no more than
//      chance, the finding is a coincidence with a name attached - and it is
//      recorded as such. This is the "sterilize the human out of it" step.
//
// THE LEARN CURVE. `curve` reports expectancy per block of settled trades, so
// convergence (or its absence) is visible while it happens, and `decide` refuses
// to certify anything on fewer than MIN_N trades.
// ===========================================================================
const fs = require('fs');
const path = require('path');

const DIR = __dirname;
const DATA = path.join(DIR, 'gateadj');
const F = {
  exp: path.join(DATA, 'experiments.json'),
  claims: path.join(DATA, 'claims.json'),
  hist: path.join(DATA, 'history.jsonl'),
};

// ---------------------------------------------------------------------------
// PRE-REGISTERED DECISION RULES. Changing these is itself a gate change and must
// be pre-registered with `gateadj open`.
// ---------------------------------------------------------------------------
const RULES = Object.freeze({
  MIN_N: 30,            // below this, no verdict - ever
  T_CONFIRM: 2.0,       // |t| needed with <= MULTIPLE_TESTS hypotheses in flight
  T_CONFIRM_BUSY: 2.5,  // Bonferroni-ish: more hypotheses tested, higher bar
  MULTIPLE_TESTS: 5,
  BLOCK: 50,            // learn-curve block size (trades)
});

const EXCLUDE_DEFAULT = ['lottery', 'arb', 'whales', 'maker_harvester', 'all_no_markets'];
// Subsystems with a settled record against them, and setups the doctrine killed.
// Excluded from LAB aggregates so the lab cannot be flattered by a dead subsystem's
// lucky streak - but never deleted, so they stay auditable.


// ---------------------------------------------------------------------------
// STATS (pure - unit tested in gateadj.test.js; no I/O anywhere below)
// ---------------------------------------------------------------------------
function cpt(t) {
  // NET OF FEES (2026-12-03): the ledger now carries pnl_net for every row - new rows are
  // booked net by the FEE LAW, historical rows were backfilled with fee_est. Gross pnl is
  // still kept as the record of what the book believed at the time, but every statistic
  // here is quoted net, because a gross expectancy is not a number anyone can trade.
  if (t == null) return null;
  const pnl = (t.pnl_net != null) ? t.pnl_net : t.pnl;
  if (pnl == null || t.quantity == null) return null;
  const q = Number(t.quantity);
  const p = Number(pnl);
  if (!Number.isFinite(q) || q <= 0 || !Number.isFinite(p)) return null;
  return p / q;
}

function stats(rows) {
  const xs = [];
  for (const t of rows) { const c = cpt(t); if (c != null) xs.push(c); }
  const n = xs.length;
  if (!n) return { n: 0, mean: 0, sd: 0, se: 0, t: 0, wr: 0 };
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  let v = 0;
  for (const x of xs) v += (x - mean) * (x - mean);
  const sdRaw = n > 1 ? Math.sqrt(v / (n - 1)) : 0;
  // DEGENERATE VARIANCE (2026-12-02): a series of identical values sums its squared
  // deviations to floating-point dust, so sd came out ~1e-17 instead of 0 and t exploded
  // to 1.2e16 - infinite significance from zero information. Below this floor the
  // spread IS zero and there is no t statistic to report.
  const sd = sdRaw < Math.abs(mean) * 1e-9 ? 0 : sdRaw;
  const se = sd > 0 ? sd / Math.sqrt(n) : 0;
  const t = se > 0 ? mean / se : 0;
  const wr = 100 * xs.filter(x => x > 0).length / n;
  return { n, mean, sd, se, t, wr };
}

// Split-half by settlement order: the cheapest honest out-of-sample test there is.
function splitHalf(rows) {
  const mid = Math.floor(rows.length / 2);
  const h1 = stats(rows.slice(0, mid));
  const h2 = stats(rows.slice(mid));
  const agree = h1.n >= 10 && h2.n >= 10 && Math.sign(h1.mean) === Math.sign(h2.mean) && h1.mean !== 0;
  return { h1, h2, agree };
}

// THE VERDICT. Deliberately conservative; 'insufficient' is a real answer and the
// one that keeps the lab from chasing 11-trade ghosts.
function decide(s, opts) {
  const o = opts || {};
  const multiple = Number(o.testsToday) > RULES.MULTIPLE_TESTS;
  const bar = multiple ? RULES.T_CONFIRM_BUSY : RULES.T_CONFIRM;
  if (s.n < RULES.MIN_N) return { verdict: 'insufficient', need: RULES.MIN_N - s.n, bar };
  if (o.split && !o.split.agree) return { verdict: 'unstable', bar, why: 'halves disagree in sign' };
  if (s.t >= bar) return { verdict: 'confirm', bar };
  if (s.t <= -bar) return { verdict: 'refute', bar };
  return { verdict: 'leaning', bar, why: '|t| ' + Math.abs(s.t).toFixed(2) + ' < ' + bar };
}

// LEARN CURVE: expectancy per block. A slope near zero on later blocks is
// convergence; a decaying curve means the edge was the early sample, not the strategy.
function curve(rows, block) {
  const bs = block || RULES.BLOCK;
  const out = [];
  for (let i = 0; i < rows.length; i += bs) {
    const s = stats(rows.slice(i, i + bs));
    out.push({ block: out.length + 1, from: i + 1, to: Math.min(i + bs, rows.length), n: s.n, cpt: s.mean, t: s.t, wr: s.wr });
  }
  return out;
}

// NULL FIRST: shuffle group labels and see how big the best group looks by luck
// alone. If the real best group sits inside that cloud, the label is decoration.
function permuteBestGroup(rows, key, opts) {
  const o = opts || {};
  const minN = o.minN || 25;
  const iters = o.iters || 400;
  let seed = o.seed || 12345;
  const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
  const labels = rows.map(r => String(r[key] == null ? '' : r[key]));
  const vals = rows.map(r => cpt(r));

  const bestMean = lab => {
    const g = new Map();
    for (let i = 0; i < vals.length; i++) {
      if (vals[i] == null) continue;
      const k = lab[i];
      if (!g.has(k)) g.set(k, []);
      g.get(k).push(vals[i]);
    }
    let best = -Infinity, who = null, bestN = 0;
    for (const [k, a] of g) {
      if (a.length < minN) continue;
      const m = a.reduce((x, y) => x + y, 0) / a.length;
      if (m > best) { best = m; who = k; bestN = a.length; }
    }
    return { best, who, n: bestN };
  };

  const observed = bestMean(labels);
  if (!Number.isFinite(observed.best)) return { observed, p: null, iters: 0, note: 'no group reaches minN' };
  let hits = 0, sum = 0, cnt = 0;
  const pool = labels.slice();
  for (let it = 0; it < iters; it++) {
    for (let i = pool.length - 1; i > 0; i--) {
      const j = Math.floor(rnd() * (i + 1));
      const tmp = pool[i]; pool[i] = pool[j]; pool[j] = tmp;
    }
    const b = bestMean(pool);
    if (!Number.isFinite(b.best)) continue;
    sum += b.best; cnt++;
    if (b.best >= observed.best) hits++;
  }
  return { observed, p: cnt ? hits / cnt : null, nullMean: cnt ? sum / cnt : null, iters: cnt };
}

// Safe predicate matcher for registered "absurd" claims: no eval, tiny grammar.
//   { "entry_price": { "gte": 0.72, "lte": 0.90 }, "side": "NO" }
function matcher(where) {
  const ops = {
    gte: (v, x) => Number(v) >= Number(x),
    lte: (v, x) => Number(v) <= Number(x),
    gt: (v, x) => Number(v) > Number(x),
    lt: (v, x) => Number(v) < Number(x),
    eq: (v, x) => String(v) === String(x),
    ne: (v, x) => String(v) !== String(x),
    in: (v, x) => Array.isArray(x) && x.map(String).includes(String(v)),
    not_in: (v, x) => Array.isArray(x) && !x.map(String).includes(String(v)),
    // REGEX (2026-12-03): hour cells and other time slices cannot be expressed with comparison
    // operators, and "does 03Z lose?" is exactly the kind of claim this register exists for.
    // Guarded so a malformed pattern makes the claim match nothing rather than throw.
    matches: (v, pattern) => {
      try { return new RegExp(String(pattern)).test(String(v == null ? '' : v)); } catch (e) { return false; }
    },
  };
  return row => {
    for (const field of Object.keys(where || {})) {
      const spec = where[field];
      const val = row[field];
      if (spec !== null && typeof spec === 'object' && !Array.isArray(spec)) {
        for (const op of Object.keys(spec)) {
          const fn = ops[op];
          if (!fn) throw new Error('unknown operator: ' + op);
          if (!fn(val, spec[op])) return false;
        }
      } else if (String(val) !== String(spec)) return false;
    }
    return true;
  };
}

module.exports = { RULES, EXCLUDE_DEFAULT, DATA, F, cpt, stats, splitHalf, decide, curve, permuteBestGroup, matcher };
