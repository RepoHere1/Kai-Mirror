'use strict';
// ===========================================================================
// POLYWHALER CROSS-VENUE WHALE FLOW (2026-11-27)
// ---------------------------------------------------------------------------
// PolyWhaler (polywhaler.com) publishes Polymarket's largest prints with the
// fields Kalshi will not give us: the OUTCOME bought, the wallet, and a
// trader-quality block (smartMoneyScore, winRate, isConfirmedInsider).
//
// WHAT THIS IS FOR
//   The Kai lanes trade Kalshi BTC/ETH/XRP/HYPE up-down books. Polymarket
//   runs the same macro question at the same time. When PolyWhaler shows
//   informed money lifting one side of the Polymarket BTC book, that is a
//   cross-venue confirmation of the side our Kalshi model already likes - and
//   when it leans hard the other way it is a reason NOT to press.
//
// WHAT THIS IS NOT
//   It is never an entry trigger and never a sizer. The lane still has to pass
//   its own fair-value, calibration, band and trading-hours gates. PolyWhaler
//   can only VETO a candidate that those gates already accepted (and, in the
//   stack layer, count as one aligned confirmation).
//
// FAIL-OPEN BY CONSTRUCTION
//   Any fetch, parse or schema surprise returns an empty fold. A dead feed can
//   never block a trade or crash the server. The direct API rate-limits this
//   host (HTTP 429), so a read-only text proxy is the fallback; both paths are
//   cached and never called per tick.
//
// PURE MODULE: no fs, no timers, no state file. The server owns persistence.
// ===========================================================================

const API_BASE = 'https://www.polywhaler.com/api/trades';
const JINA_PREFIX = 'https://r.jina.ai/';
const BROWSER_HEADERS = {
  accept: 'application/json',
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  referer: 'https://polymarket.com',
  origin: 'https://polymarket.com',
};

const DEFAULTS = {
  enabled: true,
  time: '1d',              // 1h | 6h | 1d | 7d (PolyWhaler query)
  category: 'all',
  window_min: 60,          // only trades inside this lookback drive the bias
  min_usd: 1000,           // ignore dust prints
  min_signal_usd: 5000,    // below this the bias is "no signal"
  veto_usd: 25000,         // opposing net flow that can veto an accepted entry
  min_trades: 5,           // a 1-print "bias" is noise, never a veto
  smart_score: 60,         // traderQuality.smartMoneyScore that earns extra weight
  cache_ms: 300000,        // 5 minutes: PolyWhaler is not a tick feed
  direct_timeout_ms: 12000,
  proxy_fallback: true,
  max_trades: 5000,
  top_n: 25,
};

// ---------------------------------------------------------------------------
// asset / direction classification
// ---------------------------------------------------------------------------
const ASSET_PATTERNS = [
  ['BTC', /\bbitcoin\b|\bbtc\b/i],
  ['ETH', /\bethereum\b|\bether\b|\beth\b/i],
  ['SOL', /\bsolana\b|\bsol\b/i],
  ['XRP', /\bxrp\b|\bripple\b/i],
  ['HYPE', /\bhyperliquid\b|\bhype\b/i],
];

function haystack(t) {
  const tags = Array.isArray(t && t.tags) ? t.tags.map(x => (x && (x.label || x.slug)) || '').join(' ') : '';
  return [t && t.title, t && t.slug, t && t.eventSlug, tags].filter(Boolean).join(' ');
}

function assetOf(t) {
  // The TITLE is the authority. Slugs are often shared across a market family
  // (and test fixtures reuse them), so only fall back to slug/tags when the
  // title names no asset.
  const title = String((t && t.title) || '');
  for (const [asset, re] of ASSET_PATTERNS) if (re.test(title)) return asset;
  const hay = haystack(t);
  for (const [asset, re] of ASSET_PATTERNS) if (re.test(hay)) return asset;
  return null;
}

