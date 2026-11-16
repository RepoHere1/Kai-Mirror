'use strict';
// savant.js — C1 WEIRDNESS MINER: the savant-cell interaction cube
// (crowd brain design spec 2026-11-16, §C1, operator-approved).
//
// Generalizes the detective's 2-D cells (lane x band) to the interaction cube
// where illogical-but-paying patterns live: hour_utc x asset x price-band x
// side, conditioned on crowd_recent_streak (C3 mood, same K=5 math),
// whale_present_5m (existing whale log), ladder_cluster (same-window prior
// entries) and day_of_week.
//
// RULES OF EVIDENCE (spec §C1, detective doctrine):
//   - Walk-forward: train on rows settled BEFORE day D, test on day D; a cell
//     is reported only if BOTH windows agree (train positive AND test
//     positive), n_test >= 30, wr >= 65%, pnl positive EX-BEST-TEST-DAY
//     (never arm on a heater), fee-adjusted edge >= 3c.
//   - Pre-close features only (streak/whale/ladder computed from events
//     strictly BEFORE the row's entry time — no lookahead).
//   - This module NEVER trades, never sizes, never touches state.lanes. It
//     reads trading.db (read-only) + the whale log the server already keeps.
//     Zero network calls by construction.
//
// FENCES (spec): cells auto-expire 14d after their last supporting evidence;
// max 3 ARMED cells at once (mirror only; arming is a label for the operator,
// nothing here orders anything).
//
// Surface: GET /api/savant, savant_results.json, SAVANT tape line.
// Regression sanity baked into acceptance: the XRP YES@0.4-0.5 cell and the
// 17Z bleed must stay VISIBLE in every snapshot (near_misses / bleeds).

const fs = require('fs');
const path = require('path');

const PASS_EVERY_MS = 15 * 60 * 1000;   // the detective's cadence (spec)
const FIRST_DELAY_MS = 90 * 1000;       // let the boot settles land first
const MIN_TEST_N = 30;
const MIN_TRAIN_N = 30;
const MIN_WR = 0.65;
const MIN_EDGE = 0.03;
const K_STREAK = 5;                     // C3 mood K — same math, no import skew
const WF_DAYS = 21;                     // walk-forward test-day span
const EXPIRY_MS = 14 * 24 * 3600 * 1000;
const MAX_ARMED = 3;
const KALSHI_FEE_RATE = 0.07;
const BANDS = [0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1.0001];

// trades.strategy -> { asset, horizon } (LANES registry mirror, standalone)
const STRAT_MAP = {
  btc_updown: { asset: 'btc', horizon: '15m' },
  eth_updown: { asset: 'eth', horizon: '15m' },
  xrp_updown: { asset: 'xrp', horizon: '15m' },
  hyperliquid_updown: { asset: 'hype', horizon: '15m' },
  btc_1h_updown: { asset: 'btc', horizon: '1d' },
  eth_1h_updown: { asset: 'eth', horizon: '1d' },
  xrp_1h_updown: { asset: 'xrp', horizon: '1d' },
  hyperliquid_1h_updown: { asset: 'hype', horizon: '1h' },
};

function bandLabel(p) {
  const x = Math.max(0, Math.min(1, Number(p) || 0));
  for (let i = 0; i < BANDS.length - 1; i++) {
    if (x >= BANDS[i] && x < BANDS[i + 1]) {
      return BANDS[i].toFixed(1) + '-' + Math.min(1, BANDS[i + 1]).toFixed(1);
    }
  }
  return null;
}

function feeOf(p) { return Math.ceil(KALSHI_FEE_RATE * p * (1 - p) * 10000) / 10000; }

// KXBTCD-26NOV2017-T68499.99 -> BTC|26NOV2017 ; KXETH15M-26NOV122230-30 -> ETH|26NOV122230
function windowKey(marketId) {
  const m = /^KX(BTC|ETH|XRP|HYPE|SOL|DOGE)(?:D|15M|1H|4H)?-([0-9]{2}[A-Z]{3}[0-9]+)/i.exec(String(marketId || ''));
  return m ? m[1].toUpperCase() + '|' + m[2].toUpperCase() : null;
}

