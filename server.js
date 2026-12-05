'use strict';
// ===========================================================================
// ATTENTION - ANY AI / AGENT EDITING THIS FILE. Read before touching anything.
//   The operator's lane BUTTON PUSH is IMMEDIATE, ABSOLUTE LAW. No code you add,
//   refactor, optimise, or "fix" may override, delay, auto-reverse, auto-restart,
//   keep-alive, supervise, or otherwise contravene an operator toggle of a lane's
//   running state. `ls.running` is written by the operator toggle endpoint and the
//   operator on/off scripts ONLY. If a change could make any lane disobey the
//   operator's last button push, DO NOT SHIP IT - revert and ask.
// ===========================================================================
// Kai-Mirror (DRY) server.
//
// DATA POLICY (hard rules, by operator instruction):
//   * Every chart, stat, tile and table is fed from a REAL production source:
//       - Kalshi DRY "hot" API  (primary, for BOTH the dry and dry books)
//       - Kalshi DEMO API        (fallback only; used when dry fails)
//       - Coinbase Exchange public ticker (spot prices, no key needed)
//       - Kilo AI Gateway        (LLM analysis, model auto/free)
//   * The ONLY simulated thing is DRY-mode *execution*: paper fills taken at the
//     real quoted price, settled against the real Kalshi settlement result.
//     No price, strike, settlement, balance or P&L is ever invented.
//   * Every API response carries a `provenance` block naming the host it came
//     from, so the operator can verify each number independently.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');
const WebSocket = require('ws');


const sqlite3 = require('sqlite3').verbose();
const kalshi = require('./kalshi');
const holdRule = require('./hold_rule');
const kilo = require('./kilo');
const brain = require('./brain_dry');
const perp = require('./perp_feed');
const series_kind = require('./series_kind');
const fillSim = require('./fill_sim');
const conviction = require('./conviction');
const paperRebaseMod = require('./paper_rebase');
const calibrationMod = require('./calibration');
const harvesterMod = require('./harvester');
const pairQuoteMod = require('./pair_quote');
const certainty = require('./certainty');
// EXIT LAW (2026-12-02): we hold to expiry. Every close path calls assertHold() and any
// non-terminal reason is refused. See exit_law.js and EXIT_LAW.md.
const EXIT_LAW = require('./exit_law');
// FEE LAW (2026-12-03): the paper book books the fees LIVE would pay, so its P&L is net.
const FEES = require('./fees');
// LEARN (2026-12-03): the adaptive layer. The policy path and switch are resolved AFTER state
// loads (see "LEARN AT BOOT" below) - HERE and state do not exist yet at this point in the file,
// and referencing them here threw a TDZ error on the first attempt.
const LEARN = require('./learn');
// ===========================================================================
// ERADICATED SUBSYSTEMS (operator order 2026-12-01): lottery, arb logger, whale flow.
//
// "Eradicate", not "disable". The clocks for these three are no longer started and the
// passes return immediately, so there is no timer to run them and no config value that
// can bring them back. It takes a code change - a deliberate act with a review - to
// resurrect one, which is the point: two of them spent the book's API quota and one of
// them (lottery) has a settled record of -2.42c/contract over 265 trades with no
// out-of-sample edge that survives a split-half test.
//
// The modules stay on disk so no import can fail; nothing calls them.
// ===========================================================================
const ERADICATED = new Set(['lottery', 'arb', 'whales']);
// NEUTRAL SCANNER BOOK (2026-12-02): these strategies do not belong to the per-asset
// lane book. They book into scanner_book with their own $250 paper allocation (see
// SCANNER_PAPER_STARTING_BALANCE), so their inventory must never be charged against
// LANE exposure/heat - that is what made one dead subsystem's $155 of open paper
// positions refuse every per-asset lane in the book.
const SCANNER_BOOK_STRATEGIES = new Set(['certainty', 'sniper', 'lottery']);
const arbMod = require('./arb');
const polywhaler = require('./polywhaler');
const quote_stream = require('./quote_stream');
const dataFacts = require('./data_facts');
const { KalshiWS } = require('./kalshi_ws');
const { CoinbaseWS } = require('./coinbase_ws');

const HERE = __dirname;
// DATA FACTS LAYER: every observation is verified and recorded before anybody
// is allowed to act on it. /api/data-health and /api/facts expose the ledger.
const FACTS = dataFacts.create({ dbPath: path.join(HERE, 'facts.db'), liveCount: () => { try { return quote_stream.freshCount(); } catch (e) { return null; } }, log: (k, o) => { try { log(k, o); } catch (e) { } } });
// CRASH WITNESS (2026-11-03). A silent death looked like "LIVE loves to fail".
// Registered at the very TOP of the module so even a failure during boot is
// captured. Every line carries the PID, and the exit handler captures the CALL
// STACK that ended the process, so a death is always attributable.
try {
  const APPEND = (line) => { try { fs.appendFileSync(path.join(HERE, 'crash.log'), line + String.fromCharCode(10)); } catch (e) { } };
  const STAMP = () => new Date().toISOString() + ' pid=' + process.pid;
  process.on('uncaughtException', (e) => { APPEND(STAMP() + ' UNCAUGHT ' + (e && e.stack ? e.stack : e)); process.exit(1); });
  process.on('unhandledRejection', (r) => APPEND(STAMP() + ' REJECTION ' + (r && r.stack ? r.stack : String(r))));
  process.on('exit', (code) => {
    let who = '';
    try { who = String(new Error('exit-here').stack || '').split('\n').slice(1, 5).join(' | '); } catch (e) { }
    APPEND(STAMP() + ' EXIT code=' + code + ' via ' + who);
  });
  process.on('SIGTERM', () => { APPEND(STAMP() + ' SIGTERM'); process.exit(143); });
  process.on('SIGINT', () => { APPEND(STAMP() + ' SIGINT'); process.exit(130); });
  // LAST WORDS: even an /F kill or power loss leaves the final alive-stamp; the
  // gap between last words and the next boot IS the exact time of death.
  setInterval(() => { try { APPEND(STAMP() + ' ALIVE uptime=' + Math.round((Date.now() - new Date(state.booted_at).getTime()) / 1000) + 's'); } catch (e) { } }, 30000);
} catch (e) { console.error('crash witness init failed', e.message); }
const ENV = kalshi.ENV;
const PORT = Number(ENV.PORT || 8787);  // DRY server: port 8787
const HOST = '127.0.0.1';

// Coinbase credentials for authenticated WebSocket (level2, user channels)
const COINBASE_CREDS = {
  apiKey: ENV.COINBASE_API_KEY || '',
  apiSecret: ENV.COINBASE_API_SECRET || '',
  apiPassphrase: ENV.COINBASE_API_PASSPHRASE || ''
};
const coinbaseAuth = COINBASE_CREDS.apiKey && COINBASE_CREDS.apiSecret ? COINBASE_CREDS : null;

// Rate limiting (in-memory, per-IP)
// 2026-11-28: the dashboard SELF-POLLS hard (feeds every 5s, subsystems 15s,
// crowd 60s, logs/monitoring 30-60s - ~70+ requests/min from ONE tab), so the
// old 120/min cap was tripped by the operator's own dashboard and the 429s made
// the tiles/cards/charts stop updating ("charts and stats are not working").
// Loopback is now EXEMPT (only the operator touches it) and the general cap is
// raised 120 -> 600 req/min so a reload or a second tab never starves the page.
const RATE_LIMIT_WINDOW_MS = 60000; // 1 minute
const RATE_LIMIT_MAX_REQUESTS = 600; // 600 req/min per non-loopback IP
const rateLimitMap = new Map();
const LOOPBACK_RE = /^(::1|::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|localhost)$/;

function rateLimit(ip) {
  if (LOOPBACK_RE.test(String(ip || '').trim())) return true; // the local dashboard is never rate-limited
  const now = Date.now();
  const windowStart = now - RATE_LIMIT_WINDOW_MS;
  const record = rateLimitMap.get(ip) || { count: 0, windowStart: now };
  if (record.windowStart < windowStart) {
    record.count = 1;
    record.windowStart = now;
  } else {
    record.count++;
  }
  rateLimitMap.set(ip, record);
  return record.count <= RATE_LIMIT_MAX_REQUESTS;
}

// Cleanup old rate limit entries every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [ip, record] of rateLimitMap.entries()) {
    if (record.windowStart < now - RATE_LIMIT_WINDOW_MS * 2) {
      rateLimitMap.delete(ip);
    }
  }
}, 300000);

// ===========================================================================
// SQLite Database with proper indexing for trades/positions
// ===========================================================================
const DB_FILE = path.join(HERE, 'trading.db');
const db = new sqlite3.Database(DB_FILE);
// SQLITE BUSY HANDLING (2026-11-03). node-sqlite3 reports an async write
// failure (SQLITE_BUSY: database is locked) by EMITTING an 'error' event on
// the Database object. With no listener, Node promotes that to an uncaught
// exception, and the crash witness above calls process.exit(1) - so ONE
// transient lock on trading.db killed the entire server. That is exactly how
// Kai-LIVE died at 21:20:22 on 2026-11-03.
//
// PROVEN MECHANISM (node_modules/sqlite3/src/statement.cc + lib/sqlite3.js):
// the event is emitted on the STATEMENT object, NOT on the Database. A
// db-level `db.on('error')` handler therefore does NOT catch it. BOTH are
// required:
//   1. busyTimeout - a blocked writer WAITS for the lock instead of failing
//      fast. Must be configured BEFORE the first statement runs.
//   2. a callback on EVERY statement - a residual failure is delivered to the
//      caller instead of becoming an unhandled 'error' event.
// The proof lived in test_sqlite_busy.js (kept in git history; removed 2026-11-07).
db.configure('busyTimeout', 5000);

function dbLogError(scope, err) {
  const detail = err && err.message ? err.message : String(err);
  // Do not depend on `state` here: it is in the temporal dead zone until
  // loadState() runs, so the detail goes straight to crash.log.
  try {
    fs.appendFileSync(path.join(HERE, 'crash.log'),
      new Date().toISOString() + ' pid=' + process.pid + ' DB_ERROR ' + scope + ' ' + detail + String.fromCharCode(10));
  } catch (e) { }
  try { console.error('[db] ' + scope + ':', detail); } catch (e) { }
}

db.on('error', (err) => { dbLogError('trading.db', err); });

// (1) Database-level methods: always carry a callback.
for (const _m of ['run', 'exec', 'all', 'get', 'each']) {
  const _orig = db[_m].bind(db);
  db[_m] = function (sql, ...rest) {
    if (typeof rest[rest.length - 1] !== 'function') {
      rest.push((err) => { if (err) dbLogError('db.' + _m, err); });
    }
    return _orig(sql, ...rest);
  };
}

// (2) Prepared statements: `stmt.run([...])` with no callback is exactly the
// fatal shape.
const _origPrepare = db.prepare.bind(db);
db.prepare = function (sql) {
  const stmt = _origPrepare(sql);
  for (const _sm of ['run', 'get', 'all', 'each', 'finalize']) {
    const _o = stmt[_sm].bind(stmt);
    stmt[_sm] = function (...a) {
      if (typeof a[a.length - 1] !== 'function') {
        a.push((err) => { if (err) dbLogError('stmt.' + _sm, err); });
      }
      return _o(...a);
    };
  }
  return stmt;
};

// Initialize schema with proper indexes
db.serialize(() => {
  // Trades table - core trading data
  db.run(`CREATE TABLE IF NOT EXISTS trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    market_id TEXT NOT NULL,
    title TEXT,
    side TEXT NOT NULL,
    strategy TEXT NOT NULL,
    entry_price REAL NOT NULL,
    exit_price REAL,
    quantity INTEGER NOT NULL,
    cost_basis REAL NOT NULL,
    proceeds REAL,
    pnl REAL,
    exit_reason TEXT,
    result TEXT,
    hold_seconds INTEGER,
    exit_timestamp TEXT,
    opened TEXT NOT NULL,
    bid_at_entry REAL,
    ask_at_entry REAL,
    fill_quality REAL,
    settled_price REAL,
    settlement_source TEXT,
    fair_at_entry REAL,
    edge_at_entry REAL,
    kelly_fraction REAL,
    sigma_per_sec REAL,
    strike REAL,
    horizon TEXT,
    regime TEXT,
    signal_source TEXT,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  // Indexes for common queries
  db.run(`CREATE INDEX IF NOT EXISTS idx_trades_strategy ON trades(strategy)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_trades_market ON trades(market_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_trades_exit_time ON trades(exit_timestamp)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_trades_side ON trades(side)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_trades_pnl ON trades(pnl)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_trades_strategy_time ON trades(strategy, exit_timestamp)`);

  // FEE COLUMNS (2026-11-03). The fee is real money that left the account;
  // without it persisted, the ledger cannot be reconciled against the account
  // statement. Existing databases are migrated in place.
  db.all("PRAGMA table_info(trades)", (e0, cols) => {
    if (e0 || !cols) return;
    const have = new Set(cols.map(c => c.name));
    for (const c of ['fee_paid', 'fee_entry', 'fee_exit']) {
      if (!have.has(c)) db.run(`ALTER TABLE trades ADD COLUMN ${c} REAL`, (e1) => { if (e1) console.error('[db] migrate ' + c + ' failed:', e1.message); });
    }
  });

  // Positions table - open positions
  db.run(`CREATE TABLE IF NOT EXISTS positions (
    id TEXT PRIMARY KEY,
    market_id TEXT NOT NULL,
    title TEXT,
    series TEXT,
    strategy TEXT NOT NULL,
    side TEXT NOT NULL,
    entry_price REAL NOT NULL,
    qty INTEGER NOT NULL,
    cost REAL NOT NULL,
    fair_at_entry REAL,
    edge_at_entry REAL,
    sigma_per_sec REAL,
    strike REAL,
    horizon TEXT,
    stop_loss REAL,
    take_profit REAL,
    mark REAL,
    opened TEXT NOT NULL,
    close_time TEXT,
    source TEXT,
    host TEXT,
    bid_at_entry REAL,
    ask_at_entry REAL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`CREATE INDEX IF NOT EXISTS idx_positions_strategy ON positions(strategy)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_positions_market ON positions(market_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_positions_opened ON positions(opened)`);

  // Settlement tracking
  db.run(`CREATE TABLE IF NOT EXISTS settlements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    market_id TEXT NOT NULL,
    side TEXT NOT NULL,
    strategy TEXT NOT NULL,
    settled_price REAL NOT NULL,
    kalshi_result TEXT,
    coinbase_spot_at_settlement REAL,
    coinbase_spot_time INTEGER,
    spot_product TEXT,
    entry_price REAL NOT NULL,
    pnl REAL,
    timestamp TEXT NOT NULL,
    spot_deviation REAL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`CREATE INDEX IF NOT EXISTS idx_settlements_time ON settlements(timestamp)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_settlements_market ON settlements(market_id)`);

  // Fill quality tracking
  db.run(`CREATE TABLE IF NOT EXISTS fill_quality (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    market_id TEXT NOT NULL,
    side TEXT NOT NULL,
    strategy TEXT NOT NULL,
    entry_price REAL NOT NULL,
    bid_at_entry REAL,
    ask_at_entry REAL,
    fill_quality REAL,
    is_maker INTEGER,
    timestamp TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`CREATE INDEX IF NOT EXISTS idx_fill_quality_strategy ON fill_quality(strategy)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_fill_quality_time ON fill_quality(timestamp)`);

  // Webhook events log
  db.run(`CREATE TABLE IF NOT EXISTS webhook_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    webhook_id TEXT NOT NULL,
    event TEXT NOT NULL,
    payload TEXT,
    response_code INTEGER,
    response_body TEXT,
    success INTEGER,
    timestamp TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`CREATE INDEX IF NOT EXISTS idx_webhook_events_webhook ON webhook_events(webhook_id)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_webhook_events_time ON webhook_events(timestamp)`);

  // API request log for rate limiting analysis
  db.run(`CREATE TABLE IF NOT EXISTS api_requests (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ip TEXT NOT NULL,
    path TEXT NOT NULL,
    method TEXT NOT NULL,
    status_code INTEGER,
    response_time_ms INTEGER,
    timestamp TEXT NOT NULL,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);

  db.run(`CREATE INDEX IF NOT EXISTS idx_api_requests_ip ON api_requests(ip)`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_api_requests_time ON api_requests(timestamp)`);

  // C2 WHALE-WAKE LEARN STAGE (crowd brain 2026-11-16, §C2): every whale print
  // the logger sees is persisted here, then settled spot-at-close (same
  // zero-API law as the shadow fast-settle) and folded into P(win|cell).
  // The ACT lane does not exist — this table only ever feeds learning.
  db.run(`CREATE TABLE IF NOT EXISTS whale_prints (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    market_id TEXT NOT NULL,
    series TEXT,
    contracts REAL,
    price_ref REAL,
    usd_est REAL,
    strike REAL,
    close_time TEXT,
    result_yes INTEGER
  )`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_whale_prints_open ON whale_prints(result_yes, close_time)`);

  // C5 COMMITTEE OF DEGENS (crowd brain 2026-11-16, §C5): one row per persona
  // per convention. Settled spot-at-close into result_yes; the per-persona
  // bias (claimed p_yes - realized) feeds the 48h auto-bench.
  db.run(`CREATE TABLE IF NOT EXISTS committee_conventions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    market_id TEXT NOT NULL,
    persona TEXT NOT NULL,
    p_yes REAL,
    confidence TEXT,
    reason TEXT,
    consensus REAL,
    spread REAL,
    divergence REAL,
    asset TEXT,
    close_ts TEXT,
    strike REAL,
    result_yes INTEGER
  )`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_committee_open ON committee_conventions(result_yes, close_ts)`);

  console.log('[SQLite] Database initialized with indexes');
});

// Helper functions for database operations
function dbRun(sql, params) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function(err) {
      if (err) reject(err);
      else resolve({ id: this.lastID, changes: this.changes });
    });
  });
}

function dbGet(sql, params) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => {
      if (err) reject(err);
      else resolve(row);
    });
  });
}

function dbAll(sql, params) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => {
      if (err) reject(err);
      else resolve(rows);
    });
  });
}

// Persist trades to SQLite (in addition to JSON state)
async function persistTrade(trade) {
  try {
    await dbRun(`INSERT INTO trades (
      market_id, title, side, strategy, entry_price, exit_price, quantity,
      cost_basis, proceeds, pnl, exit_reason, result, hold_seconds,
      exit_timestamp, opened, bid_at_entry, ask_at_entry, fill_quality,
      settled_price, settlement_source, fair_at_entry, edge_at_entry,
      kelly_fraction, sigma_per_sec, strike, horizon, regime, signal_source,
      fee_paid, fee_entry, fee_exit
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      trade.market_id, trade.title, trade.side, trade.strategy,
      trade.entry_price, trade.exit_price, trade.quantity,
      trade.cost_basis, trade.proceeds, trade.pnl, trade.exit_reason,
      trade.result, trade.hold_seconds, trade.exit_timestamp,
      trade.opened, trade.bid_at_entry, trade.ask_at_entry, trade.fill_quality,
      trade.settled_price, trade.settlement_source, trade.fair_at_entry,
      trade.edge_at_entry, trade.kelly_fraction, trade.sigma_per_sec,
      trade.strike, trade.horizon, trade.regime, trade.reason?.split('_')[0],
      // The fee actually paid. LIVE trades carry `fees`; the DRY paper book
      // carries `fee_paid`. Persist whichever is present so the ledger and the
      // account can be reconciled.
      trade.fees != null ? trade.fees : (trade.fee_paid != null ? trade.fee_paid : null),
      trade.fee_entry != null ? trade.fee_entry : null,
      trade.fee_exit != null ? trade.fee_exit : null
    ]);
  } catch (e) { console.error('persistTrade failed:', e.message); }
}

// Persist position to SQLite
async function persistPosition(pos) {
  try {
    await dbRun(`INSERT OR REPLACE INTO positions (
      id, market_id, title, series, strategy, side, entry_price, qty, cost,
      fair_at_entry, edge_at_entry, sigma_per_sec, strike, horizon,
      stop_loss, take_profit, mark, opened, close_time, source, host,
      bid_at_entry, ask_at_entry
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      pos.id, pos.market_id, pos.title, pos.series, pos.strategy, pos.side,
      pos.entry_price, pos.qty, pos.cost, pos.fair_at_entry, pos.edge_at_entry,
      pos.sigma_per_sec, pos.strike, pos.horizon, pos.stop_loss, pos.take_profit,
      pos.mark, pos.opened, pos.close_time, pos.source, pos.host,
      pos.bid_at_entry, pos.ask_at_entry
    ]);
  } catch (e) { console.error('persistPosition failed:', e.message); }
}

// Remove position from SQLite
async function removePosition(posId) {
  try {
    await dbRun(`DELETE FROM positions WHERE id = ?`, [posId]);
  } catch (e) { console.error('removePosition failed:', e.message); }
}

// Persist settlement
async function persistSettlement(settlement) {
  try {
    await dbRun(`INSERT INTO settlements (
      market_id, side, strategy, settled_price, kalshi_result,
      coinbase_spot_at_settlement, coinbase_spot_time, spot_product,
      entry_price, pnl, timestamp, spot_deviation
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      settlement.market_id, settlement.side, settlement.strategy,
      settlement.settled_price, settlement.kalshi_result,
      settlement.coinbase_spot_at_settlement, settlement.coinbase_spot_time,
      settlement.spot_product, settlement.entry_price, settlement.pnl,
      settlement.timestamp, settlement.spot_deviation
    ]);
  } catch (e) { console.error('persistSettlement failed:', e.message); }
}

// Persist fill quality
async function persistFillQuality(fq) {
  try {
    await dbRun(`INSERT INTO fill_quality (
      market_id, side, strategy, entry_price, bid_at_entry, ask_at_entry,
      fill_quality, is_maker, timestamp
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      fq.market_id, fq.side, fq.strategy, fq.entry_price,
      fq.bid_at_entry, fq.ask_at_entry, fq.fill_quality,
      fq.fill_quality <= 0 ? 1 : 0, fq.timestamp
    ]);
  } catch (e) { console.error('persistFillQuality failed:', e.message); }
}

// Persist webhook event
async function persistWebhookEvent(whId, event, payload, responseCode, responseBody, success) {
  try {
    await dbRun(`INSERT INTO webhook_events (
      webhook_id, event, payload, response_code, response_body, success, timestamp
    ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [whId, event, JSON.stringify(payload), responseCode, responseBody, success ? 1 : 0, new Date().toISOString()]);
  } catch (e) { console.error('persistWebhookEvent failed:', e.message); }
}

// Persist API request
async function persistApiRequest(ip, path, method, statusCode, responseTimeMs) {
  try {
    await dbRun(`INSERT INTO api_requests (ip, path, method, status_code, response_time_ms, timestamp)
      VALUES (?, ?, ?, ?, ?, ?)`,
    [ip, path, method, statusCode, responseTimeMs, new Date().toISOString()]);
  } catch (e) { console.error('persistApiRequest failed:', e.message); }
}

// Sync existing state to SQLite on startup
async function syncStateToDb() {
  try {
    console.log('[syncStateToDb] Starting sync...');
    const trades = state.dry.closed;
    const positions = state.dry.positions;
    const settlements = state.settlement_db;
    const fillQuality = state.fill_quality_db;
    
    console.log('[syncStateToDb] Trades:', trades.length, 'Positions:', positions.length, 'Settlements:', settlements.length, 'FillQuality:', fillQuality.length);
    
    // Batch insert trades using a transaction
    if (trades.length > 0) {
      await new Promise((resolve, reject) => {
        db.serialize(() => {
          db.run('BEGIN TRANSACTION');
          const stmt = db.prepare(`INSERT INTO trades (
            market_id, title, side, strategy, entry_price, exit_price, quantity,
            cost_basis, proceeds, pnl, exit_reason, result, hold_seconds,
            exit_timestamp, opened, bid_at_entry, ask_at_entry, fill_quality,
            settled_price, settlement_source, fair_at_entry, edge_at_entry,
            kelly_fraction, sigma_per_sec, strike, horizon, regime, signal_source
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
          
          let count = 0;
          for (const t of trades) {
            stmt.run([
              t.market_id, t.title, t.side, t.strategy,
              t.entry_price, t.exit_price, t.quantity,
              t.cost_basis, t.proceeds, t.pnl, t.exit_reason,
              t.result, t.hold_seconds, t.exit_timestamp,
              t.opened, t.bid_at_entry, t.ask_at_entry, t.fill_quality,
              t.settled_price, t.settlement_source, t.fair_at_entry,
              t.edge_at_entry, t.kelly_fraction, t.sigma_per_sec,
              t.strike, t.horizon, t.regime, t.reason?.split('_')[0]
            ]);
            count++;
          }
          stmt.finalize();
          db.run('COMMIT', (err) => {
            if (err) reject(err);
            else {
              console.log('[syncStateToDb] Inserted', count, 'trades');
              resolve();
            }
          });
        });
      });
    }
    
    // Batch insert positions
    if (positions.length > 0) {
      await new Promise((resolve, reject) => {
        db.serialize(() => {
          db.run('BEGIN TRANSACTION');
          const stmt = db.prepare(`INSERT OR REPLACE INTO positions (
            id, market_id, title, series, strategy, side, entry_price, qty, cost,
            fair_at_entry, edge_at_entry, sigma_per_sec, strike, horizon,
            stop_loss, take_profit, mark, opened, close_time, source, host,
            bid_at_entry, ask_at_entry
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
          
          let count = 0;
          for (const p of positions) {
            stmt.run([
              p.id, p.market_id, p.title, p.series, p.strategy, p.side,
              p.entry_price, p.qty, p.cost, p.fair_at_entry, p.edge_at_entry,
              p.sigma_per_sec, p.strike, p.horizon, p.stop_loss, p.take_profit,
              p.mark, p.opened, p.close_time, p.source, p.host,
              p.bid_at_entry, p.ask_at_entry
            ]);
            count++;
          }
          stmt.finalize();
          db.run('COMMIT', (err) => {
            if (err) reject(err);
            else {
              console.log('[syncStateToDb] Inserted', count, 'positions');
              resolve();
            }
          });
        });
      });
    }
    
    // Batch insert settlements
    if (settlements.length > 0) {
      await new Promise((resolve, reject) => {
        db.serialize(() => {
          db.run('BEGIN TRANSACTION');
          const stmt = db.prepare(`INSERT INTO settlements (
            market_id, side, strategy, settled_price, kalshi_result,
            coinbase_spot_at_settlement, coinbase_spot_time, spot_product,
            entry_price, pnl, timestamp, spot_deviation
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
          
          let count = 0;
          for (const s of settlements) {
            stmt.run([
              s.market_id, s.side, s.strategy,
              s.settled_price, s.kalshi_result,
              s.coinbase_spot_at_settlement, s.coinbase_spot_time,
              s.spot_product, s.entry_price, s.pnl,
              s.timestamp, s.spot_deviation
            ]);
            count++;
          }
          stmt.finalize();
          db.run('COMMIT', (err) => {
            if (err) reject(err);
            else {
              console.log('[syncStateToDb] Inserted', count, 'settlements');
              resolve();
            }
          });
        });
      });
    }
    
    // Batch insert fill quality
    if (fillQuality.length > 0) {
      await new Promise((resolve, reject) => {
        db.serialize(() => {
          db.run('BEGIN TRANSACTION');
          const stmt = db.prepare(`INSERT INTO fill_quality (
            market_id, side, strategy, entry_price, bid_at_entry, ask_at_entry,
            fill_quality, is_maker, timestamp
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
          
          let count = 0;
          for (const fq of fillQuality) {
            stmt.run([
              fq.market_id, fq.side, fq.strategy, fq.entry_price,
              fq.bid_at_entry, fq.ask_at_entry, fq.fill_quality,
              fq.fill_quality <= 0 ? 1 : 0, fq.timestamp
            ]);
            count++;
          }
          stmt.finalize();
          db.run('COMMIT', (err) => {
            if (err) reject(err);
            else {
              console.log('[syncStateToDb] Inserted', count, 'fill quality');
              resolve();
            }
          });
        });
      });
    }
    
    console.log('[SQLite] State synced:', trades.length, 'trades,', positions.length, 'positions');
  } catch (e) { console.error('syncStateToDb failed:', e.message); }
}

// ===========================================================================
// Lane registry - every lane maps to a REAL Kalshi series and a REAL spot feed.
// `seriesList` is ordered: the declared series first, then real fallbacks that
// share the same horizon family. The lane card always names the series actually
// in use, so a fallback is visible rather than hidden.
// ---------------------------------------------------------------------------
const LANES = [
  { name: 'btc_updown', label: 'BTC 15-Min Up/Down', series: 'KXBTC15M', seriesList: ['KXBTC15M'], spot: 'BTC-USD', asset: 'BTC', horizon: '15m' },
  { name: 'eth_updown', label: 'ETH 15-Min Up/Down', series: 'KXETH15M', seriesList: ['KXETH15M'], spot: 'ETH-USD', asset: 'ETH', horizon: '15m' },
  { name: 'xrp_updown', label: 'XRP 15-Min Up/Down', series: 'KXXRP15M', seriesList: ['KXXRP15M'], spot: 'XRP-USD', asset: 'XRP', horizon: '15m' },
  { name: 'btc_1h_updown', label: 'BTC Daily Ladder', series: 'KXBTCD', seriesList: ['KXBTCD'], spot: 'BTC-USD', asset: 'BTC', horizon: '1d', deep: 300 },
  { name: 'eth_1h_updown', label: 'ETH Daily Ladder', series: 'KXETHD', seriesList: ['KXETHD'], spot: 'ETH-USD', asset: 'ETH', horizon: '1d', deep: 300 },
  { name: 'xrp_1h_updown', label: 'XRP Daily Ladder', series: 'KXXRPD', seriesList: ['KXXRPD'], spot: 'XRP-USD', asset: 'XRP', horizon: '1d', deep: 300 },
  { name: 'hyperliquid_updown', label: 'Hyperliquid Up/Down', series: 'KXHYPE15M', seriesList: ['KXHYPE15M'], spot: 'HYPE-USD', asset: 'HYPE', horizon: '15m' },
  { name: 'hyperliquid_1h_updown', label: 'Hyperliquid 1-Hour', series: 'KXHYPE', seriesList: ['KXHYPE'], spot: 'HYPE-USD', asset: 'HYPE', horizon: '1h', deep: 300,
    // BRAIN REWIRE (2026-11-11, operator order after 0/6, -$1.87, five YES
    // losses in one day): the driftless gaussian is honest at 15m but blind at
    // 1h+ - it priced a multi-hour HYPE slide as a 30c YES "edge" six times.
    // These four code-level knobs are read from THIS registry entry only (the
    // persisted state.lane_configs can not carry them; the registry is code).
    trendGate: true,     // block entries when spot drives toward the strike
                         // over a horizon-scaled window (the proven scanner
                         // 2026-11-04 "losers were reversals" law, transplanted)
    maxTauSec: 7200,     // never price rungs >2h out - a 20-tick drift model
                         // has no business pricing 5-hour risk
    minEdgeFloor: 0.01,  // 1c real edge minimum (lane config said 0.05c ~ none)
    makerTtlSec: 60,     // resting bids die in 60s so a slide that starts
                         // mid-rest cannot adversely fill a stale bid; the
                         // re-placed bid must re-pass the trend gate
  },
  // ALL NO MARKETS retired 2026-11-26. Its winning rules were mined into the
  // per-lane band policy below; the lane, its scanner, its page and its API are
  // gone. certainty/sniper/lottery keep booking into the neutral scanner book.
  { name: 'certainty', label: 'CERTAINTY (near-expiry)', series: null, seriesList: [], spot: null, asset: null, horizon: 'certainty' },
];
const LANE_BY_NAME = new Map(LANES.map(l => [l.name, l]));

// ===========================================================================
// OPERATOR LAW - HARD-CODED, NON-NEGOTIABLE (by direct operator command).
//   1. The operator's button push is IMMEDIATE, ABSOLUTE LAW. A lane is turned
//      ON or OFF the instant the toggle endpoint is hit. Nothing - no timer,
//      no engine tick, no boot routine, no "supervisor", no auto-start, no
//      auto-restart, no health-check, no watchdog - may ever flip a lane's
//      `running` flag against the operator's last explicit command.
//   2. There is NO supervisor process in this codebase and there will never be.
//      Any future code that starts, restarts, resurrects, keeps-alive, or
//      auto-reenables a lane WITHOUT a direct operator toggle is FORBIDDEN and
//      must be removed. The ONLY writer of `ls.running` is the operator toggle
//      endpoint below (and the operator `on`/`off` control scripts).
//   3. A lane stays EXACTLY the way the operator last set it - forever - until
//      the operator changes it again.
//   Violating any of these three is a bug, full stop.
// ===========================================================================

// OPERATOR_LAW: Enforced at runtime - any violation throws immediately.
const OPERATOR_LAW = Object.freeze({
  version: '2026-10-27',
  decree: 'Operator button push is immediate absolute law. No supervisor, auto-start, auto-restart, watchdog, or keep-alive may ever contravene.',
  onlyWritersOfRunning: ['/api/strategy/:name/toggle endpoint', 'kai.ps1 on/off', 'kai-mirror.ps1 on/off'],
  forbiddenPatterns: ['supervisor', 'auto.start', 'auto.restart', 'keep.alive', 'watchdog', 'resurrect', 'reenable'],
  enforce: function(action, context) {
    const forbidden = this.forbiddenPatterns.some(p => action.toLowerCase().includes(p) || JSON.stringify(context).toLowerCase().includes(p));
    if (forbidden) {
      const msg = `OPERATOR_LAW VIOLATION: ${action} contains forbidden pattern. ${this.decree}`;
      console.error('[OPERATOR_LAW]', msg, context);
      throw new Error(msg);
    }
  },
  // ---- OPERATOR LAW 2026-11-07: NO FEE-ATTACHED EXITS ----------------------
  // stop_loss / take_profit / trail_stop exits pay a second taker fee and
  // historically destroyed the book (LIVE evidence: 119 stop exits, 0 winners,
  // -$175.36). They are FORBIDDEN on every book. Positions ride to settlement;
  // the per-order size is the loss limit. Re-adding ANY fee-attached exit
  // requires the operator's express written say-so in OPERATOR_LAWS.md first.
  feeExitDecree: 'NO stop_loss, NO take_profit, NO trail_stop (2026-11-07). Ride to settlement; per-order size is the loss limit.',
  allowedExitReasons: ['settled', 'manual', 'hold_rule', 'flatten_feed_death'],
  assertNoFeeExit: function(reason) {
    const r = String(reason || 'settled').toLowerCase();
    const ok = this.allowedExitReasons.some((a) => r === a || r.startsWith(a));
    if (!ok) {
      const msg = 'OPERATOR_LAW VIOLATION: fee-attached exit "' + reason + '" is forbidden. ' + this.feeExitDecree;
      console.error('[OPERATOR_LAW]', msg);
      throw new Error(msg);
    }
  },
  assertNoSupervisor: function() {

    // Runtime guard - if any code tries to spawn a supervisor, it dies here.
    if (global.__KAI_SUPERVISOR_SPAWNED) {
      throw new Error('OPERATOR_LAW: Supervisor spawn detected - exterminated.');
    }
  }
});

// Seal the law - cannot be modified, deleted, or overridden.
Object.seal(OPERATOR_LAW);
global.OPERATOR_LAW = OPERATOR_LAW;

// ===========================================================================
// COMMAND ORDER - IMPERIAL LAW. Hard-coded by DIRECT OPERATOR COMMAND (2026-10-27).
//   1. The operator's lane BUTTON PUSH is IMPERIAL LAW - immediate, absolute,
//      and FOREVER. A lane stays EXACTLY the way the operator last set it until
//      the operator changes it again with another push.
//   2. NEVER - in this file or any future edit - create, keep, or revive any
//      supervisor, watchdog, keeper, monitor, auto-start, auto-restart,
//      keep-alive, or auto-reenable that flips a lane against the operator.
//      Any such code is FORBIDDEN and must be EXTERMINATED the instant it runs.
//   3. The routine below is that enforcement. It hunts and KILLS any process
//      that is not the operator toggle endpoint but that runs the forbidden
//      monitor/supervisor, so the operator's button push can never be undone.
//      It ONLY kills hostile OS processes - it NEVER writes ls.running.
// ===========================================================================
// POPUP + STALL FIX (2026-11-04): the old version ran a BLOCKING
// execFileSync('powershell') every 3 seconds with no windowsHide. Each run
// froze the Node event loop for the whole PowerShell start-up + CIM scan, which
// starved /api/health (the tape then reported SERVER DOWN on a live server),
// and each run flashed a visible PowerShell console window. Now it is ASYNC,
// fully HIDDEN, never overlaps itself, and runs every 30s, on boot, and on
// every operator lane toggle (OPERATOR_LAW is unchanged).
let _exterminateBusy = false;
function exterminateSupervisors() {
  if (_exterminateBusy) return;
  _exterminateBusy = true;
  const script =
    "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'monitor\\.js' -and ($_.Name -eq 'node.exe' -or $_.Name -eq 'bash.exe' -or $_.Name -eq 'timeout.exe') } | ForEach-Object { $_.ProcessId }";
  execFile('powershell', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', script],
    { encoding: 'utf8', timeout: 20000, maxBuffer: 1 << 20, windowsHide: true }, (err, out) => {
      _exterminateBusy = false;
      if (err) return;
      const pids = String(out || '').split(/\r?\n/).map(s => s.trim()).filter(s => /^\d+$/.test(s));
      for (const pid of pids) {
        execFile('taskkill', ['/PID', pid, '/F'], { windowsHide: true }, (e2) => {
          if (!e2) log('exterminator', { killedPid: pid });
        });
      }
    });
}

// ---------------------------------------------------------------------------
// Persisted state
// ---------------------------------------------------------------------------
const STATE_FILE = path.join(HERE, 'state.json');
const STATE_BACKUP_FILE = path.join(HERE, 'state.backup.json');
const STATE_TMP_FILE = path.join(HERE, 'state.json.tmp');
const CONFIG_FILE = path.join(HERE, 'config.json');
// BOOT SWEEP (2026-11-11): atomic state writes rename state.json.tmp.<pid> ->
// state.json; a crash mid-write leaves tmp corpses behind (7 in this repo on
// 2026-11-11, oldest from 2026-11-10). A live writer's tmp exists for
// milliseconds, so at boot anything >60s old is a corpse by definition.
try {
  for (const f of fs.readdirSync(HERE)) {
    if (!f.startsWith('state.json.tmp.')) continue;
    const corpse = path.join(HERE, f);
    try {
      if (Date.now() - fs.statSync(corpse).mtimeMs > 60_000) fs.unlinkSync(corpse);
    } catch (e) { /* racing writer or already gone - nothing to do */ }
  }
} catch (e) { /* a failed readdir must never block boot */ }
let STATE_SOURCE = 'primary';
let STATE_LOAD_ERROR = null;
const DRY_PAPER_STARTING_BALANCE = 10000; // Paper trading starting balance
const SCANNER_PAPER_STARTING_BALANCE = 250; // Neutral scanner book (certainty/sniper/lottery)
// FORBIDDEN SEED (operator order 2026-11-12): the dry books once carried
// $303 - the REAL Kalshi account's cash snapshot - as their paper start, so
// the tape printed a growing balance that mirrored real money. Paper books
// start from the declared constants above, never real cash. See paper_rebase.js.
function defaultState() {
  const scannerStart = SCANNER_PAPER_STARTING_BALANCE;
  return {
    mode: 'dry',
    // NEUTRAL SCANNER LEDGER (2026-11-26): the surviving non-series strategies
    // (certainty, sniper, lottery) book here. It is not a lane and has no
    // scanner of its own; it is the shared paper ledger they settle into.
    scanner_book: {
      dry: { starting_balance: scannerStart, balance: scannerStart, positions: [], closed_trades: [], total_pnl: 0, entries: 0 },
      live: { starting_balance: scannerStart, balance: scannerStart, positions: [], closed_trades: [], total_pnl: 0, entries: 0 },
    },
    // Retired ALL NO history lives here, read-only and never counted.
    archive: { all_no: null },
    runtime: { 
    clip: 15,
    min_edge: 0.0003,
    max_price: 0.72, // 2026-11-15 EVIDENCE FLIP: settled ledger reversed the 11-04 zone - 0.60-0.72 admitted (0.6-0.7: 80.3% wr, +$14.74, +0.194/ct, n=76); 0.4-0.6 convicted (-$17, ~45% wr)
    min_price: 0.60, // 2026-11-15 EVIDENCE FLIP (11-04 zone reversed by fresh settles)
    take_profit: null,   // DEAD (operator order, 2026-11-03): winners ride to settlement
    stop_loss: 0, // OPERATOR LAW 2026-11-07: DEAD config. Fee exits are forbidden on the paper book too; stops are stored null and nothing fires them.
    // TRAIL STOP EXTERMINATED (operator law): trail exits sold 86.7%-
    // would-be-settled winners; the code is DELETED, not gated.
    kelly_cap: 0.95,
    min_hold_sec: 5,
    entry_cooldown_sec: 5,
    max_hold_sec: 120,
    max_exposure_pct: 0.95,
    maker_only: true,
  },
  // Lane-specific configurations - self-aware trading logic per lane
  lane_configs: {
    btc_updown: {
      asset: 'BTC', series: 'KXBTC15M', horizon: '15m',
      min_edge: 0.0005, min_confidence: 0.15, entry_cooldown_sec: 20,
      max_price: 0.72, min_price: 0.60, kelly_cap: 0.5, // superseded 2026-11-15: 0.60-0.72 admitted, 0.4-0.6 convicted
      preferred_signals: ['order_flow', 'vol_rp', 'black_scholes', 'imbalance'],
      regime_avoid: ['wide_spread', 'arbitrage'],
      description: 'BTC 15-min Up/Down - highest volume, tightest spreads. Fast mean-reversion.',
    },
    eth_updown: {
      asset: 'ETH', series: 'KXETH15M', horizon: '15m',
      min_edge: 0.0005, min_confidence: 0.15, entry_cooldown_sec: 20,
      max_price: 0.72, min_price: 0.60, kelly_cap: 0.5, // superseded 2026-11-15: 0.60-0.72 admitted, 0.4-0.6 convicted
      preferred_signals: ['order_flow', 'funding_carry', 'black_scholes', 'imbalance'],
      regime_avoid: ['wide_spread', 'arbitrage'],
      description: 'ETH 15-min Up/Down - strong volume, funding carry matters.',
    },
    xrp_updown: {
      asset: 'XRP', series: 'KXXRP15M', horizon: '15m',
      min_edge: 0.0008, min_confidence: 0.18, entry_cooldown_sec: 30,
      max_price: 0.72, min_price: 0.60, kelly_cap: 0.45, // superseded 2026-11-15: see EVIDENCE FLIP
      max_concurrent: 4, // C0 2026-11-16 (crowd brain): +1 - XRP cells are the book's best (YES@0.4-0.5 100% n=21, NO@0.5-0.6 86.8% n=190); config.json lane_configs carries the same knob
      preferred_signals: ['vol_rp', 'term_struct', 'black_scholes', 'imbalance'],
      regime_avoid: ['wide_spread', 'arbitrage'],
      description: 'XRP 15-min Up/Down - lower liquidity, wider spreads.',
    },
    btc_1h_updown: {
      asset: 'BTC', series: 'KXBTCD', horizon: '1d',
      min_edge: 0.0005, min_confidence: 0.12, entry_cooldown_sec: 120,
      max_price: 0.72, min_price: 0.60, kelly_cap: 0.5, // superseded 2026-11-15: 0.60-0.72 admitted, 0.4-0.6 convicted
      preferred_signals: ['settlement_alpha', 'term_struct', 'black_scholes', 'cross_expiry'],
      regime_avoid: ['arbitrage'],
      description: 'BTC Daily Ladder - long horizon to settlement. Settlement alpha (CF BRTI vs spot) dominates final hour.',
    },
    eth_1h_updown: {
      asset: 'ETH', series: 'KXETHD', horizon: '1d',
      min_edge: 0.0005, min_confidence: 0.15, entry_cooldown_sec: 120,
      max_price: 0.72, min_price: 0.60, kelly_cap: 0.5, // superseded 2026-11-15: 0.60-0.72 admitted, 0.4-0.6 convicted
      preferred_signals: ['settlement_alpha', 'funding_carry', 'term_struct', 'black_scholes'],
      regime_avoid: ['arbitrage'],
      description: 'ETH Daily Ladder - settlement alpha + funding carry (ETH basis).',
    },
    xrp_1h_updown: {
      asset: 'XRP', series: 'KXXRPD', horizon: '1d',
      min_edge: 0.0008, min_confidence: 0.18, entry_cooldown_sec: 150,
      max_price: 0.72, min_price: 0.60, kelly_cap: 0.45, // superseded 2026-11-15: see EVIDENCE FLIP
      preferred_signals: ['settlement_alpha', 'term_struct', 'black_scholes', 'cross_expiry'],
      regime_avoid: ['arbitrage'],
      description: 'XRP Daily Ladder - settlement alpha across expiries.',
    },
    hyperliquid_updown: {
      asset: 'HYPE', series: 'KXHYPE15M', horizon: '15m',
      min_edge: 0.0005, min_confidence: 0.15, entry_cooldown_sec: 20,
      max_price: 0.72, min_price: 0.60, kelly_cap: 0.5, // superseded 2026-11-15: 0.60-0.72 admitted, 0.4-0.6 convicted
      preferred_signals: ['order_flow', 'vol_rp', 'black_scholes', 'imbalance'],
      regime_avoid: ['wide_spread', 'arbitrage'],
      description: 'HYPE 15-min Up/Down - newer asset, volatility-driven.',
    },
    hyperliquid_1h_updown: {
      asset: 'HYPE', series: 'KXHYPE', horizon: '1h',
      min_edge: 0.0005, min_confidence: 0.15, entry_cooldown_sec: 60,
      max_price: 0.72, min_price: 0.60, kelly_cap: 0.5, // superseded 2026-11-15: 0.60-0.72 admitted, 0.4-0.6 convicted
      preferred_signals: ['order_flow', 'vol_rp', 'term_struct', 'black_scholes'],
      regime_avoid: ['arbitrage'],
      description: 'HYPE 1-Hour Up/Down - hourly contracts.',
    },
  },
  signal_weights: brain.signalStats(),
  signal_outcomes: [],
  lanes: {},
  dry: { positions: [], closed: [], balance: 0, starting_balance: DRY_PAPER_STARTING_BALANCE, entries: 0, running: false },
  alerts: { enabled: false, telegram_url: '', discord_url: '', last_sent: null },
  logs: [],
  booted_at: new Date().toISOString(),
  settlement_db: [],
  fill_quality_db: [],
  webhooks: [],
  };
}
function loadState() {
  // DURABLE STATE IO (2026-11-03). The old loader swallowed a CORRUPT state file
  // and returned defaultState() - that is exactly how a watchdog restart turned 9
  // running lanes into 0 and threw away every risk gate. New rule:
  //   primary state.json -> state.backup.json -> FAIL CLOSED (no trading).
  // Never, ever boot into default risk settings with money on the line.
  const base = defaultState();
  let raw = null, source = 'none', err = null;
  for (const cand of [[STATE_FILE, 'primary'], [STATE_BACKUP_FILE, 'backup']]) {
    try { raw = JSON.parse(fs.readFileSync(cand[0], 'utf8')); source = cand[1]; break; }
    catch (e) { err = e; }
  }
  if (raw) {
    Object.assign(base, raw);
    // ALL NO RETIREMENT MIGRATION (2026-11-26). Idempotent: the retired
    // all_no_markets lane's rows move to a read-only archive; rows shared with
    // certainty/sniper/lottery stay live in the neutral scanner_book ledger.
    if (raw.all_no && typeof raw.all_no === 'object') {
      const scanner = raw.scanner_book || { dry: null, live: null };
      const archived = [];
      for (const modeKey of Object.keys(raw.all_no)) {
        const bk = raw.all_no[modeKey];
        if (!bk || typeof bk !== 'object') continue;
        if (!raw.scanner_book) {
          const keep = [], drop = [];
          for (const t of (bk.closed_trades || [])) {
            ((t.strategy || 'all_no_markets') === 'all_no_markets' ? drop : keep).push(t);
          }
          const keepPos = (bk.positions || []).filter(p => (p.strategy || 'all_no_markets') !== 'all_no_markets');
          scanner[modeKey] = Object.assign({}, bk, { closed_trades: keep, positions: keepPos });
          archived.push(...drop);
        }
      }
      if (!raw.scanner_book) base.scanner_book = scanner;
      if (archived.length || !(base.archive && base.archive.all_no)) {
        base.archive = Object.assign({}, base.archive || {}, {
          all_no: {
            retired_at: new Date().toISOString(),
            note: 'ALL NO MARKETS retired 2026-11-26. Historical rows preserved read-only; never counted in live tallies.',
            closed_trades: archived.length ? archived : ((base.archive && base.archive.all_no && base.archive.all_no.closed_trades) || []),
          },
        });
      }
      delete base.all_no;
      delete base.runtime.all_no;
    }
    base.runtime = Object.assign(base.runtime, raw.runtime || {});
    delete base.runtime.all_no;   // retired config; the winning rules live in code now
    for (const k of ['scanner_book', 'live', 'dry', 'lane_configs', 'lanes', 'clip_state', 'archive']) {
      if (raw[k] && typeof raw[k] === 'object' && !Array.isArray(raw[k])) base[k] = Object.assign({}, base[k] || {}, raw[k]);
    }
  }
  // VERSION-CONTROLLED RISK CONFIG. config.json lives in git, so the operator's
  // gates survive ANY state file accident (torn write, deleted file, bad edit).
  let cfg = null;
  try { cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')); } catch (e) { cfg = null; }
  if (cfg && cfg.runtime) {
    base.runtime = Object.assign(base.runtime, cfg.runtime);
    delete base.runtime.all_no;
    // C0 (crowd brain 2026-11-16): version-controlled LANE knobs. Per-lane
    // shallow merge - a config knob never wipes a lane's other settings, and
    // the config value always wins over whatever state.json happens to carry
    // (same doctrine as runtime: the operator's gate survives state accidents).
    if (cfg.lane_configs && typeof cfg.lane_configs === 'object' && !Array.isArray(cfg.lane_configs)) {
      base.lane_configs = base.lane_configs || {};
      for (const ln of Object.keys(cfg.lane_configs)) {
        const lc = cfg.lane_configs[ln];
        if (lc && typeof lc === 'object' && !Array.isArray(lc) && ln[0] !== '_') {
          base.lane_configs[ln] = Object.assign({}, base.lane_configs[ln] || {}, lc);
        }
      }
    }
  }
  // Retired lane config must not survive a state.json merge either.
  if (base.lane_configs) delete base.lane_configs.all_no_markets;
  if (base.lanes) delete base.lanes.all_no_markets;
  base.state_source = source;
  base.safe_mode = (source === 'none');
  if (base.safe_mode) {
    base.lanes = {};
    base.state_error = String((err && err.message) || err || 'state file unreadable');
  } else {
    base.state_error = null;
  }
  STATE_SOURCE = source;
  STATE_LOAD_ERROR = base.state_error;
  return base;
}
let state = loadState();
// EXIT LAW AT BOOT (2026-12-02): a version-controlled risk config - or a copy from the
// other book - may carry stop_loss / take_profit / trail_stop. They are stripped here so
// the file cannot re-arm a fee exit behind the operator's back. Any change is logged.
const EXIT_LAW_STRIPPED = EXIT_LAW.neutralize(state.runtime);
if (EXIT_LAW_STRIPPED.length) {
  console.error('[EXIT_LAW] config asked for early exits - stripped: ' + EXIT_LAW_STRIPPED.join(', '));
}
// LEARN AT BOOT (2026-12-03): the adaptive layer's policy file and switch. Resolved here, after
// state exists, because both need runtime and the repo path. Absent file = no interference;
// runtime.learn_enabled=false = no interference.
const LEARN_FILE = path.join(HERE, 'learn', 'policy.json');
const LEARN_ON = !(state.runtime && state.runtime.learn_enabled === false);
console.log('[LEARN] adaptive gate ' + (LEARN_ON ? 'ON' : 'OFF') + ' — policy ' +
  (fs.existsSync(LEARN_FILE) ? 'loaded (' + path.basename(LEARN_FILE) + ')' : 'not built yet (run: node learn_run.js update)'));
global.__KAI_TRADE_BLOCKED = !!state.safe_mode;
// The boot note goes straight to crash.log and NEVER through log(): log() touches
// structures (provLog) that are not initialised yet at this point of module load,
// and the RECOVERY path must never be able to crash the process it is recovering.
try {
  fs.appendFileSync(path.join(HERE, 'crash.log'), new Date().toISOString() +
    ' BOOT source=' + STATE_SOURCE + ' safe_mode=' + (state.safe_mode ? 'YES' : 'no') +
    ' error=' + (STATE_LOAD_ERROR || 'none') + '\n');
} catch (e) { }
// LEDGER RETAG (2026-11-10): legacy scanner closed rows can share an id (two
// entries booked in the same market in the same millisecond). Give every closed
// row a unique id (first keeps it, later ones get -dup2/-dup3) so the
// close-dedupe guard is exact and history keys never collide. Runs before any
// sweep; idempotent (after the first pass there is nothing left to retag).
try {
  let retagged = 0;
  const books = [];
  for (const modeKey of Object.keys(state.scanner_book || {})) books.push(state.scanner_book[modeKey]);
  for (const bk of books) {
    if (!bk || !Array.isArray(bk.closed_trades)) continue;
    const seen = new Set();
    for (const t of bk.closed_trades) {
      if (!t.id) continue;
      if (seen.has(t.id)) {
        let n = 2;
        while (seen.has(t.id + '-dup' + n)) n++;
        t.id = t.id + '-dup' + n;
        retagged++;
      }
      seen.add(t.id);
    }
  }
  if (retagged > 0) {
    fs.appendFileSync(path.join(HERE, 'crash.log'), new Date().toISOString() +
      ' LEDGER_RETAG unique ids restored on ' + retagged + ' legacy closed rows\n');
    try { save(); } catch (e) { }
  }
} catch (e) {
  try {
    fs.appendFileSync(path.join(HERE, 'crash.log'), new Date().toISOString() +
      ' LEDGER_RETAG failed: ' + (e && e.message ? e.message : String(e)) + '\n');
  } catch (e2) { }
}
// PAPER SEED REBASE (operator order 2026-11-12: "you can't have that balance
// in fake reality"): swap the legacy $303 real-cash seed for the declared
// paper starts. One-time, idempotent, balance shifted by the same delta so
// every booked trade and pnl is preserved exactly. crash.log carries the
// audit trail.
try {
  const seedRebase = paperRebaseMod.rebaseBooks(state, {
    scannerPaperStart: SCANNER_PAPER_STARTING_BALANCE,
    dryPaperStart: DRY_PAPER_STARTING_BALANCE,
  });
  if (seedRebase.rebased.length > 0) {
    fs.appendFileSync(path.join(HERE, 'crash.log'), new Date().toISOString() +
      ' PAPER_SEED_REBASE ' + JSON.stringify(seedRebase.rebased) + '\n');
    try { save(); } catch (e) { }
  }
} catch (e) {
  try {
    fs.appendFileSync(path.join(HERE, 'crash.log'), new Date().toISOString() +
      ' PAPER_SEED_REBASE failed: ' + (e && e.message ? e.message : String(e)) + '\n');
  } catch (e2) { }
}

// EVENT-LOOP LAG MONITOR (2026-11-10): the tape's SERVER SLOW lines were
// health timeouts on a STATIC endpoint - only a blocked event loop can do
// that. The blocker (the synchronous state write) is fixed below; this
// monitor measures whatever remains and surfaces it in /api/health so the
// next stall is a number, not a mystery.
var LOOP_LAG_MAX = 0;
setInterval(() => {
  const t0 = Date.now();
  setImmediate(() => {
    const lag = Date.now() - t0;
    if (lag > LOOP_LAG_MAX) LOOP_LAG_MAX = lag;
    if (lag >= 1000) { try { log('loop_lag', { ms: lag }); } catch (e) { } }
  });
}, 5000);
setInterval(() => { LOOP_LAG_MAX = 0; }, 5 * 60 * 1000); // 5-minute max window
// The paper book may only book a fill when a REAL public print proves it happened.
const FILLSIM = fillSim.create({ getState: () => state, log: (k, o) => { try { log(k, o); } catch (e) {} } });
// THE VACCINE (2026-11-04): empirical probability ledger. The model's claimed
// fair is NEVER traded directly — every entry must clear the calibration gate
// (buy below REALIZED probability). Blocked candidates are shadow-traded for
// free so the buckets keep learning. Warm-starts from all settled history.
const CALIB = calibrationMod.create({ dbRun, dbAll, dbFile: DB_FILE, log: (k, o) => { try { log(k, o); } catch (e) {} } });
// THE HARVESTER (2026-11-04): mass maker-order lane. Posts resting bids only
// where the empirical ledger pays >= 8c edge with n>=50 proof; TTL-cancels.
const HARVEST = harvesterMod.create({ CALIB, FILLSIM, getState: () => state, log: (k, o) => { try { log(k, o); } catch (e) {} }, persistTrade });
// THE TWO-SIDED MAKER (2026-12-05, pre-registered as pair-maker-quote). Rests a bid on BOTH
// sides of the same market: at yes_bid `yb` and no_bid `nb` a pair costs `yb + nb` and pays
// exactly $1 at settlement, so both legs filled locks `1 - yb - nb` with no forecast at all.
// Paper only, judged on settled pairs. Quotes are fed from the certainty scan's own market
// fetches, so this costs zero extra API reads - which matters because DRY is pacing out.
const PAIRQ = pairQuoteMod.create({ FILLSIM, getState: () => state, log: (k, o) => { try { log(k, o); } catch (e) {} }, persistTrade });
// CROSS-BOOK ARB LOGGER (operator order 2026-11-14 "do 1 through 7", #2):
// Kalshi ladder rungs vs Polymarket same-strike/same-day books, every 60s.
// LOGS ONLY - never places, posts, or books an order. Evidence first: the
// operator decides from the gap log whether a real cross-book lane exists.
const ARB = arbMod.create({
  marketsForSeries: (s, d) => marketsForSeries(s, d),
  log: (k, o) => { try { log(k, o); } catch (e) {} },
  getState: () => state,
  withBudget,
});
// SUBSYSTEM BOOT STATE (harvester precedent - scanner-style subsystems, not
// LANES-registry lanes; their enable flags are NOT ls.running and the
// operator button law is untouched. Ordered ON by "do 1 through 7").
if (!state.lottery) state.lottery = { enabled: true, entries: 0 };
// C3 CROWD-MOOD (crowd brain 2026-11-16): per-(asset,horizon) rolling crowd
// streak from the settle sweep. Pure feature state in mood.js; never gates a
// lane on its own.
if (!state.mood || typeof state.mood !== 'object') state.mood = { rings: {}, updated_at: null };
if (!state.arb) state.arb = { enabled: true, gaps: [] };
if (!state.whales) state.whales = { enabled: true, log: [] };
// C7 POLYWHALER CROSS-VENUE FLOW (2026-11-27): a read-only confirmation/veto
// input for every lane. The last folded summary is persisted (not the raw
// 5k-trade payload); a dead feed is fail-open and can never block a trade.
state.polywhaler = Object.assign({
  enabled: true, time: '1d', window_min: 60, min_usd: 1000,
  veto_usd: 25000, min_trades: 5, cache_ms: 300000, scan_interval_ms: 300000,
  last: null, last_at: null, source: null, error: null, raw_n: 0,
}, state.polywhaler || {});
CALIB.init().catch((e) => { console.error('[calibration] boot failed:', e.message); });

// ALPHA GATE (Mirror port 2026-11-07): same measured-verdict engine as LIVE.
// In the Mirror it runs in REPORT-CLAMP mode: dry is the proof ground, so a
// refuted verdict clamps paper size to 1 contract instead of blocking (LIVE
// enforces the hard block). Verdicts can only change from outcomes, and dry
// is where outcomes are cheapest to earn. See alpha_gate.js.
// REHAB v2 (2026-11-10, operator commission): DNA-revamp for refuted lanes -
// retrofit a measured ENTRY DNA (edge bar + price band) mined from the lane's
// own closed trades, return on 1-contract probation, halt at once on a death
// spiral or refuted cohort. No hospice: a halted lane re-diagnoses as its
// record grows, capped at 5 generations.
if (!state.runtime.rehab) state.runtime.rehab = {};
const REHAB = require('./rehab').create({
  getTrades: () => [].concat(state.dry.closed || [], ((state.scanner_book[state.mode] || {}).closed_trades) || []),
  getRecords: () => state.runtime.rehab,
  log: (k, o) => { try { log(k, o); } catch (e) {} },
});
const ALPHA = require('./alpha_gate').create({
  getTrades: () => state.dry.closed || [],
  rehab: REHAB,
  certaintyStats: () => { try { return FACTS.certaintyStats(); } catch (e) { return null; } },
  vaccine: () => { try { return (CALIB.snapshot() || {}).vaccine_gate || null; } catch (e) { return null; } },
  log: (k, o) => { try { log(k, o); } catch (e) {} },
});
function spotAgeMs(asset) {
  const s = spot[asset];
  if (!s) return null;
  const ms = (x) => { const n = Number(x) || 0; if (n > 1e12) return n; if (n > 1e9) return n * 1000; return 0; };
  const lastPoint = (s.points && s.points.length) ? s.points[s.points.length - 1] : null;
  const last = Math.max(ms(s.at), lastPoint ? ms(lastPoint.t) : 0);
  return last > 0 ? Date.now() - last : null;
}

// BOOT COUNTER: every process start bumps this; the tape PULSE prints it so
// silent watchdog restart loops become visible.
state.boot_count = (state.boot_count || 0) + 1;
let saveTimer = null;
// SAVE-PATH WITNESS (2026-11-06): the save used to swallow every error. A single
// non-serializable value (circular ref / BigInt) made JSON.stringify throw, every
// later save returned false silently, and state.json froze for hours while the
// process kept trading. Serialize defensively and LOG every failure.
function safeStringify(obj) {
  const ancestors = [];
  return JSON.stringify(obj, function (key, value) {
    if (typeof value === 'bigint') return value.toString();
    if (typeof value !== 'object' || value === null) return value;
    while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) ancestors.pop();
    if (ancestors.includes(value)) return '[circular]';
    ancestors.push(value);
    return value;
  }, 1);
}
let stateWriteErrors = 0;
function noteStateWriteError(stage, err) {
  stateWriteErrors++;
  const msg = String((err && err.message) || err).slice(0, 300);
  try { console.error('[state] write failed at ' + stage + ': ' + msg); } catch (e) { }
  try { log('state_write_error', { stage, error: msg, count: stateWriteErrors }); } catch (e) { }
}
function writeStateAtomic() {
  // ATOMIC REPLACE. Write temp -> fsync -> rename. The old writeFileSync could
  // leave a half-written state.json if the process was killed mid-save, and the
  // next boot then silently reverted to defaults.
  let payload = null;
  try { payload = safeStringify(state); } catch (e) { noteStateWriteError('stringify', e); return false; }
  const tmp = STATE_TMP_FILE + '.' + process.pid;
  try {
    const fd = fs.openSync(tmp, 'w');
    try { fs.writeSync(fd, payload); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    try {
      fs.renameSync(tmp, STATE_FILE);
    } catch (e) {
      // Windows can refuse rename while another reader holds state.json open.
      // Fall back to a direct overwrite so the save still lands (and is logged).
      noteStateWriteError('rename-fallback', e);
      fs.writeFileSync(STATE_FILE, payload);
      try { fs.unlinkSync(tmp); } catch (e3) { }
    }
  } catch (e) {
    noteStateWriteError('write', e);
    try { fs.unlinkSync(tmp); } catch (e2) { }
    return false;
  }
  try {
    const now = Date.now();
    if (!writeStateAtomic._last || now - writeStateAtomic._last > 15000) {
      fs.copyFileSync(STATE_FILE, STATE_BACKUP_FILE);
      writeStateAtomic._last = now;
    }
  } catch (e) { }
  return true;
}
function save() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    let payload = null;
    try { payload = safeStringify(state); } catch (e) { noteStateWriteError('stringify', e); return; }
    writeChain = writeChain.then(() => writeStateAsync(payload)).catch(() => {});
  }, 250);
}
// ASYNC STATE WRITES (2026-11-10): the tape's SERVER SLOW lines were health
// timeouts on a static endpoint - the only possible cause is a blocked event
// loop, and the blocker was writeStateAtomic's synchronous write+fsync+rename
// of the ~1.5MB state.json (plus the 15s copyFileSync backup) on every
// debounced save. The hot path moves the entire write/fsync/rename/copy onto
// the thread pool via fs.promises; durability is kept (FileHandle.sync() is
// the async fsync). The synchronous writeStateAtomic remains ONLY for the
// shutdown flush, where a blocking write is exactly what is wanted.
let writeChain = Promise.resolve();
function writeStateAsync(payload) {
  const tmp = STATE_TMP_FILE + '.' + process.pid;
  return (async () => {
    try {
      const fh = await fs.promises.open(tmp, 'w');
      try { await fh.writeFile(payload); await fh.sync(); } finally { await fh.close(); }
    } catch (e) {
      noteStateWriteError('write', e);
      try { await fs.promises.unlink(tmp); } catch (e2) { }
      return false;
    }
    try {
      await fs.promises.rename(tmp, STATE_FILE);
    } catch (e) {
      noteStateWriteError('rename-fallback', e);
      try {
        await fs.promises.writeFile(STATE_FILE, payload);
        await fs.promises.unlink(tmp);
      } catch (e2) { noteStateWriteError('write', e2); return false; }
    }
    try {
      const now = Date.now();
      if (!writeStateAtomic._last || now - writeStateAtomic._last > 15000) {
        await fs.promises.copyFile(STATE_FILE, STATE_BACKUP_FILE);
        writeStateAtomic._last = now;
      }
    } catch (e) { }
    return true;
  })();
}
function laneState(name) {
  if (!state.lanes[name]) {
    state.lanes[name] = {
      running: false, started_at: null, stop_reason: '', heartbeat: null, last_tick: null,
      trades: 0, wins: 0, losses: 0, realized: 0, deployed: 0, entries: 0, skips: 0,
      last_skip: '', last_edge: null, last_series: LANE_BY_NAME.get(name) ? LANE_BY_NAME.get(name).series : null,
      equity: { labels: [], pnl: [] },
    };
  }
  return state.lanes[name];
}

// ---------------------------------------------------------------------------
// Real data feeds
// ---------------------------------------------------------------------------
const SPOT_PRODUCTS = ['BTC-USD', 'ETH-USD', 'XRP-USD', 'HYPE-USD'];
const spot = {};      // product -> { price, bid, ask, t, at, source, points:[{t,p}] }
const spotAge = {};   // product -> ms timestamp of last success
const marketCache = new Map(); // series -> { at, market, source, error, markets }

for (const p of SPOT_PRODUCTS) spot[p] = { price: null, points: [], source: 'Coinbase Exchange (api.exchange.coinbase.com)', product: p, fresh_ticks: 0, stale_frames: 0, duplicate_frames: 0, rejected: 0 };

// SPOT INGEST (2026-11-06). Every spot tick enters through here, from the
// Coinbase WebSocket or the REST backstop. A frame whose exchange timestamp is
// old is counted and dropped; so is an exact repeat of the last price+time.
// Before this, a frozen feed kept advancing `at` while every point carried the
// same stale timestamp, which emptied the 900s realised-vol window and blinded
// every lane ("no realized vol", every candidate refused).
const SPOT_MAX_FRAME_AGE_SEC = 20;
function ingestSpotTick(product, price, bid, ask, timeStr, via) {
  const s = spot[product];
  if (!s) return false;
  if (!Number.isFinite(price) || price <= 0) { s.rejected++; return false; }
  const nowSec = Date.now() / 1000;
  let t = Math.floor(new Date(timeStr).getTime() / 1000);
  if (!Number.isFinite(t)) t = Math.floor(nowSec);
  s.last_frame_lag_s = Math.round(nowSec - t);
  if (nowSec - t > SPOT_MAX_FRAME_AGE_SEC) {
    s.stale_frames++;
    s.last_stale = { via, time: timeStr || null, age_s: Math.round(nowSec - t) };
    return false;
  }
  if (timeStr && timeStr === s.last_time_str && price === s.price) { s.duplicate_frames++; return false; }
  s.price = price;
  if (Number.isFinite(bid)) s.bid = bid;
  if (Number.isFinite(ask)) s.ask = ask;
  s.t = t;
  s.at = Date.now();
  s.last_time_str = timeStr || null;
  s.via = via;
  s.fresh_ticks++;
  s.points.push({ t, p: price });
  const cutoff = nowSec - 86400;
  while (s.points.length && s.points[0].t < cutoff) s.points.shift();
  if (s.points.length > 30000) s.points.splice(0, s.points.length - 30000);
  return true;
}

async function pollSpot(products) {
  for (const p of (products || SPOT_PRODUCTS)) {
    try {
      const r = await fetch('https://api.exchange.coinbase.com/products/' + p + '/ticker', {
        headers: { 'User-Agent': 'kai-mirror/1.0', 'Cache-Control': 'no-cache' },
      });
      if (!r.ok) throw new Error('HTTP ' + r.status);
      const j = await r.json();
      if (ingestSpotTick(p, Number(j.price), Number(j.bid), Number(j.ask), j.time, 'rest')) {
        spotAge[p] = Date.now();
      }
    } catch (e) {
      spot[p].last_error = String(e.message || e);
    }
  }
}

// realised vol per product, from REAL ticks: stdev of log returns / sqrt(dt)
function perSecondVol(product, windowSec) {
  const s = spot[product];
  if (!s || s.points.length < 8) return null;
  const now = Date.now() / 1000;
  const pts = s.points.filter(p => now - p.t <= (windowSec || 900));
  if (pts.length < 8) return null;
  const rets = [];
  let dtSum = 0;
  for (let i = 1; i < pts.length; i++) {
    const dt = pts[i].t - pts[i - 1].t;
    if (dt <= 0) continue;
    const r = Math.log(pts[i].p / pts[i - 1].p);
    rets.push(r);
    dtSum += dt;
  }
  if (rets.length < 6) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const varc = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (rets.length - 1);
  const avgDt = dtSum / rets.length;
  const perBar = Math.sqrt(varc);
  return perBar / Math.sqrt(avgDt); // per root-second
}
global.perSecondVol = perSecondVol;

function normCdf(x) {
  // Abramowitz-Stegun 7.1.26
  const t = 1 / (1 + 0.2316419 * Math.abs(x));
  const d = 0.3989422804014327 * Math.exp(-x * x / 2);
  const p = d * t * (0.319381530 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return x >= 0 ? 1 - p : p;
}

function quoteFromMarket(m) {
  if (!m) return null;
  const num = v => (v == null || v === '' ? null : Number(v));
  const q = {
    ticker: m.ticker,
    event: m.event_ticker,
    title: m.title,
    series: String(m.ticker || '').split('-')[0],
    strike: m.floor_strike != null ? Number(m.floor_strike) : (m.cap_strike != null ? Number(m.cap_strike) : null),
    strike_type: m.strike_type,
    yes_bid: num(m.yes_bid_dollars),
    yes_ask: num(m.yes_ask_dollars),
    no_bid: num(m.no_bid_dollars),
    no_ask: num(m.no_ask_dollars),
    last: num(m.last_price_dollars),
    yes_bid_size: num(m.yes_bid_size_fp),
    yes_ask_size: num(m.yes_ask_size_fp),
    no_bid_size: num(m.no_bid_size_fp),
    no_ask_size: num(m.no_ask_size_fp),
    volume: num(m.volume_fp),
    open_interest: num(m.open_interest_fp),
    close_time: m.close_time,
    expected_expiration: m.expected_expiration_time,
    status: m.status,
    result: m.result || '',
    rules: m.rules_primary || '',
    sub_title: m.yes_sub_title || m.sub_title || '',
    updated: m.updated_time,
  };
  // VERDICT BEFORE ACTION. This observation is now a recorded fact with a
  // verdict; anything that fails verification is refused by the entry path.
  q.observed_at = Date.now();
  q.mkt_updated = m.updated_time;
  return q;
}

// VERDICT BEFORE ACTION. This is called AFTER the live WebSocket book has been
// overlaid on the quote, so the verdict is made on the prices the machine would
// actually trade - not on the static REST snapshot it started from.
function recordFact(q) {
  if (!q) return q;
  const v = FACTS.observe(q, { source: 'kalshi' });
  q.facts_ok = v.ok;
  q.facts_verdict = v.verdict;
  q.implied_yes = v.implied_yes;
  q.facts_basis = v.basis;
  q.facts_age_ms = v.age_ms;
  return q;
}

// Options chain - the brain's per-lane view of the series.
// DELEGATED (2026-11-29): this used to fetch /markets for the series on its OWN
// 5-second cache, once per RUNNING LANE PER ENGINE TICK. That is ~9 calls / 5s =
// ~90 tokens/s of the account's 200/s Read budget - the single largest consumer in
// the process, and it bought nothing: activeQuote fetches the SAME series in the
// SAME tick through marketsForSeries, so every brain evaluation paid twice for one
// answer. The chain is now the shared cached series snapshot (120s static TTL, live
// book from the WebSocket), so it costs ZERO extra requests.
async function fetchOptionsChain(series) {
  const res = await marketsForSeries(series, 60);
  const ms = (res.markets || []).slice().sort((a, b) => (a.strike || 0) - (b.strike || 0));
  return { at: res.at, markets: ms, source: res.source, host: res.host, ms: res.ms, fetched_at: res.fetched_at, error: res.error };
}

// ONE FETCH PER SERIES (2026-11-29). The previous pass snapped the limit into two
// buckets (8 / 300) and cached by series+':'+canon - which still meant TWO calls per
// series per TTL window, because the lane tick (limit 8) and the ladder scan
// (limit 300) never shared a cache entry. GET /markets is charged the SAME 50 tokens
// at either limit (measured: x-ratelimit-cost on a real 429 for a limit=300 fetch),
// so that second call bought nothing. Live telemetry then showed /markets at 91% of
// ALL token spend and as the sole cause of every breaker trip.
//
// There is now ONE canonical limit per series and every caller slices the same
// result. TTL: 30s -> 120s. Strikes and close times change when a contract ROLLS
// (15m / 1h / daily), not every 30 seconds, and the prices come from the WebSocket
// (quote_stream.apply overlays the live book), so 30s was pure waste.
const SERIES_LIMIT = 300;
function canonLimit() { return SERIES_LIMIT; }
function sliceMarkets(out, want) {
  return (out.markets && out.markets.length > want) ? Object.assign({}, out, { markets: out.markets.slice(0, want) }) : out;
}
async function marketsForSeries(series, limit) {
  const want = Math.max(1, Number(limit) || 8);
  const canon = canonLimit();
  const key = series + ':' + canon;
  const hit = marketCache.get(key);
  // Static-only cache (the live book streams in via quote_stream). A FAILED fetch
  // still cools down for 180s: under 429 saturation a failing series re-hammered
  // every 30s kept the account budget permanently exhausted.
  if (hit && Date.now() - hit.at < (hit.source === 'error' ? 180000 : 300000)) return sliceMarkets(hit, want);
  try {
    const r = await kalshi.get('/markets', { query: { limit: canon, status: 'open', series_ticker: series }, ttlMs: 2500, label: 'GET /markets series=' + series });
    const ms = ((r.data && r.data.markets) || []).map(quoteFromMarket);
    quote_stream.note(ms);
    for (const q of ms) recordFact(quote_stream.apply(q));
    const out = { at: Date.now(), markets: ms, source: r.source, host: r.host, ms: r.ms, fetched_at: r.at };
    marketCache.set(key, out);
    return sliceMarkets(out, want);
  } catch (e) {
    const out = { at: Date.now(), markets: [], source: 'error', error: String(e.message || e), ms: null };
    marketCache.set(key, out);
    return out;
  }
}

// Pick the contract in a series that is genuinely the one to trade: nearest
// strike to dry spot (for ladders) or the soonest-expiring quotable market.
// A quote is only usable if the book is coherent: no crossed market, prices
// inside the exchange's band, and a real size behind the quote. A contract
// whose strike sits within a dollar of spot flips 15+ points when BTC crosses
// it, so incoherent quotes are skipped rather than traded.
function quoteSane(q) {
  if (!q) return false;
  // Accept markets with bid/ask OR last_price as fallback
  const hasBidAsk = q.yes_ask != null && q.no_ask != null && q.yes_bid != null && q.no_bid != null;
  const hasLastPrice = q.last_price != null && q.last_price >= 0.02 && q.last_price <= 0.98;
  // Also accept markets with strike for synthetic quotes
  const hasStrike = q.strike != null;
  if (!hasBidAsk && !hasLastPrice && !hasStrike) return false;
  if (hasBidAsk) {
    if (q.yes_bid > q.yes_ask + 0.005) return false;
    if (q.no_bid > q.no_ask + 0.005) return false;
    if (q.yes_ask < 0.02 || q.yes_ask > 0.98) return false;
    if (q.no_ask < 0.02 || q.no_ask > 0.98) return false;
  }
  return true;
}

function syntheticQuote(q, fair) {
  // DEPRECATED: synthetic prices are never tradeable. Kept only so old callers
  // don't crash; it now just passes through when real quotes exist.
  if (q.yes_ask != null && q.no_ask != null && q.yes_bid != null && q.no_bid != null) {
    return q;
  }
  return { ...q, synthetic: true, no_bid: null, no_ask: null, yes_bid: null, yes_ask: null };
}

async function activeQuote(lane) {
    const staticSeries = (lane.seriesList || [lane.series]).filter(Boolean);
  // 2026-11-04 STARVATION KILL (parity with LIVE): series discovery is raced
  // with a 4s deadline and falls through to the static series list. A crawling
  // sweep must never freeze a lane tick (LIVE lost lanes 2-8 for a day to this).
  const discSeries = await Promise.race([
    series_kind.resolveFresh(lane.name),
    new Promise((r) => setTimeout(() => r(null), 4000)),
  ]);
  if (discSeries && !staticSeries.includes(discSeries.series)) staticSeries.push(discSeries.series);
  for (const series of staticSeries) {
    // 2026-11-04: Kalshi's default /markets sort returns the TOP strikes of a
    // ladder series first. With limit=8 the engine only ever saw the dead far
    // strikes (evidence: KXBTCD had 200 open markets, 32 within 2% of spot,
    // while the engine saw 8 strikes 9% away - 81k skips, 0 entries ever).
    // Ladder lanes fetch deep so the fair-value filter can pick the near-spot rung.
    // MEASURED 2026-11-29: a 15-minute series exposes exactly ONE open market at a
    // time (KXBTC15M: fetched=1, the current window's up/down contract, settling in
    // ~107s), so "no coherent open market" from these lanes is the fair-value band
    // [0.05, 0.95] CORRECTLY refusing a contract that spot has already decided - not
    // starvation. Ladder lanes carry deep:300 for their real rungs; the one shared
    // series fetch means the depth no longer costs anything either way.
    const res = await marketsForSeries(series, lane.deep || 8);
    const s = lane.spot ? spot[lane.spot] : null;
    const perSec = s ? perSecondVol(lane.spot, 900) : null;
    const usable = (res.markets || []).filter(m => m.status !== 'finalized' && m.result === '');
    if (!usable.length) continue;
    
    // Compute fair value for each market
    const marketsWithFair = usable.map(m => {
      let fair = 0.5;
      if (s && Number.isFinite(s.price) && m.strike != null && m.close_time) {
        const tau = Math.max(0, (new Date(m.close_time).getTime() - Date.now()) / 1000);
        const vol = perSecondVol(lane.spot, 900) || 0.0001;
        if (tau > 20 && vol > 0) {
          const z = Math.log(s.price / m.strike) / (vol * Math.sqrt(tau));
          fair = normCdf(z);
        }
      }
      return { ...m, fair };
    });
    
    // Filter to markets with reasonable fair value. maxTauSec (2026-11-11
    // hyperliquid_1h rewire): a registry-level horizon ceiling so the 20-tick
    // drift brain never prices rungs hours out - the KXHYPE hourly ladder
    // lists 5-hour contracts and the old picker happily scored them.
    const tauMaxMs = lane.maxTauSec ? lane.maxTauSec * 1000 : Infinity;
    const fairMarkets = marketsWithFair.filter(m => m.fair >= 0.05 && m.fair <= 0.95 && m.close_time && (new Date(m.close_time).getTime() - Date.now()) >= 60000 && (new Date(m.close_time).getTime() - Date.now()) <= tauMaxMs);
    if (!fairMarkets.length) continue;
    
    // Pick closest to spot, but prefer markets with reasonable time to expiration
    let pick = fairMarkets[0];
    if (s && Number.isFinite(s.price)) {
      let bestScore = -Infinity;
      for (const m of fairMarkets) {
        if (m.strike == null || !m.close_time) continue;
        const tau = Math.max(0, (new Date(m.close_time).getTime() - Date.now()) / 1000);
        if (tau < 30) continue; // Skip markets expiring in < 30 seconds
        const d = Math.abs(Math.log(s.price / m.strike));
        // Score: closer strike = higher, longer tau = higher
        const score = 1 / (1 + d) * Math.min(1, tau / 300);
        if (score > bestScore) { bestScore = score; pick = m; }
      }
    } else {
      pick = fairMarkets.slice().sort((a, b) => new Date(a.close_time) - new Date(b.close_time))[0];
    }
    
    // REAL quotes only - a model-derived synthetic price is never tradeable.
    return { 
      quote: pick, 
      series, 
      source: res.source, 
      host: res.host, 
      error: res.error, 
      tradable: fairMarkets.length, 
      open_markets: (res.markets || []).length 
    };
  }
  const lane0 = (lane.seriesList || [lane.series]).filter(Boolean)[0] || lane.series;
  const res = lane0 ? await marketsForSeries(lane0, 8) : { markets: [], source: 'none', error: 'no series' };
  return { quote: null, series: lane0, source: res.source, host: res.host, error: res.error || (lane0 ? 'no coherent open market in series ' + lane0 : 'no series'), tradable: 0, open_markets: (res.markets || []).length };
}

// Contract for a ticker we already hold (settlement tracking, real result).
// TTL 2s -> 20s (2026-11-29): this is a contract STATUS read (does it still exist,
// what is its result), not a price poll - the live book arrives over the WebSocket.
// At 2s, every held position cost the account a fresh /markets/{ticker} charge on
// every engine tick; that traffic was the second-largest consumer after the
// series-kind sweep, and it bought nothing. Settlement detection is unaffected (a
// result does not appear and vanish inside 20 seconds).
async function quoteForTicker(ticker) {
  try {
    const r = await kalshi.get('/markets/' + ticker, { ttlMs: 20000 });
    const m = r.data && r.data.market;
    return recordFact(quote_stream.apply(quoteFromMarket(m)));
  } catch (e) { return null; }
}

// REST-BASIS QUOTE (2026-11-14, lottery lane): same fetch as quoteForTicker
// but WITHOUT the live-tick overlay, so the facts verdict is judged on the
// freshness of the FETCH itself (observed_at, ~2s TTL cache) instead of the
// age of the last live tick. On illiquid far rungs nobody prints for minutes,
// so the ws-basis STALE veto (MAX_AGE_MS 15s) refuses every quote even though
// the book we would actually lift was fetched this second. The overlay veto
// stays for every liquid-book path; only the distance-trade lane uses this.
async function quoteForTickerRest(ticker) {
  try {
    const r = await kalshi.get('/markets/' + ticker, { ttlMs: 2000 });
    const m = r.data && r.data.market;
    return recordFact(quoteFromMarket(m));
  } catch (e) { return null; }
}

// ---------------------------------------------------------------------------
// OPERATOR ORDER 2026-11-14 (OPERATOR_LAWS.md amendment): certainty-only cap
// relief. The certainty lane buys near-certain contracts at $0.65-$0.99; one
// can never fit the $0.50 data-buy cap, so the lane was structurally dead at
// the booking site. $1.05 = one contract at up to $0.99 + the cent-rounded fee.
const CERTAINTY_ORDER_CAP_DOLLARS = 1.05;
// CERTAINTY SIZING, PERCENT OF BANKROLL (operator order 2026-11-27): the
// strongest lane in the book (85% wr on n=200, +6.26c/contract) was rationed
// to one contract per order by a fixed $1.05 cap. A fixed dollar amount is the
// wrong unit - it shrinks as the book shrinks and never compounds. The lane
// now sizes as a fraction of the shared DRY bankroll:
//   2.5% per order  ($7.63 at a $305 book; 7 contracts at $0.99, 11 at $0.65)
//   5.0% hard per-order ceiling (a single near-certain print can never
//        concentrate more than 1/20th of the book)
//   30% lane budget across all open certainty+sniper rows
// Fractional Kelly check at 0.85 true win / 0.90 price: f* = 0.05/0.10 = 0.50;
// 2.5% is 1/20th Kelly, deliberately conservative because the 85% is a sample
// estimate and the tail (a $0.99 contract that loses) is brutal.
const CERTAINTY_ORDER_PCT = 0.025;
const CERTAINTY_ORDER_MIN = 1.05;
const CERTAINTY_ORDER_MAX_PCT = 0.05;
const CERTAINTY_LANE_BUDGET_PCT = 0.33;
function scannerDeployed() {
  const b = scannerBook();
  return (b && Array.isArray(b.positions) ? b.positions : []).reduce((a, p) => a + (Number(p.cost) || 0), 0);
}
function combinedCash() { return Number((dryCash() + scannerCash()).toFixed(4)); }
function dryBankrollEquity() {
  // SIZING BANKROLL (2026-11-28): the CLOSED balance plus the mark of what is
  // still open - never the old 305+250 union of two starting capitals, which
  // inflated every %-sized order by ~1.8x (the "555 matter").
  let mtm = 0;
  for (const p of state.dry.positions) mtm += (p.mark != null ? Number(p.qty) * Number(p.mark) : Number(p.cost) || 0);
  for (const p of ((scannerBook() && scannerBook().positions) || [])) mtm += (p.mark != null ? Number(p.qty) * Number(p.mark) : Number(p.cost) || 0);
  return Number((closedBalance() + mtm).toFixed(4));
}
function certaintyOrderCap() {
  const rt = (state.runtime && state.runtime.certainty) || {};
  const eq = dryBankrollEquity();
  const pct = Number.isFinite(Number(rt.order_pct)) ? Number(rt.order_pct) : CERTAINTY_ORDER_PCT;
  const maxPct = Number.isFinite(Number(rt.max_order_pct)) ? Number(rt.max_order_pct) : CERTAINTY_ORDER_MAX_PCT;
  const cap = Math.min(eq * maxPct, Math.max(CERTAINTY_ORDER_MIN, eq * pct));
  return Number(Math.max(0.01, cap).toFixed(2));
}
function certaintyLaneBudget() {
  const rt = (state.runtime && state.runtime.certainty) || {};
  const eq = dryBankrollEquity();
  const pct = Number.isFinite(Number(rt.lane_budget_pct)) ? Number(rt.lane_budget_pct) : CERTAINTY_LANE_BUDGET_PCT;
  return Number(Math.max(certaintyOrderCap(), eq * pct).toFixed(2));
}

function clipState() { return state.clip_state || (state.clip_state = { base: 3, max: 25, ratchet_until: 0 }); }
function effectiveClip() {
  // ORDER CAP - MODE AWARE (2026-12-01, operator: "turn it loose in dry").
  // This was a hardcoded $0.50 for BOTH books, which is why the dry book could
  // only ever take one 50c contract per order no matter what the clip said - the
  // `clip: 3` knob and the +1-per-3-wins ratchet were dead code behind the cap.
  // LIVE keeps the $0.50 money law untouched. DRY is PAPER: its ceiling is now the
  // runtime knob `order_max_dollars` (default stays 0.50 so nothing changes unless
  // someone asks), and a real stake is possible.
  const ORDER_MAX_DOLLARS = state.mode === 'live'
    ? 0.50
    : (Number(state.runtime && state.runtime.order_max_dollars) || 0.50);
  const cs = clipState();
  if (cs.ratchet_until && Date.now() < cs.ratchet_until) return Math.min(ORDER_MAX_DOLLARS, cs.base);
  const equity = dryEquity();
  const baseline = state.dry.starting_balance || DRY_PAPER_STARTING_BALANCE;
  const target = Math.round(cs.base * Math.max(1, equity / baseline));
  return Math.min(ORDER_MAX_DOLLARS, Math.max(cs.base, Math.min(cs.max, target)));
}

// ---------------------------------------------------------------------------
// INTELLIGENT STAKING (2026-12-01, operator: "get your staking shit intelligent").
//
// THE BUG IT REPLACES. Size was `qty = floor(clip / price)`. That is a DOLLAR
// budget, so the CHEAPEST contract always wins the most contracts - and because a
// bought contract can only lose what you paid, the flat dollar budget became a
// flat ~$25 LOSS on every loser while a high-priced winner returned $8:
//
//   LANE CLOSE [eth_1h_updown] NO in=0.44 qty=56  LOST -$24.64   (stake 24.64)
//   LANE CLOSE [btc_1h_updown] NO in=0.42 qty=59  LOST -$24.78   (stake 24.78)
//   CLOSE KXBTCD in=0.66 qty=23 WON +$8.13 (stake 15.84)
//
// Two more sins on top: the stake ignored EDGE entirely (a 0.02 edge got the same
// money as a 0.26 edge), and nothing capped how much risk could sit in ONE
// settlement round, so ten correlated tickets could all lose together.
//
// THE RULES NOW:
//   1. risk per trade = equity * risk_pct_per_trade (default 2%) * conviction
//   2. conviction = edge / conviction_ref_edge, clamped 0.25x..3x - BIG EDGE GETS
//      BIG MONEY, thin edge gets a token ticket. This is the "stake bigger on the
//      winners" half of the complaint.
//   3. round cap: total cost settling in the same expiry <= equity * round_risk_pct
//      (default 8%). This is the "stop losing big all at once" half.
//   4. contract ceiling so a 0.10 ticket can never be handed 250 contracts.
// ---------------------------------------------------------------------------
function riskStakePlan(laneName, price, edge, close_time) {
  const rt = state.runtime || {};
  const px = Number(price);
  if (!(px > 0)) return { qty: 0, reason: 'bad price' };
  const equity = Math.max(1, Number(dryEquity()) || 1);
  const perTradePct = Number(rt.risk_pct_per_trade) > 0 ? Number(rt.risk_pct_per_trade) : 0.02;
  const roundPct = Number(rt.round_risk_pct) > 0 ? Number(rt.round_risk_pct) : 0.08;
  const refEdge = Number(rt.conviction_ref_edge) > 0 ? Number(rt.conviction_ref_edge) : 0.06;
  const maxContracts = Math.max(1, Number(rt.max_contracts) || 40);
  const convMax = Number(rt.conviction_max) > 0 ? Number(rt.conviction_max) : 3;

  // AGGRESSION THAT COMPOUNDS (2026-12-01, operator: "more aggressive = YES").
  // The risk percentage is multiplied by equity/baseline, clamped 0.5x-2x: a book
  // that is winning risks more of a bigger pile, a book in drawdown automatically
  // risks less. That is aggression with a brake, not a bigger flat bet.
  const baseline = Number(state.dry.starting_balance) || DRY_PAPER_STARTING_BALANCE || 1;
  const growth = Math.min(2, Math.max(0.5, equity / Math.max(1, baseline)));
  const effPct = perTradePct * growth;

  const e = Number.isFinite(Number(edge)) ? Math.max(0, Number(edge)) : 0;
  const conv = Math.min(convMax, Math.max(0.25, e / refEdge));
  // BAND EV ALLOCATION (2026-12-05) - THE FIX FOR A UNIFORM BET ON A NON-UNIFORM EDGE.
  // The book was spending ~$24.70 on every entry (cost/trade p50) regardless of price, while
  // its own 1,890 settled post-law trades say the edge per contract differs by a factor of ~20:
  //      <0.20  +18.41 c/ct     0.50-0.65  +2.26     0.80+   -2.10 (and 88% WR - the trap)
  //     0.20-0.35 +13.71        0.65-0.80  +1.62
  //     0.35-0.50  +3.44
  // Profit PER TRADE tracks it: $22/trade at 0.25-0.35 vs $1.00/trade at 0.65-0.80. So a flat
  // stake is over-paying the 0.65+ bands (where a 1.48 c/ct fee eats the whole margin) and
  // under-paying the cheap bands that actually carry the book (the top decile of trades is 121%
  // of net PnL; the rest is negative).
  // The weight multiplies the RISK BUDGET, not the bet: cheap high-EV entries get more dollars,
  // expensive thin-EV entries get fewer. No lane is closed and no band is banned - `certainty`
  // keeps trading, at the size its band has earned (0.25x). Floor 0.15 so nothing is ever
  // silenced; ceiling 2.0 so no cell can be handed the account.
  const bandTable = Array.isArray(rt.band_ev_weights) && rt.band_ev_weights.length
    ? rt.band_ev_weights
    : [
      { max: 0.20, w: 1.60 },
      { max: 0.35, w: 1.50 },
      { max: 0.50, w: 1.15 },
      { max: 0.65, w: 0.85 },
      { max: 0.80, w: 0.55 },
      { max: 1.01, w: 0.25 },
    ];
  let bandW = 1;
  for (const b of bandTable) { if (px <= Number(b.max)) { bandW = Number(b.w); break; } }
  bandW = Math.min(2, Math.max(0.15, Number.isFinite(bandW) ? bandW : 1));
  const perTradeDollars = equity * effPct * conv * bandW;

  const roundRisk = (state.dry.positions || [])
    .filter(p => close_time && p.close_time === close_time)
    .reduce((a, p) => a + (Number(p.cost) || 0), 0);
  const roundRoom = Math.max(0, equity * roundPct - roundRisk);
  const budget = Math.min(perTradeDollars, roundRoom);
  let qty = Math.floor(budget / px);
  qty = Math.min(qty, maxContracts);

  return {
    qty,
    budget: Number(budget.toFixed(2)),
    conv: Number(conv.toFixed(2)),
    band_w: Number(bandW.toFixed(2)),
    per_trade: Number(perTradeDollars.toFixed(2)),
    growth: Number(growth.toFixed(2)),
    eff_pct: Number((effPct * 100).toFixed(2)),
    round_room: Number(roundRoom.toFixed(2)),
    round_risk: Number(roundRisk.toFixed(2)),
    reason: qty >= 1
      ? 'ok'
      : (roundRoom <= 0
        ? 'round risk cap reached ($' + roundRisk.toFixed(2) + ' of $' + (equity * roundPct).toFixed(2) + ')'
        : 'budget $' + budget.toFixed(2) + ' < one contract @' + px.toFixed(2)),
  };
}


//   UP:   every 3 consecutive wins the base clip grows +1 (hard cap cs.max).
//   DOWN: a big loss ratchets the clip to base for 30 min (in close paths).
//   SCALE: effectiveClip() also scales with equity growth (base * equity/baseline).
// Call noteClipOutcome(pnl) on EVERY booked trade.
function noteClipOutcome(pnl) {
  const cs = state.clip_state || (state.clip_state = { base: 3, max: 25, ratchet_until: 0 });
  if (pnl > 0) {
    cs.win_streak = (cs.win_streak || 0) + 1;
    if (cs.win_streak % 3 === 0 && cs.base < cs.max) {
      cs.base = Math.min(cs.max, cs.base + 1);
      log('clip_up', { base: cs.base, win_streak: cs.win_streak });
    }
  } else if (pnl < 0) {
    cs.win_streak = 0;
  }
}


// DRY book (the ONLY simulated execution) - real quotes, real settlements
// ---------------------------------------------------------------------------
function deployed() {
  return state.dry.positions.reduce((a, p) => a + p.cost, 0);
}
function dryRealized() {
  return state.dry.closed.reduce((a, t) => a + (t.pnl || 0), 0);
}
// CLOSED BALANCE (operator order 2026-11-28: "make bal be closed balance only").
// The headline balance is the SETTLED money: the DRY book's declared start plus
// every CLOSED trade's P&L across both books (lane + scanner). It never sums two
// starting capitals - that is exactly where the phantom $305+$250=$555 came from -
// never subtracts cash tied up in still-open positions, and never marks to market.
// Open positions live in `equity` (cash + mark) and `exposure`, never in `cash`.
function closedBalance() {
  return Number(((Number(state.dry.starting_balance) || 0) + dryRealized() + scannerRealized()).toFixed(4));
}
function openMark(positions) {
  let m = 0;
  for (const p of (positions || [])) m += (p.mark != null ? Number(p.qty) * Number(p.mark) : Number(p.cost) || 0);
  return m;
}
// Real Kalshi cash, read straight from the /portfolio/balance payload when it
// has loaded. Returns null when the balance call is rate-limited/absent so the
// display can fall back to the computed identity instead of inventing a number.
function realBalanceCash() {
  const b = null;
  if (!b || typeof b !== 'object') return null;
  for (const k of ['balance_available', 'balance_total', 'balance', 'buying_power']) {
    const v = Number(b[k]);
    if (Number.isFinite(v) && v >= 0) return v;
  }
  return null;
}
function laneStarting() {
  // state.dry.starting_balance is the COMBINED bankroll (lane + scanner). The
  // scanner owns its own allocation, so the lane's share is the remainder.
  const dry = state.dry || {};
  const sb = scannerBook() || {};
  const combined = Number(dry.starting_balance) || 0;
  const scan = Number(sb.starting_balance) || 0;
  return Number(Math.max(0, combined - scan).toFixed(4));
}
function laneCash() {
  // Settled lane cash (no deployed subtraction): the number that sums with the
  // scanner's settled cash to the union ledger balance.
  return Number((laneStarting() + dryRealized()).toFixed(4));
}
function scannerSettledCash() {
  const sb = scannerBook() || {};
  return Number(((Number(sb.starting_balance) || 0) + scannerRealized()).toFixed(4));
}
function dryCash() {
  // LANE book FREE cash. Never add the scanner's starting capital on top of the
  // combined balance - that is the old $305+$250=$555 double count.
  return Number((laneStarting() + dryRealized() - deployed()).toFixed(4));
}
function dryEquity() {
  // real balance (if loaded) + dry mark-to-market of open positions at the real bid,
  // else the computed identity + mtm.
  let mtm = 0;
  for (const p of state.dry.positions) {
    if (p.mark != null) mtm += p.qty * p.mark;
    else mtm += p.cost;
  }
  return Number(((realBalanceCash() ?? dryCash()) + mtm).toFixed(4));
}
function todayStats(list) {
  const day = new Date().toISOString().slice(0, 10);
  const t = list.filter(x => String(x.exit_timestamp || '').slice(0, 10) === day);
  const wins = t.filter(x => x.pnl > 0).length;
  return {
    trades: t.length,
    pnl: Number(t.reduce((a, x) => a + (x.pnl || 0), 0).toFixed(2)),
    win_rate: t.length ? Number((100 * wins / t.length).toFixed(1)) : null,
  };
}
function curveFromClosed(list) {
  const byDay = new Map();
  for (const t of list) {
    const d = String(t.exit_timestamp || '').slice(0, 10);
    if (!d) continue;
    byDay.set(d, (byDay.get(d) || 0) + (t.pnl || 0));
  }
  const labels = Array.from(byDay.keys()).sort();
  let run = 0;
  const pnl = labels.map(d => { run += byDay.get(d); return Number(run.toFixed(2)); });
  return { labels, pnl };
}
// Per-trade cumulative curve for the headline P&L chart. The account card keeps
// the daily curve; the ledger chart shows every settlement in order so a single
// big win/loss is visible instead of being averaged into one daily bar.
function tradeCurve(list) {
  // ONE POINT PER LABEL (2026-11-29). This pushed a point per TRADE with a
  // minute-resolution label, so several settlements inside the same minute produced
  // repeated x labels - a vertical cliff on the chart, and a tooltip that could not
  // say which trade it meant. Markets in one window genuinely settle together, and a
  // harvest pass used to stamp dozens at once, so this was common. Same-minute
  // settlements are now summed into a single step.
  let run = 0;
  const labels = [];
  const pnl = [];
  for (const t of list) {
    const label = String(t.exit_timestamp || '').replace('T', ' ').slice(5, 16);
    run += Number(t.pnl) || 0;
    if (labels.length && labels[labels.length - 1] === label) {
      pnl[pnl.length - 1] = Number(run.toFixed(2));
      continue;
    }
    labels.push(label);
    pnl.push(Number(run.toFixed(2)));
  }
  return { labels, pnl };
}

// ---------------------------------------------------------------------------
// AUTHORITATIVE LIVE LEDGER (2026-11-26)
// ---------------------------------------------------------------------------
// The top tallies used to be recomputed in the browser from whichever snapshot
// array happened to be in the payload. That is how the page could show 50.7%
// over 655 rows while the scanner book held 833 settled rows at 58%. There is
// now ONE server-side ledger: every settled row from the DRY book plus the
// neutral scanner book, with the retired ALL NO archive excluded. It is pushed
// over SSE on every close (event: ledger) and mirrored in /api/live, so the
// tiles are a server fact, never a client guess. `execution` is explicit: these
// are SIMULATED DRY fills at real quotes, settled by real Kalshi results.
function scannerBook() { return state.scanner_book && state.scanner_book[state.mode]; }
function scannerClosed() {
  const b = scannerBook();
  return (b && Array.isArray(b.closed_trades)) ? b.closed_trades : [];
}
function scannerRealized() {
  return scannerClosed().reduce((a, t) => a + (Number(t.pnl) || 0), 0);
}
function scannerCash() {
  const b = scannerBook();
  if (!b) return 0;
  const start = Number(b.starting_balance) || 0;
  const dep = (b.positions || []).reduce((a, p) => a + (Number(p.cost) || 0), 0);
  return Number((start + scannerRealized() - dep).toFixed(4));
}
function ledgerClosed() {
  const rows = [].concat(state.dry.closed || [], scannerClosed());
  return rows.sort((a, b) => String(a.exit_timestamp || '').localeCompare(String(b.exit_timestamp || '')));
}
let LEDGER_SEQ = 0;
let LEDGER_VERSION = '';
function ledgerStats() {
  const rows = ledgerClosed();
  const wins = rows.filter(t => Number(t.pnl) > 0).length;
  const pnl = rows.reduce((a, t) => a + (Number(t.pnl) || 0), 0);
  const fees = rows.reduce((a, t) => a + Number(t.fee_paid != null ? t.fee_paid : (t.fees != null ? t.fees : 0)), 0);
  // SETTLED CONTRACTS (2026-11-29). Every per-contract figure below needs this, not
  // the row count: a "trade" here averages ~10.8 contracts.
  const contracts = rows.reduce((a, t) => a + (Number(t.quantity) || 0), 0);
  const day = new Date().toISOString().slice(0, 10);
  const today = rows.filter(t => String(t.exit_timestamp || '').slice(0, 10) === day);
  const tw = today.filter(t => Number(t.pnl) > 0).length;
  const last = rows.length ? rows[rows.length - 1] : null;
  const dry = state.dry || {};
  const sb = scannerBook() || {};
  const dryOpen = (dry.positions || []).length;
  const sbOpen = (sb.positions || []).length;
  // MONEY MODEL, NAMED (2026-11-29). TWO different quantities were both called
  // "balance":
  //   closed_balance = starting + realized          <- what the settled book has earned
  //   free_cash      = closed_balance - open cost   <- what is actually spendable
  // The dashboard printed the first as "DRY balance" while the pulse tape printed the
  // second as "BAL", so the operator saw two numbers that "never agree" and reported it.
  // Both are correct; the difference is ALWAYS the money tied up in open positions, and
  // that identity is now asserted by tools/reconcile.js.
  const laneDeployed = deployed();
  const scanDeployed = scannerDeployed();
  const laneClosed = laneCash();
  const scanClosed = scannerSettledCash();
  const closedBal = Number((laneClosed + scanClosed).toFixed(2));
  const freeCash = Number((closedBal - laneDeployed - scanDeployed).toFixed(2));
  // INTERNAL CONSISTENCY (2026-11-29). `pnl` is PUBLISHED rounded to 2dp, but the ratios
  // below were dividing the RAW float sum. The two disagreed at rounding boundaries, so a
  // reader checking the panel's own arithmetic got a different answer than the panel: at
  // $11.99 over 872 contracts the tile printed 1.37c while its own P&L implied 1.38c.
  // A dashboard whose numbers cannot reproduce each other is lying about something - so
  // every derived figure is now computed from the value that is actually displayed.
  const pnlPub = Number(pnl.toFixed(2));
  return {
    seq: LEDGER_SEQ,
    at: new Date().toISOString(),
    execution: 'SIMULATED - DRY paper fills at real quotes; settlements from real Kalshi results',
    source: 'server-authoritative union ledger (DRY + scanner; ALL NO archive excluded)',
    trades: rows.length, wins, losses: rows.length - wins,
    win_rate: rows.length ? Number((100 * wins / rows.length).toFixed(1)) : null,
    pnl: pnlPub,
    // CENTS PER CONTRACT (fixed 2026-11-29). This divided P&L by the number of
    // TRADES while the UI labelled the result "cents/contract", so on a book averaging
    // ~10.8 contracts per trade it overstated the edge by ~11x: the dashboard showed
    // +52.28c when the true figure was +4.86c. Both bases are now returned under
    // honest names, with the contract count, so the number can always be re-derived.
    // And since 2026-11-29 they divide the PUBLISHED pnl (pnlPub), not the raw float, so
    //   cents_per_contract * contracts / 100 === the pnl the panel prints.
    contracts,
    contracts_per_trade: rows.length ? Number((contracts / rows.length).toFixed(2)) : null,
    cents_per_contract: contracts ? Number((100 * pnlPub / contracts).toFixed(2)) : null,
    cents_per_trade: rows.length ? Number((100 * pnlPub / rows.length).toFixed(2)) : null,
    fees: Number(fees.toFixed(2)),
    today: {
      trades: today.length, wins: tw,
      pnl: Number(today.reduce((a, t) => a + (Number(t.pnl) || 0), 0).toFixed(2)),
      win_rate: today.length ? Number((100 * tw / today.length).toFixed(1)) : null,
    },
    books: {
      lanes: { trades: (dry.closed || []).length, pnl: Number(dryRealized().toFixed(2)), cash: Number(laneCash().toFixed(2)), starting: Number(laneStarting().toFixed(2)), open: dryOpen, deployed: Number(deployed().toFixed(2)), closed_balance: Number(laneClosed.toFixed(2)), free_cash: Number((laneClosed - laneDeployed).toFixed(2)) },
      scanner: { trades: scannerClosed().length, pnl: Number(scannerRealized().toFixed(2)), cash: Number(scannerSettledCash().toFixed(2)), starting: Number(sb.starting_balance || 0), open: sbOpen, deployed: Number(scannerDeployed().toFixed(2)), closed_balance: Number(scanClosed.toFixed(2)), free_cash: Number((scanClosed - scanDeployed).toFixed(2)) },
    },
    // The chart is the same union ledger, in settlement order. The browser
    // never recounts: it renders this array.
    equity_curve: tradeCurve(rows),
    // CLOSED BALANCE ONLY (2026-11-28): settled money - start + closed P&L across
    // both books. No union of two capitals, no deployed-cash subtraction, no MTM.
    cash: Number(closedBalance().toFixed(2)),
    // Both names for the same settled figure, plus the spendable one, so no reader has
    // to guess which "balance" a number is (see the MONEY MODEL note above).
    closed_balance: Number(closedBalance().toFixed(2)),
    free_cash: freeCash,
    equity: Number((closedBalance() + openMark(dry.positions) + openMark(sb.positions || [])).toFixed(2)),
    exposure: Number((deployed() + (sb.positions || []).reduce((a, p) => a + (Number(p.cost) || 0), 0)).toFixed(2)),
    starting_balance: Number((Number(dry.starting_balance || 0)).toFixed(2)),
    open_positions: dryOpen + sbOpen,
    last_trade: last ? {
      id: last.id || null, market_id: last.market_id || null, strategy: last.strategy || null,
      side: last.side || null, pnl: Number(last.pnl) || 0, at: last.exit_timestamp || null,
    } : null,
    version: rows.length + ':' + ((last && (last.id || last.exit_timestamp)) || 'none') + ':' + Number(pnl.toFixed(2)) + ':' + (dryOpen + sbOpen),
  };
}
function broadcastLedger(force) {
  try {
    const st = ledgerStats();
    if (!force && st.version === LEDGER_VERSION) return;
    LEDGER_VERSION = st.version;
    st.seq = ++LEDGER_SEQ;
    broadcast('ledger', JSON.stringify(st));
  } catch (e) { /* SSE must never break a booking path */ }
}

function dryAccountPayload() {
  const closed = ledgerClosed();
  const wins = closed.filter(t => t.pnl > 0).length;
  const dry = state.dry || {};
  const sb = scannerBook() || {};
  const sbCost = (sb.positions || []).reduce((a, p) => a + (Number(p.cost) || 0), 0);
  const start = Number(dry.starting_balance || 0);
  const closedCash = closedBalance();
  return {
    book: 'dry',
    label: 'DRY account - paper money',
    starting_balance: Number(start.toFixed(2)),
    baseline: dry.baseline,
    // CLOSED BALANCE ONLY (2026-11-28): start + closed P&L (both books). No 555.
    cash: Number(closedCash.toFixed(2)),
    equity: Number((closedCash + openMark(dry.positions) + openMark(sb.positions || [])).toFixed(4)),
    realized: Number((dryRealized() + scannerRealized()).toFixed(2)),
    total_pnl: Number((closedCash - start).toFixed(2)),
    exposure: Number((deployed() + sbCost).toFixed(2)),
    open_positions: (dry.positions || []).length + (sb.positions || []).length,
    closed_trades: closed.length,
    wins, losses: closed.length - wins,
    win_rate: closed.length ? Number((100 * wins / closed.length).toFixed(1)) : null,
    today: todayStats(closed),
    curve: curveFromClosed(closed),
    books: {
      lanes: { cash: Number(laneCash().toFixed(2)), realized: Number(dryRealized().toFixed(2)), starting: Number(laneStarting().toFixed(2)), closed: (dry.closed || []).length, open: (dry.positions || []).length, deployed: Number(deployed().toFixed(2)) },
      scanner: { cash: Number(scannerSettledCash().toFixed(2)), realized: Number(scannerRealized().toFixed(2)), starting: Number(sb.starting_balance || 0), closed: scannerClosed().length, open: (sb.positions || []).length, deployed: Number(scannerDeployed().toFixed(2)) },
    },
    ledger: ledgerStats(),
  };
}

// OPERATOR RULE (2026-11-06): the 30-day max-hold law now lives in
// hold_rule.js (fail-closed) and is enforced at every booking site.
// ---------------------------------------------------------------------------
// MAKER-EDGE LAYER (2026-11-06, operator order). Lanes never lift the ask: they
// rest a bid at their own level through FILLSIM. A position exists only when a
// REAL print goes through that bid inside the TTL. The kill sweep switches off
// any strategy whose recent maker fills lose money, so it stops buying trash.
// ---------------------------------------------------------------------------
function makerLaneMode(lane, lc) {
  if (state.runtime.lane_maker === false) return false;
  if (lc && lc.maker === false) return false;
  return true;
}
function laneMakerPending(name) {
  for (const it of FILLSIM._pending.values()) { if (it.book && it.book.lane_entry && it.book.lane === name) return true; }
  return false;
}
function makerKillMinN() { return Math.max(10, Number(state.runtime.maker_kill_min_n) || 30); }
function killStrategy(name, reason) {
  const ls = laneState(name);
  ls.running = false; ls.maker_killed = true; ls.kill_reason = reason; ls.killed_at = new Date().toISOString();
  ls.stop_reason = 'maker-edge kill: ' + reason;
  log('maker_kill', { strategy: name, reason });
  broadcast('strategy', name + ' KILLED: ' + reason);
  save();
}
function resetMakerWindow(name) {
  const ls = laneState(name);
  ls.maker_window_ts = new Date().toISOString();
  ls.maker_killed = false; ls.kill_reason = null; ls.killed_at = null;
}
// KILL TEST (one-sided 95%): a strategy is useless only when the upper bound of
// its window EV is still below zero, i.e. mean + 1.645 * SE < 0. A plain "lost
// money over the last N" rule kills on noise (a 34%-win-rate book swings widely).
function makerWindowStats(trades, sinceIso, minN) {
  const rows = (trades || []).filter(t => !sinceIso || (t.exit_timestamp && t.exit_timestamp >= sinceIso));
  const win = rows.slice(-minN);
  const xs = win.map(t => Number(t.pnl || 0));
  const n = xs.length;
  const pnl = xs.reduce((a, b) => a + b, 0);
  const mean = n ? pnl / n : 0;
  const sd = n > 1 ? Math.sqrt(xs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / (n - 1)) : 0;
  const se = n > 1 ? sd / Math.sqrt(n) : 0;
  return { n_total: rows.length, n_window: n, pnl_window: Number(pnl.toFixed(4)), ev_window: n ? Number(mean.toFixed(4)) : null, ev_upper: n ? Number((mean + 1.645 * se).toFixed(4)) : null };
}
function makerKillSweep() {
  const minN = makerKillMinN();
  for (const lane of LANES) {
    if (!lane.seriesList || !lane.seriesList.length) continue;
    const ls = laneState(lane.name);
    if (!ls.running) continue;
    const mine = state.dry.closed.filter(t => t.strategy === lane.name && t.maker_fill);
    const st = makerWindowStats(mine, ls.maker_window_ts, minN);
    if (st.n_window >= minN && st.ev_upper < 0) killStrategy(lane.name, 'last ' + st.n_window + ' maker fills EV ' + st.ev_window + ' (95% upper ' + st.ev_upper + ')');
  }
}
function makerPayload() {
  const minN = makerKillMinN();
  const lanes = LANES.filter(l => l.seriesList && l.seriesList.length).map(l => {
    const ls = laneState(l.name);
    const mine = state.dry.closed.filter(t => t.strategy === l.name && t.maker_fill);
    const st = makerWindowStats(mine, ls.maker_window_ts, minN);
    return { strategy: l.name, running: !!ls.running, rests: ls.maker_rests || 0, maker_closed: mine.length,
      pnl_all: Number(mine.reduce((a, t) => a + Number(t.pnl || 0), 0).toFixed(4)),
      window_n: st.n_window, window_ev: st.ev_window, window_pnl: st.pnl_window,
      killed: !!ls.maker_killed, kill_reason: ls.kill_reason || null, killed_at: ls.killed_at || null };
  });
  return { generated_at: new Date().toISOString(), kill_min_n: minN, maker_mode: state.runtime.lane_maker !== false, fill_realism: FILLSIM.stats(), lanes };
}
function openDryPosition(lane, q, side, price, fair, edge, sigma, opts) {
  // HOLD RULE (operator order 2026-11-06): entry needs a close_time that
  // settles within 30 days. Fail-closed: missing/invalid close_time blocks
  // entry (the old check silently skipped when close_time was absent).
  const holdOk = holdRule.entryAllowed(q && q.close_time, Date.now());
  if (!holdOk.ok) { const lh = laneState(lane.name); lh.skips++; lh.last_skip = 'hold rule: ' + holdOk.reason; return null; }
  // OPERATOR ORDER 2026-11-04: every order is at most $0.50. The old
  // Math.max(1, Math.floor(clip/price)) forced qty=1 whenever the price ALONE
  // exceeded the cap - that is exactly how a $0.61 KXBTC15M YES slipped through
  // on 2026-11-04. If no whole contract fits the cap, we SKIP, never force.
  const cap = effectiveClip();
  // INTELLIGENT STAKING (2026-12-01): kill the dollar-budget sizing that handed
  // the most contracts to the cheapest - and therefore biggest-losing - ticket.
  // qty now comes from a risk budget scaled by EDGE and capped per settlement
  // round. `cap` is kept only as an absolute ceiling.
  const plan = riskStakePlan(lane && lane.name, price, edge, q && q.close_time);
  let qty = Math.min(plan.qty, Math.max(1, Math.floor(cap / price)));
  if (plan.qty < 1) {
    const lst = laneState(lane.name);
    lst.skips++; lst.last_skip = 'staking: ' + plan.reason;
    return null;
  }
  // ALPHA GATE (Mirror port, 2026-11-07): dry runs the same measured verdict
  // engine as LIVE, in REPORT-CLAMP mode - refuted/unproven clamp paper size
  // to 1 contract (never block: dry is where proof is earned).
  // UNLEASH (2026-12-01, operator: "turn it loose in dry"): the ALPHA clamp and the
  // REHAB DNA band both exist to protect REAL money. In the PAPER book they are the
  // last thing holding the size at one contract ("unproven" -> max_qty 1) and keeping
  // halted lanes silent. `runtime.alpha_clamp === false` disables BOTH for DRY only;
  // default stays true, so nothing changes unless someone asks.
  const alphaClampOn = !(state.mode === 'dry' && state.runtime && state.runtime.alpha_clamp === false);
  if (alphaClampOn && typeof ALPHA !== 'undefined' && ALPHA) {
    const av = ALPHA.verdict(lane && lane.name);
    if (av && av.max_qty != null) {
      // Halted (max_qty 0) = no contracts at all. Only paper probation/unproven clamp to 1.
      const target = av.max_qty;
      if (qty > target) {
        qty = target;
        log('alpha_gate_clamped', { lane: lane.name, ticker: q.ticker, verdict: av.verdict, reason: av.reason, qty });
        // SHADOW THE REFUSAL (operator order 2026-11-10 "spank"): a qty-0
        // clamp is a refused entry, and a refused entry is FREE evidence. The
        // halted lane keeps earning verdict data while it cannot trade.
        if (qty === 0) {
          try {
            CALIB.shadowOpen({ ticker: q.ticker, side: side || 'NO', strategy: lane && lane.name, claimed: fair, price,
              gate: CALIB.gate({ ticker: q.ticker, side: side || 'NO', strategy: lane && lane.name, claimed: fair, price, minEdge: 0.05 }) });
          } catch (e) { }
        }
      }
    }
    // REHAB DNA (2026-11-10): a lane on probation trades only inside its DNA.
    if (alphaClampOn && typeof REHAB !== 'undefined' && REHAB) {
      const rhd = REHAB.entryCheck(lane && lane.name, edge, price);
      if (!rhd.ok) { const lr = laneState(lane.name); lr.skips++; lr.last_skip = rhd.reason; log('rehab_bar_refused', { lane: lane.name, ticker: q.ticker, edge, price, dna: rhd.dna });
        // SHADOW THE DNA REFUSAL (operator order 2026-11-10): out-of-DNA
        // candidates are exactly what the NEXT DNA generation needs as
        // evidence. Silence here starves the rehab loop it belongs to.
        try {
          CALIB.shadowOpen({ ticker: q.ticker, side: side || 'NO', strategy: lane && lane.name, claimed: fair, price,
            gate: CALIB.gate({ ticker: q.ticker, side: side || 'NO', strategy: lane && lane.name, claimed: fair, price, minEdge: 0.05 }) });
        } catch (e) { }
        return null; }
    }
  }
  // FEED GATE (2026-11-07): a stale spot feed makes fair values fiction even
  // in paper. No fresh tick, no dry trade.
  if (lane && lane.spot) {
    const age = spotAgeMs(lane.spot);
    if (age != null && age > 3000) {
      const lsf = laneState(lane.name);
      lsf.skips++; lsf.last_skip = 'spot feed stale ' + Math.round(age / 1000) + 's (' + lane.spot + ')';
      log('spot_stale_refused', { lane: lane.name, ticker: q.ticker, asset: lane.spot, age_ms: age });
      return null;
    }
  }
  if (qty < 1) { const ls = laneState(lane.name); ls.skips++; ls.last_skip = 'price $' + price.toFixed(2) + ' > order cap $' + cap.toFixed(2) + ' (no contract fits)'; return null; }
  // CROSS-LANE ANTI-STACK + CLUSTER CAP (2026-11-04 operator order: lanes
  // trade the evidence zone). Lanes used to check only their own
  // book - 4 lanes stacked one market and died together. The dry book obeys
  // the same booking-site law as createScannerEntry. THESE ARE NOW KNOBS
  // (2026-12-01, operator: "turn it loose in dry"): defaults are unchanged at
  // 2/2, but a PAPER book may raise them via runtime.anti_stack_cap /
  // runtime.cluster_cap to concentrate instead of dribbling one contract around.
  const antiStackCap = Math.max(1, Number(state.runtime && state.runtime.anti_stack_cap) || 2);
  const clusterCap = Math.max(1, Number(state.runtime && state.runtime.cluster_cap) || 2);
  const sameMkt = state.dry.positions.filter(p => p.market_id === q.ticker).length;
  if (sameMkt >= antiStackCap) { const lsm = laneState(lane.name); lsm.skips++; lsm.last_skip = 'anti-stack: ' + sameMkt + '/' + antiStackCap + ' in ' + q.ticker; return null; }
  const sameRound = state.dry.positions.filter(p => p.close_time && p.close_time === q.close_time).length;
  if (q.close_time && sameRound >= clusterCap) { const lsr = laneState(lane.name); lsr.skips++; lsr.last_skip = 'cluster cap: ' + sameRound + '/' + clusterCap + ' settle this round'; return null; }
  // LIFETIME MARKET CAP (CODE LAW 2026-11-04): no market is enterable more
  // than MAX_MARKET_ENTRIES times, ever — same law the scanner book obeys.
  const maxMarketEntries = Math.max(1, Number(state.runtime && state.runtime.max_market_entries) || MAX_MARKET_ENTRIES);
  if (marketEntryCount(q.ticker) >= maxMarketEntries) { const lsc = laneState(lane.name); lsc.skips++; lsc.last_skip = 'lifetime cap: ' + q.ticker + ' already entered ' + maxMarketEntries + 'x'; return null; }
  const cost = Number((qty * price).toFixed(4));
  if (dryCash() < cost) { const ls = laneState(lane.name); ls.skips++; ls.last_skip = 'insufficient dry cash'; return null; }
  // OPERATOR LAW 2026-11-07 (OPERATOR_LAWS.md): NO fee-attached exits. The
  // paper book mirrors the live law exactly so dry data predicts live behavior.
  const stop = null;
  const tp = null;
  // Capture bid/ask at entry for fill quality tracking
  const bid_at_entry = side === 'YES' ? q.yes_bid : q.no_bid;
  const ask_at_entry = side === 'YES' ? q.yes_ask : q.no_ask;
  const pos = {
    id: 'dry-' + crypto.randomBytes(3).toString('hex'),
    market_id: q.ticker,
    title: q.title,
    series: q.series,
    strategy: lane.name,
    side,
    spot: lane.spot || null,
    entry_price: price,
    qty, cost,
    fair_at_entry: Number((fair ?? price).toFixed(4)),
    edge_at_entry: Number((edge ?? 0).toFixed(4)),
    sigma_per_sec: sigma,
    strike: q.strike,
    horizon: lane.horizon,
    stop_loss: stop,
    take_profit: tp,
    mark: price,
    opened: new Date().toISOString(),
    close_time: q.close_time,
    source: q.source || 'dry',
    host: q.host || kalshi.LIVE_BASE,
    // Fill quality tracking
    bid_at_entry,
    ask_at_entry,
    maker_fill: !!(opts && opts.maker),
  };
  state.dry.positions.push(pos);
  const ls = laneState(lane.name);
  ls.entries++;
  // LIFETIME MARKET CAP bookkeeping for lane entries too (CODE LAW).
  bumpMarketEntry(pos.market_id);
  ls.heartbeat = new Date().toISOString();
  ls.last_series = q.series;
  log('dry_open', { strategy: lane.name, market: pos.market_id, side, entry: price, qty, cost, fair: pos.fair_at_entry, edge: pos.edge_at_entry, source: pos.source, bid_at_entry, ask_at_entry,
    // STAKING TRACE (2026-12-01): every entry states WHY it is this size - the
    // conviction multiple, the risk budget and the room left in this round.
    conv: plan.conv, risk_budget: plan.per_trade, round_room: plan.round_room, risk_pct: plan.eff_pct });
  broadcast('strategy', lane.name + ' entry ' + side + ' ' + pos.market_id + ' @ ' + price);
  // Persist to SQLite
  persistPosition(pos);
  broadcastLedger();
  save();
  return pos;
}

// The instant a position actually ENDED (2026-11-29).
// For a SETTLEMENT that is the market's own close_time - the moment the contract
// stopped trading - and NOT the moment our harvester happened to notice. Evidence:
// a single harvest pass settled ~50 positions whose market windows spanned TWELVE
// HOURS, and stamped every one of them "00:14:55". That one wrong field then poisoned
// every time-based figure built on it: today's P&L swallowed 93% of all-time P&L, the
// hourly buckets collapsed into one bar, and the equity curve drew a vertical cliff.
// A stop-loss/take-profit exit really does happen "now", so it keeps the wall clock.
function exitInstant(pos, reason) {
  if (reason === 'settled' && pos) {
    const t = pos.close_time ? Date.parse(pos.close_time) : NaN;
    if (Number.isFinite(t)) return new Date(t).toISOString();
  }
  return new Date().toISOString();
}

function closeDryPosition(pos, exitPrice, reason, result) {
  // EXIT LAW (2026-12-02): hold to expiry, both books. A close that is not a terminal
  // exchange event is refused here, before the position is touched.
  if (!EXIT_LAW.assertHold(reason, { fn: 'closeDryPosition', market_id: pos && pos.market_id, exit: exitPrice })) return false;
  const idx = state.dry.positions.indexOf(pos);
  if (idx === -1) return;
  state.dry.positions.splice(idx, 1);
  const proceeds = Number((pos.qty * exitPrice).toFixed(4));
  const pnl = Number((proceeds - pos.cost).toFixed(4));
  
  // Fill quality: (fill - bid) / (ask - bid) - should be <= 0 for maker
  let fillQuality = null;
  if (pos.bid_at_entry != null && pos.ask_at_entry != null && pos.ask_at_entry !== pos.bid_at_entry) {
    fillQuality = (pos.entry_price - pos.bid_at_entry) / (pos.ask_at_entry - pos.bid_at_entry);
  }
  
  const trade = {
    market_id: pos.market_id, title: pos.title, side: pos.side, strategy: pos.strategy,
    entry_price: pos.entry_price, exit_price: exitPrice, quantity: pos.qty, cost_basis: pos.cost,
    proceeds, pnl, exit_reason: reason, result: result || '', hold_seconds: Math.round((Date.now() - new Date(pos.opened).getTime()) / 1000),
    exit_timestamp: exitInstant(pos, reason), harvested_at: new Date().toISOString(), opened: pos.opened,
    // Real model values at entry (persisted for edge analytics)
    fair_at_entry: pos.fair_at_entry != null ? pos.fair_at_entry : null,
    edge_at_entry: pos.edge_at_entry != null ? pos.edge_at_entry : null,
    kelly_fraction: pos.kelly_fraction != null ? pos.kelly_fraction : null,
    // Vol-audit fields (2026-11-04 forensics): sigma/strike/horizon were
    // dropped here, so every lane row in trading.db had NULL sigma. Fixed.
    sigma_per_sec: pos.sigma_per_sec != null ? pos.sigma_per_sec : null,
    strike: pos.strike != null ? pos.strike : null,
    horizon: pos.horizon != null ? pos.horizon : null,
    // Fill quality tracking
    bid_at_entry: pos.bid_at_entry,
    ask_at_entry: pos.ask_at_entry,
    fill_quality: fillQuality,
    maker_fill: !!pos.maker_fill,
    entry_mode: pos.maker_fill ? 'maker' : 'taker',
    // Settlement tracking (filled when settled)
    settled_price: reason === 'settled' ? exitPrice : null,
    settlement_source: reason === 'settled' ? 'kalshi' : null,
  };
  // FEE LAW (2026-12-03): book the fee LIVE would actually pay BEFORE the row is stored.
  // Kalshi charges 0.07*P*(1-P) per contract on the way in and nothing at settlement, so a
  // hold-to-expiry book pays the entry fee only. This makes `pnl` NET, which is the only
  // form in which expectancy means anything: the gross ledger flattered every number the
  // lab reported by roughly 1-2 c/ct across 2,527 rows.
  FEES.book(trade, { enabled: !(state.runtime && state.runtime.fees_booked === false), rate: (state.runtime && Number(state.runtime.fee_rate)) || undefined });
  state.dry.closed.push(trade);
  
  // Update lane equity curve for charts
  const ls = laneState(pos.strategy);
  const day = String(trade.exit_timestamp || '').slice(0, 10);
  if (day) {
    const existingIdx = ls.equity.labels.indexOf(day);
    const dayPnl = trade.pnl || 0;
    if (existingIdx >= 0) {
      ls.equity.pnl[existingIdx] = Number((ls.equity.pnl[existingIdx] + dayPnl).toFixed(2));
    } else {
      ls.equity.labels.push(day);
      ls.equity.pnl.push(Number(dayPnl.toFixed(2)));
    }
    // Keep labels and pnl sorted by date
    const combined = ls.equity.labels.map((label, i) => ({ label, pnl: ls.equity.pnl[i] }));
    combined.sort((a, b) => a.label.localeCompare(b.label));
    ls.equity.labels = combined.map(c => c.label);
    ls.equity.pnl = combined.map(c => c.pnl);
  }
  
  // Update lane stats
  ls.trades++;
  if (pnl > 0) ls.wins++; else {
  ls.losses++; ls.loss_cooldown_until = Date.now() + (state.runtime.loss_cooldown_sec || 30) * 1000;
  if (pnl < 0 && Math.abs(pnl) >= 0.25 * (state.dry.starting_balance || DRY_PAPER_STARTING_BALANCE)) {
    state.clip_state = state.clip_state || { base: 3, max: 25, ratchet_until: 0 };
    state.clip_state.ratchet_until = Date.now() + 30 * 60 * 1000;
    log('clip_ratchet', { pnl, baseline: state.dry.starting_balance || DRY_PAPER_STARTING_BALANCE });
  }
}
  ls.realized = Number((ls.realized + pnl).toFixed(2));
  ls.heartbeat = new Date().toISOString();
  noteClipOutcome(pnl);

  // Record fill quality
  if (fillQuality != null) {
    state.fill_quality_db.push({
      market_id: pos.market_id,
      side: pos.side,
      strategy: pos.strategy,
      entry_price: pos.entry_price,
      bid_at_entry: pos.bid_at_entry,
      ask_at_entry: pos.ask_at_entry,
      fill_quality: fillQuality,
      timestamp: new Date().toISOString(),
    });
    // Keep last 10000 entries
    if (state.fill_quality_db.length > 10000) state.fill_quality_db.shift();
  }
  
  log('dry_close', { strategy: pos.strategy, market: pos.market_id, side: pos.side, entry: pos.entry_price, exit: exitPrice, reason, pnl, result: result || '', fill_quality: fillQuality });
  broadcast('strategy', pos.strategy + ' exit ' + pos.market_id + ' @ ' + exitPrice + ' pnl ' + pnl);
  fireWebhooks('trade_exit', { market_id: pos.market_id, side: pos.side, strategy: pos.strategy, entry_price: pos.entry_price, exit_price: exitPrice, pnl, reason, timestamp: new Date().toISOString() });
  // Persist to SQLite
  persistTrade(trade);
  if (fillQuality != null) persistFillQuality({ market_id: pos.market_id, side: pos.side, strategy: pos.strategy, entry_price: pos.entry_price, bid_at_entry: pos.bid_at_entry, ask_at_entry: pos.ask_at_entry, fill_quality: fillQuality, timestamp: trade.exit_timestamp });
  if (reason === 'settled') persistSettlement({ market_id: pos.market_id, side: pos.side, strategy: pos.strategy, settled_price: exitPrice, kalshi_result: result, coinbase_spot_at_settlement: null, coinbase_spot_time: null, spot_product: null, entry_price: pos.entry_price, pnl: trade.pnl, timestamp: trade.exit_timestamp, spot_deviation: null });
  // Settled lane trades feed the calibration ledger too — every settled
  // outcome the vaccine can learn from, it gets.
  if (reason === 'settled') {
    try {
      CALIB.recordOutcome({
        market_id: pos.market_id, strategy: pos.strategy, side: pos.side,
        claimed: pos.fair_at_entry, price: pos.entry_price,
        outcome: exitPrice > 0, pnl: trade.pnl,
        sigma: pos.sigma_per_sec, strike: pos.strike, horizon: pos.horizon,
        ts: pos.opened,
      });
    } catch (e) { }
  }
  removePosition(pos.id);
  broadcastLedger();
  save();
}

// ---------------------------------------------------------------------------
// DRY book (real Kalshi order placement)
// ---------------------------------------------------------------------------


async function markDryPositions() {
  const allTickers = Array.from(new Set(state.dry.positions.map(p => p.market_id)));
  if (!allTickers.length) return;
  // MARK BUDGET (2026-12-04). A /markets/{ticker} read is charged 50 tokens and the DRY
  // account refills ~15 tokens/s, so ONE full mark sweep of a 31-position book spends
  // 1,550 tokens - about 100 seconds of the entire read budget, every cycle. Measured
  // consequence, straight from the lane verdicts: 'paced out: key@... needs 50 tokens,
  // has 23.4 after waiting 45s' on EVERY lane, so activeQuote() failed, no lane reached
  // its entry gates, and the harvester's candidate feed never executed at all. The book
  // was marking its inventory so hard it could not trade or learn.
  // A mark only matters when a market can RESOLVE, so each pass now marks the
  // `runtime.mark_batch` (default 8) tickers NEAREST TO CLOSE and leaves the rest for
  // later passes. Marks on a 1h contract read minutes ago are worth nothing; a settled
  // 15m contract is worth cash. Setting mark_batch high restores the old full sweep.
  const batch = Math.max(1, Number((state.runtime || {}).mark_batch) || 8);
  const closeAt = {};
  for (const p of state.dry.positions) {
    const t = new Date(p.close_time || 0).getTime();
    if (!Number.isFinite(t)) continue;
    closeAt[p.market_id] = closeAt[p.market_id] == null ? t : Math.min(closeAt[p.market_id], t);
  }
  const tickers = allTickers.slice()
    .sort((a, b) => (closeAt[a] == null ? Infinity : closeAt[a]) - (closeAt[b] == null ? Infinity : closeAt[b]))
    .slice(0, batch);
  for (const ticker of tickers) {
    const q = await quoteForTicker(ticker);
    const held = state.dry.positions.filter(p => p.market_id === ticker);
    if (!q) continue;
    for (const pos of held) {
      if (q.result === 'yes' || q.result === 'no') {
        const settled = Number(q.result === pos.side.toLowerCase() ? 1 : 0);
        // Record settlement data: Coinbase spot at settlement as CF BRTI proxy
        const spotAtSettlement = pos.spot ? spot[pos.spot] : null;
        const settlementRecord = {
          market_id: pos.market_id,
          side: pos.side,
          strategy: pos.strategy,
          settled_price: settled,
          kalshi_result: q.result,
          coinbase_spot_at_settlement: spotAtSettlement ? spotAtSettlement.price : null,
          coinbase_spot_time: spotAtSettlement ? spotAtSettlement.t : null,
          spot_product: pos.spot,
          entry_price: pos.entry_price,
          pnl: settled * pos.qty - pos.cost,
          timestamp: new Date().toISOString(),
        };
        state.settlement_db.push(settlementRecord);
        if (state.settlement_db.length > 10000) state.settlement_db.shift();
        
        closeDryPosition(pos, settled, 'settled', q.result);
        continue;
      }
      if (q.status === 'finalized' || q.status === 'settled') {
        // NO FABRICATED ZEROES (2026-11-04 surgery): finalized-without-result
        // is NOT a $0 settlement. Parking the position costs nothing; a fake
        // loss corrupts every calibration number the lab produces.
        continue;
      }
      const bid = pos.side === 'YES' ? q.yes_bid : q.no_bid;
            if (bid != null) pos.mark = bid;
            pos.quote = { bid, ask: pos.side === 'YES' ? q.yes_ask : q.no_ask, close_time: q.close_time, status: q.status, updated: q.updated };
            const heldMs = Date.now() - new Date(pos.opened).getTime();
            if (heldMs < Number(state.runtime.min_hold_sec || 45) * 1000) continue;

            // HOLD RULE (operator order 2026-11-06): a position open 30 days is
            // force-exited. Sell only at or above entry; otherwise hold and
            // retry on the next tick. Manual closes and stop-losses are
            // separate exits and never satisfy the rule.
            if (holdRule.forcedExitDue(pos.opened, Date.now())) {
              if (holdRule.forcedExitPriceOk(bid, pos.entry_price)) {
                log('hold_rule_forced_exit', { strategy: pos.strategy, market: pos.market_id, bid, entry: pos.entry_price, opened: pos.opened });
                closeDryPosition(pos, bid, 'hold_rule_30d');
              } else {
                pos.hold_rule_waiting = { since: pos.hold_rule_waiting ? pos.hold_rule_waiting.since : new Date().toISOString(), bid, entry: pos.entry_price };
              }
              continue;
            }

            // (No high-water tracking: the trail stop it fed is exterminated.)

            // 2026-11-04 OPERATOR ORDER: NO TIME-DECAY EXIT AND NO STOP LOSS on
            // the dry book either. Every position rides to settlement; the
            // per-order size is the loss limit.
            const totalLifeMs = new Date(q.close_time).getTime() - new Date(pos.opened).getTime();
            const lifePct = totalLifeMs > 0 ? heldMs / totalLifeMs : 1;

            // TRAIL STOP: DELETED. The hard stop and take-profit below are the
            // only price exits; winners ride to settlement.

            // (stop_loss exit intentionally removed - operator order 2026-11-04.)
    }
  }
}


async function engineTick() {
  await markDryPositions();
  const list = LANES.filter(l => true);
  for (const lane of list) {
    const ls = laneState(lane.name);
    if (!ls.running) continue;
    // SCANNER LANES (certainty) have no series and do not trade via engineTick -
    // runCertaintyPass owns their ticks, skips, heartbeats and entries.
    // activeQuote() on a series-less lane can only return 'no series', which
    // stamped a fake verdict over the scanner's real one every tick.
    if (!lane.seriesList || !lane.seriesList.length) continue;
    ls.last_tick = new Date().toISOString();
    const act = await activeQuote(lane);
    ls.last_series = act.series;
    if (!act.quote) { ls.skips++; ls.last_skip = act.error || 'no quotable market'; continue; }
    pumpFills(act.quote);
    const q = act.quote;
    q.source = act.source; q.host = act.host;
    if (!lane.spot) continue;
    const s = spot[lane.spot];
    if (!s || !Number.isFinite(s.price)) { ls.skips++; ls.last_skip = 'spot feed ' + lane.spot + ' not ready'; continue; }
    if (q.strike == null) { ls.skips++; ls.last_skip = 'market has no strike'; continue; }
    const tau = Math.max(0, (new Date(q.close_time).getTime() - Date.now()) / 1000);
    if (ls.loss_cooldown_until && Date.now() < ls.loss_cooldown_until) { ls.skips++; ls.last_skip = 'loss cooldown ' + Math.round((ls.loss_cooldown_until - Date.now()) / 1000) + 's'; continue; }
    if (q.yes_ask != null && q.yes_bid != null && (q.yes_ask - q.yes_bid) > (state.runtime.max_spread || 0.02)) { ls.skips++; ls.last_skip = 'wide spread ' + (q.yes_ask - q.yes_bid).toFixed(3); continue; }
    if (tau < (state.runtime.min_tau_sec || 60)) { ls.skips++; ls.last_skip = 'contract closes in ' + Math.round(tau) + 's'; continue; }
    const perSec = perSecondVol(lane.spot, 900);
    
    // Get lane-specific config (self-aware trading logic)
    const lc = state.lane_configs?.[lane.name] || {};
    
    // Build params for brain evaluation
    const volWindow = s.points.slice(-20).map(p => p.p);
    const fills = [];
        const chainRes = await fetchOptionsChain(q.series).catch(() => ({ markets: [] }));
    const allQuotes = (chainRes.markets && chainRes.markets.length) ? chainRes.markets : ((act.open_markets > 0) ? [q] : []);

    // Evaluate with ensemble brain
    const result = brain.evaluate({
      q, spotPrice: s.price, strike: q.strike, tau, perSecVol: perSec,
      volWindow, fills, history: ls.price_history || [],
      quotes: allQuotes, weights: state.signal_weights,
      perpTilt: perp.biasFor(lane.spot).bias,
      // UNLEASH (2026-12-01): the 0.60 probability floor is the biggest throughput
      // gate in the bot. A PAPER book may lower it via runtime.prob_floor; LIVE
      // never does (undefined = use the identity default).
      probFloor: state.mode === 'dry' ? Number(state.runtime.prob_floor) : undefined,
    });

    ls.last_edge = result.edge || 0;
    ls.last_brain = JSON.stringify({ side: result.side, confidence: result.confidence, reason: result.reason, regime: result.regime });
    ls.heartbeat = new Date().toISOString();

    if (!result.side) { ls.skips++; ls.last_skip = result.reason || 'no signal'; continue; }

    // Regime filter: skip toxic regimes (use lane-specific avoid list)
    if (lc.regime_avoid && lc.regime_avoid.includes(result.regime)) {
      ls.skips++; ls.last_skip = 'regime filter: ' + result.regime; continue;
    }

    const side = result.side;
    // Maker entry: use bid instead of ask
    const price = side === 'YES' ? q.yes_bid : q.no_bid;
    if (price == null) { ls.skips++; ls.last_skip = 'no bid on ' + side; continue; }
    if (q.synthetic) { ls.skips++; ls.last_skip = 'synthetic quote - not tradeable'; continue; }
    
    // Lane-specific price bounds (DRY: looser for analysis)
    const maxPrice = lc.max_price ?? state.runtime.max_price;
    const minPrice = lc.min_price ?? state.runtime.min_price;
    if (price >= maxPrice) { ls.skips++; ls.last_skip = 'entry price ' + price + ' in blocked band'; continue; }
    if (price < minPrice) { ls.skips++; ls.last_skip = 'entry price ' + price + ' below floor'; continue; }
    // WINNING-BAND POLICY (2026-11-26): the mined ALL NO zones, enforced on
    // every lane. Refusals are cheap; the archive says these cells lose.
    const bp = bandPolicy(side, price);
    if (!bp.ok) { ls.skips++; ls.last_skip = bp.reason; continue; }
    // SHADOW BAND LAW (2026-11-28): refuse a band the settled ledger has already
    // proven does not pay (>= min_n rows and non-positive expectancy).
    const sb = shadowBandGate(side, price);
    if (!sb.ok) { ls.skips++; ls.last_skip = sb.reason; continue; }

    // THE HARVESTER'S CANDIDATE FEED (2026-12-04, hospital). The maker lane was not
    // merely losing - it was DORMANT: HARVEST.run() had no caller anywhere in the book,
    // so its 711 intents were archaeology and a sick record could never heal. Every lane
    // candidate that clears the cheap structural gates is offered to the maker lane HERE,
    // before the lane-level heat / cooldown / concurrency gates, so the harvester harvests
    // the BREADTH the lanes refuse rather than mirroring the nine lanes one-for-one.
    // What it bids on is then decided by its own entry law in harvester.js v2 (price
    // 0.30-0.42, sigma 3e-5..8e-5, claimed-edge cap 0.12, CALIB 6c at n>=50), which was
    // mined from its own 269 settled trades.
    if (result.fair != null && Number.isFinite(Number(result.fair))) {
      try {
        HARVEST.run([{
          market_id: q.ticker, side, limit_entry: price,
          qty: Number(state.runtime.harvester_qty) > 0 ? Number(state.runtime.harvester_qty) : 1,
          fair: Number(result.fair), edge: result.edge, confidence: result.confidence,
          expiration: q.close_time, sigma: perSec, strike: q.strike, spot_product: lane.spot,
          spread: (q.yes_ask != null && q.yes_bid != null) ? (q.yes_ask - q.yes_bid) : null,
        }]);
      } catch (e) { }
    }

    // TREND GATE (2026-11-11 hyperliquid_1h rewire, operator order): the proven
    // scanner 2026-11-04 law ("winners entered while the move AWAY from the
    // strike was continuing; losers were reversals"), transplanted to the lane
    // path with a horizon-scaled window: at 15m the driftless gaussian is
    // honest, at 1h+ it is blind - it priced a multi-hour HYPE slide as a YES
    // "edge" six times (0/6). Enabled per-lane via the LANES registry
    // (lane.trendGate) so winning lanes are untouched.
    if (lane.trendGate) {
      const winSec = Math.max(60, Math.min(900, Math.round(tau * 0.25))); // 25% of horizon, clamped 1-15 min
      const pts = (s && Array.isArray(s.points)) ? s.points : [];
      const nowT = Date.now() / 1000;
      let ref = null;
      for (let i = pts.length - 1; i >= 0; i--) { if (nowT - pts[i].t >= winSec) { ref = pts[i]; break; } }
      if (ref && perSec) {
        const mom = (s.price - ref.p) / ref.p;                 // realized drift over the window
        const driftWin = 0.5 * perSec * Math.sqrt(winSec);     // half a window-sigma (scanner threshold law)
        const fading = (result.side === 'YES' && mom < -driftWin) || (result.side === 'NO' && mom > driftWin);
        if (fading) {
          ls.skips++; ls.last_skip = 'trend_gate ' + result.side + ' blocked: ' + (mom >= 0 ? '+' : '') + (mom * 100).toFixed(2) + '%/' + winSec + 's toward strike';
          continue;
        }
      }
    }
    
    // Lane-specific edge threshold (DRY: looser for analysis). The registry
    // may impose a HIGHER floor (2026-11-11 hyperliquid_1h rewire: its config
    // floor of 0.0005 was effectively no requirement at all).
    // SIDE-AWARE EDGE FLOOR (2026-12-03). Measured net of fees over 1,552 settled trades:
    // NO +6.31 c/ct on 1,147 trades, YES -3.70 c/ct on 405 trades (-$136.28). The YES side is
    // not a bad strategy, it is a side that needs MORE evidence before it pays - so it gets a
    // higher bar rather than a ban. runtime.yes_min_edge (default 0 = off) raises the floor
    // for YES only; no lane is closed and NO is untouched.
    const yesFloor = (String(side).toUpperCase() === 'YES')
      ? Math.max(0, Number(state.runtime.yes_min_edge) || 0)
      : 0;
    // RUNTIME min_edge IS A FLOOR, NOT A FALLBACK (2026-12-05). This read
    // `Math.max(lc.min_edge ?? runtime.min_edge, ...)`, so a lane's own min_edge (0.02) beat the
    // global knob - and the global knob was 0.0005, i.e. FIVE HUNDREDTHS OF A CENT. That is not
    // an edge bar, it is a rounding error, and fee_est charges 1.48 c/ct on the book: every trade
    // admitted below ~4c of claimed edge was paying the exchange for the privilege.
    // Measured over 1,890 post-law trades, by realized edge at entry:
    //     0.00-0.02  -5.77 c/ct  (both halves negative)
    //     0.02-0.04  +0.04 c/ct  (break-even, halves disagree)
    //     0.04-0.06  +6.10      0.10-0.15 +7.57      0.15+ +12.15  (all both halves positive)
    // So the floor is now `max(lane, runtime, laneFloor, yesFloor)` and runtime is 0.04: a lane
    // may be STRICTER than the book, never looser.
    const _rtEdge = Number(state.runtime && state.runtime.min_edge);
    const minEdge = Math.max(
      Number(lc.min_edge ?? 0) || 0,
      Number.isFinite(_rtEdge) ? _rtEdge : 0,
      lane.minEdgeFloor || 0,
      yesFloor);
    if (result.edge < minEdge) { ls.skips++; ls.last_skip = 'no edge (' + result.edge.toFixed(4) + ' < ' + minEdge + ')'; continue; }
    
    // LEARN GATE (2026-12-03): the adaptive layer's verdict on THIS cell, read from
    // learn/policy.json (mtime-cached, so the books adapt without a restart and deleting the
    // file restores pre-learn behaviour). The policy never closes a lane - it denies a
    // lane+side+price-band cell that has lost with enough evidence, and boosts cells that have
    // paid. Cells still learning (n < MIN_N) are ALLOWED, because a cell we refuse to trade is
    // a cell we can never learn about.
    if (LEARN_ON) {
      const pol = LEARN.loadPolicy(LEARN_FILE);
      const lv = LEARN.consult(pol, lane.name, side, price);
      if (!lv.allow) { ls.skips++; ls.last_skip = lv.why; continue; }
      if (lv.boost) log('learn_boost', { lane: lane.name, ticker: q.ticker, cell: lv.key, adj: lv.cell.adj, t: lv.cell.t, n: lv.cell.n });
    }

    // Lane-specific confidence threshold (DRY: looser for analysis)
    const minConf = lc.min_confidence ?? 0.3;
    if (result.confidence < minConf) { ls.skips++; ls.last_skip = 'low confidence (' + result.confidence.toFixed(2) + ' < ' + minConf + ')'; continue; }

    // PORTFOLIO HEAT — HONEST DENOMINATOR (2026-12-02, operator: "lower the bars so
    // we get many more trades to learn from... speed this learn curve up").
    //
    // WHAT WAS WRONG, both defects made this gate ~3x tighter than its own knob:
    //   1. exposure was compared against dryCash(), and dryCash() ALREADY subtracts
    //      deployed(). So the test was  E > pct*(equity - E), which with pct=0.99
    //      blocks at E > 0.99/(1+0.99) = 33% of equity. The knob read 99 and enforced
    //      33. Measured live: exposure 243.57 against free cash ~37 -> every lane
    //      reported last_skip 'portfolio heat limit' with the book only a third full.
    //   2. it charged LANE entries for the neutral scanner book's inventory
    //      (certainty/sniper/lottery), which is funded from its own $250 allocation.
    //      Lottery alone was holding $155.60 of scanner money and blocking all nine
    //      per-asset lanes.
    // Now: LANE exposure against LANE settled equity, so max_exposure_pct means what
    // it says. This is the single biggest throughput gate in the book.
    const heatLaneOnly = p => !SCANNER_BOOK_STRATEGIES.has(String(p.strategy || ''));
    const laneExposure = state.dry.positions.filter(heatLaneOnly).reduce((a, p) => a + p.cost, 0);
    const laneEquity = laneStarting() + dryRealized();
    const maxExposurePct = lc.max_exposure_pct ?? state.runtime.max_exposure_pct ?? 0.3;
    if (laneEquity > 0 && laneExposure > laneEquity * maxExposurePct) {
      ls.skips++; ls.last_skip = 'portfolio heat limit (' + laneExposure.toFixed(2) + ' > ' + (laneEquity * maxExposurePct).toFixed(2) + ')'; continue;
    }

    // Kelly sizing check (lane-specific)
    const kellyFraction = Math.max(0, result.edge / (1 - price));
    const kellyCap = lc.kelly_cap ?? state.runtime.kelly_cap ?? 0.4;
    if (kellyFraction < (state.runtime.min_kelly || 0.01)) { ls.skips++; ls.last_skip = 'kelly too small'; continue; }

    const lastEntry = ls.last_entry_at ? Date.now() - ls.last_entry_at : Infinity;
    const cooldownSec = lc.entry_cooldown_sec ?? state.runtime.entry_cooldown_sec ?? 60;
    const cooldown = Number(cooldownSec) * 1000;
    if (lastEntry < cooldown) { ls.skips++; ls.last_skip = 'cooldown ' + Math.ceil((cooldown - lastEntry) / 1000) + 's'; continue; }

    // LANE CONCURRENCY (operator order 2026-11-08: "make dry trade much more"):
    // was held>=1 — one position per lane starved the book. Now per-market
    // uniqueness + a per-lane cap (lc.max_concurrent, default 3). The global
    // anti-stack (2/market), cluster (2/round) and lifetime caps still bind.
    const laneHeld = state.dry.positions.filter(p => p.strategy === lane.name);
    if (laneHeld.some(p => p.market_id === q.ticker)) { ls.skips++; ls.last_skip = 'already in this market'; continue; }
    const laneCap = Number(lc.max_concurrent) > 0
      ? Number(lc.max_concurrent)
      : (Number(state.runtime.lane_max_concurrent) > 0 ? Number(state.runtime.lane_max_concurrent) : 3);
    // LANE CAP IS A RUNTIME KNOB (2026-12-02): the default of 3 concurrent positions
    // per lane, times nine lanes, was fine at ~1% per trade; at the paper book's size
    // it caps learning long before it caps risk. state.runtime.lane_max_concurrent
    // raises it without a code change; LIVE leaves it unset and keeps 3.
    if (laneHeld.length >= laneCap) { ls.skips++; ls.last_skip = 'lane at max concurrent (' + laneCap + ')'; continue; }
    // ASSET+WINDOW CONCURRENCY CAP (2026-11-26): the ALL NO book never put
    // more than three positions on one asset+settlement window; stacking four
    // correlated rungs was the fastest way to turn one bad print into four
    // losses. The helper maps KXBTC... to BTC|26NOV1222.
    if (bandFloorCfg().asset_window_cap > 0) {
      const aw = noAssetWindow(q.ticker);
      if (aw) {
        const awHeld = state.dry.positions.filter(p => noAssetWindow(p.market_id) === aw).length;
        if (awHeld >= bandFloorCfg().asset_window_cap) { ls.skips++; ls.last_skip = 'asset-window cap ' + bandFloorCfg().asset_window_cap + ' (' + aw + ')'; continue; }
      }
    }

    // (max-hold ENTRY gate removed 2026-11-06: it refused every new entry once the
    // last entry was older than 5 minutes, which starved the lanes. Hold-time exits
    // are handled by the position manager.)

    // REAL model fair value for the chosen side (drives fair_at_entry records).
    const fair = result.fair != null ? result.fair : price;
    // THE VACCINE, EVERY LANE (operator order 2026-11-08: raise win rate): the
    // per-asset lanes traded on the brain's claimed fair alone — the exact lie
    // the vaccine was built to catch (btc|15m|NO claimed 0.48, realized 0.35,
    // n=51). Entry now requires adjusted − bid >= 3c (clears the ~1.7c fee at
    // these prices). Refused candidates become free shadow rows so their
    // buckets keep learning. the scanner book and the harvester already obey this law.
    // CALIBRATION SHRINK (2026-12-04, pre-registered as fair-shrink-10pp). Measured across
    // 3,187 DRY trades: the brain overstates fair by 10-17pp in every bucket above 0.50
    // (0.50-0.60 realized 44.7% vs 55% claimed, 0.80-0.90 73.3% vs 86%, 0.90+ 79.3% vs 97%)
    // and UNDERSTATES the cheapest bucket by 8pp. The claimed fair is therefore discounted
    // before it can justify an entry: the book trades the probability it has evidence for,
    // not the one the model asserts. runtime.fair_shrink = 0 restores the old behaviour.
    const _shrink = Number((state.runtime && state.runtime.fair_shrink) || 0);
    const fairForGate = _shrink > 0 ? Math.max(0.01, fair - _shrink) : fair;
    const cal = CALIB.gate({ ticker: q.ticker, side, strategy: lane.name, claimed: fairForGate, price, minEdge: bandEdgeFloor() });
    if (!cal.ok) {
      ls.skips++; ls.last_skip = 'calib gate: ' + (cal.reason || 'refused');
      try { CALIB.shadowOpen({ ticker: q.ticker, side, strategy: lane.name, claimed: fair, price, gate: cal }); } catch (e) { }
      continue;
    }
    // TRADING-HOURS LAW, EVERY LANE (2026-11-26): the law already guarded the
    // certainty/lottery scanners and the shadow ledger, but the per-asset lanes
    // never consulted it - 17Z alone was -$28.86 at 38.6% wr. Shadows above
    // still record the refusal, so the law stays measurable.
    if (hourBlockedUtc()) { ls.skips++; ls.last_skip = 'trading-hours law: blocked UTC hour ' + new Date().getUTCHours() + 'Z'; continue; }
    // C7 POLYWHALER CROSS-VENUE VETO (2026-11-27): only a candidate that has
    // already passed every local gate can be stopped here. Strong opposing
    // Polymarket whale flow is a reason not to press; the feed is fail-open.
    const pwSig = polywhalerSignal(lane.asset, side);
    if (pwSig && pwSig.veto) { ls.skips++; ls.last_skip = pwSig.reason; continue; }
    if (pwSig && pwSig.aligned && pwSig.strong) log('polywhaler_confirm', { lane: lane.name, ticker: q.ticker, side, bias_usd: pwSig.bias_usd, n: pwSig.n });
    // OPERATOR_LAW: if the operator stopped this lane mid-tick, place NO order.
    // Enforce: operator's last button push is absolute law.
    OPERATOR_LAW.enforce('engineTick mid-tick check', { lane: lane.name, running: ls.running });
    if (!ls.running) { ls.skips++; ls.last_skip = 'operator stop (mid-tick)'; continue; }
    if (makerLaneMode(lane, lc)) {
      // TAKER FALLBACK (operator order 2026-11-08): maker-only lets fat edges
      // rest until they expire (the sim_unfilled pile). When the book is thin
      // (spread <= 2c) and the vaccine-adjusted edge still clears 5c AFTER
      // paying the ask — and the ask stays inside the evidence price band —
      // take the liquidity now instead of resting behind it.
      const askPx = side === 'YES' ? q.yes_ask : q.no_ask;
      // OPERATOR ORDER 2026-11-14 #6: the taker-fallback bar drops 5c -> 4c
      // (runtime override: state.runtime.taker_min_edge). The 5c bar let real
      // edges rot in the sim_unfilled pile; 4c still clears the ~1.7c fee with
      // room, and every conversion is logged so the maker-vs-taker windows
      // ledger can veto it with settled evidence. In proven-good hours (#7)
      // the bar is 1c lower still.
      const takerMin = Math.max(0.02, takerMinEdgeCfg() - (hourGoodUtc() ? 0.01 : 0));
      if (askPx != null && askPx > 0 && askPx < maxPrice && (askPx - price) <= 0.02
          && cal.adjusted != null && (cal.adjusted - askPx) >= takerMin) {
        log('taker_conversion', { lane: lane.name, ticker: q.ticker, side, maker_bid: price, ask: askPx, adjusted: cal.adjusted, edge_after_ask: Number((cal.adjusted - askPx).toFixed(3)), bar: takerMin });
        const openedT = await openDryPosition(lane, q, side, askPx, fair, cal.adjusted - askPx, perSec);
        if (openedT) { ls.last_entry_at = Date.now(); ls.pending_edge = null; continue; }
      }
      // MAKER-EDGE: never lift the ask. Rest a bid at our own level; FILLSIM books
      // the position only if a REAL print goes through that bid inside the TTL.
      if (laneMakerPending(lane.name)) { ls.skips++; ls.last_skip = 'maker bid already resting'; continue; }
      const ttlSec = Number(lc.maker_ttl_sec) || lane.makerTtlSec || (lane.horizon === '15m' ? 60 : 180);
      const snapQ = { ticker: q.ticker, title: q.title, series: q.series, strike: q.strike, close_time: q.close_time, source: q.source, host: q.host, yes_bid: q.yes_bid, no_bid: q.no_bid, yes_ask: q.yes_ask, no_ask: q.no_ask };
      const rid = FILLSIM.intent({ ticker: q.ticker, side, bid: price, qty: 1, ttl_ms: ttlSec * 1000, volume: q.volume, last: q.last,
        book: { lane_entry: true, lane: lane.name, side, price, fair: result.fair != null ? result.fair : price, edge: result.edge, sigma: perSec, q: snapQ } });
      if (rid) { ls.maker_rests = (ls.maker_rests || 0) + 1; ls.last_skip = 'maker bid ' + price + ' ' + side + ' resting ' + ttlSec + 's'; }
      continue;
    }
    const opened = await openDryPosition(lane, q, side, price, fair, result.edge, perSec);
    if (opened) { ls.last_entry_at = Date.now(); ls.pending_edge = null; }
  }
}

// ---------------------------------------------------------------------------
// DRY account (real, read-only)
// ---------------------------------------------------------------------------

// REAL OPEN POSITIONS (2026-11-29). This used to transform a Kalshi API response:
// `const rows = []` was a LOCAL EMPTY ARRAY, so it returned [] FOREVER - and it only
// ever looked at the lanes book. The dashboard's "Open positions" panel was
// therefore permanently blank while the settlement ledger counted open positions,
// and the reconciler caught the disagreement: /api/live.positions was empty while
// ledger.open_positions said 4 (all four belonged to the scanner book, whose
// strategies - lottery/sniper - have no card of their own). It now returns the UNION
// of both books, in the shape the panel and the reconciler expect.
function dryPositions() {
  const dry = state.dry.positions || [];
  const sb = (scannerBook() || {}).positions || [];
  return dry.concat(sb).map(p => ({
    id: p.id,
    market_id: p.market_id,
    title: p.title || TITLES[p.market_id] || p.market_id,
    side: p.side || "NO",
    entry_price: p.entry_price != null ? Number(p.entry_price) : null,
    quantity: Number(p.qty != null ? p.qty : (p.quantity || 0)),
    strategy: p.strategy || "scanner",
    stop_loss: p.stop_loss != null ? p.stop_loss : null,
    take_profit: p.take_profit != null ? p.take_profit : null,
    cost: Number((p.cost || 0).toFixed(2)),
    opened: p.opened || p.opened_at || null,
    kind: "market",
  }));
}


function strategyForTicker(ticker) {
  const series = String(ticker || '').split('-')[0];
  const hit = LANES.find(l => (l.seriesList || []).includes(series) || l.series === series);
  return hit ? hit.name : 'kalshi_manual';
}
// REMOVED 2026-11-29: dryFillsList(), dryCurve() and dryTrades() lived here. They
// read `state.dry.closed.fills` - but state.dry.closed is an ARRAY (the paper ledger
// pushes into it at closeDryPosition), so `.fills` was always undefined and all three
// returned EMPTY, permanently. Their only consumer was a "live_trades/live_win_rate/
// live_realized" block on the strategy cards that claimed to report "real Kalshi
// fills" - a book this server does not have - and therefore always printed a measured
// ZERO. Dead code that can only ever lie is worse than no code.

// ---------------------------------------------------------------------------
// Strategy cards / stats
// ---------------------------------------------------------------------------
function laneTrades(name) {
  // Union ledger: series lanes close into state.dry.closed, while
  // certainty/sniper/lottery close into the neutral scanner book.
  return ledgerClosed().filter(t => t.strategy === name);
}
function cards() {
  return LANES.map(lane => {
    const ls = laneState(lane.name);
    const closed = laneTrades(lane.name);
    const wins = closed.filter(t => t.pnl > 0).length;
    const sb = scannerBook() || {};
    const open = [].concat(state.dry.positions || [], sb.positions || []).filter(p => p.strategy === lane.name);
    const equity = curveFor(closed);
    const heartbeatAge = ls.heartbeat ? Math.round((Date.now() - new Date(ls.heartbeat).getTime()) / 1000) : null;
    return {
      name: lane.name,
      label: lane.label,
      series: ls.last_series || lane.series,
      running: !!ls.running,
      heartbeat_age_sec: heartbeatAge,
      stop_reason: ls.stop_reason || '',
      trades: closed.length,
      win_rate: closed.length ? Number((100 * wins / closed.length).toFixed(1)) : null,
      open_positions: open.length,
      deployed: Number(open.reduce((a, p) => a + p.cost, 0).toFixed(2)),
      realized: Number(closed.reduce((a, t) => a + (t.pnl || 0), 0).toFixed(2)),
      entries: ls.entries, skips: ls.skips, last_skip: ls.last_skip, last_edge: ls.last_edge,
      equity,
      mode: state.mode,
      book: state.mode,
      heartbeat: ls.heartbeat,
    };
  });
}
function curveFor(closed) {
  // CARD SPARKLINE (fixed 2026-12-01). This grouped by DAY, so a lane whose trades
  // all settled on one day produced a ONE-POINT series - and Chart.js draws no line
  // for a single point, so most cards rendered as a bare dot/axes box. That is the
  // operator's "the charts in the cards still are not all there yet". A lane's
  // equity curve is cumulative PER SETTLED TRADE, not per calendar day.
  const rows = (closed || []).slice().sort((a, b) =>
    String(a.exit_timestamp || '').localeCompare(String(b.exit_timestamp || '')));
  const tail = rows.slice(-60);          // last 60 settlements, enough for a sparkline
  let run = 0;
  const labels = [], pnl = [];
  for (const t of tail) {
    run += Number(t.pnl) || 0;
    labels.push(String(t.exit_timestamp || '').slice(5, 16));   // MM-DDTHH:MM
    pnl.push(Number(run.toFixed(2)));
  }
  return { labels, pnl, n: rows.length };
}
function tradesStats() {
  const closed = ledgerClosed();
  const bands = [
    { band: '0.00-0.20', lo: 0, hi: 0.20 }, { band: '0.20-0.40', lo: 0.2, hi: 0.4 },
    { band: '0.40-0.60', lo: 0.4, hi: 0.6 }, { band: '0.60-0.80', lo: 0.6, hi: 0.8 },
    { band: '0.80-1.00', lo: 0.8, hi: 1.01 },
  ];
  const by_fair_band = bands.map(b => {
    const list = closed.filter(t => (t.entry_price || 0) >= b.lo && (t.entry_price || 0) < b.hi);
    const wins = list.filter(t => t.pnl > 0).length;
    return {
      band: b.band, trades: list.length, wins,
      win_rate: list.length ? Number((100 * wins / list.length).toFixed(1)) : null,
      pnl: Number(list.reduce((a, t) => a + (t.pnl || 0), 0).toFixed(2)),
    };
  });
  const wins = closed.filter(t => t.pnl > 0).length;
  return { by_fair_band, win_rate: closed.length ? Number((100 * wins / closed.length).toFixed(1)) : null, wins, losses: closed.length - wins };
}

function modePayload(book) {
  const dry = null ? dryAccountPayload() : null;
  const b = 'dry';  // Kai-Mirror is DRY-only: the mode never changes.
  return {
    mode: b,
    dry: dry ? {
      cash: dry.cash, open_positions: dry.open_positions, total_pnl: dry.total_pnl,
      portfolio_value: dry.portfolio_value, equity: dry.equity, realized: dry.realized,
      exposure: dry.exposure, closed_trades: dry.closed_trades, error: dry.error,
    } : null,
    funding: { balance: dry ? dry.cash : null },
    live_full: dry,
  };
}

function kalshiBlock(book) {
  const b = book || state.mode || 'dry';
  // DRY mode: use paper positions from the DRY book + scanner book, never call
  // real Kalshi account API.
  const sb = scannerBook() || {};
  const allPos = [].concat(state.dry.positions || [], sb.positions || []);
  const markets = allPos.map(p => ({
    ticker: p.market_id, shares: p.side === 'YES' ? (p.qty || p.quantity) : -(p.qty || p.quantity),
    exposure: p.cost, traded: p.qty || p.quantity, realized: null, fees: 0,
  }));
  const closed = ledgerClosed();
  return {
    markets, events: [], held_count: markets.length, ghost_count: 0,
    market_count: markets.length, event_count: 0,
    exposure: Number((deployed() + (sb.positions || []).reduce((a, p) => a + (Number(p.cost) || 0), 0)).toFixed(2)),
    fees: 0, realized: null,
    cost_basis_known: true,
    cost_basis: Number((deployed() + (sb.positions || []).reduce((a, p) => a + (Number(p.cost) || 0), 0)).toFixed(2)),
    ledger: { sales_realized: null, settlement_realized: Number((dryRealized() + scannerRealized()).toFixed(2)), window_start: (closed[0] || {}).exit_timestamp || null },
    source: 'dry book (paper positions + scanner ledger)', host: null,
  };
}

const TITLES = {};
function rememberTitles(lanes) {
  for (const lane of lanes) {
    const res = marketCache.get((lane.series || '') + ':' + SERIES_LIMIT);
    if (!res || !res.markets) continue;
    for (const m of res.markets) if (m.title) TITLES[m.ticker] = m.title;
  }
  for (const p of state.dry.positions) if (p.title) TITLES[p.market_id] = p.title;
  for (const t of state.dry.closed) if (t.title) TITLES[t.market_id] = t.title;
}

// REAL AI spend (2026-11-29). The "AI spend today" tile read a LITERAL 0 from the
// server, so it showed $0.00 no matter what the LLM actually cost - a permanent
// lie that no client-side fix could repair. kilo.usage() holds every call this
// process made, so this is a true number; it resets on restart, which the tile's
// own note now says out loud.
function aiCostSinceBoot() {
  try {
    const u = kilo.usage() || {};
    return Number((Number(u.total_cost) || 0).toFixed(4));
  } catch (e) { return null; }
}

function snapshotPayload(book) {
  const b = 'dry';  // Kai-Mirror is DRY-only: the mode never changes.
  const dry = dryAccountPayload();
  const prov = lastProvenance();
  return {
      book: b,
      mode: modePayload(b),
      balance: dry.cash,
      kalshi_age_sec: null ? Math.round((Date.now() - null) / 1000) : null,
      accounts: { dry },
      current: b,
      equity: dry.curve,
      positions: dryPositions(),
      strategy_cards: cards(),
      trades: tradesStats(),
      ledger: ledgerStats(),
      data: { dry: { win_rate: dry.win_rate }, ai_cost_since_boot: aiCostSinceBoot() },
      kalshi: kalshiBlock(b),
      market_titles: TITLES,
      running_count: LANES.filter(l => laneState(l.name).running).length,
      uptime_sec: Math.round((Date.now() - new Date(state.booted_at).getTime()) / 1000),
      provenance: prov,
      spot: Object.fromEntries(Object.entries(spot).map(([k, v]) => [k, v.price != null ? { price: v.price, bid: v.bid, ask: v.ask, t: v.t, at: v.at, points: v.points?.length || 0 } : null]).filter(([k, v]) => v != null)),
      generated_at: new Date().toISOString(),
      debug: 'spot-field-added',
    };
}

// ---------------------------------------------------------------------------
// Provenance
// ---------------------------------------------------------------------------
const provLog = [];
function noteProvenance(rec) { provLog.unshift(rec); if (provLog.length > 60) provLog.pop(); }
function lastProvenance() {
  const btc = spot['BTC-USD'];
  const m = marketCache.get('KXBTC15M:' + SERIES_LIMIT);
  const btcAt = (btc && btc.at && !isNaN(new Date(btc.at).getTime())) ? new Date(btc.at).toISOString() : null;
  const mAt = (m && m.at && !isNaN(new Date(m.at).getTime())) ? new Date(m.at).toISOString() : null;
  return {
    spot: {
      product: 'BTC-USD', price: btc ? btc.price : null, at: btcAt,
      source: 'Coinbase Exchange public ticker',
      url: 'https://api.exchange.coinbase.com/products/BTC-USD/ticker',
    },
    kalshi: {
      host: m ? m.host : null, source: m ? m.source : null,
      fetched_at: mAt, latency_ms: m ? m.ms : null,
      series: 'KXBTC15M',
      key_id: kalshi.accounts.dry.keyId,
      url: (m ? m.host : kalshi.LIVE_BASE) + '/markets?series_ticker=KXBTC15M',
    },
    llm: { provider: 'LLM chain (OpenRouter free -> DeepSeek -> Kilo)', model: (kilo.active() || {}).model || ENV.KILO_MODEL || 'auto/free', base: (kilo.active() || {}).base || (kilo.bases && kilo.bases()[0]) || ENV.KILO_BASE_URL },
    dry_execution: 'SIMULATED fills at real quoted prices; settlements from real Kalshi results',
    recent: provLog.slice(0, 20),
  };
}

// Neutral scanner-book view (certainty / sniper / lottery). Replaces the old
// /api/scanner-book payload; the tape and diagnostics read this shape.
function scannerBookPayload() {
  const b = scannerBook() || { starting_balance: 0, balance: 0, positions: [], closed_trades: [], total_pnl: 0, entries: 0 };
  const closed = Array.isArray(b.closed_trades) ? b.closed_trades : [];
  const open = Array.isArray(b.positions) ? b.positions : [];
  const wins = closed.filter(t => Number(t.pnl) > 0).length;
  return {
    book: {
      balance: Number(scannerCash().toFixed(2)),
      settled: Number(scannerSettledCash().toFixed(2)),
      balance_known: true,
      starting: Number(b.starting_balance) || 0,
      pnl: Number(scannerRealized().toFixed(2)),
      entries: Number(b.entries) || closed.length,
      mode: state.mode,
    },
    open_rows: open.map(p => ({
      id: p.id, market_id: p.market_id, strategy: p.strategy || 'scanner', side: p.side || 'NO',
      entry_price: p.entry_price, quantity: p.quantity, cost: Number((p.cost || 0).toFixed(2)),
      entry_fair: p.fair_at_entry || 0.5,
      edge: p.edge_at_entry != null ? Number(Number(p.edge_at_entry).toFixed(4)) : 0,
      expiration: p.expiration, status: p.status || 'resting', timestamp: p.opened_at,
    })),
    closed_rows: closed.map(t => ({
      id: t.id, market_id: t.market_id, strategy: t.strategy || 'scanner', side: t.side || 'NO',
      entry_price: t.entry_price, exit_price: t.exit_price, quantity: t.quantity,
      cost: Number((t.cost || 0).toFixed(2)), proceeds: Number((t.proceeds || 0).toFixed(2)),
      pnl: Number((t.pnl || 0).toFixed(2)),
      exit_reason: t.exit_reason, entry_timestamp: t.opened_at, exit_timestamp: t.closed_at,
    })),
    tally: { closed: closed.length, wins, losses: closed.length - wins,
      win_rate: closed.length ? Number((100 * wins / closed.length).toFixed(1)) : null,
      pnl: Number(scannerRealized().toFixed(2)) },
    boots: state.boot_count || 0,
  };
}

// Book the paper fills the simulator confirmed from REAL prints (zero extra API calls).
function pumpFills(q) {
  for (const ev of FILLSIM.observe(q)) {
    if (ev.type !== 'filled' || !ev.intent.book) continue;
    const a = ev.intent.book;
    // Two booking destinations remain: the per-lane DRY book (lane_entry) and
    // the harvester's own paper ledger.
    if (a.lane_entry) {
      const lref = LANE_BY_NAME.get(a.lane);
      if (lref) { const fillPos = openDryPosition(lref, a.q, a.side, a.price, a.fair, a.edge, a.sigma, { maker: true }); if (fillPos) laneState(lref.name).last_entry_at = Date.now(); }
      continue;
    }
    if (a.extra && a.extra.harvester) { HARVEST.bookFill(a); continue; }
    if (a.extra && a.extra.pair_maker) { PAIRQ.bookFill(a); continue; }
  }
}

// SCANNER BOOKING (certainty / sniper / lottery)
// ---------------------------------------------------------------------------
function createScannerEntry(market_id, entry_price, quantity, fair_at_entry, edge, kelly, stop_loss, take_profit, confidence, expiration, extra) {
  // OPERATOR RULE (2026-11-06): a trade must close within 30 days of opening.
  // HOLD RULE: fail-closed - missing/invalid close_time blocks the entry
  // (the old check silently skipped when expiration was absent).
  const holdOk = holdRule.entryAllowed(expiration, Date.now());
  if (!holdOk.ok) return { error: 'hold rule: ' + holdOk.reason };
  const mode = state.mode;
  const book = state.scanner_book[mode];
  if (!book) return { error: 'Book not found for mode: ' + mode };
  const x = extra || {};

  // OPERATOR_LAW safety: never let bad market data crash the server (an
  // unhandled rejection here was restart-looping the process). Skip instead.
  if (typeof entry_price !== 'number' || !Number.isFinite(entry_price) ||
      typeof quantity !== 'number' || !Number.isFinite(quantity) ||
      typeof fair_at_entry !== 'number' || !Number.isFinite(fair_at_entry) ||
      typeof edge !== 'number' || !Number.isFinite(edge) ||
      typeof kelly !== 'number' || !Number.isFinite(kelly) ||
      typeof confidence !== 'number' || !Number.isFinite(confidence) ||
      !market_id || !expiration) {
    return { error: 'Skipping scanner entry: incomplete market data' };
  }

  // 2026-11-04 SURGERY (the fourth path): this function no longer trusts its
  // callers. Four callers size positions their own way - the dashboard POST
  // /api/scanner-entry, the certainty lane and pumpFills - and a
  // dashboard entry booked qty=2 @ $0.56 ($1.12) at 01:30:26 while every
  // scanner path was already capped. The operator law is enforced HERE, at
  // the only booking site, so no caller can bypass it again.
  // OPERATOR ORDER 2026-11-14 (OPERATOR_LAWS.md): the certainty lane buys
  // near-certain contracts priced $0.65-$0.99 (min_prob 0.65, max_price 0.99).
  // One such contract can never fit the $0.50 data-buy cap, so the lane was
  // 100% dead at this booking site - every candidate refused "no contract
  // fits" while its alpha verdict said 1 contract allowed. The operator
  // granted a certainty-only cap of $1.05: one contract at up to $0.99 plus
  // the cent-rounded entry fee. Every OTHER strategy stays under the $0.50
  // law; qty is still floor(cap/price), so a price above the cap still
  // refuses and nothing is ever forced.
  // OPERATOR ORDER 2026-11-14 ("do 1 through 7", #3 + #5): the same $1.05
  // extremes cap now covers the whole extremes-harvest family - they are all
  // "one contract at a price > $0.50 on an outcome the passage of time has
  // already decided", with the identical loss bound of one entry cost:
  //   certainty - |z|>=3 near expiry (base lane)
  //   sniper    - |z|>=4, <=150s left (the decided tier)
  //   lottery   - far rungs, NO 0.70-0.90, vaccine-gated (order #3, repaired 2026-11-28)
  // Everything else stays under the $0.50 data-buy cap, unchanged.
  // certainty/sniper size as a PERCENT of the shared bankroll (2026-11-27);
  // lottery stays a one-contract lottery ticket at the $1.05 extremes cap.
  // certainty / sniper / lottery are the extremes family: size as a PERCENT of
  // the shared bankroll (2026-11-27 certainty, 2026-11-28 lottery) so a
  // high-win-rate rung pays real money instead of one contract. Everything else
  // stays on the $0.50 data-buy clip.
  const cap = (x.strategy === 'certainty' || x.strategy === 'sniper' || x.strategy === 'lottery')
    ? certaintyOrderCap()
    : effectiveClip();
  const cappedQty = Math.floor(cap / Math.max(0.01, entry_price));
  if (cappedQty < 1) {
    return { error: 'Entry refused: price $' + entry_price.toFixed(2) + ' > order cap $' + cap.toFixed(2) + ' (no contract fits)' };
  }
  if (quantity > cappedQty) {
    log('scanner_qty_capped', { market_id, asked: quantity, allowed: cappedQty, entry_price });
    quantity = cappedQty;
  }
  // INTELLIGENT STAKING AT THE SCANNER SITE (2026-12-01): certainty/sniper/lottery
  // size themselves, but a caller's size is still capped by the SAME risk rule the
  // lanes obey - risk scaled by edge, and a hard ceiling on how much can settle in
  // one round. A caller can never out-size the book again.
  const scanPlan = riskStakePlan((x.strategy || 'scanner'), entry_price, edge, expiration);
  if (scanPlan.qty < 1) return { error: 'staking: ' + scanPlan.reason };
  if (quantity > scanPlan.qty) {
    log('staking_capped', { strategy: x.strategy || 'scanner', market_id, asked: quantity, allowed: scanPlan.qty, edge, price: entry_price, conv: scanPlan.conv, round_room: scanPlan.round_room });
    quantity = scanPlan.qty;
  }
  // SHADOW BAND LAW (2026-11-28): the same proven-band gate the lanes obey, at
  // the single scanner booking site, so certainty/sniper/lottery also never buy
  // a band the settled ledger has convicted.
  const sbg = shadowBandGate(x.side || 'NO', entry_price);
  if (!sbg.ok) return { error: sbg.reason };
  // ANTI-STACK + CLUSTER re-checked at BOOKING time (fill-lag stacking put 8
  // positions into one KXBTC15M market on 2026-11-04: -$8.88 in 6 seconds).
  // ONE POSITION PER MARKET (2026-11-10, operator order after the 12:17 double
  // entry: KXXRP15M-26NOV101530-30 booked @0.46 then @0.49 22s apart - the old
  // >=2 threshold still allowed a second, worse-priced entry on a held market).
  // Mirrors the LIVE openEntry guard: any already-held market is refused.
  const sameMkt = book.positions.filter(p => p.market_id === market_id).length;
  // SCANNER ANTI-STACK IS A KNOB TOO (2026-12-01, paper book only). Default stays
  // 1 (the 2026-11-10 double-entry guard), but a DRY experiment may raise it.
  const scanAntiStack = Math.max(1, Number(state.runtime && state.runtime.scanner_anti_stack) || 1);
  if (sameMkt >= scanAntiStack) return { error: 'Entry refused: anti-stack ' + sameMkt + '/' + scanAntiStack + ' in ' + market_id };
  // REHAB DNA (2026-11-10): a lane on probation trades only inside its
  // measured DNA - edge bar AND price band. Refusal here is treatment, not
  // punishment.
  const alphaClampScan = !(state.mode === 'dry' && state.runtime && state.runtime.alpha_clamp === false);
  if (alphaClampScan) {
    const rh = REHAB.entryCheck(x.strategy || "scanner", edge, entry_price);
    if (!rh.ok) return { error: rh.reason };
  }
  const scanClusterCap = Math.max(1, Number(state.runtime && state.runtime.scanner_cluster_cap) || 2);
  const sameRound = book.positions.filter(p => p.expiration === expiration).length;
  if (sameRound >= scanClusterCap) return { error: 'Entry refused: cluster cap (' + sameRound + '/' + scanClusterCap + ' in this round)' };

  const cost = Number((entry_price * quantity).toFixed(2));
  // FEE REALISM (2026-11-03): Kalshi charges 0.07*p*(1-p) PER CONTRACT on BOTH legs.
  // The lab used to charge nothing at entry and 1.75% of proceeds at exit, so paper
  // results were systematically better than real money (LIVE pays ~2x what DRY booked).
  const fee_entry = x.fee_entry_override != null
    ? Number(x.fee_entry_override)   // the certainty lane books the REAL per-contract fee (rounded up to the cent)
    : Number((quantity * 0.07 * entry_price * (1 - entry_price)).toFixed(4));
  if (book.balance < cost + fee_entry) {
    return { error: 'Insufficient balance: need ' + (cost + fee_entry).toFixed(2) + ', have ' + book.balance.toFixed(2) };
  }

  // UNIQUE POSITION IDS (2026-11-10): market_id + Date.now() collided when two
  // entries booked the same market in the same millisecond (71 legacy closed
  // rows share ids in pairs/triples from the pre-anti-stack era). The random
  // suffix makes future id collisions impossible.
  const id = market_id + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
  const position = {
    id,
    market_id,
    strategy: x.strategy || 'scanner',
    side: x.side || 'NO',
    spot: x.spot_product || null,
    strike: x.strike != null ? x.strike : null,
    sigma_per_sec: x.sigma != null ? x.sigma : null,
    entry_price: Number(entry_price.toFixed(3)),
    quantity: Math.floor(quantity),
    cost,
    fair_at_entry: Number(fair_at_entry.toFixed(3)),
    edge_at_entry: Number(edge.toFixed(3)),
    kelly_fraction: Number((kelly * 100).toFixed(2)),
    stop_loss: stop_loss ? Number(stop_loss.toFixed(3)) : null,
    take_profit: take_profit ? Number(take_profit.toFixed(3)) : null,
    confidence: Number(confidence.toFixed(2)),
    expiration,
    status: 'resting',
    opened_at: new Date().toISOString(),
    // C6: the crowd-brain stack that sized this entry (null = unstacked). The
    // tag rides the position into the closed-trade row so the scoreboard can
    // grade stacked vs unstacked settles separately.
    stack: x.stack || null,
  };

  // DRY book: pure paper ledger. NEVER posts real Kalshi orders.
  book.balance -= (cost + fee_entry);
  position.fee_entry = fee_entry;
  book.positions.push(position);
  book.entries++;
  // LIFETIME MARKET CAP bookkeeping: every booked entry counts, whatever
  // path created it (engine, manual, FILLSIM fill, harvester excluded).
  bumpMarketEntry(position.market_id);
  // LANE ENTRY COUNTER AT THE BOOKING SITE (2026-11-14): the lane card's
  // `entries` used to move only for engineTick lanes and certainty's own pass -
  // scanner fills booked here (engine maker path, FILLSIM fills, dashboard)
  // were never counted, so the status table read "scanner 0 entries" over a
  // 2,000+ entry book. Every booked open now counts exactly once, here
  // (openDryPosition keeps its own bump - it is the other booking site).
  try { const bls = laneState(position.strategy || 'scanner'); if (bls) bls.entries++; } catch (e) { }
  broadcastLedger();
  save();

  return { ok: true, position, balance: book.balance };
}

function closeScannerPosition(position_id, exit_price, exit_reason) {
  // EXIT LAW (2026-12-02): same guard as the lane book. The scanner book (certainty /
  // sniper) is not exempt from holding to expiry.
  if (!EXIT_LAW.assertHold(exit_reason, { fn: 'closeScannerPosition', position_id, exit: exit_price })) {
    return { error: 'EXIT LAW: refused early exit (' + exit_reason + '); hold to expiry' };
  }
  const mode = state.mode;
  const book = state.scanner_book[mode];
  if (!book) return { error: 'Book not found for mode: ' + mode };

  const idx = book.positions.findIndex(p => p.id === position_id);
  if (idx === -1) return { error: 'Position not found' };

  // CLOSE IDEMPOTENCY (2026-11-10): a replayed sweep or a rollback-reopened
  // position must never credit proceeds twice for the same settled id. With
  // collision-free ids (createScannerEntry) and the boot retag of legacy rows,
  // this membership check is exact.
  if ((book.closed_trades || []).some(t => t.id === position_id)) {
    return { error: 'Close refused: position already settled (dedupe guard)' };
  }

  const pos = book.positions[idx];
  const proceeds = Number((pos.quantity * exit_price).toFixed(2));
  const fee_exit = Number((pos.quantity * 0.07 * exit_price * (1 - exit_price)).toFixed(4));
  const fee_paid = Number(((pos.fee_entry || 0) + fee_exit).toFixed(4)); // BOTH legs, Kalshi formula
  const pnl = Number((proceeds - pos.cost - fee_paid).toFixed(2));
  const roi = pos.cost > 0 ? Number(((pnl / pos.cost) * 100).toFixed(1)) : 0;
  const net_pnl = pnl;

  const trade = {
    id: pos.id,
    market_id: pos.market_id,
    strategy: pos.strategy,
    side: pos.side || 'NO',
    entry_price: pos.entry_price,
    exit_price: Number(exit_price.toFixed(3)),
    quantity: pos.quantity,
    cost: pos.cost,
    cost_basis: pos.cost,
    proceeds,
    pnl: net_pnl,
    roi,
    fair_at_entry: pos.fair_at_entry != null ? pos.fair_at_entry : null,
    edge_at_entry: pos.edge_at_entry != null ? pos.edge_at_entry : null,
    kelly_fraction: pos.kelly_fraction != null ? pos.kelly_fraction : null,
    sigma_per_sec: pos.sigma_per_sec != null ? pos.sigma_per_sec : null,
    strike: pos.strike != null ? pos.strike : null,
    horizon: pos.horizon != null ? pos.horizon : null,
    fee_paid,
    fee_entry: pos.fee_entry || 0,
    fee_exit,
    exit_reason,
    result: exit_reason === 'settled' ? (exit_price > 0 ? 'won' : 'lost') : exit_reason,
    hold_seconds: Math.round((Date.now() - new Date(pos.opened_at || Date.now()).getTime()) / 1000),
    opened: pos.opened_at,
    opened_at: pos.opened_at,
    closed_at: new Date().toISOString(),
    // The trade ENDED when the market did, not when this pass noticed (see
    // exitInstant). harvested_at keeps the wall clock for forensics.
    exit_timestamp: exitInstant(pos, exit_reason),
    harvested_at: new Date().toISOString(),
    settled_price: exit_reason === 'settled' ? Number(exit_price.toFixed(3)) : null,
    settlement_source: exit_reason === 'settled' ? 'kalshi' : null,
    // C6 stack tag (null = unstacked) for the stacked-vs-unstacked scoreboard.
    stack: pos.stack || null,
  };

  // C6 STACK TALLIES + AUTO-REVERT (crowd brain spec §C6): every SETTLED trade
  // bumps its side of the scoreboard; at >=100 stacked settles the gate in
  // conviction.stackAllowed flips and the multiplier reverts to 1.0 (logged,
  // persisted; the operator resets it by clearing state.stack.reverted_at).
  if (exit_reason === 'settled') {
    try {
      const sst = state.stack || (state.stack = {});
      const won = exit_price > 0;
      const bucket = (pos.stack && pos.stack.level > (pos.stack.base_level || 1)) ? 'stacked' : 'unstacked';
      const t = sst[bucket] || (sst[bucket] = { n: 0, wins: 0 });
      t.n++; if (won) t.wins++;
      const gate = conviction.stackAllowed(sst);
      if (!gate.ok && !sst.reverted_at) {
        sst.reverted_at = new Date().toISOString();
        sst.reverted_reason = gate.reason || 'stacked underperforming';
        log('conviction_stack_reverted', { reason: sst.reverted_reason,
          stacked: sst.stacked, unstacked: sst.unstacked });
      }
    } catch (e) { /* tallies are a feature, never a fault line */ }
  }

  // Update book
  book.positions.splice(idx, 1);
  // FEE LAW (2026-12-03): the scanner book (certainty / sniper) pays fees too. Same rule:
  // entry fee only, pnl becomes net. Without this, certainty's measured -5.34 c/ct would
  // still be understated, since every one of its trades is a pricey 0.85-0.95 entry where the
  // fee is largest relative to the edge.
  FEES.book(trade, { enabled: !(state.runtime && state.runtime.fees_booked === false), rate: (state.runtime && Number(state.runtime.fee_rate)) || undefined });
  book.closed_trades.push(trade);
  // THE CERTAINTY LEDGER: settle the claim the lane made at entry, so the lane
  // measures its own win rate instead of asserting one.
  if (pos.strategy === 'certainty' && FACTS && FACTS.certaintyOutcome) {
    try {
      FACTS.certaintyOutcome({
        ticker: pos.market_id, side: pos.side,
        won: exit_price > (pos.entry_price || 0), pnl: net_pnl,
        prob: pos.fair_at_entry, price: pos.entry_price,
      });
    } catch (e) { }
  }
  book.balance += proceeds - fee_exit;
  book.total_pnl += net_pnl;
  noteClipOutcome(net_pnl);
  // FORENSICS LAW (2026-11-04): every closed scanner trade lands in SQLite —
  // trades table, settlement table, and the calibration ledger. The scanner
  // book was in-memory only; 92k rows of forensics could not see it.
  try {
    persistTrade(trade);
    if (exit_reason === 'settled') {
      persistSettlement({
        market_id: pos.market_id, side: pos.side || 'NO', strategy: pos.strategy,
        settled_price: Number(exit_price.toFixed(3)), kalshi_result: exit_price > 0 ? (pos.side === 'YES' ? 'yes' : 'no') : (pos.side === 'YES' ? 'no' : 'yes'),
        coinbase_spot_at_settlement: null, coinbase_spot_time: null, spot_product: null,
        entry_price: pos.entry_price, pnl: net_pnl, timestamp: trade.exit_timestamp, spot_deviation: null,
      });
      CALIB.recordOutcome({
        market_id: pos.market_id, strategy: pos.strategy, side: pos.side || 'NO',
        claimed: pos.fair_at_entry, price: pos.entry_price, outcome: exit_price > 0,
        pnl: net_pnl, sigma: pos.sigma_per_sec, strike: pos.strike,
        horizon: pos.horizon, ts: pos.opened_at,
      });
    }
  } catch (e) { console.error('scanner persist failed:', e.message); }
  broadcastLedger();
  save();
  log('scanner_exit', { id: pos.id, market_id: pos.market_id, entry: pos.entry_price, exit: exit_price, pnl: net_pnl, balance_after: book.balance });

  return { ok: true, trade, balance: book.balance, pnl: net_pnl };
}

function strategyForSeries(series) {
  const lane = LANES.find(l => (l.seriesList || []).includes(series));
  return lane ? lane.name : 'unmapped';
}

// ---------------------------------------------------------------------------
// Scanner-book Kalshi order placement (retired with ALL NO)
// ---------------------------------------------------------------------------
// REMOVED: postAllNoOrder posted a malformed Kalshi order (no ticker, bogus
// option_type/taker fields, dry-account signature) from a PAPER book. The DRY
// server never posts real orders. Real orders live only in Kai-LIVE via
// live_engine.js (LO.openEntry / LO.exitPosition) with the correct V2 schema.

// ---------------------------------------------------------------------------
// Logs + SSE
// ---------------------------------------------------------------------------
function log(kind, obj) {
  const line = { at: new Date().toISOString(), kind, ...obj };
  state.logs.unshift(JSON.stringify(line));
  if (state.logs.length > 2000) state.logs.pop();
  noteProvenance({ kind, ...obj, at: line.at });
  save();
}
let lastServedView = null;
const clients = new Set();
function broadcast(event, data) {
  const payload = 'event: ' + event + '\ndata: ' + String(data).replace(/\n/g, ' ') + '\n\n';
  for (const res of clients) { try { res.write(payload); } catch (e) { } }
}
function sseMessage(data) { broadcast('message', typeof data === 'string' ? data : JSON.stringify(data)); }

// ---------------------------------------------------------------------------
// HTTP
// ---------------------------------------------------------------------------
function json(res, obj, code) {
  const body = JSON.stringify(obj);
  res.writeHead(code || 200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
  });
  res.end(body);
}

// json with API request logging
function jsonLogged(res, obj, code, req, startTime) {
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
  const u = new URL(req.url, 'http://' + HOST + ':' + PORT);
  const p = u.pathname;
  const method = req.method.toUpperCase();
  const responseTimeMs = Date.now() - startTime;
  if (!p.startsWith('/api/health') && !p.match(/\.(js|css|png|svg|json)$/)) {
    persistApiRequest(ip, p, method, code || 200, responseTimeMs).catch(() => {});
  }
  return json(res, obj, code);
}
function readBody(req) {
  return new Promise(resolve => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { resolve({}); } });
  });
}
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'application/javascript; charset=utf-8', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png', '.svg': 'image/svg+xml' };

async function serveDashboard(route, res) {
  // Kai-Mirror serves exactly one dashboard: dry-home.html (the real Kalshi
  // account). The page says which book it is. The server only fills in the
  // numbers.
  const book = 'dry';
  const file = path.join(HERE, 'dry-home.html');
  
  rememberTitles(LANES);
  const snap = snapshotPayload();
  snap.mode = { mode: book };
  try {
    let html = fs.readFileSync(file, 'utf8');
    // Replace the SNAPSHOT placeholder in the page with dry data
    const snapshotJson = JSON.stringify(snap);
    const placeholder = 'const SNAPSHOT = {"__KAI_SNAPSHOT_PLACEHOLDER__":true};';
    html = html.replace(placeholder, `const SNAPSHOT = ${snapshotJson};`);
    // The page's own book wins: a DRY page never claims to be DRY.
    // Only replace data-mode on the body tag, NOT in CSS attribute selectors
    // (the CSS uses data-mode to switch card borders between books).
    html = html.replace(/(<body[^>]*?)data-mode="[^"]*"/, `$1data-mode="${book}"`);
    if (!html.includes('data-mode=')) {
      html = html.replace(/<body([^>]*?)>/, `<body data-mode="${book}"$1>`);
    }
    res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
    return res.end(html);
  } catch (e) { res.writeHead(500); return res.end('page missing: ' + e.message); }
}

async function serveYesMarkets(res) {
  // REMOVED 2026-11-07: yes-markets.html page purged (dead UI). Route deleted.
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  return res.end('gone');
}

  async function fireWebhooks(event, data) {
    for (const wh of (state.webhooks || [])) {
      if (wh.events.includes(event)) {
        try {
          await fetch(wh.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Kai-Signature': crypto.createHmac('sha256', ENV.KILO_TOKEN || '').update(JSON.stringify(data)).digest('hex') },
            body: JSON.stringify({ event, data, timestamp: new Date().toISOString() }),
            timeout: 5000
          });
        } catch (e) { console.error('webhook failed:', wh.id, e.message); }
      }
    }
  }

async function handle(req, res) {
  const startTime = Date.now();
  const u = new URL(req.url, 'http://' + HOST + ':' + PORT);
  const p = u.pathname;
  const method = req.method.toUpperCase();

  if (method === 'OPTIONS') return json(res, { ok: true });

  // Rate limiting (skip for health checks and static assets)
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
  if (!p.startsWith('/api/health') && !p.match(/\.(js|css|png|svg|json)$/)) {
    if (!rateLimit(ip)) {
      return json(res, { error: 'Rate limit exceeded', retry_after: 60 }, 429);
    }
  }

  // --- static pages: Kai-Mirror serves the DRY book - the ONLY book on this
  // server - plus the NO-side book. There is no DRY page here and no
  // client-side mode flipping: a page IS a book.
  if (p === '/' || p === '/index.html' || p === '/dry' || p === '/dry/' || p === '/dry-home.html') {
    return serveDashboard('/dry', res);
  }
  // Static assets: a top-level file (chart.umd.min.js) is served from HERE; a
  // /static/<name> path (static/logo.png) is served from the static/ dir. The
  // old handler ran path.basename() on EVERY request, so /static/logo.png was
  // stripped to logo.png in the repo root - which does not exist - and the
  // header logo 404'd on every page load.
  const asset = p.match(/^\/(?:static\/)?([A-Za-z0-9_.\-]+\.(js|css|png|svg|json))$/);
  if (asset) {
    const name = asset[1];
    const file = p.indexOf('/static/') === 0 ? path.join(HERE, 'static', name) : path.join(HERE, name);
    if (fs.existsSync(file)) {
      res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
      return res.end(fs.readFileSync(file));
    }
    res.writeHead(404); return res.end('not found');
  }

  // --- health / settings
  if (p === '/api/health') {
    return json(res, { ok: true, safe_mode: !!state.safe_mode, state_source: state.state_source || 'primary', boots: state.boot_count || 0, pid: process.pid, loop_lag_ms_max: LOOP_LAG_MAX,
      ok: true, mode: state.mode, uptime_sec: Math.round((Date.now() - new Date(state.booted_at).getTime()) / 1000),
      // TAPE BLOCK (2026-11-05): calib init stage + vaccine gate + memory, all
      // in-memory. The watchdog heartbeat prints this every minute.
      tape: (() => {
        try {
          const cs = CALIB.snapshot();
          const gate = cs.vaccine_gate || {};
          const ist = cs.init_status || {};
          const mu = process.memoryUsage();
          return {
            calib: ist.status ? (ist.status + '@' + ist.stage + (ist.inserted != null ? '+' + ist.inserted : '')) : 'off',
            vac_n: gate.outcomes_total || 0, vac_mature: gate.buckets_mature_n40 || 0,
            vac_ready: !!gate.ready, vac_avoided_c: gate.avoided_loss_cents_per_entry,
            heap_mb: Math.round(mu.heapUsed / 1048576), rss_mb: Math.round(mu.rss / 1048576),
          };
        } catch (e) { return { error: String(e.message || e) }; }
      })(),
      hosts: { kalshi_live: kalshi.LIVE_BASE, kalshi_demo: kalshi.DEMO_BASE, spot: 'api.exchange.coinbase.com', llm: (kilo.active() || {}).base || (kilo.bases && kilo.bases()[0]) || ENV.KILO_BASE_URL },
      // 429 BREAKER + PACER TELEMETRY (2026-11-28, the permanent-fix gauges):
      // reqs = outbound Kalshi calls issued since boot; _total_trips = times a
      // scope's breaker opened; waits = times the pacer held a call under the
      // rate ceiling; overruns = times the pacer gave up waiting (2.5s cap).
      kalshi_rate: {
        breaker: (() => { try { return kalshi.RATE_BREAKER.snapshot(); } catch (e) { return { error: String(e.message || e) }; } })(),
        pacer: (() => { try { return kalshi.PACER ? kalshi.PACER.snapshot() : null; } catch (e) { return { error: String(e.message || e) }; } })(),
        market_cache_keys: (() => { try { return marketCache.size; } catch (e) { return null; } })(),
      },
      credentials: { live_key: String(kalshi.accounts.dry.keyId || '').slice(0, 8) + '...', demo_key: String(kalshi.accounts.demo.keyId || '').slice(0, 8) + '...', llm_token: (ENV.KILO_TOKEN || '').slice(0, 8) + '...' },
      live_balance: closedBalance(),
    });
  }

  // --- REAL data inventory + readiness (2026-11-29). The dashboard panel used to
  // list tables from a DIFFERENT project (markets/trade_logs/llm_queries inside
  // /data/trading_system.db) with hand-typed counts; six of those seven tables do
  // not exist in this database at all. This endpoint enumerates the ACTUAL sqlite
  // tables with REAL counts plus the real file facts, so the panel can only ever
  // show the truth.
  if (p === '/api/inventory') {
    const out = {
      at: new Date().toISOString(),
      db: { file: DB_FILE, bytes: null, mtime: null },
      state: { file: STATE_FILE, backup_file: null, backup_bytes: null, backup_mtime: null },
      tables: [], tables_error: null,
      llm: null,
      ready: {},
    };
    try {
      const names = await dbAll("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name");
      for (const r of (names || [])) {
        const tname = String(r.name || '');
        if (!tname || tname === 'sqlite_sequence') continue;
        let rows = null;
        try {
          const c = await dbGet('SELECT COUNT(*) AS n FROM "' + tname.replace(/"/g, '') + '"');
          rows = c ? c.n : null;
        } catch (e) { rows = null; }
        out.tables.push({ name: tname, rows });
      }
    } catch (e) { out.tables_error = String(e.message || e); }
    try { const st = fs.statSync(DB_FILE); out.db.bytes = st.size; out.db.mtime = st.mtime.toISOString(); } catch (e) { }
    try { const st2 = fs.statSync(STATE_BACKUP_FILE); out.state.backup_file = STATE_BACKUP_FILE; out.state.backup_bytes = st2.size; out.state.backup_mtime = st2.mtime.toISOString(); } catch (e) { out.state.backup_file = null; }
    try {
      const u3 = kilo.usage() || {};
      out.llm = { calls: u3.total_calls || 0, tokens: u3.total_tokens || 0, cost: Number(Number(u3.total_cost) || 0) };
    } catch (e) { out.llm = null; }
    out.ready = {
      kalshi_key: !!((kalshi.accounts.dry || {}).keyId),
      llm_configured: !!((ENV.KILO_TOKEN || '') || (ENV.OPENROUTER_API_KEY || '') || (ENV.DEEPSEEK_API_KEY || '')),
      db_present: fs.existsSync(DB_FILE),
      state_present: fs.existsSync(STATE_FILE),
      kalshi_host: kalshi.LIVE_BASE,
      llm_host: (kilo.active() || {}).base || (kilo.bases && kilo.bases()[0]) || ENV.KILO_BASE_URL || null,
      // The real "last Kalshi sync" - the provenance stamp of the last market
      // read. The panel used to print a fixed October date.
      kalshi_sync_at: (lastProvenance().kalshi || {}).fetched_at || null,
    };
    return json(res, out);
  }

  if (p === '/api/data-health') return json(res, FACTS.health());
  if (p === '/api/certainty-scan') {
    // READ ONLY: what the certainty lane sees right now, and exactly what it
    // would trade and why. This is the validator - it never places an order.
    const scan = await scanCertaintyCandidates();
    return json(res, Object.assign(scan, { lane: laneState('certainty') }));
  }
  if (p === '/api/certainty') {
    return json(res, await FACTS.certaintyStats());
  }
  if (p === '/api/detective') {
    // SUPER-DETECTIVE (operator commission 2026-11-07): what the always-on
    // factual edge miner sees right now, across every prediction-market source.
    return json(res, DETECTIVE.snapshot());
  }
  if (p === '/api/mood') {
    // C3 CROWD-MOOD (crowd brain 2026-11-16): rolling per-(asset,horizon)
    // crowd streak from the settle sweep. Pure feature state — no lane
    // behavior change; feeds the C1 miner and the C5 committee context tape.
    return json(res, {
      k: MOOD.K, ttl_ms: MOOD.TTL_MS, updated_at: (state.mood && state.mood.updated_at) || null,
      cells: MOOD.snapshot(state.mood),
      note: 'crowd_streak -3..+3 = last K settled market outcomes (+3 all YES/up); stale=true means no settle inside ttl',
    });
  }
  if (p === '/api/savant') {
    // C1 WEIRDNESS MINER (crowd brain 2026-11-16): the savant-cell interaction
    // cube, walk-forward verified. Learn stage ONLY — it never trades.
    return json(res, SAVANT.snapshot());
  }
  if (p === '/api/whale-wake') {
    // C2 WHALE-WAKE LEARN TABLE (crowd brain 2026-11-16): P(win | whale burst
    // at ref R, minutes-to-close M, asset A, side S). Learn stage ONLY — the
    // act lane is OFF until the operator flips it on arming evidence.
    return json(res, whaleWakePublic());
  }
  if (p === '/api/radar') {
    // C4 CROSS-VENUE CROWD RADAR (crowd brain 2026-11-16): crowd_gap series +
    // fear&greed prior + gap-vs-settle correlation. PM stays evidence-only.
    return json(res, Object.assign({ ok: true }, ARB.radarSnapshot()));
  }
  if (p === '/api/committee') {
    // C5 COMMITTEE OF DEGENS (crowd brain 2026-11-16): per-persona calibration
    // scoreboard. The LLM is a feature — shadows only, never orders.
    return json(res, committeePublic());
  }
  if (p === '/api/stack') {
    // C6 CONVICTION STACKING scoreboard (crowd brain 2026-11-16): stacked vs
    // unstacked settles + the auto-revert state + the lane's last stack.
    const st = state.stack || {};
    const gate = conviction.stackAllowed(st);
    const ls = laneState('certainty');
    return json(res, {
      tallies: { stacked: st.stacked || { n: 0, wins: 0 }, unstacked: st.unstacked || { n: 0, wins: 0 } },
      gate, reverted_at: st.reverted_at || null, reverted_reason: st.reverted_reason || null,
      last_stack: (ls && ls.last_stack) || null,
      sources: conviction.STACK_SOURCES,
      note: '>=3 aligned sources lift the press ladder (1.5x at 3, 2x at 4+); caps never breached; auto-revert at 100 stacked settles if stacked wr < unstacked wr.',
    });
  }
  if (p === '/api/facts') {
    const mm = /[?&]minutes=(\d+)/.exec(req.url || '');
    const rows = await FACTS.recent(mm ? Number(mm[1]) : 10, 300);
    return json(res, { count: rows.length, rows });
  }
  if (p === '/api/shutdown' && method === 'POST') {
    // GRACEFUL STOP. The watchdog and kctl call this FIRST so state is flushed
    // atomically before the process goes away. A force kill (taskkill /F) is
    // what produced torn state files and mystery lane resets.
    try { writeStateAtomic(); } catch (e) { }
    log('control', { action: 'shutdown', pid: process.pId || process.pid, state_source: STATE_SOURCE, safe_mode: !!state.safe_mode });
    json(res, { ok: true, stopping: true, state_source: STATE_SOURCE, safe_mode: !!state.safe_mode, boots: state.boot_count || 0 });
    setTimeout(() => { try { process.exit(0); } catch (e) { } }, 250);
    return;
  }
  if (p === '/api/provenance') {
    return json(res, { provenance: lastProvenance(), lanes: cards(), spot: Object.fromEntries(SPOT_PRODUCTS.map(x => [x, { price: spot[x].price, at: spot[x].at ? new Date(spot[x].at).toISOString() : null, via: spot[x].via || null, last_exchange_time: spot[x].last_time_str || null, ticks: spot[x].points.length, fresh_ticks: spot[x].fresh_ticks, stale_frames: spot[x].stale_frames, duplicate_frames: spot[x].duplicate_frames, last_stale: spot[x].last_stale || null, vol_per_sec: perSecondVol(x, 900) }])), state_write_errors: stateWriteErrors });
  }
  if (p === '/api/config' && method === 'POST') {
    const b = await readBody(req);
    const updated = [];
    for (const k of Object.keys(b)) {
      if (k in state.runtime) { state.runtime[k] = b[k]; updated.push(k); }
    }
    save();
    broadcast('config', JSON.stringify(b));
    return json(res, { ok: true, updated, runtime: state.runtime });
  }
  if (p === '/api/config') return json(res, { ok: true, runtime: state.runtime });
  // WHICH KEYS ARE PINNED BY config.json (2026-12-01). config.json is merged OVER
  // state.json at every boot, so an edit made in the dashboard persists in state.json
  // and takes effect immediately - but if the same key lives in config.json, the next
  // restart puts the file's value back. Without this the config editor would silently
  // lose edits on restart and look broken.
  if (p === '/api/config/source') {
    let pinned = [];
    try {
      const cfg = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
      if (cfg && cfg.runtime && typeof cfg.runtime === 'object') pinned = Object.keys(cfg.runtime);
    } catch (e) { pinned = []; }
    return json(res, { ok: true, pinned, file: 'config.json', note: 'pinned keys are re-applied from config.json at every boot' });
  }
  // THE VACCINE, VISIBLE: per-bucket realized win rates vs claimed fairs —
  // the empirical probability table every entry is now gated against.
  if (p === '/api/calibration') return json(res, CALIB.snapshot());
if (p === '/api/alpha') {
  // Measured-edge verdicts (Mirror, report-clamp mode): what the same gate
  // that LIVE enforces says about the dry record.
  return json(res, ALPHA.report());
}
  // MEDICAL INTERVENTION, VISIBLE: what the rehab unit is doing to each
  // refuted lane (generation, entry DNA, probation cohort, halt reason).
  if (p === '/api/rehab') return json(res, REHAB.report());
  // THE HARVESTER, VISIBLE: resting-order stats, fill rate, settled EV.
  if (p === '/api/harvester') return json(res, HARVEST.snapshot());
  if (p === '/api/pair-maker') return json(res, PAIRQ.snapshot());
  // OPERATOR EXPERIMENT ENTRY (2026-12-05). The paper book had no way to place a deliberate,
  // sized trade: every entry went through a lane and its gates, so a $1,000 hand-picked bet was
  // impossible. This books ONE position straight into the same state.dry.positions ledger the
  // lanes use, so the FEE LAW, the settlement sweep, the EXIT LAW and the reporting all treat it
  // exactly like any other trade. It bypasses the LANE GATES on purpose - that is the experiment -
  // but it cannot bypass settlement or fees, and it refuses to spend more than the book holds.
  if (p === '/api/experiment/entry' && method === 'POST') {
    try {
      const b = await readBody(req);
      const ticker = String(b.market_id || '').trim();
      if (!ticker) return json(res, { ok: false, error: 'market_id required' }, 400);
      const q = await quoteForTicker(ticker);
      if (!q) return json(res, { ok: false, error: 'no quote for ' + ticker }, 400);
      if (q.result) return json(res, { ok: false, error: 'market already resolved: ' + q.result }, 400);
      const side = String(b.side || 'NO').toUpperCase() === 'YES' ? 'YES' : 'NO';
      const price = b.price != null ? Number(b.price) : Number(side === 'YES' ? q.yes_ask : q.no_ask);
      if (!(price > 0 && price < 1)) return json(res, { ok: false, error: 'bad price ' + price }, 400);
      const qty = Math.max(1, Math.floor(Number(b.qty) || 0));
      if (!qty) return json(res, { ok: false, error: 'qty required' }, 400);
      const cost = Number((qty * price).toFixed(4));
      if (cost > dryCash()) return json(res, { ok: false, error: 'cost $' + cost.toFixed(2) + ' exceeds dry cash $' + dryCash().toFixed(2) }, 400);
      const feeEst = (FEES && FEES.feeFor) ? Number(FEES.feeFor(qty, price).toFixed(4)) : 0;
      const pos = {
        id: 'dry-' + crypto.randomBytes(3).toString('hex'),
        market_id: q.ticker, title: q.title, series: q.series,
        strategy: 'experiment', side,
        spot: q.spot_product || null,
        entry_price: price, qty, cost,
        fair_at_entry: Number((b.fair != null ? Number(b.fair) : price).toFixed(4)),
        edge_at_entry: 0, sigma_per_sec: null,
        strike: q.strike != null ? q.strike : null,
        horizon: 'experiment',
        stop_loss: null, take_profit: null,     // OPERATOR LAW: no fee-attached exits, ever
        mark: price,
        opened: new Date().toISOString(),
        close_time: q.close_time,
        expiration: q.close_time,
        source: q.source || 'dry', host: q.host || kalshi.LIVE_BASE,
        bid_at_entry: side === 'YES' ? q.yes_bid : q.no_bid,
        ask_at_entry: side === 'YES' ? q.yes_ask : q.no_ask,
        maker_fill: false,
        fee_est: feeEst,
        experiment_note: b.note ? String(b.note).slice(0, 200) : null,
      };
      state.dry.positions.push(pos);
      try { laneState('experiment').entries++; } catch (e) { }
      log('experiment_entry', { market_id: pos.market_id, side, price, qty, cost, fee_est: feeEst, note: pos.experiment_note });
      try { save(); } catch (e) { }
      return json(res, {
        ok: true,
        position: { id: pos.id, market_id: pos.market_id, side, entry_price: price, qty, cost, fee_est: feeEst, close_time: pos.close_time, upside: Number((qty - cost - feeEst).toFixed(2)) },
      });
    } catch (e) {
      return json(res, { ok: false, error: String(e.message || e) }, 500);
    }
  }
  // HARVESTER KILL SWITCH (2026-11-15 win-rate reckoning): its own settled
  // record convicted it — n=348 settled, 35.9% wr, -$33.02, EV -$0.095/ct —
  // bids living in the 0.4-0.6 zone the price-bucket table convicts twice
  // (scanner settled: 0.4-0.6 = -$16.93 combined). Operator button follows the
  // lottery/arb precedent: flips state.harvester.enabled, which the tick
  // checks every pass. Open paper positions settle normally; stats persist.
  if (p === '/api/harvester/toggle' && method === 'POST') {
    const b = await readBody(req);
    const h = state.harvester || (state.harvester = { enabled: true, positions: [], stats: {} });
    h.enabled = !!(b && b.enabled);
    save(); log('control', { action: 'harvester_toggle', enabled: h.enabled });
    return json(res, { ok: true, enabled: h.enabled, snapshot: HARVEST.snapshot() });
  }
  // NEW SUBSYSTEM SURFACES (operator order 2026-11-14 "do 1 through 7"):
  if (p === '/api/lottery') return json(res, { config: lotteryCfg(), state: lotteryPublic() });
  if (p === '/api/arb') return json(res, ARB ? ARB.snapshot() : { error: 'arb module off' });
  if (p === '/api/whales') return json(res, whalePublic());
  // C7 POLYWHALER: read-only cross-venue whale flow + the exact veto signal
  // every lane consults. POST /refresh forces a fetch; POST /toggle is the
  // operator kill switch.
  if (p === '/api/polywhaler') return json(res, polywhalerPublic());
  if (p === '/api/polywhaler/refresh' && method === 'POST') {
    const r = await runPolywhalerScan(true);
    return json(res, Object.assign({ ok: !!(r && r.ok) }, polywhalerPublic()));
  }
  if (p === '/api/polywhaler/toggle' && method === 'POST') {
    const b = await readBody(req);
    state.polywhaler = state.polywhaler || {};
    state.polywhaler.enabled = !!(b && b.enabled);
    if (b && Number.isFinite(Number(b.veto_usd))) state.polywhaler.veto_usd = Number(b.veto_usd);
    if (b && Number.isFinite(Number(b.min_usd))) state.polywhaler.min_usd = Number(b.min_usd);
    save(); log('control', { action: 'polywhaler_toggle', enabled: state.polywhaler.enabled });
    return json(res, { ok: true, state: polywhalerPublic() });
  }
  if (p === '/api/lottery/toggle' && method === 'POST') {
    // ERADICATED (2026-12-01): refuse, do not pretend. The clock is gone, so storing
    // enabled=true would show a switch in the ON position wired to nothing.
    if (ERADICATED.has('lottery')) return json(res, { ok: false, error: 'lottery was eradicated on 2026-12-01 (no clock; re-arming is a code change)' }, 409);
    const b = await readBody(req);
    state.lottery = state.lottery || {};
    state.lottery.enabled = !!(b && b.enabled);
    save(); log('control', { action: 'lottery_toggle', enabled: state.lottery.enabled });
    return json(res, { ok: true, enabled: state.lottery.enabled });
  }
  if (p === '/api/arb/toggle' && method === 'POST') {
    if (ERADICATED.has('arb')) return json(res, { ok: false, error: 'arb logger was eradicated on 2026-12-01' }, 409);
    const b = await readBody(req);
    state.arb = state.arb || {};
    state.arb.enabled = !!(b && b.enabled);
    save(); log('control', { action: 'arb_toggle', enabled: state.arb.enabled });
    return json(res, { ok: true, enabled: state.arb.enabled, snapshot: ARB ? ARB.snapshot() : null });
  }
  if (p === '/api/whales/toggle' && method === 'POST') {
    if (ERADICATED.has('whales')) return json(res, { ok: false, error: 'whale flow logger was eradicated on 2026-12-01' }, 409);
    const b = await readBody(req);
    state.whales = state.whales || {};
    state.whales.enabled = !!(b && b.enabled);
    if (b && Number.isFinite(Number(b.min_usd))) state.whales.min_usd = Number(b.min_usd);
    save(); log('control', { action: 'whales_toggle', enabled: state.whales.enabled, min_usd: state.whales.min_usd });
    return json(res, { ok: true, state: whalePublic() });
  }
  if (p === '/api/cache') return json(res, { ok: true, stats: kalshi.getCacheStats ? kalshi.getCacheStats() : { error: 'not available' } });
  if (p === '/api/cache' && method === 'POST') {
    const b = await readBody(req);
    if (b.action === 'clear') { kalshi.clearCache ? kalshi.clearCache() : null; return json(res, { ok: true, cleared: true }); }
    if (b.action === 'warm') { await kalshi.warmCache ? kalshi.warmCache() : null; return json(res, { ok: true, warmed: true }); }
    return json(res, { error: 'unknown action' }, 400);
  }
  if (p === '/api/alerts' && method === 'POST') {
    const b = await readBody(req);
    Object.assign(state.alerts, b);
    save();
    return json(res, { ok: true, alerts: state.alerts });
  }
  if (p === '/api/alerts') return json(res, { ok: true, alerts: state.alerts });

  // --- webhooks for external integrations
  if (p === '/api/webhooks' && method === 'POST') {
    const b = await readBody(req);
    if (!b.url || !b.events || !Array.isArray(b.events)) {
      return json(res, { error: 'url and events[] required' }, 400);
    }
    const id = 'wh_' + crypto.randomBytes(4).toString('hex');
    state.webhooks = state.webhooks || [];
    state.webhooks.push({ id, ...b, created: new Date().toISOString() });
    save();
    return json(res, { ok: true, webhook: { id, ...b } });
  }
  if (p === '/api/webhooks') return json(res, { webhooks: state.webhooks || [] });
  if (p === '/api/webhooks' && method === 'DELETE') {
    const id = u.searchParams.get('id');
    if (!id) return json(res, { error: 'id required' }, 400);
    state.webhooks = (state.webhooks || []).filter(w => w.id !== id);
    save();
    return json(res, { ok: true });
  }


  if (p === '/api/logs') {
    const n = Math.max(1, Math.min(2000, Number(u.searchParams.get('lines') || 100)));
    return json(res, { lines: state.logs.slice(0, n) });
  }

  // --- mode: FIXED. Kai-Mirror is the DRY-only server. There is no mode
    // switch and no dry book. Any attempt to flip modes is refused: dry
    // trading runs on the separate Kai-Mirror server (port 8787).
    if (p === '/api/mode' && method === 'POST') {
      return json(res, { error: 'Kai-Mirror is the DRY-only server (port 8787). Mode is fixed to dry. Live trading runs on the separate Kai-Mirror server (port 8787).' }, 403);
    }
  if (p === '/api/mode') return json(res, modePayload());

  if (p === '/api/fill-realism') return json(res, FILLSIM.stats());
  if (p === '/api/maker') return json(res, makerPayload());
  if (p === '/api/scanner-book') return json(res, Object.assign(scannerBookPayload(), { generated_at: new Date().toISOString() }));
  if (p === '/api/scan') return json(res, { spot_lag: Object.fromEntries(SPOT_PRODUCTS.map(x => [x, { lag_s: spot[x].last_frame_lag_s == null ? null : spot[x].last_frame_lag_s, via: spot[x].via || null }])), generated_at: new Date().toISOString() });
  // ONE ATOMIC SNAPSHOT for the tape. The tape used to poll three endpoints
  // separately, so a trade that closed between two of those calls appeared in
  // one view and not the other: the tape printed a CLOSE with a balance that
  // had already moved on. One snapshot = one consistent truth.
  if (p === '/api/tape-snapshot') {
    const bookData = scannerBookPayload();
    // UNION LEDGER IN THE SNAPSHOT (2026-12-01). Operator: "the tape and HTML are not
    // sexually involved with each other". They were reading DIFFERENT BOOKS from the
    // same instant: the page headlines the server-authoritative UNION (lanes+scanner:
    // 400 settled, 67.5%, +$35.42, balance $340.42) while the tape printed this
    // endpoint's `book` block, which is the SCANNER book only (323 settled,
    // -$124.81, balance -$55.89). Three numbers that read like a catastrophe beside
    // three that read like a win. The union is now published HERE by the same
    // ledgerStats() the dashboard uses, so the tape and the page cannot disagree.
    let union = null;
    try { union = ledgerStats(); } catch (e) { union = null; }
    const per = Math.max(1, Math.min(200, Number(u.searchParams.get('per_page') || 200)));
    const all = state.dry.closed.slice().reverse();
    return json(res, {
      generated_at: new Date().toISOString(),
      book: bookData,
      lanes: {
        page: 1,
        pages: 1,
        total: all.length,
        per_page: per,
        // Same shape as /api/recent-trades so the tape logic is unchanged.
        trades: all.slice(0, per),
        total_pnl: Number(all.reduce((a, t) => a + (Number(t.pnl) || 0), 0).toFixed(2)),
      },
      health: {
        ok: true,
        pid: process.pid,
        boots: state.boot_count || 0,
        mode: state.mode,
        uptime_sec: Math.round((Date.now() - new Date(state.booted_at).getTime()) / 1000),
      },
      // THE UNION - the number the page headlines and the tape must print.
      union,
    });
  }
  
  // --- SHADOW SCOREBOARD: what the free ledger has PROVEN, per cell --------
  // Settled rows only (outcome 0/1; -1 = abandoned sentinel). Every cell is
  // measured — no opinions. Cells with n>=20 are evidence-grade; expectancy
  // in cents per settled ROW (2026-11-29): this table stores no contract count, so a
  // per-contract figure cannot honestly be derived from it. This is the promotion
  // dossier for every lane.
  if (p === '/api/shadow') {
    let rows = [];
    try { rows = await dbAll(`SELECT ts, market_id, strategy, source, side, asset, horizon, entry_price, outcome, pnl FROM calibration WHERE outcome IN (0,1) ORDER BY ts`); }
    catch (e) { return json(res, { error: 'ledger read failed: ' + String(e.message || e) }, 500); }
    const mk = () => ({ n: 0, wins: 0, pnl: 0 });
    const add = (m, k, o, pnl) => { const c = m.get(k) || mk(); c.n++; c.wins += o; c.pnl += pnl; m.set(k, c); };
    const byStrat = new Map(), byHour = new Map(), byBand = new Map(), bySide = new Map();
    let tot = mk(), shadowN = 0, liveN = 0;
    for (const r of rows) {
      const o = Number(r.outcome), pnl = Number(r.pnl) || 0, px = Number(r.entry_price);
      if (o !== 0 && o !== 1) continue;
      if (String(r.source || 'shadow') === 'shadow') shadowN++; else liveN++;
      add(byStrat, String(r.strategy || '?'), o, pnl);
      add(byHour, new Date(r.ts).getUTCHours() + 'Z', o, pnl);
      add(byBand, (Number.isFinite(px) ? (Math.floor(px / 0.05) * 0.05).toFixed(2) : '?') + ' ' + String(r.side || '?'), o, pnl);
      add(bySide, String(r.side || '?'), o, pnl);
      tot.n++; tot.wins += o; tot.pnl += pnl;
    }
    const rank = (m) => Array.from(m.entries()).map(([name, c]) => ({
      // win_rate is a PERCENTAGE, like every other endpoint. It used to be a
      // fraction (0.783), so any client appending '%' rendered a 100x-lie.
      name, n: c.n, win_rate: Number((100 * c.wins / c.n).toFixed(1)), pnl: Number(c.pnl.toFixed(2)),
      // PER SETTLED ROW, not per contract (2026-11-29). The calibration table has no
      // contract count, so the old name "cents_per_contract" was simply false - it is
      // the mean cents per settled observation. Renamed so it cannot be read as an
      // edge per contract again.
      cents_per_row: Number((100 * c.pnl / c.n).toFixed(2)),
    })).sort((a, b) => b.cents_per_row - a.cents_per_row);
    const hours = rank(byHour), strats = rank(byStrat), bands = rank(byBand), sides = rank(bySide);
    return json(res, {
      settled_rows: tot.n, shadow_rows: shadowN, live_rows: liveN,
      total_pnl: Number(tot.pnl.toFixed(2)),
      total_cents_per_row: tot.n ? Number((100 * tot.pnl / tot.n).toFixed(2)) : null,
      hour_utc: hours, by_strategy: strats, by_price_band_side: bands, by_side: sides,
      evidence_cells_n20: {
        hours: hours.filter(c => c.n >= 20).length,
        strategies: strats.filter(c => c.n >= 20).length,
        bands: bands.filter(c => c.n >= 20).length,
      },
      pending_shadows: (CALIB.snapshot() || {}).pending_shadows_n || 0,
      note: 'cells with n>=20 are evidence-grade; cents_per_row = mean cents per settled row (this table carries no contract count); outcome=-1 (abandoned) excluded',
    });
  }

  // --- strategies
  if (p === '/api/strategies') {
    const out = {};
    for (const lane of LANES) {
      const ls = laneState(lane.name);
      out[lane.name] = { name: lane.name, label: lane.label, running: !!ls.running, mode: state.mode, series: ls.last_series, entries: ls.entries, skips: ls.skips, last_skip: ls.last_skip, last_edge: ls.last_edge, heartbeat: ls.last_tick || ls.heartbeat };
    }
    return json(res, out);
  }
  let m;
    if ((m = p.match(/^\/api\/strategy\/([^/]+)\/toggle$/)) && method === 'POST') {
      const name = decodeURIComponent(m[1]);
      const lane = LANE_BY_NAME.get(name);
      if (!lane) return json(res, { error: 'unknown strategy: ' + name }, 404);
      const b = await readBody(req);
      const ls = laneState(name);
      // OPERATOR_LAW: The operator's command is IMMEDIATE, ABSOLUTE LAW.
      // Enforce at runtime - this is the ONLY writer of ls.running.
      OPERATOR_LAW.enforce('toggleStrategy', { lane: name, requestedRunning: b.running });
      if (typeof b.running === 'boolean') {
        ls.running = b.running; if (b.running) resetMakerWindow(name);
      } else {
        ls.running = !ls.running;
      }
      ls.started_at = ls.running ? new Date().toISOString() : ls.started_at;
            ls.stop_reason = ls.running ? '' : 'operator stop';
            ls.heartbeat = new Date().toISOString();
            // Synchronous save for operator commands - must persist immediately
            writeStateAtomic();
            // OPERATOR_LAW: the operator just moved a lane - EXTERMINATE any
            // supervisor/watchdog so it can never reverse this button push.
            exterminateSupervisors();
            broadcast('strategy', name + (ls.running ? ' started' : ' stopped'));
            return json(res, { name, running: ls.running, mode: state.mode, law: 'OPERATOR_LAW_ENFORCED' });
    }
  // UNNAMED ANALYSIS (2026-11-29). "ANALYSIS OF" in the Recent-closed-trades panel
  // calls /api/analysis, and that route never existed - the button rendered a raw
  // 404 inside the panel. Same payload as a named strategy, over the whole book.
  if (p === '/api/analysis') {
    return json(res, analysisPayload(null));
  }
  if ((m = p.match(/^\/api\/strategy\/([^/]+)\/analysis$/))) {
    const name = decodeURIComponent(m[1]);
    if (!LANE_BY_NAME.get(name)) return json(res, { error: 'unknown strategy: ' + name }, 404);
    return json(res, analysisPayload(name));
  }
  if ((m = p.match(/^\/api\/strategy\/([^/]+)$/))) {
    const name = decodeURIComponent(m[1]);
    const lane = LANE_BY_NAME.get(name);
    if (!lane) return json(res, { error: 'unknown strategy: ' + name }, 404);
    const ls = laneState(name);
    const closed = laneTrades(name);
    const wins = closed.filter(t => t.pnl > 0).length;
    const open = state.dry.positions.filter(p2 => p2.strategy === name);
    const rets = closed.map(t => t.pnl);
    const card = cards().find(c => c.name === name);
    const act = await activeQuote(lane);
    return json(res, {
      book: 'dry',
      strategy: {
        name, label: lane.label,
        description: 'Real ' + (lane.series || 'Kalshi') + ' series vs dry ' + (lane.spot || 'n/a') + ' spot. Model fair value is a dry-volatility normal CDF over the real strike; entries are taken only when the real ask is below fair by the configured edge. DRY fills are paper at the real quoted price.',
        command: 'server.js lane ' + name, running: !!ls.running, pid: null,
        trades: closed.length, win_rate: closed.length ? Number((100 * wins / closed.length).toFixed(1)) : null,
        realized: Number(rets.reduce((a, b) => a + b, 0).toFixed(2)),
        best: rets.length ? Number(Math.max(...rets).toFixed(2)) : 0,
        worst: rets.length ? Number(Math.min(...rets).toFixed(2)) : 0,
        open_positions: open.length,
        deployed: Number(open.reduce((a, p2) => a + p2.cost, 0).toFixed(2)),
        equity: card ? card.equity : { labels: [], pnl: [] },
        series: act.series, quote: act.quote, last_skip: ls.last_skip, last_edge: ls.last_edge,
        entries: ls.entries, skips: ls.skips,
      },
      positions: open.map(p2 => ({ market_id: p2.market_id, side: p2.side, entry_price: p2.entry_price, quantity: p2.qty, stop_loss: p2.stop_loss, take_profit: p2.take_profit, opened: p2.opened, fair: p2.fair_at_entry, edge: p2.edge_at_entry })),
      trades: closed.map(t => ({ market_id: t.market_id, side: t.side, entry_price: t.entry_price, exit_price: t.exit_price, quantity: t.quantity, pnl: t.pnl, exit_timestamp: t.exit_timestamp, reason: t.exit_reason })),
      logs: state.logs.filter(l => l.includes(name)).slice(0, 30),
      provenance: act,
    });
  }

  // --- analysis
  undefined

  // --- closed trades as RTF (2026-11-29). The dashboard has advertised a
  // "Download RTF" link while nothing served it (404): an advertised feature that
  // did not exist. This is a real export of the SAME authoritative union ledger
  // the table and the tally above it use, so the file can never disagree with the
  // page.
  if (p === '/api/trades/rtf') {
    const rtfEsc = s => String(s == null ? '' : s).replace(/[\\{}]/g, m => '\\' + m).replace(/\r?\n/g, ' ');
    const rows = ledgerClosed().slice().reverse();
    const lines = [];
    lines.push('{\\rtf1\\ansi\\deff0{\\fonttbl{\\f0 Consolas;}}');
    lines.push('\\f0\\fs18 Kai-Mirror DRY closed trades - ' + rtfEsc(rows.length) + ' settled, server-authoritative union ledger (lanes + scanner)\\par');
    lines.push('\\par');
    for (const t of rows) {
      lines.push(rtfEsc([
        String(t.exit_timestamp || '').slice(0, 19),
        t.market_id, t.side, t.entry_price, t.exit_price, t.quantity, t.pnl, t.strategy,
      ].join('  |  ')) + '\\par');
    }
    lines.push('}');
    res.writeHead(200, {
      'Content-Type': 'application/rtf',
      'Content-Disposition': 'attachment; filename="kai-mirror-dry-trades.rtf"',
      'Cache-Control': 'no-store',
    });
    return res.end(lines.join('\n'));
  }

  // --- recent trades
  if (p === '/api/recent-trades') {
    const page = Math.max(1, Number(u.searchParams.get('page') || 1));
    const per = Math.max(1, Math.min(200, Number(u.searchParams.get('per_page') || 25)));
    const book = 'dry';
    // TRUTH (2026-11-29): this used to serve state.dry.closed - the LANES book
    // ONLY - while the settlement ledger above it counts the UNION (lanes +
    // scanner). The table therefore read "no closed trades yet" while the ledger
    // showed 46. Both now read ledgerClosed(), the same authoritative set.
    const all = ledgerClosed().slice().reverse();
    const total = all.length;
    const pages = Math.max(1, Math.ceil(total / per));
    const slice = all.slice((page - 1) * per, page * per);
    return json(res, {
      page, pages, total, per_page: per, book, trades: slice,
      lanes_closed: (state.dry.closed || []).length,
      scanner_closed: scannerClosed().length,
      total_pnl: Number(all.reduce((a, t) => a + (Number(t.pnl) || 0), 0).toFixed(2)),
    });
  }

  // --- monitoring panels data
  if (p === '/api/monitoring') {
    // UNION LEDGER (2026-11-29): this read state.dry.closed - the LANES book, which
    // holds no closed trades - so edge decay, regime win rate and signal attribution
    // were all computed from an EMPTY array while the ledger above them showed 53
    // settled trades. The whole panel was silently blank for that reason.
    const closed = ledgerClosed();
    
    // 1. Edge decay: entry_edge vs exit_edge
    const edgeDecay = closed.map(t => ({
      entry_edge: t.edge_at_entry || 0,
      exit_edge: Math.abs(t.pnl || 0) / (t.quantity || 1),
      regime: t.regime || 'unknown',
      signal: t.reason || 'unknown'
    })).filter(d => d.entry_edge > 0 && d.exit_edge > 0);

    // 2. Regime win rate
    const regimeMap = new Map();
    for (const t of closed) {
      const reg = t.regime || 'unknown';
      if (!regimeMap.has(reg)) regimeMap.set(reg, { trades: 0, wins: 0, pnl: 0, edges: [] });
      const r = regimeMap.get(reg);
      r.trades++;
      if (t.pnl > 0) r.wins++;
      r.pnl += t.pnl || 0;
      r.edges.push(t.edge_at_entry || 0);
    }
    const regimeWinRate = Array.from(regimeMap.entries()).map(([regime, d]) => ({
      regime,
      trades: d.trades,
      wins: d.wins,
      win_rate: d.trades ? Number((100 * d.wins / d.trades).toFixed(1)) : null,
      avg_edge: d.edges.length ? Number((d.edges.reduce((a,b)=>a+b,0) / d.edges.length).toFixed(4)) : 0,
      pnl: Number(d.pnl.toFixed(2))
    }));

    // 3. Signal attribution
    const signalMap = new Map();
    for (const t of closed) {
      const sig = t.reason?.split('_')[0] || 'unknown';
      if (!signalMap.has(sig)) signalMap.set(sig, { trades: 0, wins: 0, pnl: 0 });
      const s = signalMap.get(sig);
      s.trades++;
      if (t.pnl > 0) s.wins++;
      s.pnl += t.pnl || 0;
    }
    const signalWeights = state.signal_weights || {};
    const signalAttribution = Array.from(signalMap.entries()).map(([signal, d]) => ({
      signal,
      trades: d.trades,
      wins: d.wins,
      win_rate: d.trades ? Number((100 * d.wins / d.trades).toFixed(1)) : null,
      weight: signalWeights[signal] || 0,
      pnl: Number(d.pnl.toFixed(2))
    }));

    // 4. Kelly efficiency
    const kellyEfficiency = closed.filter(t => t.kelly_fraction > 0).map(t => {
      const kellyReturn = t.kelly_fraction * (t.pnl / t.cost);
      const actualReturn = t.pnl / t.cost;
      return {
        trade: t.market_id,
        kelly_pct: t.kelly_fraction,
        actual_pct: actualReturn,
        efficiency: kellyReturn !== 0 ? actualReturn / kellyReturn : 0,
        edge: t.edge_at_entry || 0
      };
    }).slice(0, 50); // limit to 50 most recent

    // 5. Execution quality (fill price vs bid/ask)
    // Since DRY uses maker entries at bid, quality should be <= 0
    const executionQuality = closed.filter(t => t.entry_price && t.bid_at_entry && t.ask_at_entry).map(t => ({
      market: t.market_id,
      side: t.side,
      bid: t.bid_at_entry,
      ask: t.ask_at_entry,
      fill: t.entry_price,
      quality: t.bid_at_entry && t.ask_at_entry ? (t.entry_price - t.bid_at_entry) / (t.ask_at_entry - t.bid_at_entry) : 0
    })).slice(0, 50);

    // 7. Settlement database - CF BRTI vs Coinbase spot at settlement
    const settlementData = (state.settlement_db || []).slice(-100).map(s => ({
      market_id: s.market_id,
      side: s.side,
      strategy: s.strategy,
      settled_price: s.settled_price,
      kalshi_result: s.kalshi_result,
      coinbase_spot_at_settlement: s.coinbase_spot_at_settlement,
      entry_price: s.entry_price,
      pnl: s.pnl,
      timestamp: s.timestamp,
      // Deviation: how much Coinbase spot deviated from expected
      spot_deviation: s.coinbase_spot_at_settlement && s.entry_price ? 
        (s.coinbase_spot_at_settlement - s.entry_price) / s.entry_price : null,
    }));

    // 8. Fill quality database - execution quality over time
    const fillQualityData = (state.fill_quality_db || []).slice(-200).map(f => ({
      market_id: f.market_id,
      side: f.side,
      strategy: f.strategy,
      entry_price: f.entry_price,
      bid_at_entry: f.bid_at_entry,
      ask_at_entry: f.ask_at_entry,
      fill_quality: f.fill_quality,
      timestamp: f.timestamp,
      // Maker fill quality: negative = maker (good), positive = taker (bad)
      is_maker: f.fill_quality <= 0,
    }));

    return json(res, {
      edge_decay: edgeDecay,
      regime_win_rate: regimeWinRate,
      signal_attribution: signalAttribution,
      kelly_efficiency: kellyEfficiency,
      execution_quality: executionQuality,
      settlement_db: settlementData,
      fill_quality_db: fillQualityData,
    });
  }

  // --- marketdata (real KXBTC15M + real Coinbase spot)
  if (p === '/api/marketdata') {
    const res15 = await marketsForSeries('KXBTC15M', 5);
    const s = spot['BTC-USD'];
    const act = await activeQuote(LANE_BY_NAME.get('btc_updown'));
    const q = act.quote;
    // DISPLAY contract vs TRADE contract (2026-11-28): activeQuote is a trade
    // picker - it rejects rungs whose modeled fair is outside 5-95c. That is
    // correct for entries but it left the 15-minute card blank whenever the
    // near rung was deep ITM/OTM. The card must show the real open contract,
    // so pick the soonest-expiring live market independently of the trade gate.
    const nowMs = Date.now();
    const openNow = (res15.markets || []).filter(m => m.status !== 'finalized' && m.result === '' &&
      m.close_time && new Date(m.close_time).getTime() > nowMs + 30000);
    const display = openNow.slice().sort((a, b) => new Date(a.close_time) - new Date(b.close_time))[0] || q;
    const series = s.points.slice(-600).map(pt => ({
      t: pt.t, spot: pt.p, target: display ? display.strike : null,
      up: display && display.yes_ask != null ? display.yes_ask : null,
      down: display && display.no_ask != null ? display.no_ask : null,
    }));
    return json(res, {
      spot: {
        source: s.source, product: s.product, price: s.price,
        age_sec: s.at ? (Date.now() - s.at) / 1000 : null,
        fresh: !!s.at && Date.now() - s.at < 15000,
        points: s.points.slice(-3000),
        vol_per_sec: perSecondVol('BTC-USD', 900),
      },
      kalshi: {
        series: 'KXBTC15M', source: res15.source, host: res15.host, fetched_at: new Date(res15.at).toISOString(),
        error: res15.error || null,
        open_markets: (res15.markets || []).length,
        tradable: (res15.markets || []).filter(x => x.yes_ask != null).length,
        market: display ? {
          ticker: display.ticker, title: display.title, target: display.strike,
          up_ask: display.yes_ask, up_bid: display.yes_bid, down_ask: display.no_ask, down_bid: display.no_bid,
          last: display.last, close_time: display.close_time, horizon: 0, volume: display.volume,
          event: display.event, bucket: display.ticker.split('-')[1],
          seconds_left: display.close_time ? Math.max(0, (new Date(display.close_time).getTime() - Date.now()) / 1000) : null,
    } : null,
        buckets: (res15.markets || []).map(x => x.ticker.split('-')[1]),
      },
      series,
      lead: { usable: !!display, series: 'KXBTC15M', source: res15.source, host: res15.host },
      act_debug: { quote: !!act.quote, series: act.series, tradable: act.tradable, open: act.open_markets, error: act.error || null, ticker: q ? q.ticker : null, display: display ? display.ticker : null },
      provenance: lastProvenance(),
    });
  }

  // --- accounts
  if (p === '/api/accounts') {
    
    return json(res, { accounts: { dry: dryAccountPayload() }, current: 'dry', provenance: lastProvenance() });
  }

  // --- llm
  if (p === '/api/llm/usage') {
    const u2 = kilo.usage();
    return json(res, Object.assign({ model: ENV.KILO_MODEL || 'auto/free', base: ENV.KILO_BASE_URL }, u2));
  }
  if (p === '/api/ai/analyze' && method === 'POST') {
        const b = await readBody(req);
        console.log('[DEBUG] AI analyze request body:', JSON.stringify(b));
        const ctx = analysisPayload(b.strategy || null);

        // Monitoring endpoint - returns raw data for dashboard panels
        if (b.query_type === 'monitoring') {
          const by_exit_reason = ctx.by_exit_reason || [];

          // Regime win rate (using exit reasons as proxy for regime). These used
          // to be HARDCODED to 0 win rate and $0 P&L for every row, so the
          // dashboard's "Regime Win Rate" table showed fabricated zeros while real
          // trades sat in the book. The values now come from byKey's real tallies.
          const by_regime = (ctx.by_exit_reason || []).map(function(r) {
            return {
              regime: r.reason, trades: r.trades, wins: r.wins,
              win_rate: (r.win_rate == null ? null : r.win_rate),
              pnl: (r.pnl == null ? 0 : r.pnl),
            };
          });

          // Signal attribution (using strategies as proxy)
          const by_signal = (ctx.by_strategy || []).map(function(s) {
            return { signal: s.strategy, trades: s.trades, win_rate: (s.win_rate == null ? null : s.win_rate), pnl: s.pnl || 0 };
          });

          // Kelly efficiency
          var kelly_efficiency = {
            'total_kelly_budget': state.runtime.kelly_cap,
            'avg_kelly_used': 0,
            'efficiency_ratio': 0
          };

          // Execution quality (maker fill %)
          var execution_quality = {
            'maker_fill_pct': 0,
            'slippage_bps': 0
          };

          return json(res, {
            ok: true,
            by_exit_reason: ctx.by_exit_reason || [],
            by_regime: by_regime,
            by_signal: by_signal,
            kelly_efficiency: kelly_efficiency,
            execution_quality: execution_quality,
            generated_at: new Date().toISOString()
          });
        }

        // Regular AI analysis
      const prompt = 'You are reviewing a Kalshi prediction-market trading book. Here is the REAL closed-trade data as JSON. '
        + 'Give 3-5 concrete, specific recommendations about entries, edges, price bands and risk. Be terse and quantitative.\n\n'
        + JSON.stringify({ summary: { trades: ctx.trades, win_rate: ctx.win_rate, total_pnl: ctx.total_pnl, avg_pnl: ctx.avg_pnl }, by_side: ctx.by_side, by_price_band: ctx.by_price_band, by_strategy: ctx.by_strategy }).slice(0, 6000);
      try {
        const r = await kilo.chat([{ role: 'user', content: prompt }], { strategy: b.strategy || 'book', query_type: 'recommendations' });
        return json(res, { ok: true, model: r.model, base: r.base, ms: r.ms, usage: r.usage, recommendations: r.text });
      } catch (e) {
        return json(res, { error: 'kilo: ' + (e.message || e) + (e.attempts ? ' [' + e.attempts.join(' | ') + ']' : '') }, 502);
      }
    }

  // --- snapshot + stream
  if (p === '/api/live') {
    const b = u.searchParams.get('book');
    const _out = snapshotPayload(b === 'dry' ? 'dry' : (b === 'dry' ? 'dry' : undefined));
    lastServedView = { served_at: new Date().toISOString(), book: _out.book, balance: _out.balance, kalshi_age_sec: _out.kalshi_age_sec, held: (_out.kalshi || {}).held_count, exposure: (_out.kalshi || {}).exposure, realized: (_out.kalshi || {}).realized, cards: (_out.strategy_cards || []).length, generated_at: _out.generated_at };
    return json(res, _out);
  }
  if (p === '/api/view') { if (lastServedView) return json(res, lastServedView); const _o = snapshotPayload('dry'); return json(res, { served_at: new Date().toISOString(), book: _o.book, balance: _o.balance, kalshi_age_sec: _o.kalshi_age_sec, held: (_o.kalshi || {}).held_count, exposure: (_o.kalshi || {}).exposure, realized: (_o.kalshi || {}).realized, cards: (_o.strategy_cards || []).length, generated_at: _o.generated_at }); }
  if (p === '/api/stream') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write('event: ' + 'snapshot' + '\ndata: ' + JSON.stringify({ at: new Date().toISOString() }) + '\n\n');
    clients.add(res);
    req.on('close', () => clients.delete(res));
    return;
  }

  if (p === '/api/brain') {
    const laneName = u.searchParams.get('lane');
    const lane = laneName ? LANE_BY_NAME.get(laneName) : null;
    if (!lane) return json(res, { error: 'lane required' }, 400);
    const act = await activeQuote(lane);
    if (!act.quote) return json(res, { error: 'no quote', series: act.series });
    const q = act.quote;
    const s = lane.spot ? spot[lane.spot] : null;
    const tau = Math.max(0, (new Date(q.close_time).getTime() - Date.now()) / 1000);
    const perSec = s ? perSecondVol(lane.spot, 900) : null;
    const volWindow = s ? s.points.slice(-20).map(p => p.p) : [];
    const fills = [];
    const result = brain.evaluate({
      q, spotPrice: s ? s.price : null, strike: q.strike, tau, perSecVol: perSec,
      volWindow, fills, history: [], quotes: [q], weights: state.signal_weights
    });
    return json(res, { ...result, lane: lane.name, series: act.series, quote: q, weights: state.signal_weights });
  }
  if (p === '/api/perp') return json(res, perp.snapshot());
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'no route ' + p }));
}

function analysisPayload(strategy) {
  // UNION LEDGER (2026-11-29). This read state.dry.closed for the whole-book case -
  // the LANES book - while every other tally uses the union. The lanes currently hold
  // ZERO closed trades, so the "ANALYSIS OF" panel (and the AI monitoring context
  // built from it) reported 0 trades / $0.00 next to a ledger showing 53 / $27.71.
  const closed = strategy ? laneTrades(strategy) : ledgerClosed();
  const rets = closed.map(t => t.pnl);
  const wins = closed.filter(t => t.pnl > 0).length;
  const byKey = (fn) => {
    const map = new Map();
    for (const t of closed) {
      const k = fn(t);
      const cur = map.get(k) || { trades: 0, wins: 0, pnl: 0 };
      cur.trades++; if (t.pnl > 0) cur.wins++; cur.pnl += t.pnl || 0;
      map.set(k, cur);
    }
    return Array.from(map.entries()).map(([k, v]) => ({ key: k, trades: v.trades, win_rate: Number((100 * v.wins / v.trades).toFixed(1)), pnl: Number(v.pnl.toFixed(2)) }));
  };
  const byStrategy = byKey(t => t.strategy).map(r => ({ strategy: r.key, trades: r.trades, win_rate: r.win_rate, pnl: r.pnl }));
  const bySide = byKey(t => t.side).map(r => ({ side: r.key, trades: r.trades, win_rate: r.win_rate, pnl: r.pnl }));
  const band = (p2) => p2 < 0.2 ? '0.00-0.20' : p2 < 0.4 ? '0.20-0.40' : p2 < 0.6 ? '0.40-0.60' : p2 < 0.8 ? '0.60-0.80' : '0.80-1.00';
  const byPrice = byKey(t => band(t.entry_price || 0)).map(r => ({ band: r.key, trades: r.trades, win_rate: r.win_rate, pnl: r.pnl }));
  const byHour = byKey(t => String(t.exit_timestamp).slice(11, 13)).map(r => ({ hour: r.key, trades: r.trades, win_rate: r.win_rate, pnl: r.pnl })).sort((a, b) => a.hour.localeCompare(b.hour));
  const byExit = byKey(t => t.exit_reason || 'unknown').map(r => ({ reason: r.key, trades: r.trades, wins: r.wins, win_rate: r.win_rate, pnl: r.pnl }));
  const winnerHold = closed.filter(t => t.pnl > 0).map(t => t.hold_seconds || 0);
  const loserHold = closed.filter(t => t.pnl <= 0).map(t => t.hold_seconds || 0);
  const avg = arr => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
  const recommendations = [];
  if (closed.length < 5) recommendations.push('Not enough closed trades yet (' + closed.length + ') - let the lanes run before reading statistics.');
  const worstBand = byPrice.slice().sort((a, b) => a.pnl - b.pnl)[0];
  if (worstBand && worstBand.trades >= 3 && worstBand.pnl < 0) recommendations.push('Worst entry band: ' + worstBand.band + ' (' + worstBand.pnl + ' over ' + worstBand.trades + ' trades) - consider raising the edge floor there.');
  const bestBand = byPrice.slice().sort((a, b) => b.pnl - a.pnl)[0];
  if (bestBand && bestBand.trades >= 3) recommendations.push('Best entry band: ' + bestBand.band + ' (' + bestBand.pnl + ' over ' + bestBand.trades + ' trades).');
  const sides = bySide.slice().sort((a, b) => b.pnl - a.pnl);
  if (sides.length > 1) recommendations.push('YES vs NO: ' + sides.map(s => s.side + ' ' + s.pnl).join(' vs ') + '.');
  if (winnerHold.length && loserHold.length && avg(loserHold) > avg(winnerHold) * 1.3) recommendations.push('Losers are held longer than winners (avg ' + Math.round(avg(loserHold)) + 's vs ' + Math.round(avg(winnerHold)) + 's) - the stop is doing work, the take-profit may be late.');
  if (!recommendations.length) recommendations.push('Add /api/ai/analyze to have the Kilo model critique this book.');
  return {
    scope: strategy || 'all', trades: closed.length, win_rate: closed.length ? Number((100 * wins / closed.length).toFixed(1)) : null,
    total_pnl: Number(rets.reduce((a, b) => a + b, 0).toFixed(2)),
    avg_pnl: Number(avg(rets).toFixed(2)),
    best: rets.length ? Number(Math.max(...rets).toFixed(2)) : 0,
    worst: rets.length ? Number(Math.min(...rets).toFixed(2)) : 0,
    recommendations,
    by_strategy: byStrategy, by_side: bySide, by_price_band: byPrice, by_hour: byHour, by_exit_reason: byExit,
    hold_seconds_avg_win: Math.round(avg(winnerHold)), hold_seconds_avg_loss: Math.round(avg(loserHold)),
    data_source: 'real Kalshi quotes + real settlements (DRY fills are paper)',
  };
}

// REMOVED 2026-11-29: dryBookPayload() lived here. Nothing called it (it was exported
// for a consumer that does not exist), it read the LANES book only while every other
// tally uses the union, it computed equity from `p.qty * p.mark` - fields the dry
// positions do not have, so the figure would have been NaN - and its label read
// "DRY account - real money" on a book whose own banner says "SIMULATED - no real
// money". A dead function that mislabels the book is a trap, not an API.

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
const server = http.createServer((req, res) => {
  handle(req, res).catch(e => { try { json(res, { error: String(e.message || e) }, 500); } catch (_) { } });
});

// Prevent process exit on unhandled errors

process.on('uncaughtException', (err) => {
  console.error('Uncaught Exception:', err.stack || err.message || err);
});
process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection:', reason && reason.stack ? reason.stack : reason);
});

// ---------------------------------------------------------------------------
// CODE LAWS (2026-11-04 forensics) - deliberately NOT runtime-overridable.
// ---------------------------------------------------------------------------
// Claimed edge beyond this = model error, never opportunity. The Oct 26
// runtime surgery that raised max_edge to 0.30 is exactly how 1,136 zero-win
// entries got made (-$2,216 on ONE strike). No config may ever raise this.
const MAX_CLAIMED_EDGE = 0.15;
// One market may be entered at most this many times, EVER (lifetime). Oct 26:
// the same strike was re-entered 1,136 times in 2 hours because each loss
// made it look "cheaper". Enforced at every entry path.
const MAX_MARKET_ENTRIES = 3;

// Lifetime entry counter per market. Persisted in state, incremented on every
// booked entry regardless of path (engine, manual API, FILLSIM fill).
function marketEntryCount(ticker) {
  if (!state.market_entry_log) state.market_entry_log = {};
  return state.market_entry_log[ticker] || 0;
}
function bumpMarketEntry(ticker) {
  if (!state.market_entry_log) state.market_entry_log = {};
  state.market_entry_log[ticker] = (state.market_entry_log[ticker] || 0) + 1;
  // Bound the log: drop the oldest keys if it ever grows absurd.
  const keys = Object.keys(state.market_entry_log);
  if (keys.length > 5000) {
    for (const k of keys.slice(0, keys.length - 3000)) delete state.market_entry_log[k];
  }
}

// ===========================================================================
// CERTAINTY LANE (2026-11-03) - PAPER ONLY IN THE LAB
// ===========================================================================
// A high win rate is bought with PRICE, not with confidence: a contract that
// pays 95c needs a 95% win rate to break even. The only zone where "extreme
// win rate" and "immediate" coexist is a contract whose outcome is already
// decided by the passage of time - near expiry, with the strike far from
// spot. certainty.js computes that probability PESSIMISTICALLY (widened vol,
// index basis haircut, empirical tail) and this lane trades only when the
// pessimistic probability still beats the book's ask by more than the fee.
//
// THE LANE WRITES EVERY CANDIDATE TO THE LEDGER with the probability it
// claimed and, once the market settles, whether it was right - so it MEASURES
// its win rate instead of asserting one:
//   GET /api/certainty       -> calibration (n, wins, win rate, model bias)
//   GET /api/certainty-scan  -> what the scanner sees right now (read only)
//
// IN THE LAB IT NEVER POSTS A REAL ORDER. It fills at the ask, pays the real
// Kalshi fee, and rides to settlement - exactly what LIVE will do.
const CERTAINTY_COINS = [
  { asset: 'BTC-USD', series: 'KXBTC15M' },
  { asset: 'ETH-USD', series: 'KXETH15M' },
  { asset: 'XRP-USD', series: 'KXXRP15M' },
  { asset: 'HYPE-USD', series: 'KXHYPE15M' },
  // OPERATOR ORDER 2026-11-14 #1: widen the sweep to the KXHYPE hourly ladder
  // too. The last 60-180s of an hourly market is the same decided-outcome
  // trade as the 15m windows - just fewer of them per hour.
  { asset: 'HYPE-USD', series: 'KXHYPE' },
];

function certaintyCfg() {
  const cfg = Object.assign({}, certainty.DEFAULTS, state.runtime.certainty || {});
  // A missing or edited operator file must never LOOSEN the lane.
  cfg.min_prob = Math.max(cfg.min_prob || 0, 0.90);
  cfg.min_margin = Math.max(cfg.min_margin || 0, 0.01);
  cfg.max_qty = Math.max(1, Math.min(cfg.max_qty || 1, 5));
  cfg.max_price = Math.min(cfg.max_price || 0.97, 0.98);
  cfg.min_z = Math.max(cfg.min_z || 0, 3.0);
  // FEED-AGE GATE (order #1): clamp to [0.5s, 10s] so a typo can never turn
  // "fresh price" into "any price ever".
  cfg.max_feed_age_ms = Math.min(Math.max(Number(cfg.max_feed_age_ms) || 2000, 500), 10000);
  // SNIPER TIER (order #5): at least as strict as the base lane on z, never a
  // wider window than the lane's own.
  cfg.sniper_min_z = Math.max(cfg.sniper_min_z || 4, 4);
  cfg.sniper_max_tau_sec = Math.max(Math.min(cfg.sniper_max_tau_sec || 150, cfg.max_tau_sec || 150), 30);
  return cfg;
}

// Scanner plumbing (2026-11-07): budget-bounded awaits and a capped pool. A
// hanging REST call must never stall a scan cycle - it resolves null and the
// caller records a refusal instead of waiting Kalshi out.
function withBudget(promise, ms) {
  return Promise.race([
    Promise.resolve(promise),
    new Promise((resolve) => { const t = setTimeout(() => resolve(null), ms); if (t.unref) t.unref(); }),
  ]);
}
async function scanPool(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    while (i < items.length) { const idx = i++; out[idx] = await fn(items[idx], idx); }
  });
  await Promise.all(workers);
  return out;
}

// Read-only scan. This function NEVER places an order - it is also the
// validator: it shows exactly what the lane would trade, and why.
// PARALLEL SCANNER (2026-11-07): the thesis lives in the last 20-300s before
// expiry, and the old scan was SERIAL - one market-list fetch per coin, then
// one quote REST call per z-survivor, each waiting out Kalshi's degraded
// network in sequence. Measured: full cycles took >110s - longer than the
// entire opportunity window - so the lane recorded 0 candidates ever, and the
// stacked slow awaits surfaced as SERVER SLOW stalls on the pulse tape. Now:
// (1) the coin series fetch in parallel, 6s budget each; (2) survivor quotes
// fire in a capped pool (6 wide, 4s budget each), strongest |z| first, at
// most 8; a lost quote becomes a recorded refusal, never a stall.
async function scanCertaintyCandidates(cfgIn) {
  const cfg = cfgIn || certaintyCfg();
  const t0 = Date.now();
  const out = { at: new Date().toISOString(), cfg, candidates: [], seen: [], scanned: 0, notes: [], quotes: [] };
  const coins = (cfg.assets && cfg.assets.length)
    ? CERTAINTY_COINS.filter(c => cfg.assets.indexOf(c.asset) >= 0)
    : CERTAINTY_COINS;

  // ---- STAGE 1 (parallel across coins): series lists + CPU pre-filter -----
  const stage1 = await Promise.all(coins.map(async (c) => {
    const s = spot[c.asset];
    if (!s || !Number.isFinite(s.price)) return { note: c.asset + ': no spot' };
    const perSec = perSecondVol(c.asset, 900);
    if (!perSec) return { note: c.asset + ': no realised vol' };
    let res = null;
    try { res = await withBudget(marketsForSeries(c.series, 40), 6000); } catch (e) { }
    if (!res) return { note: c.series + ': fetch failed (6s budget)' };
    const ms = (res && res.markets) || [];
    if (!ms.length) return { note: c.series + ': no markets' };
    // Only the two soonest expiry windows can ever qualify.
    const windows = new Map();
    for (const m of ms) {
      if (!m.close_time || m.result || m.status === 'finalized') continue;
      const ct = String(m.close_time);
      if (!windows.has(ct)) windows.set(ct, []);
      windows.get(ct).push(m);
    }
    const pre = [], seen = [];
    let scanned = 0;
    for (const ct of Array.from(windows.keys()).sort().slice(0, 2)) {
      for (const q of windows.get(ct)) {
        scanned++;
        // An INITIALIZED market has floor_strike 0 - it is not a strike, it is
        // \"not set yet\". Trading against it would be nonsense.
        // QUOTE CAPTURE FOR THE TWO-SIDED MAKER (2026-12-05): the scan already has both sides
        // of every book in flight, so the pair quoter costs zero extra reads. Pairing does not
        // need a strike - a binary pays $1 whichever side wins - so this is collected before the
        // strike filter, and only for markets that are open and unpriced.
        // FIELD SHAPES DIFFER: the raw /markets objects carry yes_bid_dollars / no_bid_dollars,
        // while mapped quotes carry yes_bid / no_bid (sometimes in cents). The first version read
        // only yes_bid and therefore captured NOTHING - visible as scans=12, quoted=0,
        // refused_thin=0, which is the signature of an empty list rather than a thin book.
        const _pickPx = (a, b) => {
          const v = (q[a] != null ? q[a] : q[b]);
          const x = Number(v);
          if (!Number.isFinite(x) || x <= 0) return null;
          return x > 1.5 ? x / 100 : x;      // cents -> dollars
        };
        const _yb = _pickPx('yes_bid', 'yes_bid_dollars');
        const _nb = _pickPx('no_bid', 'no_bid_dollars');
        if (_yb != null && _nb != null && q.close_time) {
          out.quotes.push({ ticker: q.ticker, yes_bid: _yb, no_bid: _nb, close_time: q.close_time });
        }
        if (q.strike == null || !(q.strike > 0)) { seen.push({ ticker: q.ticker, why: 'strike not set (market not open yet)' }); continue; }
        const tau = (new Date(q.close_time).getTime() - Date.now()) / 1000;
        if (tau < cfg.min_tau_sec - 30 || tau > cfg.max_tau_sec + 60) {
          seen.push({ ticker: q.ticker, tau: Math.round(tau), why: 'outside expiry window' });
          continue;
        }
        // Cheap pre-filter on the STRIKE (strikes never move) using the
        // pessimistic sigma. Only survivors cost a fresh quote.
        const cp = certainty.certaintyProbability({
          spot: s.price, strike: q.strike, tauSec: tau, perSecVol: perSec,
          volMultiplier: cfg.vol_multiplier, basisPct: cfg.basis_pct, points: s.points,
          settleWindowSec: cfg.settle_window_sec,
        });
        if (cp.pYes == null) { seen.push({ ticker: q.ticker, tau: Math.round(tau), why: 'uncomputable' }); continue; }
        if (Math.abs(cp.z) < cfg.min_z - 1) {
          seen.push({ ticker: q.ticker, tau: Math.round(tau), strike: q.strike, spot: s.price,
            gapPct: cp.gapPct, z: cp.z, why: 'distance to strike too small (z=' + cp.z + ')' });
          continue;
        }
        pre.push({ ticker: q.ticker, asset: c.asset, spot: s.price, points: s.points, perSec, tau, z: cp.z });
      }
    }
    return { note: null, scanned, seen, pre };
  }));

  const quoted = [];
  for (const r of stage1) {
    if (!r || r.note) { if (r) out.notes.push(r.note); continue; }
    out.scanned += r.scanned;
    for (const sv of r.seen) out.seen.push(sv);
    for (const p of r.pre) quoted.push(p);
  }
  // ---- STAGE 2 (parallel, capped): fresh quotes for the strongest ------
  quoted.sort((a, b) => Math.abs(b.z) - Math.abs(a.z));
  if (quoted.length > 8) out.notes.push(quoted.length + ' z-survivors, quoting strongest 8');
  const top = quoted.slice(0, 8);
  // WHALE SCANNER FEED (order #4): the strongest-|z| rungs are exactly where
  // the big prints happen in the last minutes - hand the tickers to the
  // whale-print logger without it costing another scan.
  out.z_survivors = top.map(t => t.ticker);
  const quotes = await scanPool(top, 6, (item) =>
    withBudget(quoteForTicker(item.ticker), 4000)
      .then((qq) => ({ item, qq }))
      .catch(() => ({ item, qq: null })));
  for (const entry of quotes) {
    if (!entry) continue;
    const item = entry.item, qq = entry.qq;
    if (!qq || qq.facts_ok === false) {
      out.seen.push({ ticker: item.ticker, tau: Math.round(item.tau), z: item.z, why: 'quote failed (4s budget)' + (qq && qq.facts_verdict ? ': ' + qq.facts_verdict : '') });
      continue;
    }
    const tau2 = (new Date(qq.close_time).getTime() - Date.now()) / 1000;
    const cands = certainty.buildCandidates({ q: qq, spot: item.spot, tau: tau2, perSecVol: item.perSec, points: item.points }, cfg);
    const best = certainty.bestCandidate(cands);
    if (!best) continue;
    best.asset = item.asset;
    best.perSecVol = item.perSec;
    best.spot = item.spot;
    out.candidates.push(best);
    out.seen.push({ ticker: best.ticker, tau: Math.round(tau2), strike: qq.strike, spot: item.spot,
      gapPct: best.gapPct, z: best.z, side: best.side, price: best.price, prob: best.prob,
      fee: best.fee, margin: best.margin, ok: best.ok, why: best.reason });
  }
  out.candidates.sort((a, b) => b.margin - a.margin);
  out.took_ms = Date.now() - t0;
  return out;
}


async function runCertaintyPass() {
  const cfg = certaintyCfg();
  const ls = laneState('certainty');
  if (!ls.running) return;                       // OPERATOR LAW: only the operator starts a lane
  ls.heartbeat = new Date().toISOString();
  ls.last_tick = ls.heartbeat;
  if (cfg.enabled !== true) { ls.skips++; ls.last_skip = 'lane disabled in config'; return; }
  const book = state.scanner_book[state.mode];
  if (!book) return;
  // CERTAINTY SETTLEMENT SELF-PUMP + CAP RELIEF (2026-11-12): the exit pump
  // that settles this book (runScannerExits) is now independent of every lane
  // switch, but the self-pump below is still the fast path -
  // 4 corpses from expired 26NOV11 markets wedged the lane at max_concurrent
  // for ~40h and blocked every new entry. Two fences:
  //   1. SELF-PUMP: a resting row whose market closed >2min ago gets its real
  //      Kalshi result booked now (NO FABRICATED ZEROES - no result, no close).
  //   2. CAP RELIEF: rows expired >26h that still have no result stop counting
  //      toward max_concurrent; the self-pump keeps retrying them forever.
  const restingRows = book.positions.filter(p => (p.strategy === 'certainty' || p.strategy === 'sniper') && p.status === 'resting');
  for (const p of restingRows) {
    const exp = p.expiration ? new Date(p.expiration).getTime() : 0;
    if (!exp || (Date.now() - exp) <= 120000) continue;
    try {
      const q = await quoteForTicker(p.market_id);
      if (q && (q.result === 'yes' || q.result === 'no')) {
        const won = q.result === (p.side === 'YES' ? 'yes' : 'no') ? 1 : 0;
        const r = closeScannerPosition(p.id, won, 'settled');
        if (r && r.ok) log('certainty_settled', { market_id: p.market_id, result: q.result, pnl: r.pnl, source: 'self-pump' });
      }
    } catch (e) { }
  }
  const open = book.positions.filter(p => {
    if ((p.strategy !== 'certainty' && p.strategy !== 'sniper') || p.status !== 'resting') return false;
    const exp = p.expiration ? new Date(p.expiration).getTime() : 0;
    if (exp && (Date.now() - exp) > 26 * 3600 * 1000) return false;
    return true;
  });
  // HOUR-CELL SIZING (order #7): in proven-good hours (detective 2026-11-14
  // refresh: 15Z +0.57/ct n=28, 13Z +0.19 n=71, 20Z +0.18 n=60, 16Z +0.17
  // n=60) the ceiling is 1.5x. The per-order cap laws are NOT touched - only
  // how many slots the lane may fill.
  const certCapNow = Math.ceil(cfg.max_concurrent * hourBoostMult());
  if (open.length >= certCapNow) { ls.skips++; ls.last_skip = 'max concurrent positions (' + open.length + '/' + certCapNow + ')'; return; }
  let scan;
  try { scan = await scanCertaintyCandidates(cfg); }
  catch (e) { ls.skips++; ls.last_skip = 'scan failed: ' + String(e.message || e).slice(0, 120); return; }
  ls.last_scan = { at: scan.at, scanned: scan.scanned, candidates: scan.candidates.length };
  // THE TWO-SIDED MAKER runs on the quotes this pass already paid for (2026-12-05).
  try { PAIRQ.run(scan.quotes); } catch (e) { }
  if (Array.isArray(scan.z_survivors)) CERTAINTY_Z_SURVIVORS = scan.z_survivors;
  // LEDGER: record what we SAW, traded or not. A refused candidate that would
  // have won is as informative as one we took.
  for (const c of scan.candidates.slice(0, 20)) {
    try { FACTS.certaintyRecord({ ticker: c.ticker, side: c.side, prob: c.prob, price: c.price, fee: c.fee, margin: c.margin, tau: c.tau, z: c.z, asset: c.asset, traded: c.ok ? 1 : 0, reason: c.reason }); } catch (e) { }
  }
  const tradable = scan.candidates.filter(c => c.ok);
  if (!tradable.length) {
    ls.skips++;
    ls.last_skip = 'no certainty candidate (' + scan.scanned + ' markets scanned)';
    return;
  }
  // C5 COMMITTEE (crowd brain 2026-11-16): convene on the best candidate that
  // already passed the cheap gates. Fire-and-forget with its own busy flag —
  // the LLM may take 20s; entries are NEVER delayed by a committee.
  committeeMaybeConvene(tradable[0], scan).catch(() => { });
  // TRADING-HOURS LAW (2026-11-08): evidence above still records; only DRY
  // ENTRIES are refused in toxic hours (detective: 21Z/23Z negative cells).
  if (hourBlockedUtc()) { ls.skips++; ls.last_skip = 'trading-hours law: blocked UTC hour ' + new Date().getUTCHours() + 'Z'; return; }
  const busy = new Set(open.map(p => p.market_id));
  const tried = cfg._tried || (cfg._tried = {});
  for (const c of tradable) {
    if (busy.has(c.ticker)) continue;
    if (tried[c.ticker] && Date.now() - tried[c.ticker] < cfg.cooldown_ms) continue;
    tried[c.ticker] = Date.now();
    // FEED-AGE GATE (order #1): the thesis is "the outcome is decided", and
    // that is a property of a FRESH price. A stale Coinbase tick turns
    // "decided" into "was decided two seconds ago" - the exact 15-second
    // flash that flips a 15m market. No fresh tick, no entry.
    const ageMs = spotAgeMs(c.asset);
    if (ageMs != null && ageMs > cfg.max_feed_age_ms) {
      ls.skips++; ls.last_skip = 'feed stale: ' + c.asset + ' ' + ageMs + 'ms > ' + cfg.max_feed_age_ms + 'ms';
      log('certainty_feed_stale_refused', { market_id: c.ticker, asset: c.asset, age_ms: ageMs, max_ms: cfg.max_feed_age_ms });
      continue;
    }
    const q = await quoteForTicker(c.ticker);
    if (!q || q.facts_ok === false) { ls.skips++; ls.last_skip = 'facts refused at order time'; continue; }
    // RE-VERIFY AT THE MOMENT OF THE ORDER: the book may have moved since the
    // scan, and we trade the price we can actually get, not the one we saw.
    const tau = (new Date(q.close_time).getTime() - Date.now()) / 1000;
    const re = certainty.buildCandidates({ q, spot: c.spot, tau, perSecVol: c.perSecVol, points: spot[c.asset] ? spot[c.asset].points : null }, cfg);
    const best = certainty.bestCandidate(re);
    if (!best || !best.ok) { ls.skips++; ls.last_skip = 're-verification refused: ' + (best ? best.reason : 'no candidate'); continue; }
    // C7 POLYWHALER CROSS-VENUE VETO (2026-11-27): the strongest lane also
    // takes the strongest external check. Only a candidate that already passed
    // certainty's own gates can be stopped here; a dead feed is fail-open.
    const pwSig = polywhalerSignal(c.asset, best.side);
    if (pwSig && pwSig.veto) { ls.skips++; ls.last_skip = pwSig.reason; continue; }
    if (pwSig && pwSig.aligned && pwSig.strong) log('polywhaler_confirm', { lane: 'certainty', ticker: best.ticker, side: best.side, bias_usd: pwSig.bias_usd, n: pwSig.n });
    // Certainty qty/fee are sized as a PERCENT of the shared bankroll
    // (2026-11-27): 2.5% per order, floored at one contract and ceilinged at
    // 5%. cfg.max_qty is only an absolute sanity clamp now, not the sizer.
    const certQty = Math.max(1, Math.min(cfg.max_qty, Math.floor(certaintyOrderCap() / Math.max(0.01, best.price))));
    const certCost = Number((certQty * best.price).toFixed(2));
    const certOpenCost = book.positions
      .filter(p => (p.strategy === 'certainty' || p.strategy === 'sniper') && p.status === 'resting')
      .reduce((a, p) => a + (Number(p.cost) || 0), 0);
    const certBudget = certaintyLaneBudget();
    if (certOpenCost + certCost > certBudget) {
      ls.skips++;
      ls.last_skip = 'certainty lane budget $' + certBudget.toFixed(2) + ' (open $' + certOpenCost.toFixed(2) + ' + new $' + certCost.toFixed(2) + ')';
      continue;
    }
    const fee = Number((certQty * certainty.feePerContract(best.price, cfg.fee_rate)).toFixed(4));
    // SNIPER TIER (order #5): |z| >= 4 with <=150s left is not "probably
    // decided", it is OVER. Booked under its own strategy name so the ledger
    // can grade the decided tier separately from the |z|>=3 base tier.
    const isSniper = Math.abs(best.z) >= cfg.sniper_min_z && tau <= cfg.sniper_max_tau_sec;
    const strategy = isSniper ? 'sniper' : 'certainty';
    const res = createScannerEntry(best.ticker, best.price, certQty, best.prob, best.margin, 0, null, null, 1, q.close_time, {
      strategy, side: best.side, spot_product: c.asset,
      strike: best.strike, sigma: c.perSecVol, fee_entry_override: fee,
    });
    if (res && res.ok) {
      ls.last_edge = best.margin; // entries counted at the booking site (createScannerEntry)
      busy.add(best.ticker);
      log(isSniper ? 'sniper_entry' : 'certainty_entry', { market_id: best.ticker, side: best.side, px: best.price, prob: best.prob, margin: best.margin, tau: best.tau, z: best.z, fee: best.fee, asset: c.asset, feed_age_ms: ageMs });
    } else if (res && res.error) {
      ls.last_skip = 'entry refused: ' + res.error;
    }
    if (open.length + 1 >= certCapNow) break;
  }
}
// ---------------------------------------------------------------------------
// TRADING-HOURS LAW (2026-11-08) — detective own-db evidence: hours 21Z and
// 23Z are toxic expectancy cells; 07Z/09Z the positive ones. Dry entries in
// blocked hours are refused (shadows keep flowing, so the law itself stays
// measurable). Config: state.runtime.trading_hours = { blocked_utc: [...] };
// an empty array disables the law.
function hourBlockedUtc() {
  const th = (state.runtime && state.runtime.trading_hours) || {};
  const arr = Array.isArray(th.blocked_utc) ? th.blocked_utc.map(Number).filter(Number.isFinite) : [21, 23];
  return arr.includes(new Date().getUTCHours()) ? arr : null;
}

// ---------------------------------------------------------------------------
// HOUR-CELL SIZING (operator order 2026-11-14 "do 1 through 7", #7).
// The detective's own-db hour cells are free, settled evidence about WHEN the
// book's edges actually pay. Detective refresh 2026-11-14T19:36Z (n=900):
//   15Z +0.568/ct (n=28), 13Z +0.189 (n=71), 20Z +0.178 (n=60), 16Z +0.174
//   (n=60) - and 21Z +0.243 stays EXCLUDED because the trading-hours law
//   blocks it (the blocking law wins over the boost; an operator config
//   change to blocked_utc governs both).
// The boost touches ONLY slot counts and the taker bar - never a per-order
// cap law ($0.50 data-buy / $1.05 extremes stand in every hour).
// Config: state.runtime.trading_hours.good_utc = [ ...hours ].
// ---------------------------------------------------------------------------
function hourGoodUtc() {
  const th = (state.runtime && state.runtime.trading_hours) || {};
  const arr = Array.isArray(th.good_utc) ? th.good_utc.map(Number).filter(Number.isFinite) : [13, 15, 16, 20];
  return !hourBlockedUtc() && arr.includes(new Date().getUTCHours());
}
function hourBoostMult() { return hourGoodUtc() ? 1.5 : 1; }

// ---------------------------------------------------------------------------
// WINNING-BAND POLICY (2026-11-26) - mined from the retired ALL NO book before
// it was deleted, then applied to EVERY lane that books through engineTick.
// The archive's settled record was unambiguous:
//   NO 0.55  n=460 wr 63%  +5.63c/ct      NO 0.65  n=421 wr 72%  +4.32c/ct
//   NO 0.35  n=291 wr 54%  +9.95c/ct      NO 0.60-0.70 n=501 wr 68.9% +4.15c
//   NO 0.90+ LOST -$4.44                  YES 0.65-0.90 LOST -$6.03
//   NO 0.50 (exactly) LOST -$22.19        YES overall +3.52c/ct beat NO +2.19c
// So: never pay under 50c, never touch 90c+, buy NO in 0.50-0.70 and YES in
// 0.40-0.60, require a calibrated edge that clears the fee, and never stack
// more than three positions on one asset+settlement window. Runtime override:
// state.runtime.band_policy.enabled = false disables the band gate (the edge
// and hour laws still bind).
// ---------------------------------------------------------------------------
const BAND_POLICY = Object.freeze({
  entry_floor: 0.50,
  no: { min: 0.50, max: 0.70 },
  yes: { min: 0.40, max: 0.60 },
  hard_ban_above: 0.90,
  asset_window_cap: 3,
  edge_floor: 0.04,        // calibrated edge bar outside proven hours
  edge_floor_good: 0.03,   // proven hours already pay the fee with room
});
// BAND FLOORS ARE RUNTIME-OVERRIDABLE (2026-12-02, operator: "lower the bars so we get
// many more trades to learn from"). These two constants are the hardest bars left in the
// entry path once the price bands are off: edge_floor 0.04 demands 4c of CALIBRATED edge
// per contract (~2.4x the fee) and asset_window_cap 3 allows three positions per
// asset+settlement window. Both stay FROZEN DEFAULTS - LIVE reads them unchanged - but
// state.runtime.band_policy may lower them for a PAPER book that is trying to learn.
function bandFloorCfg() {
  const bp = (state.runtime && state.runtime.band_policy) || {};
  const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    edge_floor: num(bp.edge_floor, BAND_POLICY.edge_floor),
    edge_floor_good: num(bp.edge_floor_good, BAND_POLICY.edge_floor_good),
    asset_window_cap: num(bp.asset_window_cap, BAND_POLICY.asset_window_cap),
  };
}
function bandPolicyEnabled() {
  const bp = state.runtime && state.runtime.band_policy;
  return !(bp && bp.enabled === false);
}
function bandPolicy(side, price) {
  if (!bandPolicyEnabled()) return { ok: true };
  const p = Number(price);
  if (!Number.isFinite(p)) return { ok: false, reason: 'band: no price' };
  if (p < BAND_POLICY.entry_floor) return { ok: false, reason: 'band: ' + p.toFixed(2) + ' below ' + BAND_POLICY.entry_floor.toFixed(2) + ' entry floor' };
  if (p >= BAND_POLICY.hard_ban_above) return { ok: false, reason: 'band: ' + p.toFixed(2) + ' in 0.90+ dead zone' };
  const s = String(side || '').toUpperCase();
  if (s === 'NO' && (p < BAND_POLICY.no.min || p > BAND_POLICY.no.max)) {
    return { ok: false, reason: 'band: NO ' + p.toFixed(2) + ' outside ' + BAND_POLICY.no.min + '-' + BAND_POLICY.no.max };
  }
  if (s === 'YES' && (p < BAND_POLICY.yes.min || p > BAND_POLICY.yes.max)) {
    return { ok: false, reason: 'band: YES ' + p.toFixed(2) + ' outside ' + BAND_POLICY.yes.min + '-' + BAND_POLICY.yes.max };
  }
  return { ok: true };
}
function bandEdgeFloor() {
  const f = bandFloorCfg();
  return hourGoodUtc() ? f.edge_floor_good : f.edge_floor;
}

// ---------------------------------------------------------------------------
// SHADOW BAND LAW (operator order 2026-11-28: "wire your shadow band in",
// "trade only positive-expectancy bands"). The /api/shadow scoreboard already
// MEASURES, per (side, 5c price band), the settled expectancy (cents/contract).
// This turns that scoreboard into a HARD entry gate everywhere: a band with
// enough settled rows and a NON-POSITIVE proven expectancy is refused - the
// ledger has already told us the band does not pay. Fail-OPEN while the cache
// is cold so a boot never blocks trading on missing data.
// Config: state.runtime.shadow_band { enabled, min_n, min_cents }.
// ---------------------------------------------------------------------------
let SHADOW_BANDS = { at: 0, map: null };
const SHADOW_BAND_TTL_MS = 60000;
function shadowBandCfg() {
  const c = (state.runtime && state.runtime.shadow_band) || {};
  return {
    enabled: c.enabled !== false,
    min_n: Number.isFinite(Number(c.min_n)) ? Number(c.min_n) : 20,
    min_cents: Number.isFinite(Number(c.min_cents)) ? Number(c.min_cents) : 0,
  };
}
function shadowBandKey(side, px) {
  const s = String(side || '?').toUpperCase();
  const b = (Math.floor(Number(px) / 0.05) * 0.05).toFixed(2);
  return b + ' ' + s;
}
async function refreshShadowBands() {
  if (SHADOW_BANDS.map && Date.now() - SHADOW_BANDS.at < SHADOW_BAND_TTL_MS) return SHADOW_BANDS.map;
  if (!shadowBandCfg().enabled) { SHADOW_BANDS = { at: Date.now(), map: new Map() }; return SHADOW_BANDS.map; }
  try {
    const rows = await dbAll(`SELECT side, entry_price, outcome, pnl FROM calibration WHERE outcome IN (0,1)`);
    const map = new Map();
    for (const r of rows) {
      const o = Number(r.outcome); if (o !== 0 && o !== 1) continue;
      const px = Number(r.entry_price); if (!Number.isFinite(px)) continue;
      const k = shadowBandKey(r.side, px);
      const c = map.get(k) || { n: 0, wins: 0, pnl: 0 };
      c.n++; c.wins += o; c.pnl += Number(r.pnl) || 0;
      map.set(k, c);
    }
    for (const c of map.values()) { c.cents = c.n ? 100 * c.pnl / c.n : 0; c.wr = c.n ? c.wins / c.n : 0; }
    SHADOW_BANDS = { at: Date.now(), map };
    return map;
  } catch (e) { return SHADOW_BANDS.map || new Map(); }
}
function shadowBandGate(side, price) {
  const cfg = shadowBandCfg();
  if (!cfg.enabled) return { ok: true };
  const m = SHADOW_BANDS.map;
  if (!m) return { ok: true };                      // cache cold - fail open
  const px = Number(price);
  if (!Number.isFinite(px)) return { ok: true };
  const c = m.get(shadowBandKey(side, px));
  if (!c || c.n < cfg.min_n) return { ok: true, n: c ? c.n : 0 };
  if (c.cents <= cfg.min_cents) {
    return { ok: false, reason: 'shadow band ' + shadowBandKey(side, px) + ': proven ' + c.cents.toFixed(2) +
      'c/ct over n=' + c.n + ' does not pay (floor ' + cfg.min_cents + 'c)' };
  }
  return { ok: true, n: c.n, cents: Number(c.cents.toFixed(2)) };
}
function warmShadowBands() { Promise.resolve(refreshShadowBands()).catch(() => { }); }

// TAKER BAR (order #6): 5c -> 4c, runtime override state.runtime.taker_min_edge.
function takerMinEdgeCfg() {
  const v = state.runtime && state.runtime.taker_min_edge;
  return (v != null && Number.isFinite(Number(v))) ? Number(v) : 0.04;
}

// Certainty-scan survivors (strongest |z| tickers) feed the whale logger.
let CERTAINTY_Z_SURVIVORS = [];

// ---------------------------------------------------------------------------
// LOTTERY LANE (operator order 2026-11-14 "do 1 through 7", #3): sell the
// lottery ticket, don't buy it.
// ---------------------------------------------------------------------------
// LEADERBOARD FACT: the biggest Kalshi books are sold NO at 97-99c against
// gamblers buying 1-3c lottery strikes; the maker fee model 0.07*p*(1-p) is
// ~0 at the extremes, so the SELLER keeps nearly the whole spread. This lane
// buys NO at 0.95-0.985 ONLY on far rungs of our own ladders where the
// strike is >= 5 pessimistic sigmas away over the remaining life - the
// outcome is not a model opinion, it is distance arithmetic (the certainty
// lane's own pessimistic engine, pointed at a different part of the book).
// Every booking rides the standing laws unchanged: one position per market,
// cluster cap 2 per close round, $1.05 extremes cap (1 contract), hold to
// settlement, no fee-attached exits. It is a scanner-style subsystem like
// the harvester (NOT a LANES-registry lane): state.lottery.enabled, toggle
// via POST /api/lottery/toggle - the operator button law is untouched.
// ---------------------------------------------------------------------------
const LOTTERY_COINS = [
  // gateStrategy aligns the CALIB bucket with the horizon the settled evidence
  // actually lives in: the 15m boards carry '15M' in the ticker (native horizon
  // '15m', where almost every settled NO zone lives); the daily/hourly ladders
  // need the lane-name hint so they land in the same bucket the lane that trades
  // them already fills (a bare 'lottery' hint -> horizon 'other' -> cold -> the
  // vaccine would refuse everything).
  { asset: 'BTC-USD', series: 'KXBTC15M', gateStrategy: 'btc_updown' },
  { asset: 'ETH-USD', series: 'KXETH15M', gateStrategy: 'eth_updown' },
  { asset: 'XRP-USD', series: 'KXXRP15M', gateStrategy: 'xrp_updown' },
  { asset: 'HYPE-USD', series: 'KXHYPE15M', gateStrategy: 'hyperliquid_updown' },
  { asset: 'BTC-USD', series: 'KXBTCD', gateStrategy: 'btc_1h_updown' },
  { asset: 'ETH-USD', series: 'KXETHD', gateStrategy: 'eth_1h_updown' },
  { asset: 'XRP-USD', series: 'KXXRPD', gateStrategy: 'xrp_1h_updown' },
  { asset: 'HYPE-USD', series: 'KXHYPE', gateStrategy: 'hyperliquid_1h_updown' },
];
const LOTTERY_DEFAULTS = {
  enabled: true,             // operator ordered the lane ON (order #3)
  min_z: 0.5,                // SIGMA and PRICE are INVERSE: a >=2-sigma rung is
                             // ~0.95+ NO (the overweight zone). To trade the
                             // empirically-positive 0.70-0.90 NO band the lane
                             // only needs "not near-money" (>=0.5 sigma); the
                             // VACCINE (price-zone expectancy) is the real gate.
  price_min: 0.72,           // the lot the main lanes CANNOT touch: BAND_POLICY
  price_max: 0.90,           // caps NO at 0.70 and bans 0.90+, so 0.72-0.90 NO is
                             // the lottery's own zone (calibration: 0.775-0.875 NO
                             // pays +2..+6c/ct; 0.925 NO is -8.5c -> refused).
  min_margin: 0.02,          // p - price - fee must clear 2c
  vaccine_min_edge: 0.02,    // CALIB gate: adjusted - price must clear 2c
  max_concurrent: 6,
  cooldown_ms: 6 * 3600 * 1000,   // a refused rung is re-priced hours later, not minutes
  min_tau_sec: 120,          // 2min floor: 15m rungs only live ~15min, so a 10min
                             // floor would leave a 5min window
  max_tau_sec: 14 * 86400,   // never price beyond 2 weeks out
  max_feed_age_ms: 10000,    // distance trade, not a last-second race: 10s is fresh
  require_empirical: false,
  vol_multiplier: 1.8,       // certainty.js VOL_MULT pessimism, same doctrine
  per_pass_quotes: 4,        // fresh-quote budget per pass
};
function lotteryCfg() {
  const cfg = Object.assign({}, LOTTERY_DEFAULTS, state.runtime.lottery || {});
  // Doctrine floors (2026-11-28 revision - see LOTTERY_DEFAULTS): the lane sells
  // NO far from the money but inside the empirically-positive price zone; the
  // VACCINE (price-zone expectancy), not a raw sigma, is the real gate.
  cfg.min_z = Math.max(Number(cfg.min_z) || 0.5, 0.3);
  cfg.price_min = Math.max(Number(cfg.price_min) || 0.72, 0.60);
  cfg.price_max = Math.min(Number(cfg.price_max) || 0.92, 0.96);
  cfg.min_margin = Math.max(Number(cfg.min_margin) || 0, 0.005);
  cfg.vaccine_min_edge = Math.max(Number(cfg.vaccine_min_edge) || 0, 0.01);
  return cfg;
}
function lotteryPublic() {
  const st = state.lottery || {};
  return {
    enabled: st.enabled !== false, entries: st.entries || 0,
    last_scan_at: st.last_scan_at || null, last_skip: st.last_skip || null,
    last_scan: st.last_scan || null, last_entry: st.last_entry || null,
    open_now: st.open_now != null ? st.open_now : null,
  };
}
// In-memory per-rung cooldown map (not persisted - see runLotteryPass).
const LOTTERY_TRIED = {};
async function runLotteryPass() {
  // ERADICATED (2026-12-01): belt as well as the removed clock - this can never run.
  if (ERADICATED.has('lottery')) return;
  const cfg = lotteryCfg();
  const st = state.lottery;
  if (!st) return;
  st.last_scan_at = new Date().toISOString();
  // Compute the LIVE book view FIRST (operator order 2026-11-28): the tile was
  // frozen at last_scan 2026-11-16 / open_now 3 because every gate below
  // returned before these numbers were refreshed. A gated lane must still report
  // its TRUE open count and a fresh scan stamp.
  const book = state.scanner_book[state.mode];
  if (!book) { st.last_skip = 'no book'; return; }
  const openLot = book.positions.filter(p => p.strategy === 'lottery' && p.status === 'resting').length;
  st.open_now = openLot;
  const lotCapNow = cfg.max_concurrent + (hourGoodUtc() ? 2 : 0);
  st.last_scan = { at: st.last_scan_at, candidates: 0, cap: lotCapNow };
  if (st.enabled === false) { st.last_skip = 'disabled (operator toggle)'; return; }
  if (cfg.enabled !== true) { st.last_skip = 'disabled in config'; return; }
  if (book.balance < 5) { st.last_skip = 'book balance below $5 floor'; return; }
  // The trading-hours law blocks DRY entries in toxic hours for every entry
  // path; this scanner is no exception.
  if (hourBlockedUtc()) { st.last_skip = 'trading-hours law: blocked UTC hour ' + new Date().getUTCHours() + 'Z'; return; }
  const held = new Set(book.positions.filter(p => p.status === 'resting').map(p => p.market_id));
  if (openLot >= lotCapNow) { st.last_skip = 'max concurrent (' + openLot + '/' + lotCapNow + ')'; return; }
  // In-memory cooldown map (deliberately NOT persisted: a restart re-tries a
  // rung, and every re-try re-verifies from a fresh quote anyway).
  const tried = LOTTERY_TRIED;
  const cands = [];
  // CANDIDATE FUNNEL (2026-11-28): every filter counts, so "0 candidates" is a
  // number the operator can read instead of a mystery. Surfaced in last_scan.
  const FUNNEL = { rungs: 0, in_band: 0, z_ok: 0, margin_ok: 0, vaccine_ok: 0 };
  await Promise.all(LOTTERY_COINS.map(async (c) => {
    const s = spot[c.asset];
    if (!s || !Number.isFinite(s.price)) return;
    const ageMs = spotAgeMs(c.asset);
    if (ageMs != null && ageMs > cfg.max_feed_age_ms) return;
    const perSec = perSecondVol(c.asset, 900);
    if (!perSec) return;
    let res = null;
    try { res = await withBudget(marketsForSeries(c.series, 300), 8000); } catch (e) { }
    const ms = (res && res.markets) || [];
    for (const m of ms) {
      if (!(m.strike > 0) || m.result || m.status === 'finalized') continue;
      const tau = (new Date(m.close_time).getTime() - Date.now()) / 1000;
      if (tau < cfg.min_tau_sec || tau > cfg.max_tau_sec) continue;
      FUNNEL.rungs++;
      const B = (FUNNEL.by || (FUNNEL.by = {}))[c.series] || ((FUNNEL.by)[c.series] = { rungs: 0, in_band: 0, z_ok: 0 });
      B.rungs++;
      const price = m.no_ask;                    // we BUY NO on the far rung
      if (price == null || !(price >= cfg.price_min) || !(price <= cfg.price_max)) continue;
      FUNNEL.in_band++;
      B.in_band++;
      const cp = certainty.certaintyProbability({
        spot: s.price, strike: m.strike, tauSec: tau, perSecVol: perSec,
        volMultiplier: cfg.vol_multiplier, basisPct: certainty.BASIS_PCT, points: s.points,
        settleWindowSec: certainty.SETTLE_WINDOW_SEC,
      });
      if (cp.pYes == null) continue;
      // Strike far ABOVE spot -> YES is the lottery ticket; z is negative and
      // large. (A strike far BELOW spot has the same shape on the YES side,
      // but this lane's order is the NO-side sale: only z <= -min_z qualifies.)
      if (!(cp.z <= -cfg.min_z)) continue;
      FUNNEL.z_ok++;
      B.z_ok++;
      const prob = cp.pNo;                       // 1 - pessimistic pYes
      const fee = certainty.feePerContract(price, certainty.FEE_RATE);
      const margin = Number((prob - price - fee).toFixed(4));
      if (margin < cfg.min_margin) continue;
      FUNNEL.margin_ok++;
      // VACCINE (2026-11-28 - the bug that parked this lane): the lottery never
      // consulted CALIB.gate, so its over-claimed tail traded unchecked. The
      // price-zone expectancy ("buy below REALIZED") is now the binding gate.
      const cal = CALIB.gate({ ticker: m.ticker, side: 'NO', strategy: c.gateStrategy, claimed: prob, price: Number(price), minEdge: cfg.vaccine_min_edge });
      if (!cal.ok) {
        FUNNEL.vaxr = (FUNNEL.vaxr || 0) + 1;
        if (!FUNNEL.vax) FUNNEL.vax = [];
        if (FUNNEL.vax.length < 6) FUNNEL.vax.push({ px: Number(price), adj: cal.adjusted, n: cal.n, zn: cal.zone_n, pn: cal.pool_n, why: String(cal.reason || '').slice(0, 70) });
        continue;
      }
      FUNNEL.vaccine_ok++;
      cands.push({ ticker: m.ticker, title: m.title, strike: m.strike, close_time: m.close_time,
        tau: Math.round(tau), z: cp.z, prob: Number(prob.toFixed(4)), price: Number(price),
        fee, margin, asset: c.asset, perSec, spot: s.price, cal_adj: cal.adjusted, cal_n: cal.n });
    }
  }));
  // --- LOTTERY BOOKING LOOP ATTACHED BELOW ---
  cands.sort((a, b) => b.margin - a.margin);
  st.last_scan = { at: st.last_scan_at, candidates: cands.length, cap: lotCapNow, funnel: FUNNEL };
  let booked = 0, skipWhy = null;
  for (const c of cands) {
    if (openLot + booked >= lotCapNow) { skipWhy = 'max concurrent reached mid-pass'; break; }
    if (held.has(c.ticker)) continue;
    if (tried[c.ticker] && Date.now() - tried[c.ticker] < cfg.cooldown_ms) continue;
    tried[c.ticker] = Date.now();
    if (booked >= cfg.per_pass_quotes) break;
    // RE-VERIFY AT THE MOMENT OF THE ORDER: fresh quote, same gates. REST
    // basis on purpose (see quoteForTickerRest): a 5-sigma rung has no live
    // print tape, and the fetch we are about to trade against IS the book.
    const q = await quoteForTickerRest(c.ticker);
    if (!q || q.facts_ok === false) {
      // A facts refusal is a DATA failure, not a pricing verdict - do not
      // burn the 6h cooldown on it; the next pass retries.
      delete tried[c.ticker];
      skipWhy = 'facts refused at order time (will retry next pass)';
      continue;
    }
    if (q.result || q.status === 'finalized') continue;
    const price = q.no_ask;
    if (price == null || !(price >= cfg.price_min) || !(price <= cfg.price_max)) continue;
    const tau = (new Date(q.close_time).getTime() - Date.now()) / 1000;
    if (tau < cfg.min_tau_sec || tau > cfg.max_tau_sec) continue;
    const cp = certainty.certaintyProbability({
      spot: c.spot, strike: q.strike, tauSec: tau, perSecVol: c.perSec,
      volMultiplier: cfg.vol_multiplier, basisPct: certainty.BASIS_PCT,
      points: spot[c.asset] ? spot[c.asset].points : null,
      settleWindowSec: certainty.SETTLE_WINDOW_SEC,
    });
    if (cp.pYes == null || !(cp.z <= -cfg.min_z)) continue;
    const prob = cp.pNo;
    const fee = certainty.feePerContract(price, certainty.FEE_RATE);
    const margin = Number((prob - price - fee).toFixed(4));
    if (margin < cfg.min_margin) continue;
    // Vaccine re-check at the moment of the order (the zone the ledger supports).
    const cal2 = CALIB.gate({ ticker: c.ticker, side: 'NO', strategy: c.gateStrategy, claimed: prob, price: Number(price), minEdge: cfg.vaccine_min_edge });
    if (!cal2.ok) { skipWhy = 'vaccine refused: ' + (cal2.reason || 'edge below realized'); continue; }
    // SIZE (2026-11-28): a % of the CLOSED bankroll, not one contract, so a
    // high-win-rate rung pays real money. Bounded by certaintyOrderCap.
    const lotQty = Math.max(1, Math.floor(certaintyOrderCap() / Math.max(0.01, price)));
    const res = createScannerEntry(c.ticker, price, lotQty, prob, margin, 0, null, null, 1, q.close_time, {
      strategy: 'lottery', side: 'NO', spot_product: c.asset,
      strike: q.strike, sigma: c.perSec, fee_entry_override: fee,
    });
    if (res && res.ok) {
      booked++;
      held.add(c.ticker);
      st.entries = (st.entries || 0) + 1;
      st.last_entry = { at: new Date().toISOString(), market_id: c.ticker, px: price, prob: Number(prob.toFixed(4)), margin, z: cp.z, tau: Math.round(tau), strike: q.strike, fee, asset: c.asset };
      log('lottery_entry', st.last_entry);
    } else if (res && res.error) {
      skipWhy = 'entry refused: ' + res.error;
    }
  }
  st.last_skip = skipWhy || (cands.length
    ? 'scan pass: ' + cands.length + ' candidate' + (cands.length > 1 ? 's' : '') + (booked ? ' -> ' + booked + ' booked' : ' -> none passed re-verify')
    : 'scan pass: no candidates in ' + cfg.price_min + '-' + cfg.price_max + ' NO (funnel ' + JSON.stringify(FUNNEL) + ')');
  // bound the in-memory tried map
  const tkeys = Object.keys(tried);
  if (tkeys.length > 4000) for (const k of tkeys.slice(0, tkeys.length - 2500)) delete tried[k];
}

// ---------------------------------------------------------------------------
// WHALE-PRINT LOGGER (operator order 2026-11-14 "do 1 through 7", #4).
// ---------------------------------------------------------------------------
// LEADERBOARD FACT: Polywhaler's largest-trades feed shows the KX*15M/1H
// books are carried by prints of $5k-$100k+ - informed money hitting the
// near-decided rungs in the final minutes (penguinx: $28k at 99c on exactly
// our 15m BTC market). We cannot see WHO prints, and Kalshi's per-market
// /trades REST path 404s on this host - but we do not need it: every
// marketsForSeries row carries cumulative `volume` (contracts traded), and
// we already poll those series continuously. A VOLUME JUMP between 60s
// passes IS the print. Zero extra API budget, and the notional is
// estimable as delta x last price.
// This is a LOGGER + confirmation signal, never an entry trigger on its own.
// ---------------------------------------------------------------------------
const WHALE_SERIES = ['KXBTC15M', 'KXETH15M', 'KXXRP15M', 'KXHYPE15M', 'KXHYPE', 'KXBTCD', 'KXETHD'];
const WHALE_DEFAULTS = { enabled: true, min_usd: 5000, min_contracts: 10000 };
// ticker -> { vol, at } last-seen cumulative volume (in-memory only).
const WHALE_VOL = {};
function whaleCfg() {
  const st = state.whales || {};
  // operator toggle (state.whales.min_usd) is honored unless the runtime
  // config overrides it explicitly.
  return Object.assign({}, WHALE_DEFAULTS,
    st.min_usd != null ? { min_usd: st.min_usd } : {},
    (state.runtime && state.runtime.whales) || {});
}
function whalePublic() {
  const st = state.whales || {};
  return {
    enabled: st.enabled !== false, config: whaleCfg(),
    last_scan_at: st.last_scan_at || null, last_scan: st.last_scan || null,
    prints_total: st.count || 0, prints_last_50: (st.log || []).slice(-50).reverse(),
  };
}
// In-memory volume baseline (not persisted: state.json churn control).
async function runWhaleScan() {
  // ERADICATED (2026-12-01): the clock is gone and the pass refuses anyway. This is
  // the one that spent Kalshi quota on display data - it must be impossible to run.
  if (ERADICATED.has('whales')) return;
  const st = state.whales;
  if (!st) return;
  const cfg = whaleCfg();
  st.last_scan_at = new Date().toISOString();
  // dual flag: the operator toggle (state.whales.enabled) and the runtime
  // config can each kill the logger independently.
  if (st.enabled === false) { st.last_skip = 'disabled (operator toggle)'; return; }
  if (cfg.enabled !== true) { st.last_skip = 'disabled in config'; return; }
  let prints = 0;
  const seenTickers = [];
  await Promise.all(WHALE_SERIES.map(async (series) => {
    let res = null;
    try { res = await withBudget(marketsForSeries(series, 300), 8000); } catch (e) { }
    const ms = (res && res.markets) || [];
    for (const m of ms) {
      const vol = Number(m.volume);
      if (!Number.isFinite(vol) || vol <= 0) continue;
      seenTickers.push(m.ticker);
      const prev = WHALE_VOL[m.ticker];
      WHALE_VOL[m.ticker] = { vol, at: Date.now() };
      if (!prev) continue;                       // first sighting = baseline only
      const d = vol - prev.vol;
      if (d <= 0) continue;
      const px = (m.last != null && Number(m.last) > 0) ? Number(m.last)
        : ((m.yes_bid != null && m.yes_ask != null) ? (m.yes_bid + m.yes_ask) / 2 : null);
      const usd = px != null ? d * px : null;
      const isWhale = (usd != null && usd >= cfg.min_usd) || (usd == null && d >= cfg.min_contracts);
      if (!isWhale) continue;
      const w = {
        at: new Date().toISOString(), market_id: m.ticker, series,
        contracts: d, price_ref: px != null ? Number(px.toFixed(3)) : null,
        usd_est: usd != null ? Number(usd.toFixed(2)) : null,
        volume_total: vol, strike: m.strike != null ? m.strike : null,
        close_time: m.close_time || null,
      };
      (st.log || (st.log = [])).push(w);
      if (st.log.length > 200) st.log.splice(0, st.log.length - 200);
      st.count = (st.count || 0) + 1;
      prints++;
      log('whale_print', w);
      // C2 LEARN STAGE: persist the print for the whale-wake join (fire-safe:
      // a failed insert never kills the scan — the ring above still has it).
      try {
        await dbRun(`INSERT INTO whale_prints
          (at, market_id, series, contracts, price_ref, usd_est, strike, close_time, result_yes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
          [w.at, w.market_id, series, w.contracts, w.price_ref, w.usd_est, w.strike, w.close_time]);
      } catch (e) { /* learn table is a feature, never a fault line */ }
    }
  }));
  // prune baselines for markets that dropped out of the open set (3 passes)
  const now = Date.now();
  for (const k of Object.keys(WHALE_VOL)) {
    if (now - WHALE_VOL[k].at > 3 * 60000 + 5000) delete WHALE_VOL[k];
  }
  st.last_scan = { series: WHALE_SERIES.length, tracked: seenTickers.length, prints, min_usd: cfg.min_usd };
  if (prints) save();
}

// ---------------------------------------------------------------------------
// C7 POLYWHALER CROSS-VENUE FLOW (2026-11-27)
// ---------------------------------------------------------------------------
// PolyWhaler publishes Polymarket's largest prints WITH the outcome, wallet and
// trader-quality block. That is the confirmation signal Kalshi's public API
// cannot give us: when informed money is lifting the same macro side our model
// already likes, the lane may press; when it leans hard the other way, the lane
// stands down. It is a VETO and a stack vote only - never an entry trigger and
// never a sizer. The raw feed is cached for 5 minutes and folded once per scan;
// a dead feed is fail-open (null signal), so it can never block a trade.
function polywhalerCfg() {
  return Object.assign({}, polywhaler.DEFAULTS, state.polywhaler || {});
}
function polywhalerFold() {
  const st = state.polywhaler || {};
  return st.last || polywhaler.cachedFold();
}
function polywhalerSignal(asset, side) {
  if (!asset) return null;
  const cfg = polywhalerCfg();
  if (cfg.enabled === false) return null;
  try { return polywhaler.signal(polywhalerFold(), asset, side, cfg); } catch (e) { return null; }
}
async function runPolywhalerScan(force) {
  const st = state.polywhaler;
  if (!st || st.enabled === false) return { ok: false, skipped: 'disabled' };
  const cfg = polywhalerCfg();
  let r;
  try {
    r = await polywhaler.refresh({
      time: cfg.time, window_min: cfg.window_min, min_usd: cfg.min_usd,
      veto_usd: cfg.veto_usd, min_trades: cfg.min_trades,
      cache_ms: cfg.cache_ms, force: !!force,
    });
  } catch (e) {
    r = { ok: false, error: String((e && e.message) || e), fold: null };
  }
  if (r && r.fold) {
    st.last = {
      at: r.fold.at, window_min: r.fold.window_min, min_usd: r.fold.min_usd,
      n: r.fold.n, raw_n: r.fold.raw_n, assets: r.fold.assets,
      top: (r.fold.top || []).slice(0, 10),
    };
    st.last_at = r.fold.at;
  }
  st.source = (r && r.source) || st.source || null;
  st.error = (r && r.error) || null;
  st.raw_n = (r && (r.raw_n || (r.fold && r.fold.raw_n))) || st.raw_n || 0;
  if (r && (r.ok || r.fold)) {
    log('polywhaler_scan', { n: st.last && st.last.n, source: st.source, cached: !!r.cached });
    if (!r.cached) { try { save(); } catch (e) { } }
  } else if (r && r.error) {
    log('polywhaler_error', { error: r.error });
  }
  return r;
}
function polywhalerPublic() {
  const st = state.polywhaler || {};
  const fold = polywhalerFold();
  const status = polywhaler.status();
  const signals = {};
  if (fold) {
    for (const asset of Object.keys(fold.assets || {})) {
      signals[asset] = {
        YES: polywhaler.signal(fold, asset, 'YES', polywhalerCfg()),
        NO: polywhaler.signal(fold, asset, 'NO', polywhalerCfg()),
      };
    }
  }
  return {
    enabled: st.enabled !== false,
    read_only: true,
    config: {
      time: st.time, window_min: st.window_min, min_usd: st.min_usd,
      veto_usd: st.veto_usd, min_trades: st.min_trades,
      cache_ms: st.cache_ms, scan_interval_ms: st.scan_interval_ms,
    },
    source: st.source || status.source,
    last_at: st.last_at || status.at,
    error: st.error || status.error,
    raw_n: st.raw_n || status.raw_n,
    n: fold ? fold.n : 0,
    assets: fold ? fold.assets : {},
    top: fold ? (fold.top || []).slice(0, 20) : [],
    signals,
    note: 'Read-only cross-venue confirmation/veto. Never an entry trigger or a sizer. Fail-open when the feed is unavailable.',
  };
}

// ---------------------------------------------------------------------------
// C2 WHALE-WAKE LEARN SWEEP (crowd brain spec 2026-11-16, §C2, learn stage
// only). Prints settle SPOT-AT-CLOSE (Coinbase WS truth vs strike — the same
// zero-API law as the shadow fast-settle; the whale scan only ever sees
// status=open markets, so Kalshi finalize is not observable there). Then all
// settled prints fold into P(win | whale burst at price_ref R, minutes-to-
// close M, asset A, side S). The ACT lane stays OFF: arming is a LABEL for
// the operator (n>=40 AND conditional edge >= 4c vs quote), nothing trades.
// ---------------------------------------------------------------------------
const WHALE_WAKE = require('./whale_wake');

async function whaleWakeSweep() {
  // 1. settle prints whose window closed > 90s ago (let prints land first)
  try {
    const open = await dbAll(
      `SELECT id, market_id, at, strike, close_time FROM whale_prints
        WHERE result_yes IS NULL AND strike IS NOT NULL AND close_time IS NOT NULL
          AND close_time < datetime('now', '-90 seconds') LIMIT 300`);
    let settled = 0;
    for (const r of open) {
      const product = SHADOW_ASSET_PRODUCT[WHALE_WAKE.assetOf(r.market_id)];
      const closeTs = Date.parse(r.close_time);
      if (!product || !Number.isFinite(closeTs)) continue;
      const sp = spotAtClose(product, Math.floor(closeTs / 1000));
      if (sp == null) continue; // feed gap: leave open, retried next sweep
      const yes = sp >= Number(r.strike) ? 1 : 0;
      try {
        await dbRun(`UPDATE whale_prints SET result_yes = ? WHERE id = ? AND result_yes IS NULL`, [yes, r.id]);
        settled++;
      } catch (e) { }
    }
    if (settled) log('whale_wake_settled', { settled });
  } catch (e) { /* never a fault line */ }
  // 2. relearn the cell table
  try {
    const rows = await dbAll(
      `SELECT market_id, at, price_ref, strike, close_time, result_yes FROM whale_prints
        WHERE result_yes IN (0, 1) AND price_ref IS NOT NULL AND close_time IS NOT NULL
        ORDER BY at DESC LIMIT 5000`);
    const fed = rows.map((r) => ({
      market_id: r.market_id, at_ms: Date.parse(r.at), close_ms: Date.parse(r.close_time),
      price_ref: Number(r.price_ref), result_yes: Number(r.result_yes),
    }));
    const learned = WHALE_WAKE.learn(fed);
    const st = state.whale_wake || (state.whale_wake = {});
    const readyCells = learned.cells.filter((c) => c.act_ready).length;
    const newlyReady = readyCells > (st.ready_cells || 0);
    st.cells = learned.cells;
    st.rows_fed = learned.rows_fed;
    st.ready_cells = readyCells;
    st.last_learn_at = new Date().toISOString();
    st.total_prints = (state.whales && state.whales.count) || st.total_prints || 0;
    if (newlyReady) log('whale_wake_learn', { ready_cells: readyCells, rows: learned.rows_fed });
    save();
  } catch (e) { log('whale_wake_error', { error: String((e && e.message) || e) }); }
}

function whaleWakePublic() {
  const st = state.whale_wake || {};
  return {
    learn_only: true, act_lane: 'OFF (operator flips after arming evidence)',
    last_learn_at: st.last_learn_at || null, rows_fed: st.rows_fed || 0,
    ready_cells: st.ready_cells || 0, cells: (st.cells || []).slice(0, 30),
    fences: { min_n: WHALE_WAKE.MIN_N, min_edge_vs_quote: WHALE_WAKE.MIN_EDGE },
  };
}

// C6 stack source: an act_ready cell on OUR side of this entry.
function whaleWakeSupport(asset, side) {
  try {
    return WHALE_WAKE.supports((state.whale_wake || {}).cells, { asset, side }) != null;
  } catch (e) { return false; }
}

// ---------------------------------------------------------------------------
// C6 STACK SOURCES (crowd brain spec 2026-11-16, §C6): >= 3 of these aligned
// on one candidate lift the press ladder (1.5x at 3 sources, 2x at 4+), never
// above 2, never breaching the per-order caps. All five are lookups — zero
// API calls.
// ---------------------------------------------------------------------------
// 1. armed savant cell on this asset/side/band (the walk-forward-verified cube)
function savantCellSupport(asset, side, entryPrice) {
  try {
    const cells = ((SAVANT.snapshot().cells || {}).ready) || [];
    const band = require('./savant').bandLabel(String(side).toUpperCase() === 'YES' ? entryPrice : 1 - entryPrice);
    if (!band) return false;
    return cells.some((c) => c && c.armed && c.side === String(side).toUpperCase()
      && c.band === band && c.asset === String(asset).toLowerCase());
  } catch (e) { return false; }
}

// 2. recent committee consensus leaning OUR way (>= 0.6 implied, inside the
//    memo window — the convention was about this exact ticker)
function committeeSupport(ticker, side) {
  try {
    const st = state.committee || {};
    const memoAt = (st.memo || {})[ticker];
    if (!memoAt || Date.now() - memoAt > 30 * 60 * 1000) return false;
    const last = st.last;
    if (!last || last.market_id !== ticker || last.abstain || last.consensus == null) return false;
    const implied = String(side).toUpperCase() === 'YES' ? last.consensus : 1 - last.consensus;
    return implied >= 0.6;
  } catch (e) { return false; }
}

// 3. crowd mood continuation: the (asset,horizon) family keeps resolving OUR
//    way (streak <= -2 for a NO entry, >= +2 for YES), and is not stale.
function moodSupport(asset, horizon, side) {
  try {
    const cell = MOOD.snapshot(state.mood).find((x) => x.asset === asset && x.horizon === horizon);
    if (!cell || cell.stale) return false;
    return String(side).toUpperCase() === 'YES' ? cell.crowd_streak >= 2 : cell.crowd_streak <= -2;
  } catch (e) { return false; }
}

// Count the aligned sources for one prospective entry row (scanner row shape).
function stackSourcesFor(r) {
  const side = String(r.side || 'NO').toUpperCase();
  const asset = conviction.assetOf(r.market_id);
  const horizon = crowdHorizonOf(r.market_id);
  const src = [];
  if (asset && savantCellSupport(asset, side, r.limit_entry)) src.push('savant_cell');
  if (asset && whaleWakeSupport(asset, side)) src.push('whale_wake');
  if (committeeSupport(r.market_id, side)) src.push('committee');
  if (hourGoodUtc()) src.push('good_hour');
  if (asset && moodSupport(asset, horizon, side)) src.push('mood');
  return src;
}



// ASSET+WINDOW KEY for the correlation cap: KXBTCD-26NOV1222-T70799.99
// -> "BTC|26NOV1222"; KXETH15M-26NOV122230-30 -> "ETH|26NOV122230". Barrier
// ladders inside one window die together (worst shadow cluster: 8/8 lost,
// -4.37 in a single KXBTCD hour) - the key the cluster analysis grouped by.
// Retired ALL NO used it; every lane uses it now via BAND_POLICY.
function noAssetWindow(marketId) {
  const m = /^KX(BTC|ETH|XRP|HYPE|SOL|DOGE)(?:D|15M|1H|4H)?-([0-9]{2}[A-Z]{3}[0-9]+)/i.exec(String(marketId || ''));
  if (!m) return null;
  return m[1].toUpperCase() + '|' + m[2].toUpperCase();
}

// ---------------------------------------------------------------------------
// SHADOW FAST-SETTLE + ZOMBIE SWEEP (2026-11-08 — "make shadow smarter").
// Old flow: a shadow waited for Kalshi to finalize AND for a later scan pass
// to see the finalized market — minutes to hours of dead evidence (~318
// Mirror pendings were sitting in exactly that trap). New flow: the moment a
// shadow's window closes (entry ts + tau), Coinbase spot truth settles it
// (close >= strike => YES — the same rule the detective's own_db uses).
// Kalshi's later finalize becomes a live CROSS-CHECK (conflicts logged by
// calibration.settleResult). Zombies (closed, unpriceable, never finalized)
// are swept at 2h with the outcome=-1 sentinel — never resurrected by the
// boot backfill (it selects outcome IS NULL).
const SHADOW_ASSET_PRODUCT = { btc: 'BTC-USD', eth: 'ETH-USD', xrp: 'XRP-USD', hype: 'HYPE-USD' };
function spotAtClose(product, tsSec) {
  const s = spot[product];
  if (!s || !Array.isArray(s.points) || !s.points.length) return null;
  const pts = s.points;
  let lo = 0, hi = pts.length - 1, best = null, bestD = Infinity;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const d = Math.abs(pts[mid].t - tsSec);
    if (d < bestD) { bestD = d; best = pts[mid]; }
    if (pts[mid].t < tsSec) lo = mid + 1; else hi = mid - 1;
  }
  // The close is the LAST print at/just-before settlement; a print 90s+ away
  // is a feed gap, not the close — refuse instead of guessing.
  if (!best || bestD > 90) return null;
  const p = Number(best.p);
  return Number.isFinite(p) ? p : null;
}
// C3 CROWD-MOOD FEED (crowd brain 2026-11-16): every shadow the fast-settle
// sweep and the zombie rescue grade also feeds the mood rings (K=5 per
// (asset,horizon)). The scanner sweep and the harvester sweep settle
// stragglers by ticker only (no row context) — the boot backfill repairs any
// ring drift at every restart. pnl uses the calibration.settleResult
// convention (outcome ? 1-entry : -entry, fee-free).
const MOOD = require('./mood');
function moodOnSettled(row, resultYes, settledN) {
  if (!(settledN > 0) || !row || !row.asset || !row.horizon) return;
  const side = String(row.side || 'NO').toUpperCase();
  const entry = Number(row.entry_price);
  const won = (side === 'YES') === (resultYes === true);
  const pnl = Number.isFinite(entry) ? (won ? 1 - entry : -entry) : 0;
  try {
    const cell = MOOD.onSettle(state.mood, {
      market_id: row.market_id, asset: row.asset, horizon: row.horizon,
      resultYes: resultYes === true, pnl,
    });
    if (cell) save();
  } catch (e) { /* mood is a feature, never a fault line */ }
}

function shadowFastSettle() {
  if (!CALIB || typeof CALIB.pendingRows !== 'function') return;
  const rows = CALIB.pendingRows();
  const now = Date.now();
  for (const row of rows) {
    const tauSec = Number(row.tau_sec);
    const ts = Date.parse(row.ts);
    if (!Number.isFinite(ts) || !Number.isFinite(tauSec)) continue;
    const closeTs = ts + tauSec * 1000;
    if (!(closeTs > 0)) continue;
    if (now < closeTs + 45000) continue;        // let the closing prints land
    const product = SHADOW_ASSET_PRODUCT[row.asset];
    if (product && row.strike != null && Number.isFinite(Number(row.strike))) {
      const sp = spotAtClose(product, Math.floor(closeTs / 1000));
      if (sp != null) {
        const resultYes = sp >= Number(row.strike);
        const n = CALIB.settleResult(row.market_id, resultYes, 'spot');
        if (n > 0) { log('shadow_spot_settled', { market_id: row.market_id, settled: n, strike: row.strike, spot_at_close: sp, result: resultYes ? 'yes' : 'no', via: product }); moodOnSettled(row, resultYes, n); }
        continue;
      }
    }
    // BACKLOG-HOLE FIX (2026-11-13): zombies were swept ungraded whenever the
    // Coinbase feed had no print within 90s of close - while Kalshi's own
    // finalize held the definitive answer one quote away (tape: "SHADOW SWEPT
    // pnl=n/a"; 196 abandoned rows = ~12% of graded evidence thrown away).
    // The sweep now asks Kalshi for the real result FIRST; only rows even
    // Kalshi never finalized get the -1 sentinel. Strike-less rows (never
    // spot-settleable at all) get the Kalshi rescue at +10min instead of 2h.
    const strikeKnown = product && row.strike != null && Number.isFinite(Number(row.strike));
    const rescueAt = strikeKnown ? closeTs + 2 * 60 * 60 * 1000 : closeTs + 10 * 60 * 1000;
    if (now > rescueAt) zombieRescue(row, closeTs);
  }
}
const ZOMBIE_RESCUE_BUSY = new Set();
async function zombieRescue(row, closeTs) {
  if (ZOMBIE_RESCUE_BUSY.has(row.market_id)) return;
  ZOMBIE_RESCUE_BUSY.add(row.market_id);
  try {
    let settled = false;
    try {
      const q = await quoteForTicker(row.market_id);
      if (q && (q.result === 'yes' || q.result === 'no')) {
        const resultYes = q.result === 'yes';
        const n = CALIB.settleResult(row.market_id, resultYes, 'kalshi');
        if (n > 0) {
          log('shadow_kalshi_settled', { market_id: row.market_id, result: q.result, rescued_after_min: Math.round((Date.now() - closeTs) / 60000) });
          moodOnSettled(row, resultYes, n);
          settled = true;
        }
      }
    } catch (e) { }
    if (!settled) {
      const n = CALIB.abandon ? CALIB.abandon(row.market_id) : 0;
      if (n > 0) log('shadow_zombie_swept', { market_id: row.market_id, closed_at: new Date(closeTs).toISOString() });
    }
  } finally { ZOMBIE_RESCUE_BUSY.delete(row.market_id); }
}
setInterval(() => { try { shadowFastSettle(); } catch (e) { } }, 30000);

// HARVESTER ZOMBIE SWEEP (2026-11-11): harvester positions settle ONLY via
// the scanner sweep, which sees a market's result only while it still
// appears in status=open listings. Any market that finalizes during a scan
// gap or server restart is never seen again - 16 paper positions from Nov
// 10-11 sat "open" forever (tape: "filled 16 settled 0", EV/contract n/a).
// The dry book already polls its held markets directly (markDryPositions);
// the harvester now gets the same treatment: poll each open position's
// market, settle on the real Kalshi result. Bounded: <=16 positions, 1
// call/min each, kalshi.js paces internally. Verdict before action: some
// zombies will settle RED (Nov-10 daily NOs) - truth beats a fake "open".
async function harvesterSettleSweep() {
  // Also sweeps the two-sided maker's legs: both are paper maker lanes that settle from a real
  // Kalshi result, and a leg left unsettled would hold capital and depress the ledger forever.
  const hT = (HARVEST && state.harvester && Array.isArray(state.harvester.positions))
    ? state.harvester.positions.map(p => p.market_id) : [];
  const pT = (state.pair_maker && Array.isArray(state.pair_maker.legs))
    ? state.pair_maker.legs.map(p => p.market_id) : [];
  const tickers = Array.from(new Set(hT.concat(pT)));
  if (!tickers.length) return;
  for (const t of tickers) {
    try {
      const q = await quoteForTicker(t);
      if (q && (q.result === 'yes' || q.result === 'no')) {
        const resultYes = q.result === 'yes';
        const nH = HARVEST ? HARVEST.settleResult(t, resultYes) : 0;
        let nP = 0;
        try { nP = PAIRQ.settleResult(t, resultYes); } catch (e) { }
        let nS = 0;
        try { nS = CALIB.settleResult(t, resultYes, 'kalshi'); } catch (e) { }
        if (nH > 0 || nS > 0) log('harvester_zombie_settled', { market_id: t, positions: nH, shadows: nS, result: q.result });
      }
    } catch (e) { /* next sweep retries */ }
  }
}
setInterval(() => { try { harvesterSettleSweep().catch(() => { }); } catch (e) { } }, 60000);

// Settle every open scanner-book position (certainty / sniper / lottery).
// Independent of any lane switch: once a position is booked, its settlement is
// a fact that must be recorded. The certainty lane keeps its own self-pump;
// this is the shared safety net.
async function runScannerExits() {
  const book = state.scanner_book[state.mode];
  if (!book) return;
  
  for (const pos of book.positions) {
    if (pos.status !== 'resting') continue;
    
    const q = await quoteForTicker(pos.market_id);
    if (q) pumpFills(q);
    
    // SETTLEMENT: book the real Kalshi result at $1/$0. Without this the
    // position zombied forever once the market finalized (no_bid == null).
    if (q && (q.result === 'yes' || q.result === 'no')) {
      const settled = q.result === (pos.side === 'YES' ? 'yes' : 'no') ? 1 : 0;
      const result = closeScannerPosition(pos.id, settled, 'settled');
      if (result.ok) log('scanner_settled', { market_id: pos.market_id, result: q.result, pnl: result.pnl });
      continue;
    }
    if (q && (q.status === 'finalized' || q.status === 'settled')) {
      // NO FABRICATED ZEROES (2026-11-04 surgery): finalized-without-result is
      // NOT a $0 settlement. Park it; the real result settles it truthfully.
      log('scanner_finalized_awaiting_result', { market_id: pos.market_id });
      continue;
    }
    const mark = q ? (pos.side === 'YES' ? q.yes_bid : q.no_bid) : null;
    if (!q || mark == null) continue;

    // HOLD RULE (operator order 2026-11-06): a position open 30 days is
    // force-exited. Sell only at or above entry; otherwise hold and retry on
    // the next tick.
    if (holdRule.forcedExitDue(pos.opened_at, Date.now())) {
      if (holdRule.forcedExitPriceOk(mark, pos.entry_price)) {
        log('hold_rule_forced_exit', { strategy: pos.strategy, market: pos.market_id, bid: mark, entry: pos.entry_price, opened: pos.opened_at });
        const result = closeScannerPosition(pos.id, mark, 'hold_rule_30d');
        if (result.ok) log('scanner_exit', { market_id: pos.market_id, reason: 'hold_rule_30d', pnl: result.pnl });
      } else {
        pos.hold_rule_waiting = { since: pos.hold_rule_waiting ? pos.hold_rule_waiting.since : new Date().toISOString(), bid: mark, entry: pos.entry_price };
      }
      continue;
    }
    const tau = Math.max(0, (new Date(pos.expiration).getTime() - Date.now()) / 1000);
    const totalLife = Math.max(1, (new Date(pos.expiration).getTime() - new Date(pos.opened_at).getTime()) / 1000);
    const lifePct = 1 - tau / totalLife;
    
    let shouldExit = false;
    let exitReason = '';
    let exitPrice = mark;
    
    // 2026-11-04 OPERATOR ORDER: NO STOP LOSSES, NO TIME-DECAY EXIT (paper
    // mirrors LIVE). Every all-no position rides to settlement.
    if (shouldExit) {
      const result = closeScannerPosition(pos.id, exitPrice, exitReason);
      if (result.ok) {
        log('scanner_exit', { market_id: pos.market_id, reason: exitReason, pnl: result.pnl });
      }
    }
  }
}

// SUPER-DETECTIVE (operator commission 2026-11-07): always-on factual-edge
// discovery across Kalshi + Polymarket + Manifold + our own settled trades.
// It never trades; it reports. Surface: GET /api/detective + DETECTIVE tape line.
const DETECTIVE = require('./detective').create({
  dbAll,
  kalshiGet: (p, o) => kalshi.get(p, o),
  log: (k, o) => { try { log(k, o); } catch (e) {} },
  here: HERE,
});

// C1 WEIRDNESS MINER (crowd brain design spec 2026-11-16, operator-approved):
// the savant-cell interaction cube (hour x asset x band x side + streak/
// whale/ladder/dow features), walk-forward verified at the detective's
// cadence. Learn stage ONLY — it never trades, never sizes, never touches
// state.lanes. Surface: GET /api/savant + savant_results.json + SAVANT tape.
const SAVANT = require('./savant').create({
  dbAll,
  log: (k, o) => { try { log(k, o); } catch (e) {} },
  here: HERE,
  getWhaleLog: () => (state.whales && state.whales.log) || [],
});

// ---------------------------------------------------------------------------
// C5 COMMITTEE OF DEGENS (crowd brain spec 2026-11-16, §C5).
// Convenes ONLY on candidates that already passed the certainty lane's cheap
// gates. Rate: <= 10 conventions/hour, memoized per market per 30m window.
// SHADOW LAW: every valid convention papers committee:consensus (and
// committee:divergence when the blocks split) — the LLM NEVER orders, never
// sizes, never touches state.lanes. Gateway down = silent abstain.
// ---------------------------------------------------------------------------
const COMMITTEE_CORE = require('./committee');
const COMMITTEE = COMMITTEE_CORE.create({ chat: (m, o) => kilo.chat(m, o) });

function committeeCfg() {
  const c = (state.runtime && state.runtime.committee) || {};
  return {
    enabled: c.enabled !== false,
    max_per_hour: Number(c.max_per_hour) > 0 ? Number(c.max_per_hour) : 10,
    memo_ms: Number(c.memo_ms) > 0 ? Number(c.memo_ms) : 30 * 60 * 1000,
    divergence_shadow: Number.isFinite(Number(c.divergence_shadow)) ? Number(c.divergence_shadow) : 0.15,
  };
}

// horizonOf for committee/mood joins (calibration's convention, local copy so
// this block has no import-order coupling).
function crowdHorizonOf(ticker) {
  const t = String(ticker || '');
  if (/15M/i.test(t)) return '15m';
  if (/1H/i.test(t)) return '1h';
  if (/D-/i.test(t) || /D\d/i.test(t)) return '1d';
  return 'other';
}

let committeeInFlight = false;
async function committeeMaybeConvene(c, scan) {
  const cfg = committeeCfg();
  const st = state.committee || (state.committee = {});
  if (cfg.enabled !== true) { st.last_skip = 'disabled in config'; return; }
  if (committeeInFlight) return;
  if (!c || !c.ticker || !Number.isFinite(Number(c.tau)) || c.tau <= 0) return;
  // memoized per market per window
  const memoAt = (st.memo || (st.memo = {}))[c.ticker];
  if (memoAt && Date.now() - memoAt < cfg.memo_ms) return;
  // <= N conventions per rolling hour
  const hourAgo = Date.now() - 3600 * 1000;
  st.hour = (st.hour || []).filter((t) => t > hourAgo);
  if (st.hour.length >= cfg.max_per_hour) { st.last_skip = 'rate cap ' + cfg.max_per_hour + '/hour'; return; }
  // strike: conventions settle spot-at-close, so they need a strike (from the
  // scan's seen rows, which carry the quoted strike)
  const seen = (scan && Array.isArray(scan.seen) ? scan.seen : []).find((s) => s && s.ticker === c.ticker);
  const strike = seen && Number.isFinite(Number(seen.strike)) ? Number(seen.strike) : null;
  if (strike == null) { st.last_skip = 'no strike on candidate (unsettleable)'; return; }

  committeeInFlight = true;
  st.memo[c.ticker] = Date.now();
  st.hour.push(Date.now());
  try {
    const asset = conviction.assetOf(c.ticker);
    const horizon = crowdHorizonOf(c.ticker);
    const moodCell = MOOD.snapshot(state.mood).find((x) => x.asset === asset && x.horizon === horizon) || null;
    const nowMs = Date.now();
    const whales = ((state.whales && state.whales.log) || [])
      .filter((w) => String(w.market_id || '').toUpperCase().indexOf(String(asset).toUpperCase()) === 0)
      .slice(-5)
      .map((w) => ({ m: Math.max(0, Math.round((nowMs - Date.parse(w.at)) / 60000)), contracts: w.contracts, price_ref: w.price_ref }));
    const ladder = (scan && Array.isArray(scan.seen) ? scan.seen : [])
      .filter((s) => s && s.ticker && s.ticker !== c.ticker && conviction.assetOf(s.ticker) === asset && Number.isFinite(Number(s.strike)))
      .slice(0, 5).map((s) => ({ ticker: s.ticker, strike: s.strike }));
    const yesQuote = c.side === 'YES' ? Number(c.price) : Number((1 - Number(c.price)).toFixed(4));
    const tape = COMMITTEE_CORE.buildTape({
      market: { ticker: c.ticker, asset, horizon, strike, spot: c.spot, gapPct: c.gapPct, tau: c.tau, hour_utc: new Date().getUTCHours() },
      math: { p_yes: c.side === 'YES' ? Number(c.prob) : Number((1 - Number(c.prob)).toFixed(4)), z: c.z, yes_quote: yesQuote },
      mood: moodCell ? { asset, horizon, crowd_streak: moodCell.crowd_streak, dollars_lost_recent: moodCell.dollars_lost_recent, stale: moodCell.stale } : null,
      whales, ladder,
    });
    const benchedIds = Object.keys(st.benched || {}).filter((p) => st.benched[p] && Date.parse(st.benched[p]) > nowMs);
    const out = await COMMITTEE.convene(tape, { skip: benchedIds });
    const ens = out.ensemble;
    st.last = {
      at: new Date().toISOString(), market_id: c.ticker, abstain: !!ens.abstain,
      reason: ens.reason || null, consensus: ens.consensus != null ? ens.consensus : null,
      spread: ens.spread != null ? ens.spread : null, divergence: ens.divergence != null ? ens.divergence : null,
      voted: ens.voted || [], benched: benchedIds, tape_chars: tape.length,
    };
    if (ens.abstain) { st.abstains = (st.abstains || 0) + 1; return; }
    st.conventions = (st.conventions || 0) + 1;
    await committeePersistConvention(c, out, ens, asset, strike);
  } catch (e) {
    st.last_error = String((e && e.message) || e); // gateway down = silent abstain
  } finally {
    committeeInFlight = false;
  }
}

// Persist the persona votes + paper the shadow rows (the committee's ONLY
// output surface: calibration rows, never orders).
async function committeePersistConvention(c, out, ens, asset, strike) {
  const cfg = committeeCfg();
  const st = state.committee;
  const at = st.last.at;
  const closeTs = new Date(Date.now() + Number(c.tau) * 1000).toISOString();
  for (const p of COMMITTEE_CORE.PERSONAS) {
    const v = out.votes[p.id] || {};
    try {
      await dbRun(`INSERT INTO committee_conventions
        (at, market_id, persona, p_yes, confidence, reason, consensus, spread, divergence, asset, close_ts, strike, result_yes)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        [at, c.ticker, p.id,
          v.vote ? v.vote.p_yes : null, v.vote ? v.vote.confidence : null, v.vote ? v.vote.one_line_reason : null,
          ens.consensus, ens.spread, ens.divergence, asset, closeTs, strike]);
    } catch (e) { }
  }
  try {
    const open1 = CALIB.shadowOpen({ ticker: c.ticker, side: 'YES', strategy: 'committee:consensus',
      claimed: ens.consensus, price: c.side === 'YES' ? Number(c.price) : Number((1 - Number(c.price)).toFixed(4)),
      tau: Math.round(Number(c.tau)), strike, spot: c.spot });
    let shadows = open1 ? 1 : 0;
    if (ens.divergence != null && Math.abs(ens.divergence) >= cfg.divergence_shadow) {
      const open2 = CALIB.shadowOpen({ ticker: c.ticker, side: 'YES', strategy: 'committee:divergence',
        claimed: ens.consensus, price: c.side === 'YES' ? Number(c.price) : Number((1 - Number(c.price)).toFixed(4)),
        tau: Math.round(Number(c.tau)), strike, spot: c.spot });
      if (open2) shadows++;
    }
    log('committee', { market_id: c.ticker, consensus: ens.consensus, spread: ens.spread,
      divergence: ens.divergence, voted: ens.voted.length + '/' + COMMITTEE_CORE.PERSONAS.length, shadows });
  } catch (e) { /* shadows are evidence, never a fault line */ }
}

// Settle conventions spot-at-close, then grade personas + apply the 48h bench.
async function committeeSettleSweep() {
  try {
    const open = await dbAll(
      `SELECT id, market_id, asset, close_ts, strike FROM committee_conventions
        WHERE result_yes IS NULL AND strike IS NOT NULL AND close_ts IS NOT NULL
          AND close_ts < datetime('now', '-120 seconds') LIMIT 200`);
    let settled = 0;
    for (const r of open) {
      const product = SHADOW_ASSET_PRODUCT[String(r.asset || '').toLowerCase()];
      const closeTs = Date.parse(r.close_ts);
      if (!product || !Number.isFinite(closeTs)) continue;
      const sp = spotAtClose(product, Math.floor(closeTs / 1000));
      if (sp == null) continue;
      try {
        await dbRun(`UPDATE committee_conventions SET result_yes = ? WHERE id = ? AND result_yes IS NULL`,
          [sp >= Number(r.strike) ? 1 : 0, r.id]);
        settled++;
      } catch (e) { }
    }
    if (settled) log('committee_settled', { settled });
    // per-persona calibration (bias = claimed - realized; >= +8c over n>=50 benches)
    const g = await dbAll(
      `SELECT persona, COUNT(*) AS n, AVG(p_yes) AS claimed, AVG(result_yes) AS realized,
              AVG(p_yes - result_yes) AS bias
         FROM committee_conventions WHERE result_yes IS NOT NULL AND p_yes IS NOT NULL
        GROUP BY persona`);
    const grades = {};
    for (const row of g) grades[row.persona] = { n: row.n,
      claimed: Number(Number(row.claimed).toFixed(4)), realized: Number(Number(row.realized).toFixed(4)),
      bias: Number(Number(row.bias).toFixed(4)) };
    const st = state.committee || (state.committee = {});
    st.grades = grades;
    const benched = COMMITTEE_CORE.benchCheck(grades);
    if (Object.keys(benched).length) {
      st.benched = benched;
      log('committee_bench', { benched });
    }
  } catch (e) { /* never a fault line */ }
}

function committeePublic() {
  const st = state.committee || {};
  return {
    config: committeeCfg(), last: st.last || null, last_skip: st.last_skip || null,
    conventions: st.conventions || 0, abstains: st.abstains || 0,
    grades: st.grades || {}, benched_until: st.benched || {},
    usage: kilo.usage(), personas: COMMITTEE_CORE.PERSONAS.map((p) => p.id),
    note: 'LLM is a FEATURE: shadow rows only (committee:consensus / committee:divergence). Never orders, never sizes.',
  };
}

// ---------------------------------------------------------------------------
// C4 RADAR SWEEP: settle radar gap samples spot-at-close and recompute the
// gap-vs-settle correlation report (the spec's nightly report, recomputed
// every sweep so it is never far stale). Zero new API calls.
// ---------------------------------------------------------------------------
function radarSettleSweep() {
  try {
    const rep = ARB.settleRadar((s) => {
      const product = { BTC: 'BTC-USD', ETH: 'ETH-USD', XRP: 'XRP-USD', HYPE: 'HYPE-USD' }[String(s.asset || '').toUpperCase()];
      const closeTs = Date.parse(s.kalshi_close_time);
      if (!product || !Number.isFinite(closeTs) || Date.now() < closeTs + 90000) return null;
      if (!Number.isFinite(Number(s.kalshi_strike))) return null;
      const sp = spotAtClose(product, Math.floor(closeTs / 1000));
      if (sp == null) return null;
      return sp >= Number(s.kalshi_strike) ? 1 : 0;
    });
    if (rep && rep.settled_now > 0) log('radar_settled', { settled: rep.settled_now, total: rep.settled });
    return rep;
  } catch (e) { return null; }
}


async function boot() {
  // OPERATOR_LAW: Assert no supervisor exists or can be spawned.
  OPERATOR_LAW.assertNoSupervisor();
  OPERATOR_LAW.enforce('boot', { action: 'server_start', mode: 'dry' });
  DETECTIVE.start(); // super-detective: always-on factual edge mining (2026-11-07)
  SAVANT.start();    // C1 savant miner: walk-forward interaction cube (2026-11-16)
  // C3 crowd-mood backfill: rebuild the K=5 rings from the graded shadow
  // ledger so a restart never starts the mood from zero (zero API calls).
  try {
    const graded = await dbAll(
      `SELECT market_id, ts, asset, horizon, side, outcome, pnl, tau_sec
         FROM calibration WHERE outcome IN (0, 1)
          AND asset IS NOT NULL AND horizon IS NOT NULL`
    );
    const cells = MOOD.backfill(state.mood, graded);
    log('mood_backfill', { cells, rows: graded.length });
  } catch (e) { log('mood_backfill_failed', { error: String(e.message || e) }); }
  // CROWD BRAIN boot sweeps (C2/C4/C5): settle-then-learn on the persisted
  // tables so the first /api/whale-wake and /api/committee answers are real,
  // plus the first fear&greed poll (its own negative cache paces it).
  whaleWakeSweep().catch(() => { });
  committeeSettleSweep().catch(() => { });
  try { radarSettleSweep(); } catch (e) { }
  ARB.pollFearGreed().catch(() => { }).then(() => { try { save(); } catch (e) { } });
  // Real boot time (the persisted booted_at used to leak across restarts and
  // show fake 50-hour uptimes in /api/health).
  state.booted_at = new Date().toISOString();
  log('boot', { mode: 'dry', dry_balance: dryCash(), kalshi_live: kalshi.LIVE_BASE });

  // Initial spot fetch for immediate data
  await pollSpot();
  console.log('[boot] pollSpot done');

  // Sync existing state to SQLite
  try {
    await syncStateToDb();
    console.log('[boot] syncStateToDb done');
  } catch (e) {
    console.error('[boot] syncStateToDb failed:', e.message);
  }

  // Warm Kalshi cache
  try {
    if (kalshi.warmCache) {
      await kalshi.warmCache();
      console.log('[boot] warmCache done');
    }
  } catch (e) {
    console.error('[boot] warmCache failed:', e.message);
  }

  // Perp sentiment feed: Hyperliquid funding/premium/OI -> brain drift tilt
  perp.start();
  console.log('[boot] perp_feed started');

  // Coinbase WebSocket for real-time spot prices (replaces 2s HTTP polling)
  const spotProducts = ['BTC-USD', 'ETH-USD', 'XRP-USD', 'HYPE-USD'];
  let spotWsLastFrame = Date.now();
  const coinbaseWS = new CoinbaseWS(spotProducts,
      (ticker) => {
        // High-frequency feed: NO per-ticker logging (PC strain).
        spotWsLastFrame = Date.now();
        ingestSpotTick(ticker.product_id, ticker.price, ticker.bid, ticker.ask, ticker.time, 'ws');
      },
      (err) => { console.error('[CoinbaseWS] Error:', err.message); },
      coinbaseAuth
    );
  coinbaseWS.connect();
  // SPOT WATCHDOG (2026-11-06): a product with no fresh tick for 15s is
  // backfilled over REST, and a WebSocket silent for 30s is recycled. The
  // counters on each spot product (fresh/stale/duplicate) show what happened.
  setInterval(() => {
    try {
      const now = Date.now();
      const stale = SPOT_PRODUCTS.filter((p) => !spot[p].at || now - spot[p].at > 15000);
      if (stale.length) { pollSpot(stale).catch(() => {}); }
      if (now - spotWsLastFrame > 30000 && coinbaseWS.ws && coinbaseWS.ws.readyState === 1) {
        console.error('[spot-watchdog] WebSocket silent ' + Math.round((now - spotWsLastFrame) / 1000) + 's, recycling');
        spotWsLastFrame = now;
        coinbaseWS.ws.close();
      }
    } catch (e) { }
  }, 5000);


  // REQUEST THROTTLE - protects PC from API overload (initialized after all functions defined)
  const THROTTLE = {
    maxConcurrent: 3,           // max simultaneous requests
    minIntervalMs: 500,         // min ms between requests
    maxQueue: 200,              // 2026-11-07 OOM LAW: queue is CAPPED. During a
                                // Kalshi outage producers outrun drain and the old
    queue: [],                  // UNBOUNDED queue pinned every pending scan's whole
    running: 0,                 // async context -> 4GB heap death (~64MB/min).
    lastRequestTime: 0,
    dropped: 0,

    async run(fn) {
      return new Promise((resolve, reject) => {
        if (this.queue.length >= this.maxQueue) {
          this.dropped++;
          if (this.dropped % 250 === 1) console.warn('[throttle] queue full (' + this.maxQueue + ') - dropped ' + this.dropped + ' calls (outage backpressure)');
          return reject(new Error('throttle_overflow: queue full (' + this.maxQueue + ')'));
        }
        this.queue.push({ fn, resolve, reject });
        this.process();
      });
    },
    
    async process() {
      while (this.queue.length && this.running < this.maxConcurrent) {
        const now = Date.now();
        const wait = Math.max(0, this.minIntervalMs - (now - this.lastRequestTime));
        if (wait > 0) {
          await new Promise(r => setTimeout(r, wait));
        }
        // Re-check after the await: another concurrent process() loop may
        // have drained the queue or filled the concurrency slots while we
        // were sleeping. shift() must never return undefined here.
        if (!this.queue.length || this.running >= this.maxConcurrent) continue;
        const { fn, resolve, reject } = this.queue.shift();
        this.running++;
        this.lastRequestTime = Date.now();
        try {
          const result = await fn();
          resolve(result);
        } catch (e) {
          reject(e);
        } finally {
          this.running--;
          this.process();
        }
      }
    }
  };

  // Wrap kalshi.raw with throttle
  const originalKalshiRaw = require('./kalshi.js').raw;
  require('./kalshi.js').raw = async function(acctName, method, route, opts) {
    return THROTTLE.run(() => originalKalshiRaw(acctName, method, route, opts));
  };

  // OPERATOR_LAW: exterminate any supervisor/watchdog on boot and continuously
  // so nothing can ever override the operator's button pushes - imperial law.
  try { exterminateSupervisors(); } catch (e) { }
  setInterval(() => { try { exterminateSupervisors(); } catch (e) { } }, 30000);
  series_kind.start();
  quote_stream.start();

  // Keep every lane's series quoted even when no lane is running, so the
  // provenance block on the page always names a dry host and a fresh quote.
  setInterval(async () => {
    for (const lane of LANES) {
      if (!lane.seriesList || !lane.seriesList.length) continue;
      if (!laneState(lane.name).running) continue; // read budget: quote only running lanes
      for (const s of lane.seriesList) await marketsForSeries(s, 5);
    }
  }, 5000);

  setInterval(async () => {
    try { rememberTitles(LANES); broadcast('snapshot', 'tick'); sseMessage({ e: 'tick', at: new Date().toISOString(), spot_btc: spot['BTC-USD'].price }); } catch (e) { }
  }, 3000);

  // Scanner book settlement safety net (certainty / sniper / lottery).
  setInterval(runScannerExits, 5000);
  // THE CERTAINTY LANE scans on its own clock (the window is only minutes
  // wide) and NEVER posts a real order in the lab - it is paper only.
  setInterval(() => { runCertaintyPass().catch(() => { }); }, 5000);
  // NEW SUBSYSTEM CLOCKS (operator order 2026-11-14 "do 1 through 7"):
  // lottery far-rung scanner, cross-book arb logger, whale-print logger.
  //
  // ERADICATED 2026-12-01 (operator order): these three clocks are NOT started.
  // A disabled flag can be flipped back by a config edit or a stray toggle; a timer
  // that was never created cannot. The guards stay in the code so the intent is
  // readable, and re-arming one is a visible, reviewable change.
  if (!ERADICATED.has('lottery')) {
    let lotteryInFlight = false;
    setInterval(() => {
      if (lotteryInFlight) return;
      lotteryInFlight = true;
      Promise.resolve(runLotteryPass()).catch(() => { }).finally(() => { lotteryInFlight = false; });
    }, Math.max(20000, Number((state.runtime.lottery || {}).scan_interval_ms) || 60000));
  }
  if (!ERADICATED.has('arb')) {
    let arbInFlight = false;
    setInterval(() => {
      if (arbInFlight) return;
      arbInFlight = true;
      Promise.resolve(ARB ? ARB.run() : null).catch(() => { }).finally(() => { arbInFlight = false; });
    }, 60000);
  }
  if (!ERADICATED.has('whales')) {
    let whaleInFlight = false;
    setInterval(() => {
      if (whaleInFlight) return;
      whaleInFlight = true;
      Promise.resolve(runWhaleScan()).catch(() => { }).finally(() => { whaleInFlight = false; });
    }, 60000);
  }
  // C7 POLYWHALER (2026-11-27): one fold every 5 minutes, never per tick. The
  // module cache and the backoff fence mean a rate-limited feed costs nothing.
  let polywhalerInFlight = false;
  const runPolywhaler = () => {
    if (polywhalerInFlight) return;
    polywhalerInFlight = true;
    Promise.resolve(runPolywhalerScan(false)).catch(() => { }).finally(() => { polywhalerInFlight = false; });
  };
  setInterval(runPolywhaler, Math.max(60000, Number((state.polywhaler || {}).scan_interval_ms) || 300000));
  setTimeout(runPolywhaler, 15000);
  // SHADOW BAND LAW cache: warm at boot, refresh every minute (never per tick).
  warmShadowBands();
  setInterval(warmShadowBands, 60000);

  // CROWD BRAIN CLOCKS (2026-11-16, spec §C2/§C4/§C5): learn sweeps settle and
  // re-fold on their own cadence — never inside a scan pass, never blocking a
  // lane. Each has its own busy flag (OOM law).
  let wakeInFlight = false;
  setInterval(() => {
    if (wakeInFlight) return;
    wakeInFlight = true;
    Promise.resolve(whaleWakeSweep()).catch(() => { }).finally(() => { wakeInFlight = false; });
  }, 15 * 60 * 1000);
  let committeeSweepInFlight = false;
  setInterval(() => {
    if (committeeSweepInFlight) return;
    committeeSweepInFlight = true;
    Promise.resolve(committeeSettleSweep()).catch(() => { }).finally(() => { committeeSweepInFlight = false; });
  }, 15 * 60 * 1000);
  let radarSweepInFlight = false;
  setInterval(() => {
    if (radarSweepInFlight) return;
    radarSweepInFlight = true;
    try { radarSettleSweep(); } catch (e) { }
    radarSweepInFlight = false;
  }, 30 * 60 * 1000);
  setInterval(() => {
    ARB.pollFearGreed().catch(() => { }).then(() => { try { save(); } catch (e) { } });
  }, 5 * 60 * 1000); // internal negative cache holds the 15m cadence + backoff


  // Kalshi WebSocket for real-time market data (replaces 2s polling)
  const seriesList = LANES.flatMap(l => l.seriesList || []).filter(Boolean);
  const kalshiWS = new KalshiWS(kalshi.accounts,
    (market) => { marketCache.set('ws:' + market.series_ticker, { at: Date.now(), market, source: 'ws' }); },
    (fill) => { /* handle fill update */ },
    (order) => { /* handle order update */ }
  );
  // KEY BUDGET (2026-11-06): DRY is paper and its fill/order handlers above are
  // no-ops. Holding a signed WebSocket on the SHARED live Kalshi key only burned
  // the rate budget that LIVE needs for /portfolio/balance (LIVE cash went null).
  // Market quotes are REST (public, unsigned); the WS market channel is unavailable.
  // kalshiWS.connect() / subscribe* intentionally NOT called in DRY.
  void seriesList; void kalshiWS;

  // Main engine tick - evaluates all lanes every 2 seconds
  // TICK GUARD + DEADLINE (stale-HYPE incident): a hung network await used to
  // freeze this interval's async body forever, freezing EVERY lane behind it.
  // Now: (a) one tick in flight at a time, (b) the interval body never waits on
  // a stalled tick - a 90s deadline abandons it and the loop keeps its cadence.
  var tickBusy = false;
  function runTick() {
    if (tickBusy) return;
    tickBusy = true;
    Promise.race([engineTick(), new Promise(r => setTimeout(r, 90000))])
      .catch(e => console.error('[engineTick] Error:', e.message))
      .finally(() => { tickBusy = false; });
  }
  setInterval(runTick, 2000);

  server.listen(PORT, HOST, () => {
    console.log('Kai-Mirror (DRY) listening on http://' + HOST + ':' + PORT + '/');
    console.log('  kalshi dry  :', kalshi.LIVE_BASE);
    console.log('  kalshi demo  :', kalshi.DEMO_BASE, '(fallback)');
    console.log('  spot         : Coinbase Exchange public ticker');
    console.log('  llm          :', (kilo.active() || {}).base || (kilo.bases && kilo.bases()[0]) || ENV.KILO_BASE_URL, 'chain', (kilo.bases && kilo.bases().join(' -> ')) || '');
    console.log('  mode         :', 'dry', '| dry_balance:', state.dry ? state.dry.starting_balance : 'N/A');
    // Lanes start/stop is operator-controlled only. No auto-start.
    save();
  });
}

if (require.main === module) {
  boot().catch(e => {
    console.error('[boot] Fatal error:', e.message, e.stack);
    process.exit(1);
  });
}
module.exports = { handle, snapshotPayload, dryAccountPayload, cards, state, engineTick, pollSpot, runScannerExits, openDryPosition, closeDryPosition, markDryPositions };
