'use strict';
// ===========================================================================
// CROSS-BOOK ARB LOGGER (2026-11-14, operator order "do 1 through 7", #2)
// ===========================================================================
// THE LEADERBOARD FACT: BreakTheBank is +$2.74M on Polymarket with a 50%
// win rate - a BOOKMAKER, not a prophet. The money is in being the counterparty
// to disagreement, and the purest version of that is the same event priced
// differently on two books: buy YES on Kalshi at 46c, buy NO on Polymarket at
// 50c, collect $1.00 for $0.96 no matter what happens. Our own detective
// already caught a live example (edge 0.0083/contract, n=96 rows).
//
// THIS MODULE NEVER PLACES AN ORDER. It is a logger first, per the lane's own
// doctrine: the polymarket gamma API gives MID prices (no live asks), the
// Kalshi leg pays a 0.07*p*(1-p) fee, and both books have crossing slippage.
// The logger measures the RAW gap, the ESTIMATED locked cost (Kalshi ask +
// PM mid + 1c assumed crossing each way), and the fee-adjusted edge - and the
// operator decides from the log whether a real arb lane has ever existed.
// ===========================================================================
const PM_GAMMA = 'https://gamma-api.polymarket.com/markets';
const PM_FETCH_TIMEOUT_MS = 12 * 1000;
const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july',
  'august', 'september', 'october', 'november', 'december'];

function parseStrikeUsd(text) {
  // "above $90,000" / "$90k" -> 90000
  const m = /\$\s*([0-9][0-9,]*(?:\.[0-9]+)?)\s*(k\b|thousand)?/i.exec(String(text || ''));
  if (!m) return null;
  let v = Number(m[1].replace(/,/g, ''));
  if (!Number.isFinite(v) || !(v > 0)) return null;
  if (m[2]) v *= 1000;
  return v;
}

function parseAssetWord(text) {
  const s = String(text || '').toLowerCase();
  if (s.includes('bitcoin') || s.includes('btc')) return 'bitcoin';
  if (s.includes('ethereum') || s.includes('ether')) return 'ethereum';
  if (s.includes('xrp') || s.includes('ripple')) return 'xrp';
  return null;
}

// "November 15" -> {month: 11, day: 15}; "Nov 15" also accepted.
function parseMonthDay(text) {
  const s = String(text || '').toLowerCase();
  for (let i = 0; i < 12; i++) {
    const re = new RegExp(MONTHS[i].slice(0, 3) + '[a-z]*\\s+([0-9]{1,2})\\b', 'i');
    const m = re.exec(s);
    if (m) return { month: i + 1, day: Number(m[1]) };
  }
  return null;
}

function dayKeyFromIso(iso) {
  const d = new Date(iso);
  if (!d || !Number.isFinite(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

async function fetchJson(url) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), PM_FETCH_TIMEOUT_MS);
  if (t.unref) t.unref();
  try {
    const r = await fetch(url, { signal: ctl.signal, headers: { accept: 'application/json' } });
    if (!r.ok) return null;
    return await r.json();
  } catch (e) {
    return null;
  } finally { clearTimeout(t); }
}