function assetOfSeries(series) {
  const m = /^KX(BTC|ETH|XRP|HYPE|SOL|DOGE)/i.exec(String(series || ''));
  return m ? m[1].toUpperCase() : null;
}

function create(deps) {
  const dbAll = (deps && deps.dbAll) || (() => Promise.resolve([]));
  const log = (deps && deps.log) || (() => {});
  const getWhaleLog = (deps && deps.getWhaleLog) || (() => []);
  const here = (deps && deps.here) || __dirname;

  const st = {
    version: '1.0.0', passes: 0, last_pass_at: null, running: false, timer: null,
    last_pass_ms: null, lastResult: null, error: null,
  };

  function resultFile() { return path.join(here, 'savant_results.json'); }

  // ---- featurize: pre-close features only, computed from events BEFORE at --
  // settleStream: per asset|horizon, market outcomes ordered by close time
  // (the same fact stream mood.js keeps live — K=5 outcome streak, same math).
  function featurize(rows, whaleLog) {
    // 1) market-outcome streams for streaks (calibration supplies both our
    //    graded shadows' outcomes AND the market resolution via side).
    const streams = new Map();
    for (const r of rows) {
      if (r.src !== 'shadow') continue;
      const k = r.asset + '|' + r.horizon;
      const arr = streams.get(k) || (streams.set(k, []), streams.get(k));
      arr.push({ closeAt: r.closeAt, yes: r.resultYes ? 1 : 0 });
    }
    for (const arr of streams.values()) arr.sort((a, b) => a.closeAt - b.closeAt);
    // 2) whale prints per asset, ascending
    const whales = new Map();
    for (const w of Array.isArray(whaleLog) ? whaleLog : []) {
      const a = w && w.series ? assetOfSeries(w.series) : null;
      const t = w && Date.parse(w.at);
      if (!a || !Number.isFinite(t)) continue;
      const arr = whales.get(a) || (whales.set(a, []), whales.get(a));
      arr.push(t);
    }
    for (const arr of whales.values()) arr.sort((a, b) => a - b);
    // 3) prior-entry counts per ladder window (time-ascending rows)
    const sorted = rows.slice().sort((a, b) => a.at - b.at);
    const ladderSeen = new Map();
    const out = [];
    for (const r of sorted) {
      const d = new Date(r.at);
      const hour = d.getUTCHours();
      const dow = d.getUTCDay();
      // streak: last K settles of this asset|horizon that CLOSED before entry
      let streak = null;
      const sarr = streams.get(r.asset + '|' + r.horizon);
      if (sarr) {
        let hi = sarr.length - 1, idx = -1;
        while (hi >= 0 && sarr[hi].closeAt > r.at) hi--;
        if (hi >= 0) idx = hi;
        if (idx >= 0) {
          const from = Math.max(0, idx + 1 - K_STREAK);
          const win = sarr.slice(from, idx + 1);
          if (win.length) {
            const yesSum = win.reduce((a, x) => a + x.yes, 0);
            streak = Number(((yesSum / win.length) * 6 - 3).toFixed(2));
          }
        }
      }
      // whale within 5m before entry, same asset
      let whale5 = false;
      const warr = whales.get(String(r.asset).toUpperCase());
      if (warr) {
        let lo = 0, hi = warr.length - 1, hit = -1;
        while (lo <= hi) { const mid = (lo + hi) >> 1; if (warr[mid] <= r.at) { hit = mid; lo = mid + 1; } else hi = mid - 1; }
        if (hit >= 0 && r.at - warr[hit] <= 5 * 60 * 1000) whale5 = true;
      }
      // ladder cluster: prior entries in the same asset|window
      const wk = windowKey(r.market_id);
      const pk = wk ? wk : '~';
      const prior = ladderSeen.get(pk) || 0;
      ladderSeen.set(pk, prior + 1);
      out.push({
        src: r.src, at: r.at, closeAt: r.closeAt, day: new Date(r.closeAt).toISOString().slice(0, 10),
        hour, dow, asset: r.asset, horizon: r.horizon, side: r.side, band: r.band,
        strategy: r.strategy, entry: r.entry, won: r.won ? 1 : 0, pnl: Number(r.pnl) || 0,
        streak, whale5, ladder: prior,
      });
    }
    return out;
  }

  // ---- walk-forward mining ---------------------------------------------------
  function cellDefs(f) {
    const defs = [
      { family: 'cube', key: f.hour + 'Z|' + f.asset + '|' + f.band + '|' + f.side },
      { family: 'asset_band', key: f.asset + '|' + f.band + '|' + f.side },
      { family: 'lane', key: f.strategy + '|' + f.band + '|' + f.side }, // detective's own cell shape (regression sanity: xrp_updown|0.4-0.5|YES)
      { family: 'hour', key: f.hour + 'Z' },                            // all-rows context
    ];
    if (f.src === 'shadow') defs.push({ family: 'hour_sh', key: f.hour + 'Z' }); // scoreboard parity (/api/shadow hour_utc)
    return defs;
  }
  function newAcc() { return { n: 0, wins: 0, pnl: 0, entrySum: 0, days: new Map() }; }
  function fold(a, r) {
    a.n++; a.wins += r.won; a.pnl += r.pnl; a.entrySum += r.entry;
    a.days.set(r.day, (a.days.get(r.day) || 0) + r.pnl);
  }
  function summarize(a) {
    const wr = a.n ? a.wins / a.n : 0;
    const avgEntry = a.n ? a.entrySum / a.n : 0;
    return { n: a.n, wr: Number(wr.toFixed(4)), avg_entry: Number(avgEntry.toFixed(4)), pnl: Number(a.pnl.toFixed(2)), pnl_per_contract: a.n ? Number((a.pnl / a.n).toFixed(4)) : null, edge_fee_adj: Number((wr - avgEntry - feeOf(avgEntry)).toFixed(4)) };
  }
  function exBestDay(a) {
    let best = 0;
    for (const v of a.days.values()) if (v > best) best = v;
    return a.pnl - best;
  }

  function mine(feats) {
    const byDay = new Map();
    for (const f of feats) {
      const arr = byDay.get(f.day) || (byDay.set(f.day, []), byDay.get(f.day));
      arr.push(f);
    }
    const days = Array.from(byDay.keys()).sort();
    const testDays = new Set(days.slice(-WF_DAYS));
    const train = new Map();   // cellKey -> acc
    const test = new Map();    // cellKey -> acc (across test days only)
    const trainKey = new Map(); // cellKey -> def
    for (const d of days) {
      const isTest = testDays.has(d);
      for (const f of byDay.get(d)) {
        for (const def of cellDefs(f)) {
          const k = def.family + '::' + def.key;
          trainKey.set(k, { family: def.family, key: def.key, asset: f.asset, side: f.side, band: f.band, hour: f.hour, horizon: f.horizon });
          if (isTest) fold(test.get(k) || (test.set(k, newAcc()), test.get(k)), f);
          else fold(train.get(k) || (train.set(k, newAcc()), train.get(k)), f);
        }
      }
    }
    const ready = [], near = [];
    const cellMap = new Map(); // every cell above the gossip floor, for lookups
    for (const [k, def] of trainKey) {
      const te = test.get(k), tr = train.get(k);
      const fullN = (te ? te.n : 0) + (tr ? tr.n : 0);
      if (def.family === 'hour' || def.family === 'hour_sh') continue; // context families, below
      if (fullN < 15 && (!te || te.n < 15)) continue;  // below gossip floor
      const blockers = [];
      const ts = te ? summarize(te) : null, rs = tr ? summarize(tr) : null;
      if (!ts || ts.n < MIN_TEST_N) blockers.push('n_test ' + (ts ? ts.n : 0) + ' < ' + MIN_TEST_N);
      if (ts && ts.wr < MIN_WR) blockers.push('wr ' + ts.wr + ' < ' + MIN_WR);
      if (ts && ts.edge_fee_adj < MIN_EDGE) blockers.push('edge ' + ts.edge_fee_adj + ' < ' + MIN_EDGE);
      if (ts && ts.pnl <= 0) blockers.push('test pnl ' + ts.pnl);
      if (ts && exBestDay(te) <= 0) blockers.push('pnl ex-best-test-day ' + Number(exBestDay(te).toFixed(2)));
      if (!rs || rs.n < MIN_TRAIN_N) blockers.push('train n ' + (rs ? rs.n : 0) + ' < ' + MIN_TRAIN_N);
      if (rs && rs.pnl <= 0) blockers.push('train pnl ' + rs.pnl + ' (windows disagree)');
      if (rs && rs.edge_fee_adj < 0) blockers.push('train edge ' + rs.edge_fee_adj + ' (windows disagree)');
      if (te && te.days.size < 3) blockers.push('test days ' + te.days.size + ' < 3');
      const cell = {
        family: def.family, cell: def.key, asset: def.asset, horizon: def.horizon,
        side: def.side, band: def.band, hour_utc: def.hour,
        test: ts, train: rs, blockers,
      };
      if (!blockers.length) ready.push(cell);
      else if (ts && ts.wr >= 0.60 && ts.pnl > 0) near.push(cell);
      cellMap.set(def.family + '::' + def.key, cell);
    }
    ready.sort((a, b) => b.test.edge_fee_adj - a.test.edge_fee_adj);
    ready.forEach((c, i) => { c.armed = i < MAX_ARMED; c.expires_at = new Date(Date.now() + EXPIRY_MS).toISOString(); });
    near.sort((a, b) => (b.test ? b.test.edge_fee_adj : -9) - (a.test ? a.test.edge_fee_adj : -9));
    // hour-family context: bleeds/pays use the SHADOW-only rollup (scoreboard
    // parity with /api/shadow hour_utc, the table the C0 refresh reads); the
    // all-rows rollup rides along as hours_all. The 17Z bleed must be visible.
    const hours = [], hoursAll = [];
    for (const [k, def] of trainKey) {
      if (def.family !== 'hour' && def.family !== 'hour_sh') continue;
      const te = test.get(k), tr = train.get(k);
      if (!te && !tr) continue;
      const a = [te, tr].filter(Boolean).reduce((acc, x) => { for (const [d, p] of x.days) acc.days.set(d, (acc.days.get(d) || 0) + p); acc.n += x.n; acc.wins += x.wins; acc.pnl += x.pnl; acc.entrySum += x.entrySum; return acc; }, newAcc());
      if (a.n < MIN_TEST_N) continue;
      const row = Object.assign({ hour: def.key }, summarize(a));
      (def.family === 'hour_sh' ? hours : hoursAll).push(row);
    }
    hours.sort((a, b) => a.pnl_per_contract - b.pnl_per_contract);
    hoursAll.sort((a, b) => a.pnl_per_contract - b.pnl_per_contract);
    // REGRESSION SANITY (spec acceptance): the two sentinel patterns must stay
    // observable in EVERY snapshot, regardless of ranking caps. The XRP
    // YES@0.4-0.5 legend (100% wr at n=21 on 2026-11-16) has since grown to a
    // bigger, cooler cell - the regression row reports today's truth.
    const laneXrp = cellMap.get('lane::xrp_updown|0.4-0.5|YES') || null;
    const h17 = hours.find((h) => h.hour === '17Z') || null;
    const regression = {
      xrp_updown_yes_04_05: laneXrp ? { found: true, test: laneXrp.test, train: laneXrp.train, blockers: laneXrp.blockers } : { found: false },
      hour_17Z_bleed: h17 ? { found: true, pnl_per_contract: h17.pnl_per_contract, n: h17.n } : { found: false },
      note: 'sentinel cells, always reported: the XRP crowd-misprice and the 17Z bleed',
    };
    return {
      ready: ready.slice(0, 20), near_misses: near.slice(0, 12),
      bleeds: hours.slice(0, 5), pays: hours.slice(-5).reverse(),
      hours_all: hoursAll.slice(0, 5).concat(hoursAll.slice(-5).reverse()),
      regression,
    };
  }

  // ---- one pass: load -> featurize -> mine -> persist -------------------------
  async function pass() {
    const t0 = Date.now();
    st.running = true; st.error = null;
    try {
      const trades = await dbAll(
        `SELECT market_id, strategy, side, entry_price, exit_price, pnl, opened, created_at, exit_timestamp
           FROM trades
          WHERE exit_reason = 'settled' AND exit_price IN (0, 1)
            AND entry_price IS NOT NULL`
      ).catch(() => []);
      const shadows = await dbAll(
        `SELECT market_id, ts, strategy, side, asset, horizon, entry_price, outcome, pnl, tau_sec
           FROM calibration WHERE outcome IN (0, 1) AND entry_price IS NOT NULL`
      ).catch(() => []);
      const rows = [];
      for (const r of trades || []) rows.push({
        src: 'book', market_id: r.market_id, strategy: r.strategy,
        side: String(r.side || 'NO').toUpperCase(),
        asset: (STRAT_MAP[r.strategy] || {}).asset, horizon: (STRAT_MAP[r.strategy] || {}).horizon,
        entry: Number(r.entry_price), won: Number(r.exit_price) > 0, pnl: Number(r.pnl) || 0,
        at: Date.parse(r.opened || r.created_at) || Date.parse(r.exit_timestamp) || 0,
        closeAt: Date.parse(r.exit_timestamp) || 0,
      });
      for (const r of shadows || []) rows.push({
        src: 'shadow', market_id: r.market_id, strategy: r.strategy,
        side: String(r.side || 'NO').toUpperCase(),
        asset: String(r.asset || '').toLowerCase(), horizon: String(r.horizon || '').toLowerCase(),
        entry: Number(r.entry_price), won: Number(r.outcome) === 1, pnl: Number(r.pnl) || 0,
        at: Date.parse(r.ts) || 0,
        closeAt: (Date.parse(r.ts) || 0) + (Number(r.tau_sec) > 0 ? Number(r.tau_sec) * 1000 : 0),
        resultYes: String(r.side || '').toUpperCase() === 'YES' ? Number(r.outcome) === 1 : Number(r.outcome) === 0,
      });
      // YES-price band so YES@0.4 and NO@0.6 land in the same cell (detective
      // convention); drop rows we cannot place in time or space.
      const usable = rows
        .filter((r) => r.asset && r.horizon && Number.isFinite(r.at) && r.at > 0 && r.closeAt > r.at && Number.isFinite(r.entry))
        .map((r) => Object.assign(r, { band: bandLabel(r.side === 'YES' ? r.entry : 1 - r.entry) }))
        .filter((r) => r.band);
      const feats = featurize(usable, getWhaleLog());
      const mined = mine(feats);
      st.lastResult = {
        version: st.version, generated_at: new Date().toISOString(),
        passes: st.passes + 1, last_pass_ms: Date.now() - t0,
        rows_fed: { shadow: usable.filter((r) => r.src === 'shadow').length, book: usable.filter((r) => r.src === 'book').length },
        walk_forward: { test_days: WF_DAYS, min_test_n: MIN_TEST_N, min_wr: MIN_WR, min_edge_fee_adj: MIN_EDGE, ex_best_day: true },
        cells: mined,
        fences: { max_armed: MAX_ARMED, expiry_days: EXPIRY_MS / 86400000, scope: 'mirror only' },
        note: 'learn stage ONLY - the miner NEVER trades. armed is a label for the operator; expiry is rolling.',
      };
      st.passes++;
      st.last_pass_at = st.lastResult.generated_at;
      st.last_pass_ms = st.lastResult.last_pass_ms;
      try {
        const tmp = resultFile() + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(st.lastResult, null, 2));
        fs.renameSync(tmp, resultFile());
      } catch (e) { /* a missing persist never kills the miner */ }
      log('savant_pass', { ready: mined.ready.length, near: mined.near_misses.length, rows: usable.length, ms: st.last_pass_ms });
    } catch (e) {
      st.error = String((e && e.message) || e);
      log('savant_error', { error: st.error });
    } finally {
      st.running = false;
    }
    return st.lastResult;
  }

  function snapshot() {
    return Object.assign({ ok: !st.error, passes: st.passes, last_pass_at: st.last_pass_at, last_pass_ms: st.last_pass_ms, running: st.running, error: st.error }, st.lastResult || {});
  }
  function start() {
    if (st.timer) return;
    const tick = async () => { try { await pass(); } catch (e) { } };
    setTimeout(tick, FIRST_DELAY_MS);
    st.timer = setInterval(tick, PASS_EVERY_MS);
  }
  function stop() { if (st.timer) { clearInterval(st.timer); st.timer = null; } }

  return { start, stop, pass, snapshot };
}

module.exports = { create, bandLabel };