// Bullishness of the OUTCOME the print is in. +1 = the print wants the asset
// higher, -1 = lower, 0 = the market phrasing has no directional meaning.
function directionOf(t) {
  const outcome = String((t && t.outcome) || '').trim().toLowerCase();
  if (outcome === 'up' || outcome === 'higher' || outcome === 'above') return 1;
  if (outcome === 'down' || outcome === 'lower' || outcome === 'below') return -1;
  if (outcome !== 'yes' && outcome !== 'no') return 0;
  const title = String((t && t.title) || '');
  // "Bitcoin Up or Down" with a Yes/No outcome is genuinely ambiguous: Yes is
  // not a direction. Refuse to guess rather than poison the bias.
  if (/\bup or down\b/i.test(title)) return 0;
  const bearish = /\b(below|lower|under|drop|fall|dip|down)\b/i.test(title);
  return (outcome === 'yes' ? 1 : -1) * (bearish ? -1 : 1);
}

function usdOf(t) {
  const total = Number(t && t.totalValue);
  if (Number.isFinite(total) && total > 0) return total;
  const size = Number(t && t.size);
  const price = Number(t && t.price);
  if (Number.isFinite(size) && Number.isFinite(price) && size > 0 && price > 0) return size * price;
  return 0;
}

function qualityOf(t) {
  const q = (t && t.traderQuality) || {};
  return {
    smart: Number(q.smartMoneyScore) || 0,
    win_rate: Number(q.winRate) || 0,
    insider: q.isConfirmedInsider === true,
    tier: q.tier || null,
  };
}

function atIso(t) {
  const ts = Number(t && t.timestamp);
  return Number.isFinite(ts) && ts > 0 ? new Date(ts * 1000).toISOString() : null;
}

// ---------------------------------------------------------------------------
// fetch: direct first, read-only text proxy second
// ---------------------------------------------------------------------------
async function fetchJson(url, timeoutMs, headers) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: headers || BROWSER_HEADERS, signal: ctl.signal });
    const text = await res.text();
    return { ok: res.ok, status: res.status, text };
  } finally {
    clearTimeout(timer);
  }
}

function parsePayload(text) {
  const raw = String(text || '');
  const start = raw.indexOf('{');
  if (start < 0) throw new Error('no JSON object in response');
  const json = JSON.parse(raw.slice(start));
  if (!json || !Array.isArray(json.trades)) throw new Error('response has no trades[]');
  return json;
}

async function fetchTrades(opts) {
  const o = Object.assign({}, DEFAULTS, opts || {});
  const url = API_BASE + '?time=' + encodeURIComponent(o.time) + '&category=' + encodeURIComponent(o.category);
  const errors = [];
  try {
    const direct = await fetchJson(url, o.direct_timeout_ms);
    if (direct.ok) return { json: parsePayload(direct.text), source: 'polywhaler-direct' };
    errors.push('direct HTTP ' + direct.status);
  } catch (e) {
    errors.push('direct ' + String(e.message || e));
  }
  if (o.proxy_fallback) {
    try {
      // The text proxy wants text/plain; sending application/json (the direct
      // API's header) makes it answer with a non-payload page.
      const proxied = await fetchJson(JINA_PREFIX + url, Math.max(o.direct_timeout_ms, 20000), {
        accept: 'text/plain',
        'user-agent': BROWSER_HEADERS['user-agent'],
      });
      if (proxied.ok) return { json: parsePayload(proxied.text), source: 'polywhaler-via-jina' };
      errors.push('proxy HTTP ' + proxied.status);
    } catch (e) {
      errors.push('proxy ' + String(e.message || e));
    }
  }
  throw new Error(errors.join('; ') || 'polywhaler unavailable');
}

// ---------------------------------------------------------------------------
// folding
// ---------------------------------------------------------------------------
function emptyAsset(asset) {
  return {
    asset, n: 0, buy_usd: 0, sell_usd: 0, yes_usd: 0, no_usd: 0,
    bias_usd: 0, smart_bias_usd: 0, last_at: null,
  };
}