function create(deps) {
  const { marketsForSeries, log, getState, withBudget } = deps;

  async function pullPolymarket(word) {
    const url = PM_GAMMA + '?closed=false&limit=500&order=volume24hr&ascending=false';
    const arr = await fetchJson(url);
    if (!Array.isArray(arr)) return { note: 'gamma fetch failed', rows: [] };
    const rows = [];
    for (const m of arr) {
      const q = String(m && (m.question || m.title || ''));
      if (!q.toLowerCase().includes(word)) continue;
      const strike = parseStrikeUsd(q);
      if (strike == null) continue;
      let outcomes = [], prices = [];
      try { outcomes = JSON.parse(m.outcomes || '[]'); } catch (e) { }
      try { prices = JSON.parse(m.outcomePrices || '[]'); } catch (e) { }
      if (!outcomes.length || !prices.length) continue;
      // YES price for "above $X" markets: the 'Yes' (or 'Up'/'Above') outcome.
      let yi = outcomes.findIndex(o => /^(yes|up|above|higher)/i.test(String(o)));
      if (yi < 0) yi = 0;
      const yes = Number(prices[yi]);
      if (!(yes > 0) || !(yes < 1)) continue;
      // CONTRACT SEMANTICS (2026-11-14, live probe): Polymarket crypto strike
      // markets are overwhelmingly TOUCH contracts ("Will Bitcoin dip to
      // $64,000..." = trades through the strike ANY time before expiry) or
      // touch-above ("reach $90,000 by..."). Kalshi KXBTCD/KXETHD rungs are
      // CLOSE-based (settlement price vs strike at close). A touch prob and a
      // close prob are DIFFERENT EVENTS - pairing them would log fake arbs.
      // Only 'close_above_day' rows are eligible for matching; the rest are
      // counted, never paired.
      const lq = q.toLowerCase();
      let style = 'other';
      if (/dip to|drop to|fall to|dip below|touch/.test(lq)) style = 'touch_below';
      else if (/reach|rally to|hit \$|surge to/.test(lq)) style = 'touch_above';
      else if (/above .*(january|february|march|april|may|june|july|august|september|october|november|december)|(january|february|march|april|may|june|july|august|september|october|november|december).*above/.test(lq)) style = 'close_above_day';
      rows.push({
        id: m.id || m.slug || q.slice(0, 40), question: q, strike, yes,
        style,
        end_day: dayKeyFromIso(m.endDate || m.end_date_iso),
        parsed_day: parseMonthDay(q),
        volume24h: Number(m.volume24hr) || 0,
      });
    }
    return { note: null, rows };
  }

  async function run() {
    const state = getState();
    const st = state.arb || (state.arb = {});
    const cfg = Object.assign({ enabled: true, min_gap: 0.03, slippage_each: 0.01 }, (state.runtime && state.runtime.arb) || {});
    st.last_scan_at = new Date().toISOString();
    // dual flag: the operator toggle (state.arb.enabled) and the runtime
    // config can each kill the logger independently.
    if (st.enabled === false) { st.last_skip = 'disabled (operator toggle)'; return; }
    if (cfg.enabled !== true) { st.last_skip = 'disabled in config'; return; }
    const pairs = [
      { asset: 'BTC', series: 'KXBTCD', word: 'bitcoin' },
      { asset: 'ETH', series: 'KXETHD', word: 'ethereum' },
    ];
    let matched = 0, gaps = 0, kalshiRungs = 0, pmRows = 0, pmTouch = 0;
    const notes = [];
    try {
    const results = await Promise.all(pairs.map(async (pr) => {
      const pm = await pullPolymarket(pr.word);
      if (pm.note) { notes.push(pr.asset + ': ' + pm.note); return null; }
      pmRows += pm.rows.length;
      let res = null;
      try { res = await withBudget(marketsForSeries(pr.series, 300), 8000); } catch (e) { }
      const ms = (res && res.markets) || [];
      const out = [];
      for (const k of ms) {
        if (!(k.strike > 0) || k.result || k.status === 'finalized') continue;
        const ask = k.yes_ask != null ? k.yes_ask : null;
        const bid = k.yes_bid != null ? k.yes_bid : null;
        const mid = (ask != null && bid != null) ? (ask + bid) / 2
          : (k.last != null ? Number(k.last) : null);
        if (mid == null || !(mid > 0)) continue;
        kalshiRungs++;
        out.push({ ticker: k.ticker, strike: k.strike, close_day: dayKeyFromIso(k.close_time), ask, bid, mid, volume: k.volume });
      }
      return { pair: pr, kalshi: out, pm: pm.rows };
    }));
    for (const r of results) {
      if (!r) continue;
      for (const pm of r.pm) {
        // Only close-based PM contracts may pair with close-based Kalshi rungs.
        if (pm.style !== 'close_above_day') { pmTouch++; continue; }
        // Match: strike within 0.5% AND the same observation day (Kalshi daily
        // rungs observe at close_time; PM "on <date>" markets resolve the same
        // calendar day). Both raw dates ride in the row so mismatches show.
        const hit = r.kalshi.filter(k => {
          if (Math.abs(k.strike - pm.strike) / pm.strike > 0.005) return false;
          if (pm.end_day && k.close_day) return pm.end_day === k.close_day;
          if (pm.parsed_day && k.close_day) {
            const d = new Date(k.close_day + 'T12:00:00Z');
            return (d.getUTCMonth() + 1) === pm.parsed_day.month && d.getUTCDate() === pm.parsed_day.day;
          }
          return false;
        });
        if (!hit.length) continue;
        const k = hit[0];
        matched++;
        const gap = k.mid - pm.yes;                        // >0: Kalshi richer than PM
        // ESTIMATED lock: buy Kalshi YES at ask + buy PM NO at mid + slippage.
        const kpx = k.ask != null ? k.ask : k.mid;
        const lockCost = kpx + (1 - pm.yes) + 2 * cfg.slippage_each;
        const fee = 0.07 * kpx * (1 - kpx);
        const lockEdge = 1 - lockCost - fee;               // >0: genuine cross-book lock
        if (Math.abs(gap) >= cfg.min_gap || lockEdge > 0) {
          gaps++;
          const row = {
            at: new Date().toISOString(), asset: r.pair.asset,
            kalshi_ticker: k.ticker, kalshi_strike: k.strike, kalshi_close_day: k.close_day,
            kalshi_yes: { bid: k.bid, ask: k.ask, mid: Number(k.mid.toFixed(4)) },
            pm_market: pm.id, pm_question: pm.question.slice(0, 90),
            pm_yes_mid: Number(pm.yes.toFixed(4)), pm_end_day: pm.end_day,
            gap: Number(gap.toFixed(4)), lock_cost_est: Number(lockCost.toFixed(4)),
            lock_edge_est_after_fees: Number(lockEdge.toFixed(4)),
          };
          (st.gaps || (st.gaps = [])).push(row);
          if (st.gaps.length > 200) st.gaps.splice(0, st.gaps.length - 200);
          st.last_gap = row;
          log('arb_gap', row);
        }
      }
    }
    st.last_scan = { matched, gaps, kalshi_rungs: kalshiRungs, pm_rows: pmRows, pm_touch_style_unpairable: pmTouch, notes };
    } catch (e) {
      // A failed pass is RECORDED, never silent (the interval's catch would
      // swallow it and the card would just read "last_scan: null" forever).
      st.last_error = new Date().toISOString() + ' ' + String((e && e.message) || e);
      st.last_scan = { error: String((e && e.message) || e), notes };
    }
  }

  function snapshot() {
    const state = getState();
    const st = state.arb || {};
    const cfg = Object.assign({ enabled: true, min_gap: 0.03, slippage_each: 0.01 }, (state.runtime && state.runtime.arb) || {});
    return {
      enabled: cfg.enabled !== false && st.enabled !== false, config: cfg,
      last_scan_at: st.last_scan_at || null, last_scan: st.last_scan || null,
      last_skip: st.last_skip || null,
      gaps_total: (st.gaps || []).length,
      gaps_last_20: (st.gaps || []).slice(-20).reverse(),
    };
  }

  return { run, snapshot };
}

module.exports = { create };

