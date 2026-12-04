'use strict';
// Kalshi REST client: RSA-PSS request signing + dry-first / demo-fallback.
// Live ("hot") API is the primary source for BOTH dry and dry books; the demo
// API is only touched when the dry call fails (rate limit / outage).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const HERE = __dirname;
// Use api.kalshi.com for LIVE (main Kalshi platform), elections.kalshi.com for elections-only
// MASTER ENV CHAIN (2026-11-07, new hardware): D:\master.env is the single
// source of truth for credentials on this PC. Resolution order:
//   1. an explicitly passed file (tools that ask for one specific .env)
//   2. D:\master.env (or $KAI_MASTER_ENV) — ALWAYS overrides when present
//   3. <repo>/.env — fills gaps only (may be absent entirely)
// Name adapters translate master.env conventions (KALSHI_API_KEY_ID +
// KALSHI_PRIVATE_KEY_PATH, path-based) onto this codebase's names
// (KALSHI_LIVE_KEY_ID + KALSHI_LIVE_PRIVATE_KEY, inline PEM).
const MASTER_ENV_PATH = process.env.KAI_MASTER_ENV || 'D:\\master.env';
const ENV_SOURCES = {};
function parseEnvFile(p) {
  const out = {};
  let text = '';
  try { text = fs.readFileSync(p, 'utf8'); } catch (e) { return out; }
  const lines = text.split(/\r?\n/);
  let key = null, buf = [];
  const flush = () => {
    if (key) out[key] = buf.join('\n').trim();
    key = null; buf = [];
  };
  for (const line of lines) {
    // Skip empty lines and comments
    if (!line.trim() || line.trim().startsWith('#')) {
      if (key && buf.length > 0) {
        // If we were building a value and hit a comment/empty line, flush
        flush();
      }
      continue;
    }
    if (/^[A-Z0-9_]+\s*=/.test(line)) {
      flush();
      const i = line.indexOf('=');
      key = line.slice(0, i).trim();
      buf.push(line.slice(i + 1));
    } else if (key) {
      buf.push(line);
    }
  }
  flush();
  return out;
}
function readPemFile(v, baseDir) {
  if (!v) return '';
  const t = String(v).trim().replace(/^["']|["']$/g, '');
  if (!t) return '';
  let p = t;
  try {
    if (!path.isAbsolute(p)) p = path.join(baseDir || process.cwd(), p);
    return fs.readFileSync(p, 'utf8').trim();
  } catch (e) { return ''; }
}
function loadEnv(file) {
  // Repo .env first (gap-fill), then master.env overlays — master wins.
  const out = parseEnvFile(file || path.join(HERE, '.env'));
  if (!file) {
    const master = parseEnvFile(MASTER_ENV_PATH);
    const masterDir = path.dirname(MASTER_ENV_PATH);
    for (const k of Object.keys(master)) {
      if (String(master[k] || '').trim() !== '') {
        out[k] = master[k];
        ENV_SOURCES[k] = MASTER_ENV_PATH;
      }
    }
    // ---- adapters: fill gaps only; native names always win ----
    if (!out.KALSHI_LIVE_KEY_ID && out.KALSHI_API_KEY_ID) out.KALSHI_LIVE_KEY_ID = out.KALSHI_API_KEY_ID;
    if (!out.KALSHI_LIVE_PRIVATE_KEY && out.KALSHI_PRIVATE_KEY_PATH) out.KALSHI_LIVE_PRIVATE_KEY = readPemFile(out.KALSHI_PRIVATE_KEY_PATH, masterDir);
    if (!out.KALSHI_DEMO_KEY_ID && out.KALSHI_DEMO_API_KEY_ID) out.KALSHI_DEMO_KEY_ID = out.KALSHI_DEMO_API_KEY_ID;
    if (!out.KALSHI_DEMO_PRIVATE_KEY && out.KALSHI_DEMO_PRIVATE_KEY_PATH) out.KALSHI_DEMO_PRIVATE_KEY = readPemFile(out.KALSHI_DEMO_PRIVATE_KEY_PATH, masterDir);
    if (!out.KALSHI_LIVE_BASE && out.KALSHI_BASE_URL) out.KALSHI_LIVE_BASE = out.KALSHI_BASE_URL;
    // SECOND KEY FOR THE PAPER BOOK (2026-12-03). DRY and LIVE were signing with the same
    // Kalshi key, so the paper book's market polling spent the live book's rate budget:
    // measured 67,465 requests / 437 rate-limit trips on DRY while LIVE got HTTP 429 on 126
    // balance reads in an hour, and a bot that cannot read its balance cannot size a trade.
    // The operator created a second key for the paper book only. It is read from
    // D:\master.env (KALSHI_DRY_KEY_ID + KALSHI_DRY_PRIVATE_KEY_PATH) - never from a repo
    // file, so no secret can be committed. Absent, this falls back to the old behaviour.
    if (!out.KALSHI_DRY_PRIVATE_KEY && out.KALSHI_DRY_PRIVATE_KEY_PATH) {
      out.KALSHI_DRY_PRIVATE_KEY = readPemFile(out.KALSHI_DRY_PRIVATE_KEY_PATH, masterDir);
      if (out.KALSHI_DRY_PRIVATE_KEY) ENV_SOURCES.KALSHI_DRY_PRIVATE_KEY = out.KALSHI_DRY_PRIVATE_KEY_PATH;
    }
  }
  return out;
}

const ENV = loadEnv();
const LIVE_BASE = ENV.KALSHI_LIVE_BASE || process.env.KALSHI_LIVE_BASE || 'https://api.kalshi.com/trade-api/v2';
const DEMO_BASE = 'https://demo-api.kalshi.co/trade-api/v2';

const accounts = {
  // DRY mode: uses live API credentials but paper trading (simulated fills)
  // 2026-12-03: prefers the PAPER book's own key (KALSHI_DRY_*) so the simulation stops
  // consuming the live account key's rate budget. Falls back to the live key if the
  // second key is not configured, which preserves the old behaviour exactly.
  dry: { 
    keyId: (ENV.KALSHI_DRY_KEY_ID || ENV.KALSHI_LIVE_KEY_ID || '').trim(), 
    pem: (ENV.KALSHI_DRY_PRIVATE_KEY || ENV.KALSHI_LIVE_PRIVATE_KEY || '').trim(), 
    base: LIVE_BASE, 
    name: 'dry' 
  },
  // LIVE mode: real Kalshi account with shard support
  // Shard accounts are separate exchange_index for different trading segments
  // (crypto, politics, sports, etc.) that don't appear on web/app UI
  live: { 
    keyId: (ENV.KALSHI_LIVE_KEY_ID || '').trim(), 
    pem: (ENV.KALSHI_LIVE_PRIVATE_KEY || '').trim(), 
    base: LIVE_BASE, 
    name: 'live',
    // Shard exchange_index values - user must provide these
    // exchange_index 0 = primary, 1+ = category-specific shards
    shards: {
      crypto: parseInt(ENV.KALSHI_SHARD_CRYPTO) || 0,
      politics: parseInt(ENV.KALSHI_SHARD_POLITICS) || 0,
      sports: parseInt(ENV.KALSHI_SHARD_SPORTS) || 0,
      finance: parseInt(ENV.KALSHI_SHARD_FINANCE) || 0,
    },
    subaccount: parseInt(ENV.KALSHI_SUBACCOUNT) || 0,
  },
  demo: { 
    keyId: (ENV.KALSHI_DEMO_KEY_ID || '').trim(), 
    pem: (ENV.KALSHI_DEMO_PRIVATE_KEY || '').trim(), 
    base: DEMO_BASE, 
    name: 'demo' 
  },
};

function sign(acct, method, fullPath, ts, scheme) {
  const msg = ts + method.toUpperCase() + fullPath;
  // ED25519 KEYS DO NOT TAKE A DIGEST (2026-12-03). The operator's second (paper-book) key
  // is Ed25519, while the original account key is RSA. crypto.sign('sha256', ...) against
  // an Ed25519 key throws "invalid digest", which took the DRY book's market cache down.
  // Ed25519 signs the message itself with a null algorithm; RSA keeps its PKCS1/PSS path.
  let keyType = null;
  try { keyType = crypto.createPrivateKey(acct.pem).asymmetricKeyType; } catch (e) { keyType = null; }
  if (keyType === 'ed25519' || keyType === 'ed448') {
    return crypto.sign(null, Buffer.from(msg, 'utf8'), crypto.createPrivateKey(acct.pem)).toString('base64');
  }
  const opts = scheme === 'pkcs1'
    ? { key: acct.pem, padding: crypto.constants.RSA_PKCS1_PADDING }
    : { key: acct.pem, padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: crypto.constants.RSA_PSS_SALTLEN_DIGEST };
  return crypto.sign('sha256', Buffer.from(msg, 'utf8'), opts).toString('base64');
}

function buildUrl(acct, route, query) {
  const qs = query ? '?' + new URLSearchParams(query).toString() : '';
  const fullPath = '/trade-api/v2' + route + qs;
  return { url: acct.base + route + qs, fullPath };
}

// Signature strategies, in the order they are tried. Kalshi's documented rule
// ("sign the path with the query string") is only true for some endpoints:
// /portfolio/positions and /portfolio/fills reject a signature that includes
// the query string (401 INCORRECT_API_KEY_SIGNATURE) while /markets accepts it.
// So each request tries the variants and keeps the one that worked.
// CRITICAL: Cache strategy PER ROUTE because different endpoints need different signing
const ALL_STRATEGIES = [
  { scheme: 'pss', withQuery: true },    // markets needs query string
  { scheme: 'pss', withQuery: false },   // portfolio needs NO query string
  { scheme: 'pkcs1', withQuery: true },
  { scheme: 'pkcs1', withQuery: false },
];
// UNSIGNED LAST RESORT (2026-11-28, the permanent 429 fix). Kalshi ACCEPTS auth
// headers on public market endpoints, and a SIGNED read is metered against this
// account's Read bucket (measured via /account/limits: refill 200 tokens/s,
// bucket_capacity 600) instead of the low, shared, unauthenticated per-IP limit
// that WAS our throttle. Signing is now the first strategy for every route; an
// unsigned request is attempted only if every signature scheme is rejected.
const UNSIGNED_STRATEGY = { scheme: 'none', withQuery: false };
// For portfolio endpoints with shard params, we NEED query string in signature
const PORTFOLIO_STRATEGIES = [
  { scheme: 'pss', withQuery: true },   // portfolio WITH query string (for shard params)
  { scheme: 'pss', withQuery: false },
  { scheme: 'pkcs1', withQuery: true },
  { scheme: 'pkcs1', withQuery: false },
];
const strategyCache = {}; // key: "acctName:route"

// ---------------------------------------------------------------------------
// 429 CIRCUIT BREAKER (2026-11-15, the forever-fix - LIVE-twin patch). Kalshi
// throttles per API key (signed routes) and per IP (public reads). The old
// in-loop 429 handler slept on retry-after WHILE HOLDING A THROTTLE SLOT, and
// its blind retries re-ignited the very storm they were fleeing. THE LAW NOW:
// the FIRST 429 opens a per-scope breaker with an escalating, jittered
// cooloff. While open, every caller fails fast - no network touch, no throttle
// slot - and the negative caches absorb them. One probe after the cooloff
// half-opens the scope; success resets it. A storm costs at most one probe
// per cooloff window, forever.
// ---------------------------------------------------------------------------
const RATE_BREAKER = {
  BASE_MS: 10 * 1000,          // first cooloff: 10s
  MAX_MS: 5 * 60 * 1000,       // ceiling: 5 min
  scopes: {},                  // scope -> { until, cooloff, trips }
  scopeFor(acctName, method, route) {
    const acct = accounts[acctName] || {};
    // 2026-11-28 (permanent 429 fix): raw() now SIGNS market reads too, so the
    // true throttling unit is the KEY, not the IP (verified with /account/limits:
    // usage_tier "basic", read refill_rate 200 tokens/s, bucket_capacity 600).
    // A filtered /markets is charged 50 of those tokens, so a ladder read
    // sustains only ~4 req/s - see endpointCost() and PACER. The unauthenticated
    // per-IP path (publicGet) keeps its own 'public@' scope.
    return 'key@' + String(acct.keyId || acctName);
  },
  open(scope, retryAfterMs) {
    const s = this.scopes[scope] || (this.scopes[scope] = { until: 0, cooloff: 0, trips: 0 });
    // FLOOR 1.5s (never probe straight back into the same window), CEILING MAX_MS.
    const hint = Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? Math.min(Math.max(retryAfterMs, 1500), this.MAX_MS) : 0;
    const escalated = s.cooloff > 0 ? Math.min(s.cooloff * 2, this.MAX_MS) : 0;
    // RECOVERY (2026-11-29): an exchange-supplied hint now WINS even when it is
    // SHORTER than our own default. Kalshi's x-ratelimit-reset reports when the bucket
    // refills (~2.8s measured) and a collision needs a SIP of the bucket, not all of
    // it. The old rule - Math.max(hint, BASE_MS=10s) and doubling to 5 minutes -
    // turned a THREE-SECOND collision into an 80-second lane outage. That was the
    // absurd part of this problem: the recovery cost dwarfed the fault.
    s.cooloff = hint > 0 ? Math.max(hint, escalated) : (escalated || this.BASE_MS);
    s.trips++; this.trips_total = (this.trips_total || 0) + 1;
    s.until = Date.now() + Math.round(s.cooloff * (0.9 + Math.random() * 0.2)); // jitter: no synchronized probes
    try { console.warn('[rate-breaker] OPEN ' + scope + ' for ' + Math.round(s.cooloff / 1000) + 's (trip ' + s.trips + ')'); } catch (e) { }
    return s;
  },
  isOpen(scope) {
    const s = this.scopes[scope];
    return (s && Date.now() < s.until) ? s : null;
  },
  noteSuccess(scope) {
    const s = this.scopes[scope];
    if (s && s.trips > 0) { try { console.warn('[rate-breaker] closed ' + scope + ' after ' + s.trips + ' trip(s)'); } catch (e) { } }
    // A success proves the scope healthy: clear the window too, or a success
    // racing a concurrent trip leaves a stale 'open' (seen live 2026-11-15).
    if (s) { s.cooloff = 0; s.trips = 0; s.until = 0; }
  },
  snapshot() {
    const now = Date.now();
    const out = {};
    for (const k of Object.keys(this.scopes)) out[k] = { open: now < this.scopes[k].until, ms_left: Math.max(0, this.scopes[k].until - now), trips: this.scopes[k].trips, cooloff_ms: this.scopes[k].cooloff };
    out._total_trips = this.trips_total || 0;
    out._last_429 = this.last429 || [];
    return out;
  },
};

// 429 FORENSICS (2026-11-28): keep the last few 429s WITH their rate-limit
// headers. x-ratelimit-cost / -limit / -remaining / -reset are the only window
// Kalshi gives into the real budget, and they are only sent on a 429 - so the
// trip that just happened is the only way to learn the true cost of the endpoint
// that caused it. Surfaced via /api/health -> kalshi_rate.breaker._last_429.
function note429(scope, label, r, parsed) {
  const h = {};
  try {
    for (const k of ['x-ratelimit-cost', 'x-ratelimit-limit', 'x-ratelimit-remaining', 'x-ratelimit-reset', 'retry-after']) {
      const v = r.headers.get(k);
      if (v != null) h[k] = v;
    }
  } catch (e) { }
  RATE_BREAKER.last429 = RATE_BREAKER.last429 || [];
  RATE_BREAKER.last429.unshift({ at: new Date().toISOString(), scope: scope, call: label, status: r.status, headers: h, body: JSON.stringify(parsed || {}).slice(0, 160) });
  if (RATE_BREAKER.last429.length > 8) RATE_BREAKER.last429.pop();
}

// ---------------------------------------------------------------------------
// OUTBOUND PACER - TOKEN-WEIGHTED (2026-11-28, the PERMANENT 429 fix).
// The breaker only REACTS to a 429; what was missing was a ceiling on our OWN
// spend. Kalshi meters requests BY TOKENS, and the live 429 headers proved the
// cost model: x-ratelimit-limit=600 (bucket) and x-ratelimit-cost=50 for a
// filtered GET /markets - FIVE TIMES the documented default of 10.
// /account/limits gives the refill: 200 read tokens/s. So a market-ladder fetch
// sustains only 200/50 = 4 req/s and roughly 12 fit in the bucket at once.
// A count-based pacer at 6 req/s spent 300 tokens/s - a 50% SUSTAINED overrun -
// which is exactly why the breaker kept re-tripping no matter how we spaced the
// calls. We now spend tokens, at a safety fraction of the measured budget, so an
// overrun is arithmetically impossible.
// Tunables: KAI_KALSHI_TPS (default 200), KAI_KALSHI_BUCKET (default 600),
// KAI_KALSHI_SAFETY (default 0.25 = 50 tokens/s). The safety fraction is LOW and
// deliberately so: after the 2026-11-29 root-cause fix the mirror's STEADY demand is
// ~2.3 tokens/s, so a 50 tokens/s ceiling costs nothing in normal operation and only
// slows the cold-start warm-up - which is exactly where a burst was colliding with
// the LIVE book's own spend on the shared key (pid on port 8788) and tripping the
// breaker. The ceiling exists only to accelerate warm-up; the boot is not latency
// critical, so the cheap, safe trade is headroom over speed.
// ---------------------------------------------------------------------------
const PACER = {
  // PER-ACCOUNT TOKEN BUDGET (2026-12-03, operator: "quiet the live key"). Kalshi meters
  // requests by TOKENS and a filtered GET /markets costs 50 of a 600 bucket (the header on
  // this file), so the pacer's TPS is really a token refill rate. At the default 200 tps the
  // paper book refilled 50 tokens/s - one /markets call per second, forever - and the LIVE
  // book's single sparse /portfolio/balance read kept arriving to an EMPTY bucket and getting
  // 429. LIVE measured next_attempt_in_ms ~272000 (once per 4.5 min) and still failed: the
  // limit is per ACCOUNT, not per key, which is why a second key did not fix it.
  // A paper book needs market data, not 50 tokens/s of it. 60 tps x 0.25 safety = 15 tokens/s
  // leaves headroom for the signed reads that actually place live orders.
  TPS: Math.max(10, Number(process.env.KAI_KALSHI_TPS) || 60),       // read tokens/s
  BUCKET: Math.max(50, Number(process.env.KAI_KALSHI_BUCKET) || 600),  // read bucket tokens
  SAFETY: Math.min(1, Math.max(0.1, Number(process.env.KAI_KALSHI_SAFETY) || 0.25)),
  buckets: {},   // scope -> { tokens, at }
  byRoute: {},   // 'GET /markets' -> { n, tokens }: WHERE the whole budget goes
  MAX_WAIT_MS: Math.max(1000, Number(process.env.KAI_KALSHI_MAX_WAIT_MS) || 45000),
  waits: 0,
  overruns: 0,
  reqs: 0,       // requests released
  spent: 0,      // tokens spent since boot
  refill() { return this.TPS * this.SAFETY; },
  cap() { return this.BUCKET * this.SAFETY; },
  // Per-route spend accounting. The 429 forensics say WHAT tripped; only this says
  // where the whole budget is being spent - and without it, any attempt to fix a
  // rate problem is a guess.
  note(label, tokens) {
    const r = this.byRoute[label] || (this.byRoute[label] = { n: 0, tokens: 0 });
    r.n++; r.tokens += tokens;
  },
  // ONE BUCKET PER REAL ENDPOINT (2026-11-29). Signed calls drain the account's Read
  // budget and unsigned calls drain the shared per-IP budget - two different pools at
  // Kalshi, but both are OUR spend, and the old code handed each its own FULL-SIZE
  // bucket. A signed burst plus an unsigned fallback could therefore spend twice the
  // ceiling we intended. Collapsing them caps the TOTAL this process can emit, which
  // is the only number that matters when the key is shared with the LIVE book.
  bucketKey(scope) {
    return /demo-api\.kalshi\.co/.test(scope) ? 'demo' : 'kalshi';
  },
  // NO-BYPASS INVARIANT (2026-11-29). This used to give up after 20s and let the
  // caller make the request WITHOUT paying a token. Every one of those "overruns"
  // was an unpaced request straight into the account's bucket - the exact thing the
  // pacer exists to prevent, and the reason 27 breaker trips happened across 32
  // minutes of otherwise orderly 78 tokens/s spend. A request now either pays or is
  // REJECTED (fail fast; the caches serve the last good value). Nothing leaves this
  // process unpaid.
  async take(scope, cost) {
    const c = Math.max(1, Number(cost) || 10);
    // ZERO-BURST COLD START: a new bucket begins EMPTY, so a boot cannot fire an
    // instantaneous clump of requests into the shared account bucket. The warm-up
    // then drains at exactly the refill rate. (Starting full let the first tick emit
    // ~5 market fetches at once, which is what tipped the shared bucket over and
    // tripped the breaker during every boot.)
    const bk = this.bucketKey(scope);
    const b = this.buckets[bk] || (this.buckets[bk] = { tokens: 0, at: Date.now() });
    const start = Date.now();
    for (;;) {
      const now = Date.now();
      const add = ((now - b.at) / 1000) * this.refill();
      if (add > 0) { b.tokens = Math.min(this.cap(), b.tokens + add); b.at = now; }
      if (b.tokens >= c) { b.tokens -= c; this.reqs++; this.spent += c; return true; }
      if (Date.now() - start > this.MAX_WAIT_MS) {
        this.overruns++;
        const e = new Error('paced out: ' + scope + ' needs ' + c + ' tokens, has ' +
          b.tokens.toFixed(1) + ' after waiting ' + Math.round((Date.now() - start) / 1000) + 's');
        e.paced = true; e.status = 429;
        throw e;
      }
      this.waits++;
      const need = Math.ceil(((c - b.tokens) / this.refill()) * 1000);
      await new Promise(r => setTimeout(r, Math.max(25, Math.min(need, 250))));
    }
  },
  snapshot() {
    const now = Date.now();
    const hosts = {};
    for (const h of Object.keys(this.buckets)) {
      const b = this.buckets[h];
      hosts[h] = { tokens: Number(Math.min(this.cap(), b.tokens + ((now - b.at) / 1000) * this.refill()).toFixed(1)) };
    }
    const byRoute = Object.entries(this.byRoute)
      .map(([k, v]) => ({ route: k, n: v.n, tokens: v.tokens }))
      .sort((a, b) => b.tokens - a.tokens).slice(0, 8);
    return { tps: this.TPS, bucket: this.BUCKET, safety: this.SAFETY, effective_tps: Math.round(this.refill()), waits: this.waits, overruns: this.overruns, reqs: this.reqs, spent_tokens: this.spent, by_route: byRoute, hosts };
  },
};

// TOKEN COST of a request. A real 429 reported x-ratelimit-cost 50 for the
// filtered /markets list - the endpoint the whole storm lives on. Everything
// else is charged the documented default of 10 tokens.
function endpointCost(method, route) {
  if (method === 'GET' && route === '/markets') return 50;
  return 10;
}

async function raw(acctName, method, route, opts) {
  opts = opts || {};
  const acct = accounts[acctName];
  if (!acct || !acct.keyId || !acct.pem) throw new Error('no credentials for ' + acctName);
  
  // LIVE-KEY QUARANTINE (2026-11-15, 429 forever-fix): this is the DRY book.
  // The dormant portfolio() twin below once issued 9 signed LIVE-key reads per
  // call (4 shards x balance+positions + fills); nothing calls it today, but
  // any future caller would silently drain the LIVE account's per-key budget
  // from a second process and re-ignite the 429 storms. Forbidden, forever.
  if (acctName === 'live' && /^\/portfolio/.test(route)) {
    throw new Error('LIVE-KEY QUARANTINE (dry book): /portfolio reads on the live key are forbidden - they drain the LIVE account rate budget');
  }
  
  // Build query params with shard support for live account
  const query = Object.assign({}, opts.query || {});
  if (acctName === 'live' && acct.shards) {
    // For portfolio endpoints, add exchange_index and subaccount if not already provided
    const portfolioRoutes = ['/portfolio/balance', '/portfolio/positions', '/portfolio/fills', '/portfolio/orders'];
    if (portfolioRoutes.some(r => route.startsWith(r))) {
      if (query.exchange_index == null) query.exchange_index = acct.shards.crypto || 0;
      if (query.subaccount == null) query.subaccount = acct.subaccount || 0;
    }
  }
  
  const { url, fullPath } = buildUrl(acct, route, query);
  const pathNoQuery = '/trade-api/v2' + route;
  
  // Strategy cache keyed by account + route (different endpoints need different signing)
  const cacheKey = acctName + ':' + route;
  
  // Use portfolio-specific strategy order for portfolio endpoints
  const portfolioRoutes = ['/portfolio/balance', '/portfolio/positions', '/portfolio/fills', '/portfolio/orders'];
  const isPortfolioRoute = portfolioRoutes.some(r => route.startsWith(r));
  // AUTH-FIRST, UNSIGNED-LAST (2026-11-28): signing is now the default even for
  // public market data. The old rule ("market data is public, stay unsigned")
  // parked every quote in the low unauthenticated per-IP tier that this machine
  // SHARES with the LIVE book - the actual cause of the 429 storms.
  const isPublicReadRoute = method === 'GET' && /^(\/markets|\/series|\/events|\/calendar|\/exchange|\/tags)/.test(route);
  const strategyPool = isPortfolioRoute
    ? PORTFOLIO_STRATEGIES
    : (isPublicReadRoute ? ALL_STRATEGIES.concat([UNSIGNED_STRATEGY]) : ALL_STRATEGIES);
  const strategiesToTry = strategyCache[cacheKey]
    ? [strategyCache[cacheKey]].concat(strategyPool.filter(s => s !== strategyCache[cacheKey]))
    : strategyPool;
  
  let lastErr = null;
  // 429 CIRCUIT BREAKER: fail fast while this scope's cooloff runs - no
  // network touch, no throttle slot held.
  const bScope = RATE_BREAKER.scopeFor(acctName, method, route);
  const openB = RATE_BREAKER.isOpen(bScope);
  if (openB) {
    const e = new Error('429 breaker open (' + bScope + '): cooloff ' + Math.ceil((openB.until - Date.now()) / 1000) + 's left (trips ' + openB.trips + ')');
    e.status = 429; e.breaker = true;
    throw e;
  }
  // OUTBOUND PACER: hold this call under the scope's rate ceiling before we
  // touch the network. This is what prevents the storm in the first place.
  const callCost = endpointCost(method, route);
  await PACER.take(bScope, callCost);
  PACER.note((opts && opts.label) ? opts.label : (method + ' ' + route), callCost);
  for (const st of strategiesToTry) {
    const ts = Math.floor(Date.now() / 1000).toString();
    // 2026-11-28 (permanent 429 fix): sign EVERYTHING except the explicit
    // unsigned last-resort strategy. Kalshi accepts auth headers on public
    // endpoints; signing buys the Read bucket (200 tokens/s) instead of the
    // unauthenticated per-IP limit. Read and Write are SEPARATE buckets, so
    // these reads can never starve the LIVE book's order placement.
    const headers = (st.scheme === 'none') ? {
      'Accept': 'application/json',
    } : {
      'KALSHI-ACCESS-KEY': acct.keyId,
      'KALSHI-ACCESS-SIGNATURE': sign(acct, method, st.withQuery ? fullPath : pathNoQuery, ts, st.scheme),
      'KALSHI-ACCESS-TIMESTAMP': ts,
      'Content-Type': 'application/json',
      'Accept': 'application/json',
    };
    const init = { method, headers };
    if (opts.body !== undefined) init.body = JSON.stringify(opts.body);
    let r;
    try {
      // TIMEOUT GUARD: a stalled TCP connection used to hang this promise
      // FOREVER (undici has no default body/head timeout). One hung call froze
      // the whole lane tick chain - the 'stale HYPE heartbeat' incident.
      r = await fetch(url, Object.assign({}, init, { signal: AbortSignal.timeout(15000) }));
    } catch (e) {
      lastErr = new Error('network: ' + e.message);
      break;
    }
    const text = await r.text();
    let parsed = null;
    try { parsed = text ? JSON.parse(text) : null; } catch (e) { parsed = { raw: text }; }
    if (r.ok) {
      strategyCache[cacheKey] = st;
      RATE_BREAKER.noteSuccess(bScope);
      return parsed;
    }
    lastErr = new Error('HTTP ' + r.status + ' ' + method + ' ' + fullPath + ' :: ' + text.slice(0, 300));
    lastErr.status = r.status;
    // 429 CIRCUIT BREAKER (2026-11-15): NO sleep-and-retry - the old loop
    // slept inside the caller's throttle slot and its blind retries re-ignited
    // the storm. Trip the breaker; the cooloff paces the next attempt for
    // every caller at once.
    if (r.status === 429) {
      // Kalshi sends the real answer in headers: retry-after when it means "wait",
      // and x-ratelimit-reset = seconds until the bucket is FULL again. Prefer
      // whichever is present so the cooloff matches reality instead of our guess.
      const raHdr = parseInt(r.headers.get('retry-after') || '', 10);
      const raBody = (parsed && parsed.retry_after != null) ? parseInt(parsed.retry_after, 10) : NaN;
      const resetSec = parseFloat(r.headers.get('x-ratelimit-reset') || '');
      const raSec = (Number.isFinite(raHdr) && raHdr > 0) ? raHdr
        : ((Number.isFinite(raBody) && raBody > 0) ? raBody
          : ((Number.isFinite(resetSec) && resetSec > 0) ? resetSec : 0));
      const raMs = Math.max(0, raSec * 1000);
      note429(bScope, method + ' ' + route + ' ' + JSON.stringify(query), r, parsed);
      RATE_BREAKER.open(bScope, raMs);
      break;
    }
    if (r.status === 401) continue;
    break;
  }
  throw lastErr;
}

const cache = new Map();
const CACHE_MAX_SIZE = 1000; // LRU eviction limit
const NEG_TTL_MS = 5000;     // fast-fail window for failed keys (outage storm bound)
const cacheAccessOrder = new Set(); // For LRU tracking
const inflight = new Map();  // key -> Promise (SINGLE-FLIGHT: concurrent callers join, never duplicate a fetch)

function cached(key, ttlMs, fn) {
  const now = Date.now();
  const hit = cache.get(key);
  if (hit && !hit.err && now - hit.at < ttlMs) {
    // Update LRU order
    cacheAccessOrder.delete(key);
    cacheAccessOrder.add(key);
    return Promise.resolve(hit.val);
  }
  // NEGATIVE CACHE (2026-11-07 OOM LAW): during an outage every producer poll
  // used to hit raw() directly (measured 60+ calls/s -> the unbounded throttle
  // queue pinned ~64MB/min of async contexts -> 4GB heap death). A failed key
  // now fast-fails for NEG_TTL_MS without touching the network, so any number
  // of callers self-bound to ~one real attempt per key per window.
  if (hit && hit.err && now - hit.at < NEG_TTL_MS) {
    return Promise.reject(hit.err);
  }
  const ex = inflight.get(key);
  if (ex) return ex;
  const p = Promise.resolve(fn()).then(val => {
    inflight.delete(key);
    // Evict oldest if at capacity
    if (cache.size >= CACHE_MAX_SIZE && !cache.has(key)) {
      const oldestKey = cacheAccessOrder.values().next().value;
      if (oldestKey) {
        cacheAccessOrder.delete(oldestKey);
        cache.delete(oldestKey);
      }
    }
    cache.set(key, { at: now, val });
    cacheAccessOrder.delete(key);
    cacheAccessOrder.add(key);
    return val;
  }, err => {
    inflight.delete(key);
    if (hit && !hit.err) return hit.val; // serve the last GOOD value on error
    if (hit && hit.err) { hit.at = Date.now(); throw err; } // already negative: refresh window
    // record a negative entry (same LRU bookkeeping)
    if (cache.size >= CACHE_MAX_SIZE && !cache.has(key)) {
      const oldestKey = cacheAccessOrder.values().next().value;
      if (oldestKey) {
        cacheAccessOrder.delete(oldestKey);
        cache.delete(oldestKey);
      }
    }
    cache.set(key, { at: Date.now(), err });
    cacheAccessOrder.delete(key);
    cacheAccessOrder.add(key);
    throw err;
  });
  inflight.set(key, p);
  return p;

}

// Cache statistics
function getCacheStats() {
  return {
    size: cache.size,
    maxSize: CACHE_MAX_SIZE,
    keys: Array.from(cache.keys()).slice(0, 20)
  };
}

// Clear cache
function clearCache() {
  cache.clear();
  cacheAccessOrder.clear();
}

// Warm cache for critical endpoints
async function warmCache() {
  const criticalEndpoints = [
    // 2026-11-04: /portfolio/balance removed from warmup. The warm was a signed
    // live-key read at every boot - one more drain on the shared key's tight
    // per-key budget. The mirror never needed it (realBalanceCash is inert).
    { route: '/markets', opts: { query: { limit: 5, status: 'open', series_ticker: 'KXBTC15M' } } },
    { route: '/markets', opts: { query: { limit: 5, status: 'open', series_ticker: 'KXETH15M' } } },
  ];
  
  let warmed = 0;
  for (const { route, opts } of criticalEndpoints) {
    const key = 'GET ' + route + ' ' + JSON.stringify(opts.query || {});
    if (!cache.has(key)) {
      try {
        await cached(key, 1500, async () => {
          const data = await raw('dry', 'GET', route, opts);
          return { data, source: 'dry', host: LIVE_BASE, ms: 0, at: new Date().toISOString() };
        });
        warmed++;
      } catch (e) {
        console.warn('[cache] Warm failed for', route, e.message);
      }
    }
  }
  console.log('[cache] Warmed', warmed, 'endpoints');
}

// Periodic cache cleanup
setInterval(() => {
  const now = Date.now();
  for (const [key, val] of cache.entries()) {
    if (now - val.at > 300000) { // 5 minutes
      cache.delete(key);
      cacheAccessOrder.delete(key);
    }
  }
}, 60000);

// PUBLIC MARKET DATA (2026-11-04 shared-key fix): /markets, /events, /series
// are unauthenticated on the live exchange. Unsigned requests are rate-limited
// by IP, not by the API key, so the dry mirror no longer eats the LIVE
// account's per-key request budget (the sustained /portfolio/balance 429s).
async function publicGet(route, query) {
  const qs = query && Object.keys(query).length ? '?' + new URLSearchParams(query).toString() : '';
  const url = LIVE_BASE + route + qs;
  // The public path is the SAME throttling scope the signed dry fallback uses
  // (per-IP on the live host), so it must respect the SAME breaker and the SAME
  // pacer bucket. Before 2026-11-28 this bypassed both, so a 429 storm tripled
  // itself: publicGet -> raw('dry') -> raw('demo') all hit the network.
  const scope = 'public@' + LIVE_BASE;
  const openB = RATE_BREAKER.isOpen(scope);
  if (openB) {
    const e = new Error('429 breaker open (' + scope + '): cooloff ' + Math.ceil((openB.until - Date.now()) / 1000) + 's left (trips ' + openB.trips + ')');
    e.status = 429; e.breaker = true;
    throw e;
  }
  const pubCost = endpointCost('GET', route);
  await PACER.take(scope, pubCost);
  PACER.note('GET ' + route + ' (unsigned)', pubCost);
  let r;
  try {
    r = await fetch(url, { headers: { 'Accept': 'application/json' }, signal: AbortSignal.timeout(15000) });
  } catch (e) {
    throw new Error('public network: ' + (e.message || e));
  }
  const text = await r.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch (e) { parsed = { raw: text }; }
  if (!r.ok) {
    if (r.status === 429) {
      const raHdr = parseInt(r.headers.get('retry-after') || '', 10);
      const raBody = (parsed && parsed.retry_after != null) ? parseInt(parsed.retry_after, 10) : NaN;
      const resetSec = parseFloat(r.headers.get('x-ratelimit-reset') || '');
      const raSec = (Number.isFinite(raHdr) && raHdr > 0) ? raHdr
        : ((Number.isFinite(raBody) && raBody > 0) ? raBody
          : ((Number.isFinite(resetSec) && resetSec > 0) ? resetSec : 0));
      const raMs = Math.max(0, raSec * 1000);
      note429(scope, 'GET ' + route + qs + ' (unsigned)', r, parsed);
      RATE_BREAKER.open(scope, raMs);
    }
    throw new Error('HTTP ' + r.status + ' GET ' + route + qs + ' :: ' + text.slice(0, 300));
  }
  RATE_BREAKER.noteSuccess(scope);
  return parsed;
}

// Live-first with demo fallback. Every return is stamped with provenance so the
// dashboard (and the operator) can see exactly which host answered.
async function get(route, opts) {
  opts = opts || {};
  const key = 'GET ' + route + ' ' + JSON.stringify(opts.query || {});
  // 429 HYGIENE (2026-11-28): default TTL 1.5s -> 2.5s. The engine tick is 2s,
  // so a 1.5s TTL meant EVERY lane refetched its series EVERY tick; the public
  // (unsigned, IP-rate-limited) path then tripped the 429 breaker and starved
  // the lanes. 2.5s keeps these horizons fresh while cutting the fetch rate.
  return cached(key, opts.ttlMs || 2500, async () => {
    const started = Date.now();
    // AUTH-FIRST (2026-11-28, the permanent 429 fix). Market data used to be
    // fetched UNSIGNED here, which parked every quote in Kalshi's low, shared,
    // unauthenticated per-IP tier - the 429 storms that starved all eight lanes.
    // A signed read on the production key is metered against this account's Read
    // bucket instead (refill 200 tokens/s, bucket 600, /markets = 10 tokens =>
    // 20 req/s). Read and Write are SEPARATE buckets, so this can never starve
    // the LIVE book's order placement.
    let liveErr = null;
    try {
      const data = await raw('dry', 'GET', route, opts);
      return { data, source: 'signed', host: LIVE_BASE, ms: Date.now() - started, at: new Date().toISOString() };
    } catch (e) {
      liveErr = e;
      // A breaker trip means the KEY budget is exhausted; the unsigned path
      // shares this IP and would only deepen the storm. A PACED-OUT rejection
      // means we refused to spend an unpaid request, so the fallback chain must
      // stop here too - otherwise the pacing was pointless.
      if (e && (e.breaker || e.paced)) throw e;
      // A plain 429 IS a budget verdict, not a signature failure (2026-12-04). Falling
      // through it spent two more 50-token reads to learn nothing: the unsigned path shares
      // this IP's read budget, so it 429s too, and the demo venue cannot serve these markets
      // at all - it failed every time with 'DECODER routines::unsupported' because the DRY
      // account now signs Ed25519. Each ladder 429 therefore cost 50 tokens for the real try
      // plus 100 tokens of guaranteed-useless retries, which is how one starvation became a
      // storm. The mirror still degrades to unsigned/demo on a 401/403, where a key really is
      // unusable - just not when the answer is simply 'you are over budget'.
      if (e && Number(e.status) === 429) throw e;
    }
    // UNSIGNED FALLBACK - only when the signature itself failed (401/403), i.e.
    // no key is usable for this route. Kept so the mirror degrades instead of
    // going dark.
    if (!route.startsWith('/portfolio')) {
      try {
        const data = await publicGet(route, opts.query);
        return { data, source: 'public', host: LIVE_BASE, ms: Date.now() - started, at: new Date().toISOString() };
      } catch (e) {
        if (e && e.breaker) throw e;
      }
    }
    try {
      const data = await raw('demo', 'GET', route, opts);
      return { data, source: 'demo', host: DEMO_BASE, ms: Date.now() - started, at: new Date().toISOString(), live_error: String(liveErr.message || liveErr) };
    } catch (demoErr) {
      const e = new Error('signed: ' + (liveErr.message || liveErr) + ' | demo: ' + (demoErr.message || demoErr));
      e.live_error = String(liveErr.message || liveErr);
      e.demo_error = String(demoErr.message || demoErr);
      throw e;
    }
  });
}

async function post(route, body) {
  try {
    const data = await raw('dry', 'POST', route, { body });
    return { data, source: 'dry', host: LIVE_BASE };
  } catch (liveErr) {
    const data = await raw('demo', 'POST', route, { body });
    return { data, source: 'demo', host: DEMO_BASE, live_error: String(liveErr.message || liveErr) };
  }
}

// Convenience methods for common queries
async function portfolio() {
  // Fetch from all shards and aggregate using live account (which has shard config)
  const shards = ['crypto', 'politics', 'sports', 'finance'];
  let totalBalance = 0;
  let allPositions = [];
  let allFills = [];
  let lastSource = 'demo';
  let lastHost = DEMO_BASE;
  
  for (const shardName of shards) {
    try {
      const exchangeIndex = accounts.live.shards[shardName] || 0;
      const subaccount = accounts.live.subaccount || 0;
      
      // Use raw('live', ...) to get shard-specific data
      const bal = await raw('live', 'GET', '/portfolio/balance', { 
        query: { exchange_index: exchangeIndex, subaccount: subaccount }, 
        ttlMs: 4000 
      });
      const pos = await raw('live', 'GET', '/portfolio/positions', { 
        query: { limit: 200, exchange_index: exchangeIndex, subaccount: subaccount }, 
        ttlMs: 8000 
      });
      
      if (bal && bal.balance_available != null) {
        totalBalance += Number(bal.balance_available);
      }
      if (pos) {
        allPositions = allPositions.concat(pos);
      }
      
      lastSource = 'live';
      lastHost = LIVE_BASE;
    } catch (e) {
      console.error(`Portfolio fetch failed for shard ${shardName}:`, e.message);
    }
  }
  
  // Also fetch fills from primary shard (crypto)
  let fills = null;
  try { 
    fills = await raw('live', 'GET', '/portfolio/fills', { 
      query: { limit: 200, exchange_index: accounts.live.shards.crypto || 0, subaccount: accounts.live.subaccount || 0 }, 
      ttlMs: 15000 
    }); 
  } catch (e) { }
  
  return {
    balance: { balance_available: totalBalance, balance_total: totalBalance },
    positions: allPositions,
    fills: fills || null,
    source: lastSource,
    host: lastHost,
  };
}

async function markets(series, limit) {
  return get('/markets', { query: { limit: limit || 5, status: 'open', series_ticker: series }, ttlMs: 2500 });
}

module.exports = { loadEnv, ENV, ENV_SOURCES, accounts, sign, raw, get, post, LIVE_BASE, DEMO_BASE, cache, portfolio, markets, getCacheStats, clearCache, warmCache, RATE_BREAKER, PACER };