function foldTrades(trades, opts) {
  const o = Object.assign({}, DEFAULTS, opts || {});
  const nowSec = Number.isFinite(Number(o.now_sec)) ? Number(o.now_sec) : Math.floor(Date.now() / 1000);
  const cutoff = nowSec - Math.max(1, Number(o.window_min) || DEFAULTS.window_min) * 60;
  const list = Array.isArray(trades) ? trades.slice(0, o.max_trades) : [];
  const assets = {};
  const top = [];
  let counted = 0;
  for (const t of list) {
    const usd = usdOf(t);
    if (!(usd >= o.min_usd)) continue;
    const ts = Number(t && t.timestamp);
    if (Number.isFinite(ts) && ts > 0 && ts < cutoff) continue;
    const asset = assetOf(t);
    if (!asset) continue;
    const dir = directionOf(t);
    if (!dir) continue;
    const side = String((t && t.side) || '').toUpperCase() === 'SELL' ? 'SELL' : 'BUY';
    const signed = dir * (side === 'SELL' ? -1 : 1) * usd;
    const q = qualityOf(t);
    const weight = 1 + (q.smart >= o.smart_score ? q.smart / 100 : 0) + (q.insider ? 1 : 0);
    const a = assets[asset] || (assets[asset] = emptyAsset(asset));
    a.n++;
    if (side === 'SELL') a.sell_usd += usd; else a.buy_usd += usd;
    if (dir > 0) a.yes_usd += usd; else a.no_usd += usd;
    a.bias_usd += signed;
    a.smart_bias_usd += signed * weight;
    const at = atIso(t);
    if (at && (!a.last_at || at > a.last_at)) a.last_at = at;
    counted++;
    top.push({
      at, asset, side, outcome: (t && t.outcome) || null, direction: dir,
      title: (t && t.title) || null, slug: (t && t.slug) || null,
      usd: Number(usd.toFixed(2)), signed_usd: Number(signed.toFixed(2)),
      price: Number(t && t.price) || null, size: Number(t && t.size) || null,
      wallet: (t && t.proxyWallet) || null,
      trader: (t && (t.pseudonym || t.name)) || null,
      smart: q.smart, win_rate: q.win_rate, insider: q.insider, tier: q.tier,
    });
  }
  for (const k of Object.keys(assets)) {
    const a = assets[k];
    a.buy_usd = Number(a.buy_usd.toFixed(2));
    a.sell_usd = Number(a.sell_usd.toFixed(2));
    a.yes_usd = Number(a.yes_usd.toFixed(2));
    a.no_usd = Number(a.no_usd.toFixed(2));
    a.bias_usd = Number(a.bias_usd.toFixed(2));
    a.smart_bias_usd = Number(a.smart_bias_usd.toFixed(2));
  }
  top.sort((x, y) => y.usd - x.usd);
  return {
    at: new Date(nowSec * 1000).toISOString(),
    window_min: o.window_min, min_usd: o.min_usd,
    raw_n: list.length, n: counted,
    assets,
    top: top.slice(0, o.top_n),
  };
}

// ---------------------------------------------------------------------------
// per-asset bias / veto
// ---------------------------------------------------------------------------
function signal(fold, asset, side, opts) {
  const o = Object.assign({}, DEFAULTS, opts || {});
  if (!fold || !fold.assets || !asset) return null;
  const a = fold.assets[String(asset).toUpperCase()];
  if (!a || !a.n) return null;
  const dir = String(side).toUpperCase() === 'NO' ? -1 : 1;
  const bias = Number(a.bias_usd) || 0;
  const smart = Number(a.smart_bias_usd) || 0;
  const aligned = (bias * dir) > 0;
  const opposed = (bias * dir) < 0;
  const magnitude = Math.abs(bias);
  const strong = magnitude >= o.veto_usd;
  const veto = opposed && strong && a.n >= o.min_trades;
  return {
    asset: a.asset, side: String(side).toUpperCase(), n: a.n,
    bias_usd: bias, smart_bias_usd: smart, magnitude_usd: magnitude,
    aligned, opposed, strong, veto,
    signal_usd: magnitude >= o.min_signal_usd ? bias : 0,
    reason: veto
      ? 'PolyWhaler ' + a.asset + ' flow ' + (bias > 0 ? 'bullish' : 'bearish') +
        ' $' + Math.round(magnitude) + ' opposes ' + String(side).toUpperCase() +
        ' (n=' + a.n + ')'
      : (aligned && strong
        ? 'PolyWhaler ' + a.asset + ' flow confirms ' + String(side).toUpperCase() + ' ($' + Math.round(magnitude) + ')'
        : null),
  };
}

