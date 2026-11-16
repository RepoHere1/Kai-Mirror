'use strict';
// committee.js — C5 COMMITTEE OF DEGENS (crowd brain design spec 2026-11-16,
// §C5, operator-approved).
//
// Five LLM personas read the SAME context tape and each votes
// {p_yes, confidence, one_line_reason} as STRICT JSON. The committee's output
// is a FEATURE: ensemble consensus, agreement spread, and the
// degen-divergence (degen+whale block vs market-maker+savant block).
//
// SHADOW LAW: every convention writes paper rows (committee:consensus and,
// when the blocks split, committee:divergence) — the committee NEVER orders,
// NEVER sizes, NEVER touches state.lanes or the book. A parse failure is an
// abstain, never a guess. The Kilo gateway being down is a silent abstain.
//
// PURE CORE: persona definitions, vote parsing, ensemble math, bench logic
// and the tape builder live here with zero imports — the server injects the
// chat function (kilo.chat) and owns cadence state.

const PERSONAS = [
  { id: 'whale', name: 'WHALE',
    system: 'You are WHALE: a cold, size-aware professional. You think in liquidity, size and who is on the other side. You never chase. Answer only from the numbers given.' },
  { id: 'degen', name: 'DEGEN',
    system: 'You are DEGEN: a momentum-chasing gambler who respects hot hands and revenge-bets after losses. You overweight the crowd streak and recent prints. Be honest about your instincts.' },
  { id: 'mm', name: 'MARKET_MAKER',
    system: 'You are MARKET_MAKER: you fade overreaction. When the crowd leans hard one way you ask who is left to buy. You quote both sides in your head before answering.' },
  { id: 'tourist', name: 'TOURIST',
    system: 'You are TOURIST: you buy the obvious story you read on social media. Simple narratives move you; complexity bores you. Answer like a retail tourist, honestly.' },
  { id: 'savant', name: 'SAVANT',
    system: 'You are SAVANT: a pure pattern-matcher. You may cite illogical patterns ("this always happens on Tuesdays") as long as they are patterns you have seen. No fundamentals required.' },
];

const DIVERGENCE_A = ['degen', 'whale'];  // the reflexive block
const DIVERGENCE_B = ['mm', 'savant'];    // the fading block
const MIN_VOTES = 3;                      // fewer non-abstainers = no convention

// Strict-JSON vote parser. Accepts a bare object or the first {...} block
// inside prose. Returns null for anything not safely parseable (ABSTAIN).
function parseVote(text) {
  const s = String(text || '');
  let raw = null;
  try { raw = JSON.parse(s); } catch (e) {
    const m = /\{[^{}]*\}/.exec(s);
    if (m) { try { raw = JSON.parse(m[0]); } catch (e2) { raw = null; } }
  }
  if (!raw || typeof raw !== 'object') return null;
  let p = Number(raw.p_yes);
  if (!Number.isFinite(p)) {
    // tolerate percent forms like {"p_yes": "62%"}
    const pm = /^\s*([0-9]+(?:\.[0-9]+)?)\s*%?\s*$/.exec(String(raw.p_yes));
    if (!pm) return null;
    p = Number(pm[1]);
    if (p > 1) p = p / 100;
  }
  if (!Number.isFinite(p)) return null;
  p = Math.max(0, Math.min(1, p));          // clamp, never reject on range
  const conf = String(raw.confidence || 'low').toLowerCase();
  const reason = String(raw.one_line_reason || raw.reason || '').slice(0, 120);
  return { p_yes: Number(p.toFixed(4)), confidence: ['low', 'medium', 'high'].includes(conf) ? conf : 'low', one_line_reason: reason };
}

function mean(xs) { return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN; }
function stdev(xs) {
  if (xs.length < 2) return 0;
  const m = mean(xs);
  return Math.sqrt(xs.reduce((a, b) => a + (b - m) * (b - m), 0) / xs.length);
}

// votes: {personaId: {p_yes} | null (abstain)}. Returns the ensemble or an
// abstain verdict. divergence = mean(A) - mean(B) over the blocks that voted.
function ensemble(votes) {
  const voted = {}, abstained = [];
  for (const p of PERSONAS) {
    const v = votes ? votes[p.id] : null;
    if (v && Number.isFinite(Number(v.p_yes))) voted[p.id] = Number(v.p_yes);
    else abstained.push(p.id);
  }
  const ids = Object.keys(voted);
  if (ids.length < MIN_VOTES) {
    return { abstain: true, reason: 'only ' + ids.length + '/' + PERSONAS.length + ' votes', voted: ids, abstained };
  }
  const vals = ids.map((k) => voted[k]);
  const a = DIVERGENCE_A.filter((k) => k in voted).map((k) => voted[k]);
  const b = DIVERGENCE_B.filter((k) => k in voted).map((k) => voted[k]);
  return {
    abstain: false,
    consensus: Number(mean(vals).toFixed(4)),
    spread: Number(stdev(vals).toFixed(4)),
    divergence: (a.length && b.length) ? Number((mean(a) - mean(b)).toFixed(4)) : null,
    voted: ids, abstained,
  };
}