function whales(trades, opts) {
  const o = Object.assign({}, DEFAULTS, opts || {});
  const nowSec = Number.isFinite(Number(o.now_sec)) ? Number(o.now_sec) : Math.floor(Date.now() / 1000);
  const cutoff = nowSec - Math.max(1, Number(o.window_min) || DEFAULTS.window_min) * 60;
  const map = {};
  for (const t of (Array.isArray(trades) ? trades : [])) {
    const usd = usdOf(t);
    if (!(usd >= o.min_usd)) continue;
    const ts = Number(t && t.timestamp);
    if (Number.isFinite(ts) && ts > 0 && ts < cutoff) continue;
    const wallet = String((t && t.proxyWallet) || '').toLowerCase();
    if (!wallet) continue;
    const q = qualityOf(t);
    const dir = directionOf(t);
    const side = String((t && t.side) || '').toUpperCase() === 'SELL' ? -1 : 1;
    const w = map[wallet] || (map[wallet] = {
      address: wallet, trader: (t && (t.pseudonym || t.name)) || null,
      trades: 0, volume_usd: 0, net_usd: 0, last_at: null,
      smart: q.smart, win_rate: q.win_rate, insider: q.insider, tier: q.tier,
    });
    w.trades++;
    w.volume_usd += usd;
    w.net_usd += (dir || 0) * side * usd;
    const at = atIso(t);
    if (at && (!w.last_at || at > w.last_at)) w.last_at = at;
    w.smart = Math.max(w.smart, q.smart);
    w.win_rate = Math.max(w.win_rate, q.win_rate);
    w.insider = w.insider || q.insider;
  }
  return Object.values(map).map(w => ({
    ...w,
    volume_usd: Number(w.volume_usd.toFixed(2)),
    net_usd: Number(w.net_usd.toFixed(2)),
  })).sort((a, b) => b.volume_usd - a.volume_usd).slice(0, o.top_n);
}

// ---------------------------------------------------------------------------
// cache (module-level; the server calls refresh() on a timer, never per tick)
// ---------------------------------------------------------------------------
let CACHE = { at: 0, fold: null, trades: null, source: null, error: null, raw_n: 0 };
let BACKOFF_UNTIL = 0;

async function refresh(opts) {
  const o = Object.assign({}, DEFAULTS, opts || {});
  if (o.enabled === false) return { ok: false, skipped: 'disabled', ...CACHE, cached: true };
  if (!o.force && CACHE.fold && (Date.now() - CACHE.at) < o.cache_ms) {
    return { ok: true, ...CACHE, cached: true };
  }
  if (!o.force && Date.now() < BACKOFF_UNTIL) {
    return { ok: !!CACHE.fold, ...CACHE, cached: true, backoff: true };
  }
  try {
    const got = await fetchTrades(o);
    const fold = foldTrades(got.json.trades, o);
    CACHE = { at: Date.now(), fold, trades: got.json.trades, source: got.source, error: null, raw_n: got.json.trades.length };
    BACKOFF_UNTIL = 0;
    return { ok: true, ...CACHE, cached: false };
  } catch (e) {
    CACHE = { ...CACHE, error: String((e && e.message) || e), at: CACHE.at || 0 };
    BACKOFF_UNTIL = Date.now() + Math.min(60000, Math.max(15000, o.cache_ms));
    return { ok: false, ...CACHE, cached: false };
  }
}

function status() {
  return {
    at: CACHE.at ? new Date(CACHE.at).toISOString() : null,
    source: CACHE.source, error: CACHE.error, raw_n: CACHE.raw_n,
    n: CACHE.fold ? CACHE.fold.n : 0,
    backoff_until: BACKOFF_UNTIL ? new Date(BACKOFF_UNTIL).toISOString() : null,
  };
}

function cachedFold() { return CACHE.fold; }
function cachedTrades() { return CACHE.trades; }

module.exports = {
  DEFAULTS, API_BASE, JINA_PREFIX,
  assetOf, directionOf, usdOf, qualityOf, foldTrades, signal, whales,
  fetchTrades, refresh, status, cachedFold, cachedTrades,
};