// Per-persona honesty gate (spec §C5): a persona that overclaims by >= 8c on
// average over n >= 50 settled conventions is benched for 48h.
const BENCH_MIN_N = 50;
const BENCH_BIAS = 0.08;
const BENCH_MS = 48 * 3600 * 1000;
function benchCheck(grades, nowMs) {
  const now = Number.isFinite(nowMs) ? nowMs : Date.now();
  const out = {};
  for (const p of PERSONAS) {
    const g = grades && grades[p.id];
    if (!g || !(g.n >= BENCH_MIN_N) || !Number.isFinite(g.bias)) continue;
    if (g.bias >= BENCH_BIAS) out[p.id] = new Date(now + BENCH_MS).toISOString();
  }
  return out;
}

// The SHARED CONTEXT TAPE (spec: same tape for every persona). ctx fields
// are all optional; missing sections drop out instead of lying.
function buildTape(ctx) {
  const c = ctx || {};
  const L = [];
  if (c.market) {
    L.push('MARKET: ' + c.market.ticker + ' (' + String(c.market.asset || '?').toUpperCase() + ' ' + (c.market.horizon || '?') + ')');
    if (Number.isFinite(Number(c.market.strike))) L.push('strike ' + c.market.strike + ' vs spot ' + c.market.spot + ' (' + c.market.gapPct + '% away)');
    if (Number.isFinite(Number(c.market.tau))) L.push('tau ' + Math.round(c.market.tau) + 's to close, hour ' + (c.market.hour_utc != null ? c.market.hour_utc + 'Z' : '?'));
  }
  if (c.math) L.push('MATH BRAIN fair p_yes ' + c.math.p_yes + ' (z ' + c.math.z + '), quoted YES ' + c.math.yes_quote);
  if (c.mood) L.push('CROWD MOOD ' + c.mood.asset + '|' + c.mood.horizon + ': streak ' + c.mood.crowd_streak + ' of +3, recent dollars ' + c.mood.dollars_lost_recent + (c.mood.stale ? ' (STALE)' : ''));
  if (Array.isArray(c.whales) && c.whales.length) {
    L.push('WHALE PRINTS last ' + c.whales.length + ': ' + c.whales.map((w) => w.m + 'm ago ' + w.contracts + 'ct @' + w.price_ref).join(' | '));
  } else {
    L.push('WHALE PRINTS: none in the window');
  }
  if (Array.isArray(c.ladder) && c.ladder.length) {
    L.push('LADDER: ' + c.ladder.map((l) => l.ticker + ' @' + l.strike).join(' | '));
  }
  L.push('TASK: estimate the probability this market resolves YES. Reply with STRICT JSON only: {"p_yes": 0.00-1.00, "confidence": "low|medium|high", "one_line_reason": "..."}');
  return L.join('\n');
}

function create(deps) {
  const chat = deps && deps.chat;

  // Convene on one tape. Returns {ensemble, votes, tape} — the SERVER owns
  // cadence/rate/memoization; this is one convention, five parallel calls.
  // opts.skip: persona ids benched by the honesty gate (they are not asked;
  // MIN_VOTES applies to the roster that remains).
  async function convene(tape, opts) {
    const o = opts || {};
    const roster = Array.isArray(o.skip) && o.skip.length
      ? PERSONAS.filter((p) => o.skip.indexOf(p.id) === -1) : PERSONAS;
    const votesRaw = {};
    await Promise.all(roster.map(async (p) => {
      try {
        const out = await chat([
          { role: 'system', content: p.system },
          { role: 'user', content: tape },
        ], { max_tokens: 200, temperature: 0.7, strategy: 'committee', query_type: p.id, model: o.model });
        votesRaw[p.id] = { vote: parseVote(out && out.text), model: out && out.model, ms: out && out.ms };
      } catch (e) {
        votesRaw[p.id] = { vote: null, error: String((e && e.message) || e) };
      }
    }));
    const votes = {};
    for (const p of PERSONAS) votes[p.id] = votesRaw[p.id] ? votesRaw[p.id].vote : null;
    const ens = ensemble(votes);
    return { ensemble: ens, votes: votesRaw, tape, roster: roster.map((p) => p.id) };
  }

  return { convene };
}

module.exports = { PERSONAS, MIN_VOTES, DIVERGENCE_A, DIVERGENCE_B,
  BENCH_MIN_N, BENCH_BIAS, BENCH_MS, parseVote, ensemble, benchCheck, buildTape, create };
