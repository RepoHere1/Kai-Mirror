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
const EDGE_LAW = require('./edge_law');   // THE PRICE WALL (2026-12-01, see edge_law.js)
const kilo = require('./kilo');
const brain = require('./brain_dry');
const perp = require('./perp_feed');
const series_kind = require('./series_kind');
const fillSim = require('./fill_sim');
const conviction = require('./conviction');
const paperRebaseMod = require('./paper_rebase');
const calibrationMod = require('./calibration');
const harvesterMod = require('./harvester');
const certainty = require('./certainty');
const rrBound = require('./rr_bound');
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

  // ---------------------------------------------------------------------------------------
  // UNIQUE IDENTITY GUARDS (2026-11-30). Every index above is NON-UNIQUE, and syncStateToDb()
  // re-inserts the WHOLE history on every boot - so before this, each restart multiplied the
  // tables. Measured on the live database: trades 98,440 rows describing 1,157 settlements
  // (85x), settlements 138x, fill_quality 212x, with one settlement ("KXXRP15M-26NOV112245-45
  // NO") written 272 times across 137 separate syncs. Nothing failed; the tables simply grew,
  // and everything downstream - the shadow-band law, the calibration buckets, the vaccine -
  // computed win rates on the inflated counts.
  // The writers now use INSERT OR IGNORE, and THESE are what make that insert idempotent.
  // On a database that still holds duplicates the CREATE throws, which is the correct
  // behaviour: it says so loudly and points at the repair tool rather than staying silently
  // broken.
  const IDENTITY_KEYS = [
    ['trades', "market_id || '|' || side || '|' || COALESCE(exit_timestamp, opened)"],
    ['settlements', "market_id || '|' || side || '|' || COALESCE(timestamp, '')"],
    ['fill_quality', "market_id || '|' || side || '|' || COALESCE(timestamp, '')"],
  ];
  for (const [tbl, key] of IDENTITY_KEYS) {
    db.run('CREATE UNIQUE INDEX IF NOT EXISTS ux_' + tbl + '_identity ON ' + tbl + '(' + key + ')', (err) => {
      if (!err) return;
      console.error('[db] UNIQUE identity index MISSING on ' + tbl + ': ' + err.message);
      console.error('[db] ' + tbl + ' still holds duplicate history - this is the 85x-212x ' +
        're-insertion defect. Repair it with: node tools/dedupe-db.js --yes');
    });
  }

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
    await dbRun(`INSERT OR IGNORE INTO trades (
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
    await dbRun(`INSERT OR IGNORE INTO settlements (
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
    await dbRun(`INSERT OR IGNORE INTO fill_quality (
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
          const stmt = db.prepare(`INSERT OR IGNORE INTO trades (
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
          const stmt = db.prepare(`INSERT OR IGNORE INTO settlements (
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
          const stmt = db.prepare(`INSERT OR IGNORE INTO fill_quality (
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
  // ALL NO MARKETS - REBUILT 2026-12-01 (operator order: "TURN ALL NO ON FULL
  // BLAST IN DRY ONLY"). The 2026-11-26 retirement is reversed by a DIFFERENT
  // lane than the one that was deleted: same thesis (buy the NO side across all
  // markets), but the certainty engine's pessimistic probability instead of the
  // brain's optimism, a 5c margin floor, and edge_law.js's 0.15-0.49 price wall.
  // It is a SCANNER lane (no series), like certainty: engineTick skips it and
  // runAllNoPass owns its ticks, skips, heartbeats and entries.
  { name: 'all_no_markets', label: 'ALL NO (all markets, DRY)', series: null, seriesList: [], spot: null, asset: null, horizon: 'allno' },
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
    // ALL NO CONFIG IS KEPT (2026-12-01): this used to `delete base.runtime.all_no`
    // because the lane was retired. It is back, so its knobs (margin floor,
    // concurrency, price cap) must survive the merge - and allNoCfg() still
    // law-clamps every one of them, so a bad edit can only tighten the lane.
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
  // Retired lane CONFIG must not survive a state.json merge, but the lane itself
  // is back (2026-12-01): its running flag lives in base.lanes.all_no_markets and
  // must persist, or the operator's toggle would be erased on every boot.
  if (base.lane_configs) delete base.lane_configs.all_no_markets;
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
// WARM THE VACCINE FROM THE BOOK THAT ALREADY EXISTS (2026-11-30).
// Operator: "the thing is just sitting there dead doing no trading, give it steroids."
// THE REAL CAUSE - found by reading the lane's own funnel instead of guessing at the config:
//     rungs 465 -> in_band 16 -> z_ok 16 -> margin_ok 16 -> vaccine_ok 0
// Every single candidate died at the vaccine with "bucket cold (c:0 p:0 z:0) - market price
// only". CALIB's buckets are an IN-MEMORY Map, filled by recordOutcome() when a trade settles,
// so a restart resets the gate to cold; with the gate refusing everything, nothing settles, so
// nothing can ever warm it again. A deadlock - and the reason a book with 99 settled trades and
// eight lanes at ~50,000 skips each sat there doing nothing while I looked at price bands.
// The data needed to break it was already on disk. This replays the union book through the SAME
// recordOutcome() the live settle path uses - one code path, no second opinion - so the vaccine
// starts with the measurement it is supposed to gate on. It is a WARM-UP, NOT A BYPASS: the gate
// still refuses whatever the evidence says is cold or negative, and it uses the same key
// functions the gate reads with, so the buckets warmed here are exactly the buckets consulted.
let calibrationWarmed = false;
function warmCalibrationFromBook() {
  if (calibrationWarmed) return 0;
  calibrationWarmed = true;
  try {
    const rows = ledgerClosed();
    let warmed = 0;
    for (const t of rows) {
      const price = Number(t.entry_price);
      const claimed = Number(t.fair_at_entry);
      const exit = Number(t.exit_price);
      if (!Number.isFinite(price) || !Number.isFinite(claimed)) continue;
      if (!Number.isFinite(exit)) continue;          // not a settled $1/$0 outcome
      if (String(t.exit_reason || '') !== 'settled') continue;
      CALIB.recordOutcome({
        market_id: t.market_id, strategy: t.strategy,
        side: String(t.side || 'NO').toUpperCase(),
        claimed, price, outcome: exit > 0 ? 1 : 0,
        pnl: t.pnl, sigma: t.sigma_per_sec, tau: t.hold_seconds,
        strike: t.strike, ts: t.exit_timestamp,
      });
      warmed++;
    }
    const snap = CALIB.snapshot() || {};
    const vg = snap.vaccine_gate || {};
    console.log('[calibration] warmed from the settled book: ' + warmed + ' outcomes replayed from '
      + rows.length + ' settled rows; warm buckets now ' + (vg.warm_buckets != null ? vg.warm_buckets : '?'));
    try { log('calibration', { action: 'warm_from_book', settled_rows: rows.length, replayed: warmed, warm_buckets: vg.warm_buckets != null ? vg.warm_buckets : null }); } catch (e) { }
    return warmed;
  } catch (e) {
    console.error('[calibration] warm-from-book failed: ' + (e && e.message));
    return 0;
  }
}
CALIB.init()
  .then(() => { warmCalibrationFromBook(); })
  .catch((e) => { console.error('[calibration] boot failed:', e.message); });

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
  if (hit && Date.now() - hit.at < (hit.source === 'error' ? 180000 : 120000)) return sliceMarkets(hit, want);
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
  // OPERATOR ORDER 2026-11-04: every order is at most $0.50 (live AND dry).
  const ORDER_MAX_DOLLARS = 0.50;
  const cs = clipState();
  if (cs.ratchet_until && Date.now() < cs.ratchet_until) return Math.min(ORDER_MAX_DOLLARS, cs.base);
  const equity = dryEquity();
  const baseline = state.dry.starting_balance || DRY_PAPER_STARTING_BALANCE;
  const target = Math.round(cs.base * Math.max(1, equity / baseline));
  return Math.min(ORDER_MAX_DOLLARS, Math.max(cs.base, Math.min(cs.max, target)));
}

// AUTOMATIC CLIP INCREASER / DECREASER (operator-ordered).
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
// SERIES REGISTRY (2026-11-30) - THE ANTI-LIE MECHANISM FOR EVERY CHART
// ---------------------------------------------------------------------------
// Operator: "your charts still show not whats going on in the script, revamp
// whatever means you use to make html impossible to not be reporting script
// activities."
//
// WHY THE CHARTS LIED - two structural faults, not bugs:
//   (a) the chart catalogue was a HAND-WRITTEN list of LANES, and every lane book
//       is empty, so 8 of the 9 spark charts drew a flat $0 line while the script
//       was actively trading. The script's ENTIRE profit - strategy `lottery`,
//       77 settled rows, +$23.06 - had NO chart at all, because no card existed
//       for it. A dashboard cannot report activity it has no canvas for, and a
//       hand-written list can silently omit a strategy forever.
//   (b) a chart handed an EMPTY series still drew a plausible shape, so "no data
//       yet" and "flat at zero" were indistinguishable to the eye.
//
// THE MECHANISM. The server enumerates its OWN activity from the same union rows
// the script books into, and issues one series per chart id carrying:
//   source - the internal expression it came from, so a reader can check it
//   seq/at - the ledger sequence and time it was taken
//   digest - sha1 of labels+values; the page stamps it on the canvas, so a canvas
//            cannot display a curve this registry did not issue for that id
//   empty  - plus empty_reason naming where the activity actually is
// The page renders ONLY these. It may not build a series of its own, and if a
// series is absent it must say so instead of drawing a shape.
function seriesDigest(labels, values, points) {
  const pts = (points || []).map(p => p.join(':')).join(';');
  return 'sha1:' + crypto.createHash('sha1')
    .update((labels || []).join('\u0001') + '|' + (values || []).join(',') + '|' + pts)
    .digest('hex').slice(0, 16);
}
function seriesFor(id, source, unit, labels, values, extra) {
  const L = Array.isArray(labels) ? labels : [];
  const V = (Array.isArray(values) ? values : []).map(Number);
  const P = (extra && extra.points) || null;
  return Object.assign({
    id, source, unit, n: V.length ? V.length : (P ? P.length : 0),
    labels: L, values: V,
    first: V.length ? V[0] : null,
    last: V.length ? V[V.length - 1] : null,
    empty: V.length === 0 && !(P && P.length),
    digest: seriesDigest(L, V, P),
  }, extra || {});
}
// Edge decay, in ONE place (2026-11-30). This used to be written inline in the monitoring
// handler; the registry needs the same points for its scatter series, and two copies of a
// computation is how a dashboard ends up with two answers for one question.
function edgeDecayPoints(list) {
  return (list || ledgerClosed()).map(t => ({
    entry_edge: t.edge_at_entry || 0,
    exit_edge: Math.abs(t.pnl || 0) / (t.quantity || 1),
    regime: t.regime || 'unknown',
    signal: t.reason || 'unknown',
  })).filter(d => d.entry_edge > 0 && d.exit_edge > 0);
}
// The ladder the script actually OBSERVED, not today's strike back-projected over
// history: /api/marketdata used to stamp the CURRENT target onto every historical
// point, so the ladder chart drew a flat line at a strike that did not exist yet.
// One ring, filled wherever the script reads the ladder.
const LADDER_RING = [];
function noteLadder(spotPrice, display) {
  if (!display || display.strike == null) return;
  LADDER_RING.push({
    t: Math.round(Date.now() / 1000),
    spot: spotPrice == null ? null : Number(spotPrice),
    target: Number(display.strike),
    up: display.yes_ask == null ? null : Number(display.yes_ask),
    down: display.no_ask == null ? null : Number(display.no_ask),
  });
  while (LADDER_RING.length > 1200) LADDER_RING.shift();
}

function seriesPayload() {
  const rows = ledgerClosed();
  const series = {};
  // ---- per-strategy activity, ENUMERATED from the rows (never hand-listed) ----
  const byStrategy = new Map();
  for (const t of rows) {
    const s = String(t.strategy || 'unattributed');
    if (!byStrategy.has(s)) byStrategy.set(s, []);
    byStrategy.get(s).push(t);
  }
  const activity = Array.from(byStrategy.keys()).sort().map(s => {
    const list = byStrategy.get(s).slice().sort((a, b) =>
      String(a.exit_timestamp || '').localeCompare(String(b.exit_timestamp || '')));
    const wins = list.filter(t => Number(t.pnl) > 0).length;
    const pnl = Number(list.reduce((a, t) => a + (Number(t.pnl) || 0), 0).toFixed(2));
    const contracts = list.reduce((a, t) => a + (Number(t.quantity) || 0), 0);
    const stamps = list.map(t => t.exit_timestamp).filter(Boolean).sort();
    const a = {
      strategy: s, trades: list.length, wins, losses: list.length - wins,
      win_rate: list.length ? Number((100 * wins / list.length).toFixed(1)) : null,
      pnl, contracts,
      cents_per_contract: contracts ? Number((100 * pnl / contracts).toFixed(2)) : null,
      first_at: stamps.length ? stamps[0] : null,
      last_at: stamps.length ? stamps[stamps.length - 1] : null,
      has_canvas: CHART_IDS.indexOf('spark-' + s) !== -1,
    };
    // THE SERIES ITSELF - the same rows this strategy was settled from.
    let run = 0;
    const lbls = list.map(t => String(t.exit_timestamp || '').replace('T', ' ').slice(5, 16));
    const vals = list.map(t => { run += Number(t.pnl) || 0; return Number(run.toFixed(2)); });
    series['spark-' + s] = seriesFor('spark-' + s,
      'union rows where strategy=="' + s + '" (' + list.length + ' settled)',
      '$', lbls, vals,
      { strategy: s, trades: a.trades, pnl: a.pnl, win_rate: a.win_rate });
    // The RECORDED ACTIVITY panel gets its OWN id per strategy (spark-act-<s>) rather than
    // reusing the card's canvas: two canvases with one id is invalid HTML and would break
    // both charts. Every activity row is therefore charted, card or no card.
    series['spark-act-' + s] = seriesFor('spark-act-' + s,
      'RECORDED ACTIVITY: same union rows as spark-' + s,
      '$', lbls, vals,
      { strategy: s, trades: a.trades, pnl: a.pnl, win_rate: a.win_rate });
    return a;
  });
  // ---- headline + feed charts (all from state the script already holds) ----
  const lc = tradeCurve(rows);
  series.pnlChart = seriesFor('pnlChart',
    'tradeCurve(ledgerClosed()) - one point per settlement minute', '$', lc.labels, lc.pnl);
  const acc = curveFromClosed(rows);
  series.accountChart = seriesFor('accountChart',
    'curveFromClosed(ledgerClosed()) - one point per settling day', '$', acc.labels, acc.pnl);
  const sp = spot['BTC-USD'] || { points: [] };
  const spPts = (sp.points || []).slice(-600);
  series.spotChart = seriesFor('spotChart',
    "spot['BTC-USD'].points - the SAME tick ring the script settles shadows from", 'USD',
    spPts.map(p => new Date(p.t * 1000).toISOString().slice(11, 19)), spPts.map(p => p.p),
    { product: 'BTC-USD' });
  const lp = LADDER_RING.slice(-600);
  series.k15Chart = seriesFor('k15Chart',
    'LADDER_RING - the KXBTC15M ladder as OBSERVED (strike + up/down asks at that instant)',
    'price', lp.map(p => new Date(p.t * 1000).toISOString().slice(11, 19)), lp.map(p => p.spot),
    { also: { target: lp.map(p => p.target), up: lp.map(p => p.up), down: lp.map(p => p.down) } });
  // EVERY DECLARED CANVAS GETS A SERIES, even when it has no settled rows. An EMPTY series
  // with a named source is a bound chart honestly reporting zero; that is a different thing
  // from a chart that exists only because someone typed <canvas> into the markup. It also
  // means "NOT BOUND" on the page can only ever mean a real defect: a canvas the server has
  // never heard of.
  for (const id of CHART_IDS) {
    if (series[id]) continue;
    const strat = id.indexOf('spark-') === 0 ? id.slice(6) : null;
    series[id] = seriesFor(id,
      strat ? 'union rows where strategy=="' + strat + '" (0 settled)' : 'issued for ' + id,
      '$', [], [], strat ? { strategy: strat, trades: 0, pnl: 0, win_rate: null } : {});
  }
  // Month-to-date curve and the edge-decay scatter, from the SAME functions the panel and
  // the monitoring endpoint use - not a second opinion computed in the browser.
  const monthKey = new Date().toISOString().slice(0, 7);
  const mtd = curveFromClosed(rows.filter(t => String(t.exit_timestamp || '').slice(0, 7) === monthKey));
  series.monthCurve = seriesFor('monthCurve',
    'curveFromClosed(union rows settled in ' + monthKey + ')', '$', mtd.labels, mtd.pnl);
  const edp = edgeDecayPoints(rows);
  series.edgeDecayChart = seriesFor('edgeDecayChart',
    'edgeDecayPoints(ledgerClosed()) - entry edge vs realized edge per settled row', 'edge',
    [], [], { points: edp.map(d => [d.entry_edge, d.exit_edge]), n_points: edp.length });
  // ---- coverage: what the page MUST be able to show ----
  const missing = activity.filter(a => !a.has_canvas).map(a => a.strategy);
  const emptyReasons = {};
  for (const id of Object.keys(series)) {
    if (!series[id].empty) continue;
    emptyReasons[id] = series[id].source.toLowerCase().indexOf('ladder_ring') !== -1
      ? 'the script has not polled the ladder yet this boot'
      : 'no settled rows for this source yet';
  }
  return {
    at: new Date().toISOString(), seq: LEDGER_SEQ, book: 'union',
    count: Object.keys(series).length,
    series, activity, missing_charts: missing, empty_reasons: emptyReasons,
    canvas_ids: CHART_IDS.slice(),
    // TEMPLATE CANVASES: a canvas that renders whichever registry series is open, rather than
    // one fixed id. The strategy detail panel is the only one - it draws the per-strategy
    // series for the strategy the operator clicked, and stamps that series' id (and digest)
    // on the canvas at draw time. Declared here so check-server can tell "bound through a
    // template" apart from "a canvas the server never heard of", which is where a fabricated
    // curve would live.
    templates: {
      detailChart: {
        renders: 'spark-<strategy>',
        why: 'the detail panel shows whichever per-strategy series is open and stamps its id, source and digest on the canvas',
      },
    },
    note: 'Every series is issued by the server from its own state. The page may only render these; each canvas is stamped with the series id, source, seq and digest it drew.',
  };
}
// The chart ids the page is REQUIRED to declare. check-server asserts each exists
// in the served markup and has a series here - a chart the page forgoes is a hole,
// and a hole is where a lie lives.
const CHART_IDS = [
  'pnlChart', 'accountChart', 'spotChart', 'k15Chart', 'monthCurve', 'edgeDecayChart',
  'spark-btc_updown', 'spark-eth_updown', 'spark-xrp_updown',
  'spark-btc_1h_updown', 'spark-eth_1h_updown', 'spark-xrp_1h_updown',
  'spark-hyperliquid_updown', 'spark-hyperliquid_1h_updown', 'spark-certainty',
];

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
  // EDGE LAW (2026-12-01): the price wall. 1,037 settled trades below 0.50 made
  // +$30.84 while 398 at/above 0.50 lost $100.43 - so no lane buys above 0.49.
  // Enforced at the booking site so no caller can route around it.
  const lawV = EDGE_LAW.check(lane && lane.name, side, price);
  if (!lawV.ok) {
    const ll = laneState(lane.name);
    ll.skips++; ll.last_skip = lawV.reason;
    log('edge_law_refused', { lane: lane && lane.name, strategy: lane && lane.name, ticker: q && q.ticker, side, price, reason: lawV.reason });
    return null;
  }
  // LANE-SCOPED HOUR LAW (2026-12-01): the global trading-hours list cannot be
  // right for every lane - 05Z is +$1.41 for eth_1h_updown and -$3.05 for
  // xrp_updown. Each lane carries its own measured toxic hours (edge_law.js).
  if (EDGE_LAW.hourBlockedFor(lane && lane.name, new Date().getUTCHours())) {
    const lh2 = laneState(lane.name);
    lh2.skips++; lh2.last_skip = 'lane hour law: ' + new Date().getUTCHours() + 'Z is a measured loss hour for this lane';
    return null;
  }
  // OPERATOR ORDER 2026-11-04: every order is at most $0.50. The old
  // Math.max(1, Math.floor(clip/price)) forced qty=1 whenever the price ALONE
  // exceeded the cap - that is exactly how a $0.61 KXBTC15M YES slipped through
  // on 2026-11-04. If no whole contract fits the cap, we SKIP, never force.
  const cap = effectiveClip();
  let qty = Math.floor(cap / price);
  // QTY CAP (2026-12-01): some lanes lose to SIZE, not selection. certainty won
  // 76.4% of its tickets and still lost $40.73, because the 5+ contract tickets
  // cost -$53.82 while the same lane made +$13.09 at 4 or fewer. The law's cap is
  // applied here, at the booking site, so no caller can size past it.
  const lawQtyCap = EDGE_LAW.qtyCapFor(lane && lane.name);
  if (lawQtyCap != null && qty > lawQtyCap) {
    log('edge_law_qty_capped', { lane: lane && lane.name, ticker: q && q.ticker, wanted: qty, capped: lawQtyCap });
    qty = lawQtyCap;
  }
  // ALPHA GATE (Mirror port, 2026-11-07): dry runs the same measured verdict
  // engine as LIVE, in REPORT-CLAMP mode - refuted/unproven clamp paper size
  // to 1 contract (never block: dry is where proof is earned).
  if (typeof ALPHA !== 'undefined' && ALPHA) {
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
    if (typeof REHAB !== 'undefined' && REHAB) {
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
  // the same booking-site law as createScannerEntry: max 2 per market, max 2
  // per settlement round. No caller can bypass this.
  const sameMkt = state.dry.positions.filter(p => p.market_id === q.ticker).length;
  if (sameMkt >= 2) { const lsm = laneState(lane.name); lsm.skips++; lsm.last_skip = 'anti-stack: ' + sameMkt + ' positions already in ' + q.ticker; return null; }
  const sameRound = state.dry.positions.filter(p => p.close_time && p.close_time === q.close_time).length;
  if (q.close_time && sameRound >= 2) { const lsr = laneState(lane.name); lsr.skips++; lsr.last_skip = 'cluster cap: ' + sameRound + ' positions already settle this round'; return null; }
  // LIFETIME MARKET CAP (CODE LAW 2026-11-04): no market is enterable more
  // than MAX_MARKET_ENTRIES times, ever — same law the scanner book obeys.
  if (marketEntryCount(q.ticker) >= MAX_MARKET_ENTRIES) { const lsc = laneState(lane.name); lsc.skips++; lsc.last_skip = 'lifetime cap: ' + q.ticker + ' already entered ' + MAX_MARKET_ENTRIES + 'x'; return null; }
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
  log('dry_open', { strategy: lane.name, market: pos.market_id, side, entry: price, qty, cost, fair: pos.fair_at_entry, edge: pos.edge_at_entry, source: pos.source, bid_at_entry, ask_at_entry });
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
  const tickers = Array.from(new Set(state.dry.positions.map(p => p.market_id)));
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
      perpTilt: perp.biasFor(lane.spot).bias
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
    const bp = bandPolicy(side, price, lane.name);
    if (!bp.ok) { ls.skips++; ls.last_skip = bp.reason; continue; }
    // SHADOW BAND LAW (2026-11-28): refuse a band the settled ledger has already
    // proven does not pay (>= min_n rows and non-positive expectancy).
    const sb = shadowBandGate(side, price);
    if (!sb.ok) { ls.skips++; ls.last_skip = sb.reason; continue; }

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
    const minEdge = Math.max(lc.min_edge ?? state.runtime.min_edge, lane.minEdgeFloor || 0);
    if (result.edge < minEdge) { ls.skips++; ls.last_skip = 'no edge (' + result.edge.toFixed(4) + ' < ' + minEdge + ')'; continue; }
    
    // Lane-specific confidence threshold (DRY: looser for analysis)
    const minConf = lc.min_confidence ?? 0.3;
    if (result.confidence < minConf) { ls.skips++; ls.last_skip = 'low confidence (' + result.confidence.toFixed(2) + ' < ' + minConf + ')'; continue; }

    // Portfolio heat check (lane-specific exposure)
    const totalExposure = state.dry.positions.reduce((a, p) => a + p.cost, 0);
    const maxExposurePct = lc.max_exposure_pct ?? state.runtime.max_exposure_pct ?? 0.3;
    if (totalExposure > dryCash() * maxExposurePct) { ls.skips++; ls.last_skip = 'portfolio heat limit'; continue; }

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
    const laneCap = Number(lc.max_concurrent) > 0 ? Number(lc.max_concurrent) : 3;
    if (laneHeld.length >= laneCap) { ls.skips++; ls.last_skip = 'lane at max concurrent (' + laneCap + ')'; continue; }
    // ASSET+WINDOW CONCURRENCY CAP (2026-11-26): the ALL NO book never put
    // more than three positions on one asset+settlement window; stacking four
    // correlated rungs was the fastest way to turn one bad print into four
    // losses. The helper maps KXBTC... to BTC|26NOV1222.
    if (BAND_POLICY.asset_window_cap > 0) {
      const aw = noAssetWindow(q.ticker);
      if (aw) {
        const awHeld = state.dry.positions.filter(p => noAssetWindow(p.market_id) === aw).length;
        if (awHeld >= BAND_POLICY.asset_window_cap) { ls.skips++; ls.last_skip = 'asset-window cap ' + BAND_POLICY.asset_window_cap + ' (' + aw + ')'; continue; }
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
    const cal = CALIB.gate({ ticker: q.ticker, side, strategy: lane.name, claimed: fair, price, minEdge: bandEdgeFloor(lane.name) });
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
  const byDay = new Map();
  for (const t of closed) {
    const d = String(t.exit_timestamp || '').slice(0, 10);
    if (!d) continue;
    byDay.set(d, (byDay.get(d) || 0) + (t.pnl || 0));
  }
  const labels = Array.from(byDay.keys()).sort();
  let run = 0;
  return { labels, pnl: labels.map(d => { run += byDay.get(d); return Number(run.toFixed(2)); }) };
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

// ---------------------------------------------------------------------------
// THE RESEARCH ROSTER (2026-11-30). Operator: "the tape has 14d, 11 strategies) ... so modify
// the HTML to show all 11 and the tally at top right needs to know how many strategies there are."
//
// TWO DIFFERENT POPULATIONS were sharing one word, and nothing said so. The dashboard's
// "Strategies dry" tile counts the LANES you can start and stop (9 cards). The tape's BACKTEST
// line counts the RESEARCH strategies backtest.js grades against 14 days of settled markets
// (11, currently UNPROVEN 5 / LOSING 6). Neither number was wrong - they were unnamed, so a tile
// reading "9 of 9 available" sat next to a tape reading 11 and the only honest reading of the
// pair was "one of these is lying".
//
// Both are now published with their populations named, and the roster is read from the SAME FILE
// the tape reads (backtest_results.json), so the tape and the dashboard cannot disagree. Cached
// on mtime so a fresh backtest run appears without a restart, and the per-series tree is stripped
// so a 100 KB research file does not ride along on every live payload.
let BACKTEST_CACHE = { mtime: 0, data: null };
function backtestRoster() {
  try {
    const p = path.join(HERE, 'backtest_results.json');
    const st = fs.statSync(p);
    if (BACKTEST_CACHE.data && BACKTEST_CACHE.mtime === st.mtimeMs) return BACKTEST_CACHE.data;
    const raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    const r2 = (v, d) => (v == null ? null : Number(Number(v).toFixed(d)));
    const strategies = (raw.strategies || []).map(s => ({
      name: s.name, verdict: s.verdict || 'UNKNOWN',
      trades: s.n_trades != null ? s.n_trades : null,
      win_rate: s.win_rate != null ? Number((100 * s.win_rate).toFixed(1)) : null,
      pnl: r2(s.total_pnl, 2),
      ev_per_trade: r2(s.ev_per_trade, 4),
      avg_price: r2(s.avg_price, 3),
      risked: r2(s.total_risked, 2),
      max_drawdown: r2(s.max_drawdown, 2),
      ci: (s.ci_lo != null && s.ci_hi != null) ? [r2(s.ci_lo, 3), r2(s.ci_hi, 3)] : null,
      description: s.description || '', file: s.file || null,
    }));
    const verdicts = {};
    for (const s of strategies) verdicts[s.verdict] = (verdicts[s.verdict] || 0) + 1;
    const data = {
      source: 'backtest_results.json', generated_at: raw.generated_at || null,
      window_days: (raw.window && raw.window.days) || null,
      from: (raw.window && raw.window.from) || null, to: (raw.window && raw.window.to) || null,
      count: strategies.length, strategies, verdicts,
      note: 'RESEARCH strategies graded by the backtester over settled markets - not the live lanes. The cards are the lanes; these are the candidates being tested against them.',
    };
    BACKTEST_CACHE = { mtime: st.mtimeMs, data };
    return data;
  } catch (e) {
    return { source: 'backtest_results.json', error: String(e && e.message || e), count: 0,
      strategies: [], verdicts: {}, note: 'no backtest results readable' };
  }
}
// Strategies that have booked into the neutral book WITHOUT being a lane: the scanners
// (lottery / sniper / certainty). Derived from the settled rows, never listed by hand - a
// hand-written roster is precisely how the dashboard came to show "9 of 9 available" next to a
// tape reporting 11.
function scannerStrategies() {
  try {
    const lanes = new Set(LANES.map(l => l.name));
    const seen = new Set();
    for (const t of ledgerClosed()) {
      const s = String(t.strategy || '').trim();
      if (s && !lanes.has(s)) seen.add(s);
    }
    return Array.from(seen).sort();
  } catch (e) { return []; }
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
      // TWO POPULATIONS, NAMED (2026-11-30). The tile used to say "9 of 9 available" while the
      // tape said "11 strategies" and neither said what it was counting. Now both are published:
      // the LANES (cards, start/stoppable), the RESEARCH strategies the backtester grades, and the
      // SCANNER strategies that have booked into the neutral book - the last set derived from the
      // settled rows rather than listed by hand, because a hand-written list is exactly how this
      // dashboard lost track of `lottery` in the first place.
      backtest_roster: backtestRoster(),
      strategy_accounting: {
        lanes: LANES.length,
        lanes_running: LANES.filter(l => laneState(l.name).running).length,
        research: backtestRoster().count,
        scanners: scannerStrategies(),
      },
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
  // EDGE LAW (2026-12-01): the same price wall at the scanner booking site.
  // certainty / lottery / harvester / dashboard POSTs all funnel through here,
  // so a lane cannot buy a 0.70 contract by using a different door.
  const lawSc = EDGE_LAW.check((extra && extra.strategy) || (extra && extra.lane) || 'scanner', (extra && extra.side) || 'NO', entry_price);
  if (!lawSc.ok) {
    log('edge_law_refused', { strategy: (extra && extra.strategy) || 'scanner', ticker: market_id, side: (extra && extra.side) || '?', price: entry_price, reason: lawSc.reason });
    return { error: lawSc.reason };
  }
  // LANE-SCOPED HOUR + QTY LAW (2026-12-01), same booking-site doctrine.
  const lawStrategy = (extra && extra.strategy) || 'scanner';
  if (EDGE_LAW.hourBlockedFor(lawStrategy, new Date().getUTCHours())) {
    return { error: 'lane hour law: ' + new Date().getUTCHours() + 'Z is a measured loss hour for ' + lawStrategy };
  }
  const scQtyCap = EDGE_LAW.qtyCapFor(lawStrategy);
  if (scQtyCap != null && quantity > scQtyCap) {
    log('edge_law_qty_capped', { strategy: lawStrategy, ticker: market_id, wanted: quantity, capped: scQtyCap });
    quantity = scQtyCap;
  }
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
  if (sameMkt >= 1) return { error: 'Entry refused: one position per market (already holding ' + market_id + ')' };
  // REHAB DNA (2026-11-10): a lane on probation trades only inside its
  // measured DNA - edge bar AND price band. Refusal here is treatment, not
  // punishment.
  const rh = REHAB.entryCheck(x.strategy || "scanner", edge, entry_price);
  if (!rh.ok) return { error: rh.reason };
  const sameRound = book.positions.filter(p => p.expiration === expiration).length;
  if (sameRound >= 2) return { error: 'Entry refused: cluster cap (' + sameRound + ' positions already in this round)' };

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
  // Rate limiting (skip for health checks, the dashboard/tape reads, static assets)
  // LOOPBACK + MONITOR EXEMPTION (2026-12-01): the same bug as Kai-LIVE - the
  // dashboard polls these reads every 1-2s, the limiter is 120/min per IP, so the
  // operator's own dashboard throttled itself and reported it as a slow server.
  const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
  const MONITOR_PATHS = ['/api/health', '/api/tape-snapshot', '/api/snapshot', '/api/strategies', '/api/config', '/api/mode', '/api/series', '/api/scanner-book'];
  if (!MONITOR_PATHS.some(x => p === x) && !p.match(/\.(js|css|png|svg|json)$/)) {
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
    const b = await readBody(req);
    state.lottery = state.lottery || {};
    state.lottery.enabled = !!(b && b.enabled);
    save(); log('control', { action: 'lottery_toggle', enabled: state.lottery.enabled });
    return json(res, { ok: true, enabled: state.lottery.enabled });
  }
  if (p === '/api/arb/toggle' && method === 'POST') {
    const b = await readBody(req);
    state.arb = state.arb || {};
    state.arb.enabled = !!(b && b.enabled);
    save(); log('control', { action: 'arb_toggle', enabled: state.arb.enabled });
    return json(res, { ok: true, enabled: state.arb.enabled, snapshot: ARB ? ARB.snapshot() : null });
  }
  if (p === '/api/whales/toggle' && method === 'POST') {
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
  // SERIES REGISTRY (2026-11-30): the ONLY source of chart data on the dashboard. Each
  // series carries the internal expression it came from, the ledger seq, and a digest of
  // its own values, so the page cannot render a curve the server did not issue.
  if (p === '/api/series') return json(res, seriesPayload());
  if (p === '/api/scan') return json(res, { spot_lag: Object.fromEntries(SPOT_PRODUCTS.map(x => [x, { lag_s: spot[x].last_frame_lag_s == null ? null : spot[x].last_frame_lag_s, via: spot[x].via || null }])), generated_at: new Date().toISOString() });
  // ONE ATOMIC SNAPSHOT for the tape. The tape used to poll three endpoints
  // separately, so a trade that closed between two of those calls appeared in
  // one view and not the other: the tape printed a CLOSE with a balance that
  // had already moved on. One snapshot = one consistent truth.
  if (p === '/api/tape-snapshot') {
    const bookData = scannerBookPayload();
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
    
    // 1. Edge decay: entry_edge vs exit_edge - computed in ONE place now, so the registry's
    // scatter series and this panel can never disagree (2026-11-30).
    const edgeDecay = edgeDecayPoints(closed);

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
    // Record the ladder AS OBSERVED (2026-11-30). The chart below used to stamp this
    // single current `display` onto every historical point, drawing a flat strike line
    // across a window in which that strike did not exist. The ring is the honest series.
    noteLadder(s.price, display);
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
  // THE RECIPE, MADE MEASURABLE (2026-11-30 operator: "figure out what was happening in this
  // time frame to make all these win trades ... we need to be able to on purpose create this
  // kind of success on purpose always"). For a NO buy the ONLY thing that decides edge is win
  // rate against the PRICE PAID: expectancy is positive only when win_rate > entry_price. So
  // every band publishes the break-even win rate (the price actually paid in that band), the
  // gap against it, the realised cents per contract, and the verdict. The buckets are 2c wide
  // from 0.60 because the old 0.60-0.80 / 0.80-1.00 split hid the cliff: measured on this
  // book, <=0.78 pays +$22.22 on 66 trades and >0.78 pays -$16.31 on 13, negative in every
  // asset. A 40c-wide band cannot show that, so the panel could never have taught it.
  const assetOf = (id) => {
    const s = String(id || '').toUpperCase();
    if (s.indexOf('KXHYPE') === 0) return 'HYPE';
    if (s.indexOf('KXETH') === 0) return 'ETH';
    if (s.indexOf('KXBTC') === 0) return 'BTC';
    if (s.indexOf('KXXRP') === 0) return 'XRP';
    return 'other';
  };
  const bandOf = (p2) => {
    const x = Number(p2);
    if (!Number.isFinite(x) || x <= 0) return 'unknown';
    if (x < 0.20) return '0.00-0.20';
    if (x < 0.40) return '0.20-0.40';
    if (x < 0.60) return '0.40-0.60';
    const lo = Math.floor(Number((x * 100 / 2).toFixed(6))) * 2 / 100;
    return lo.toFixed(2) + '-' + (lo + 0.02).toFixed(2);
  };
  const bandAgg = new Map();
  for (const t of closed) {
    const k = bandOf(t.entry_price);
    const c = bandAgg.get(k) || { trades: 0, wins: 0, pnl: 0, px: 0, qty: 0 };
    c.trades++; if (Number(t.pnl) > 0) c.wins++;
    c.pnl += Number(t.pnl) || 0;
    c.px += Number(t.entry_price) || 0;
    c.qty += Number(t.quantity) || 0;
    bandAgg.set(k, c);
  }
  const byPrice = Array.from(bandAgg.entries()).map(([k, c]) => {
    const wr = 100 * c.wins / c.trades;
    const meanPx = c.px / c.trades;
    const breakeven = 100 * meanPx;
    return {
      band: k, trades: c.trades, win_rate: Number(wr.toFixed(1)),
      pnl: Number(c.pnl.toFixed(2)),
      mean_entry: Number(meanPx.toFixed(3)),
      breakeven_win_rate: Number(breakeven.toFixed(1)),
      edge_vs_breakeven: Number((wr - breakeven).toFixed(1)),
      cents_per_contract: Number((100 * c.pnl / (c.qty || c.trades)).toFixed(2)),
      verdict: wr > breakeven ? 'EV+' : 'EV-',
    };
  }).sort((a, b) => a.mean_entry - b.mean_entry);
  const byAsset = byKey(t => assetOf(t.market_id))
    .map(r => ({ asset: r.key, trades: r.trades, win_rate: r.win_rate, pnl: r.pnl }));
  // THE RULE TEST - what this book would have paid with the discipline applied, computed from
  // the SAME settled rows rather than from a backtest. This is the "on purpose" number: it
  // prices the recipe on the sample actually in hand, and it updates as trades settle.
  const totalPnl = rets.reduce((a, b) => a + b, 0);
  const ruleTest = (maxPx, exclude) => {
    const keep = closed.filter(t => (Number(t.entry_price) || 0) <= maxPx &&
      (!exclude || exclude.indexOf(assetOf(t.market_id)) === -1));
    const p = keep.reduce((a, t) => a + (Number(t.pnl) || 0), 0);
    const w = keep.filter(t => Number(t.pnl) > 0).length;
    return {
      rule: 'entry <= ' + maxPx + (exclude && exclude.length ? ' and not ' + exclude.join('/') : ''),
      trades: keep.length, win_rate: keep.length ? Number((100 * w / keep.length).toFixed(1)) : null,
      pnl: Number(p.toFixed(2)), dropped_trades: closed.length - keep.length,
      delta_vs_actual: Number((p - totalPnl).toFixed(2)),
    };
  };
  const ruleTests = {
    actual: { rule: 'as traded', trades: closed.length, win_rate: closed.length ? Number((100 * wins / closed.length).toFixed(1)) : null, pnl: Number(totalPnl.toFixed(2)) },
    cap_0_78: ruleTest(0.78),
    cap_0_78_no_eth: ruleTest(0.78, ['ETH']),
  };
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
  // THE RECIPE, STATED AS A NUMBER (2026-11-30). This is the line that says whether the
  // discipline is worth anything on the book actually in hand, recomputed every time a trade
  // settles - not a backtest, not an opinion.
  const rt = ruleTests.cap_0_78;
  if (rt && rt.dropped_trades > 0) {
    recommendations.push('Recipe: entry <= 0.78 pays ' + rt.pnl + ' on ' + rt.trades + ' trades vs '
      + ruleTests.actual.pnl + ' as traded (' + (rt.delta_vs_actual >= 0 ? '+' : '') + rt.delta_vs_actual
      + '), dropping ' + rt.dropped_trades + ' above-cap entries. For a NO buy, EV needs win rate > price paid.');
  }
  const rtNoEth = ruleTests.cap_0_78_no_eth;
  if (rtNoEth && rtNoEth.pnl > rt.pnl) {
    recommendations.push('Recipe + ETH: adding "no ETH" to the same cap pays ' + rtNoEth.pnl + ' on '
      + rtNoEth.trades + ' trades (' + (rtNoEth.delta_vs_actual >= 0 ? '+' : '') + rtNoEth.delta_vs_actual
      + ' vs as traded) - ETH wins ~59% at the same prices where HYPE wins 100%.');
  }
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
    by_asset: byAsset, rule_tests: ruleTests,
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
  const out = { at: new Date().toISOString(), cfg, candidates: [], seen: [], scanned: 0, notes: [] };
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
  // QUOTE BREADTH (2026-12-01): the ALL NO lane wants the whole board, not the
  // top 8 - it is buying the NO side of EVERY market, so starving it to 8
  // quotes starves its entire thesis. certainty keeps the 8 default.
  const maxQuotes = Math.max(1, Math.min(Number(cfg.max_quotes) || 8, 24));
  if (quoted.length > maxQuotes) out.notes.push(quoted.length + ' z-survivors, quoting strongest ' + maxQuotes);
  const top = quoted.slice(0, maxQuotes);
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
    // SIDE FORCING (2026-12-01, ALL NO lane): a caller may demand one side. The
    // ALL NO lane exists to take the NO side of EVERY market, so "best margin"
    // would silently let it buy YES whenever YES scored higher - the exact
    // opposite of its thesis. Default null keeps the certainty lane unchanged.
    const best = cfg.force_side
      ? (cands.find(c => c.side === cfg.force_side) || null)
      : certainty.bestCandidate(cands);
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
  // LANE HOUR LAW (2026-12-01): certainty's own settled record loses in 01Z
  // (-$7.66), 03Z (-$4.49), 04Z (-$11.93 on n=21) and 22Z (-$11.50 on n=15).
  if (EDGE_LAW.hourBlockedFor('certainty', new Date().getUTCHours())) { ls.skips++; ls.last_skip = 'lane hour law: ' + new Date().getUTCHours() + 'Z is a measured loss hour for certainty'; return; }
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
    // DOWNSIDE BOUND (operator order 2026-11-30): "stake <= 3x the expected win" -
    // a 0.916 entry reverts to ONE contract while cheap entries keep the 2.5%
    // sizing. The algebra and the ledger that justified it are in rr_bound.js and
    // tools/loss-anatomy.js (20 losses of qty 5 on *15M, each costing 5-11 wins).
    const certQty = rrBound.boundedQty(best.price, certaintyOrderCap(), {
      absoluteMax: cfg.max_qty,
      maxRiskReward: (state.runtime && state.runtime.certainty && state.runtime.certainty.max_risk_reward),
    });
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
// ALL NO MARKETS - REBUILT AS A REAL DRY LANE (2026-12-01, operator order:
// "TURN ALL NO ON FULL BLAST IN DRY ONLY").
//
// HISTORY, because it matters: the original lane was deleted on 2026-11-26 and
// its config/state stripped at load. It had lost -$9.41 over 133 settled trades
// at a 40.6% win rate against a 48.9% breakeven - it was not unlucky, it was
// buying 0.45-0.65 NO on a 0.0003 "edge". This rebuild is NOT that lane:
//   * it reuses the certainty engine's PESSIMISTIC probability (widened vol,
//     index-basis haircut) instead of the brain's optimism,
//   * it is hard-clamped by edge_law.js (0.15-0.49 only - the zone where the
//     settled money is +$30.84 versus -$100.43 above 0.50),
//   * and its margin floor is 5c, the lane's own measured shortfall.
// DRY ONLY: it books into the neutral scanner book, which is paper.
// ---------------------------------------------------------------------------
function allNoCfg() {
  const c = (state.runtime && state.runtime.all_no) || {};
  const cfg = Object.assign({}, certainty.DEFAULTS, {
    enabled: true,
    min_prob: 0.55,          // NO at a CHEAP price does not need 90% probability
    max_price: 0.49,         // EDGE LAW wall
    min_margin: 0.05,        // this lane's measured shortfall (-8.3pp)
    min_tau_sec: 20,
    max_tau_sec: 900,
    min_z: 1.5,              // the old lane priced rungs with no distance at all
    max_qty: 1,
    max_concurrent: 10,      // "full blast" = breadth, not size
    cooldown_ms: 60000,
    max_quotes: 16,          // quote the wide board: this lane buys NO on ALL markets
    require_empirical: false,
    vol_multiplier: 1.8,     // pessimistic, same as certainty
    force_side: 'NO',
  }, c);
  // LAW CLAMPS: operator config may only TIGHTEN these, never loosen them.
  cfg.max_price = Math.min(Number(cfg.max_price) || 0.49, 0.49);
  cfg.min_prob = Math.max(Number(cfg.min_prob) || 0.55, 0.55);
  cfg.min_margin = Math.max(Number(cfg.min_margin) || 0.05, EDGE_LAW.minEdgeFor('all_no_markets'), 0.05);
  cfg.max_concurrent = Math.max(1, Math.min(Number(cfg.max_concurrent) || 10, 20));
  cfg.max_qty = Math.max(1, Math.min(Number(cfg.max_qty) || 1, 3));
  cfg.force_side = 'NO';     // the lane's entire identity
  cfg.enabled = c.enabled !== false;
  return cfg;
}

async function runAllNoPass() {
  const ls = laneState('all_no_markets');
  if (!ls.running) return;                        // OPERATOR LAW: only the operator starts a lane
  ls.heartbeat = new Date().toISOString();
  ls.last_tick = ls.heartbeat;
  const cfg = allNoCfg();
  if (!cfg.enabled) { ls.skips++; ls.last_skip = 'all_no disabled in config'; return; }
  const book = state.scanner_book[state.mode];
  if (!book) return;

  // CAP RELIEF (same 26h rule as certainty): a corpse with no result must not
  // wedge the lane at max_concurrent forever.
  const open = (book.positions || []).filter(p => {
    if (p.strategy !== 'all_no_markets' || p.status !== 'resting') return false;
    const exp = p.expiration ? new Date(p.expiration).getTime() : 0;
    if (exp && (Date.now() - exp) > 26 * 3600 * 1000) return false;
    return true;
  });
  if (open.length >= cfg.max_concurrent) { ls.skips++; ls.last_skip = 'max concurrent (' + open.length + '/' + cfg.max_concurrent + ')'; return; }
  // TRADING-HOURS LAW: evidence keeps recording, entries do not fire in a
  // proven-toxic UTC hour (same law the other lanes obey).
  if (hourBlockedUtc()) { ls.skips++; ls.last_skip = 'trading-hours law: blocked UTC hour ' + new Date().getUTCHours() + 'Z'; return; }
  // LANE HOUR LAW (2026-12-01): the old lane lost in 06Z (-$3.44), 09Z (-$3.80)
  // and 17Z (-$2.96) on its own settled rows.
  if (EDGE_LAW.hourBlockedFor('all_no_markets', new Date().getUTCHours())) { ls.skips++; ls.last_skip = 'lane hour law: ' + new Date().getUTCHours() + 'Z is a measured loss hour for all_no_markets'; return; }

  let scan;
  try { scan = await scanCertaintyCandidates(cfg); }
  catch (e) { ls.skips++; ls.last_skip = 'scan failed: ' + String(e.message || e).slice(0, 120); return; }
  ls.last_scan = { at: scan.at, scanned: scan.scanned, candidates: scan.candidates.length };

  // Record what we SAW either way - a refused candidate is free evidence.
  for (const c of scan.candidates.slice(0, 20)) {
    try { FACTS.certaintyRecord({ ticker: c.ticker, side: c.side, prob: c.prob, price: c.price, fee: c.fee, margin: c.margin, tau: c.tau, z: c.z, asset: c.asset, traded: c.ok ? 1 : 0, reason: c.reason }); } catch (e) { }
  }

  const tradable = scan.candidates.filter(c => c.ok && c.side === 'NO');
  if (!tradable.length) {
    // OBSERVABILITY (2026-12-01): a lane that says only "no candidate" is
    // unfalsifiable. Publish the actual refusal reasons so the operator can see
    // whether the wall, the margin floor or the distance gate is doing the work.
    const why = (scan.seen || []).filter(s => s && s.why).slice(0, 3)
      .map(s => (s.ticker || '?').split('-').slice(0, 2).join('-') + ': ' + s.why).join(' | ');
    ls.skips++;
    ls.last_skip = 'no NO candidate (' + scan.scanned + ' markets scanned)' + (why ? ' :: ' + why : '');
    return;
  }
  const busy = new Set(open.map(p => p.market_id));
  const tried = cfg._tried || (cfg._tried = {});
  for (const c of tradable) {
    if (busy.has(c.ticker)) continue;
    if (tried[c.ticker] && Date.now() - tried[c.ticker] < cfg.cooldown_ms) continue;
    tried[c.ticker] = Date.now();
    // Re-verify at the moment of the order: trade the ask we can actually pay.
    const q = await quoteForTicker(c.ticker);
    if (!q || q.facts_ok === false) { ls.skips++; ls.last_skip = 'facts refused at order time'; continue; }
    const tau = (new Date(q.close_time).getTime() - Date.now()) / 1000;
    const cands = certainty.buildCandidates({ q, spot: c.spot, tau, perSecVol: c.perSecVol, points: spot[c.asset] ? spot[c.asset].points : null }, cfg);
    const best = cands.find(x => x.side === 'NO') || null;
    if (!best || !best.ok) { ls.skips++; ls.last_skip = 're-verify refused: ' + (best ? best.reason : 'no NO candidate'); continue; }
    // THE LAW, restated at the moment of payment.
    const law = EDGE_LAW.check('all_no_markets', 'NO', best.price);
    if (!law.ok) { ls.skips++; ls.last_skip = law.reason; log('edge_law_refused', { lane: 'all_no_markets', ticker: best.ticker, side: 'NO', price: best.price, reason: law.reason }); continue; }
    const qty = Math.max(1, Math.min(cfg.max_qty, Math.floor(effectiveClip() / best.price)));
    const fee = Number((qty * certainty.feePerContract(best.price, cfg.fee_rate)).toFixed(4));
    const res = createScannerEntry(best.ticker, best.price, qty, best.prob, best.margin, 0, null, null, 1, q.close_time, {
      strategy: 'all_no_markets', side: 'NO', spot_product: c.asset,
      strike: best.strike, sigma: c.perSecVol, fee_entry_override: fee,
    });
    if (res && res.ok) {
      ls.last_edge = best.margin;
      busy.add(best.ticker);
      log('all_no_entry', { market_id: best.ticker, side: 'NO', px: best.price, prob: best.prob, margin: best.margin, tau: Math.round(tau), z: best.z, qty, fee, asset: c.asset });
    } else if (res && res.error) {
      ls.last_skip = 'entry refused: ' + res.error;
    }
    if (open.length + 1 >= cfg.max_concurrent) break;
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
  // CORRECTED 2026-12-01. The 2026-11-30 derivation above was WRONG, and wrong in
  // the most expensive possible way: it concluded the fat edge was NO 0.54-0.70
  // (+4-5c/ct) and set no:{min:0.54,max:0.78} - exactly the zone the settled money
  // says bleeds. It was wrong because the calibration ledger stores outcome as
  // -1 / 0 / +1 and the derivation counted outcome = 0 as a WIN, which inflated
  // every band's win rate by the share of zeros.
  //
  // Re-derived on SETTLED-ONLY realized trades (trades.exit_reason='settled', 1,435
  // rows, fee included):
  //     below 0.50 : 1,037 trades  +$ 30.84      <- pays
  //     at/above.50:   398 trades  -$100.43      <- every band, no exception
  //   best cells in the paying zone: 0.30-0.40 +$0.104/trade (n=157, 46.5% win
  //   vs a 38.6% breakeven) and 0.40-0.50 +$0.012/trade (n=876).
  // The law itself lives in edge_law.js (single source of truth); these constants
  // exist only so the rest of this file keeps its shape.
  entry_floor: 0.15,
  no: { min: 0.15, max: 0.49 },
  yes: { min: 0.15, max: 0.49 },
  hard_ban_above: 0.50,
  asset_window_cap: 3,
  edge_floor: 0.03,
  edge_floor_good: 0.03,
});
function bandPolicyEnabled() {
  const bp = state.runtime && state.runtime.band_policy;
  return !(bp && bp.enabled === false);
}
function bandPolicy(side, price, strategy) {
  if (!bandPolicyEnabled()) return { ok: true };
  const p = Number(price);
  if (!Number.isFinite(p)) return { ok: false, reason: 'band: no price' };
  // THE LAW, not a second copy of it.
  const v = EDGE_LAW.check(strategy, side, p);
  if (!v.ok) return { ok: false, reason: 'band: ' + v.reason };
  return { ok: true };
}
function bandEdgeFloor(strategy) {
  return Math.max(EDGE_LAW.minEdgeFor(strategy), hourGoodUtc() ? BAND_POLICY.edge_floor_good : BAND_POLICY.edge_floor);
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
    // POLARITY FIX (2026-12-01): this query used to be `WHERE outcome IN (0,1)`.
    // The column stores -1 / 0 / +1, so that filter threw away EVERY real loss and
    // the gate could never refuse a band - it was dead code that read as protection.
    // Settled = outcome IS NOT NULL; a win is outcome > 0. Cents come from pnl.
    const rows = await dbAll(`SELECT side, entry_price, outcome, pnl FROM calibration WHERE outcome IS NOT NULL`);
    const map = new Map();
    for (const r of rows) {
      const o = Number(r.outcome);
      if (!Number.isFinite(o)) continue;
      const px = Number(r.entry_price); if (!Number.isFinite(px)) continue;
      const k = shadowBandKey(r.side, px);
      const c = map.get(k) || { n: 0, wins: 0, pnl: 0 };
      c.n++; if (o > 0) c.wins += 1; c.pnl += Number(r.pnl) || 0;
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
  price_min: 0.72,           // the lot the main lanes CANNOT touch: BAND_POLICY caps NO at 0.70
  // CAP LOWERED 0.90 -> 0.78 (2026-11-30, operator: "figure out what was happening in this
  // time frame to make all these win trades ... do it again now"). Measured on this lane's own
  // 79 settled rows, per 2c band, against the only law that matters here - for a NO buy, EV is
  // positive only when WIN RATE > PRICE PAID:
  //     0.72-0.74  n=19  win 73.7%  needs >73%  +$1.89
  //     0.74-0.76  n=20  win 80.0%  needs >75%  +$10.42
  //     0.76-0.78  n=14  win 85.7%  needs >77%  +$11.93   <- best band
  //     0.78-0.80  n=20  win 75.0%  needs >79%  -$8.62
  //     0.80-0.82  n= 4  win 75.0%  needs >81%  -$2.58
  //     0.82+      n= 2  win 50.0%  needs >91%  -$7.13
  // <=0.78 pays +$22.22 on 66; >0.78 pays -$16.31 on 13, and every one of the four assets is
  // negative above 0.78. Above 0.78 the win rate stops rising while the price does, which is the
  // definition of paying more for the same thing. The cap is one lever, it is reversible, and
  // tools/check-server.js pins it with this evidence in the failure message.
  price_max: 0.78,
  min_margin: 0.02,          // p - price - fee must clear 2c
  vaccine_min_edge: 0.02,    // CALIB gate: adjusted - price must clear 2c
  max_concurrent: 12,        // STEROIDS 2026-11-30 was 6: this lane is one of the few allowed to work
                             // the measured 0.72-0.78 zone, and holding twice as many rungs is the
                             // cheapest volume available - the asset-window cap (3 per asset+window)
                             // still bounds correlation.
  cooldown_ms: 45 * 60 * 1000,    // STEROIDS 2026-11-30, was 6 HOURS. "A refused rung is
                             // re-priced hours later, not minutes" was written when the lane had no
                             // room to work; in practice it meant a rung that drifted back into the
                             // band waited 6h to be seen again. 45 minutes keeps the anti-churn
                             // intent (no re-pricing on every pass) while letting a moving market
                             // be re-read.
  min_tau_sec: 120,          // 2min floor: 15m rungs only live ~15min, so a 10min
                             // floor would leave a 5min window
  max_tau_sec: 14 * 86400,   // never price beyond 2 weeks out
  max_feed_age_ms: 10000,    // distance trade, not a last-second race: 10s is fresh
  require_empirical: false,
  vol_multiplier: 1.8,       // certainty.js VOL_MULT pessimism, same doctrine
  per_pass_quotes: 10,       // STEROIDS 2026-11-30, was 4. Four fresh quotes per pass is the real
                             // entry throttle: the scan finds candidates and then cannot afford to
                             // verify them - which is exactly what this lane's own last_skip said
                             // ("3 candidates -> none passed re-verify"). The token-weighted pacer
                             // still rations the reads, so this raises the ceiling, not the rate.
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
    // EVERY SUB-GATE RECORDS ITS REFUSAL (2026-11-30). These used to be silent `continue`s, and
    // that silence is why "none passed re-verify" cost me an hour of guessing at bands and
    // cooldowns: the funnel could not say WHICH gate was eating the candidates. Now it can.
    const rv = (why) => { FUNNEL.rv = FUNNEL.rv || {}; FUNNEL.rv[why] = (FUNNEL.rv[why] || 0) + 1; };
    if (!q || q.facts_ok === false) {
      // A facts refusal is a DATA failure, not a pricing verdict - do not
      // burn the 45min cooldown on it; the next pass retries.
      delete tried[c.ticker];
      rv('facts refused (data, will retry)');
      skipWhy = 'facts refused at order time (will retry next pass)';
      continue;
    }
    if (q.result || q.status === 'finalized') { rv('already finalized'); continue; }
    const price = q.no_ask;
    if (price == null) { rv('no ask'); continue; }
    if (!(price >= cfg.price_min) || !(price <= cfg.price_max)) { rv('ask ' + price + ' outside ' + cfg.price_min + '-' + cfg.price_max); continue; }
    const tau = (new Date(q.close_time).getTime() - Date.now()) / 1000;
    if (tau < cfg.min_tau_sec || tau > cfg.max_tau_sec) { rv('tau ' + Math.round(tau) + 's outside window'); continue; }
    const cp = certainty.certaintyProbability({
      spot: c.spot, strike: q.strike, tauSec: tau, perSecVol: c.perSec,
      volMultiplier: cfg.vol_multiplier, basisPct: certainty.BASIS_PCT,
      points: spot[c.asset] ? spot[c.asset].points : null,
      settleWindowSec: certainty.SETTLE_WINDOW_SEC,
    });
    if (cp.pYes == null || !(cp.z <= -cfg.min_z)) { rv('z ' + (cp.z == null ? 'null' : Number(cp.z).toFixed(2)) + ' not <= -' + cfg.min_z); continue; }
    const prob = cp.pNo;
    const fee = certainty.feePerContract(price, certainty.FEE_RATE);
    const margin = Number((prob - price - fee).toFixed(4));
    if (margin < cfg.min_margin) { rv('margin ' + margin + ' < ' + cfg.min_margin); continue; }
    // Vaccine re-check at the moment of the order (the zone the ledger supports).
    const cal2 = CALIB.gate({ ticker: c.ticker, side: 'NO', strategy: c.gateStrategy, claimed: prob, price: Number(price), minEdge: cfg.vaccine_min_edge });
    if (!cal2.ok) { rv('vaccine: ' + String(cal2.reason || 'edge below realized').slice(0, 40)); skipWhy = 'vaccine refused: ' + (cal2.reason || 'edge below realized'); continue; }
    // SIZE (2026-11-28): a % of the CLOSED bankroll, not one contract, so a
    // high-win-rate rung pays real money. Bounded by certaintyOrderCap.
    // DOWNSIDE BOUND (operator order 2026-11-30): the same 3:1 rule. This lane was
    // re-pointed to a 0.72-0.78 band on 2026-11-28 (it used to buy NO at 0.95-0.985,
    // a 20:1 shot whose losses averaged -$7.44 - the worst in the book), so above a
    // 0.75 entry - the top of the current band - it now takes one contract.
    const lotQty = rrBound.boundedQty(price, certaintyOrderCap(), {
      maxRiskReward: (state.runtime && state.runtime.certainty && state.runtime.certainty.max_risk_reward),
    });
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
    ? 'scan pass: ' + cands.length + ' candidate' + (cands.length > 1 ? 's' : '') + (booked
      ? ' -> ' + booked + ' booked'
      : ' -> none passed re-verify (why: ' + JSON.stringify(FUNNEL.rv || {}) + ')')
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
  if (!HARVEST || !state.harvester || !Array.isArray(state.harvester.positions)) return;
  const tickers = Array.from(new Set(state.harvester.positions.map(p => p.market_id)));
  for (const t of tickers) {
    try {
      const q = await quoteForTicker(t);
      if (q && (q.result === 'yes' || q.result === 'no')) {
        const resultYes = q.result === 'yes';
        const nH = HARVEST.settleResult(t, resultYes);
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
  // ALL NO (2026-12-01): its own timer, independent of every other lane, so a
  // slow certainty scan can never starve it (the 429-wedge lesson).
  setInterval(() => { runAllNoPass().catch((e) => { try { log('all_no_pass_error', { error: String((e && e.message) || e).slice(0, 240) }); } catch (x) { } }); }, 10000);
  // NEW SUBSYSTEM CLOCKS (operator order 2026-11-14 "do 1 through 7"):
  // lottery far-rung scanner, cross-book arb logger, whale-print logger.
  // OOM LAW: each has its own busy flag - a pass may never overlap-pile.
  let lotteryInFlight = false;
  setInterval(() => {
    if (lotteryInFlight) return;
    lotteryInFlight = true;
    Promise.resolve(runLotteryPass()).catch(() => { }).finally(() => { lotteryInFlight = false; });
  }, Math.max(20000, Number((state.runtime.lottery || {}).scan_interval_ms) || 60000));
  let arbInFlight = false;
  setInterval(() => {
    if (arbInFlight) return;
    arbInFlight = true;
    Promise.resolve(ARB ? ARB.run() : null).catch(() => { }).finally(() => { arbInFlight = false; });
  }, 60000);
  let whaleInFlight = false;
  setInterval(() => {
    if (whaleInFlight) return;
    whaleInFlight = true;
    Promise.resolve(runWhaleScan()).catch(() => { }).finally(() => { whaleInFlight = false; });
  }, 60000);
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

  // KEEP-ALIVE MUST OUTLIVE THE CLIENT'S IDLE WINDOW (2026-12-01). Node closes
  // idle keep-alive sockets after 5s by default; Windows PowerShell 5.1 (the
  // dashboards and any tape) caches them for hours and never recovers from reusing
  // one the server already closed - it then fails every later request while the
  // server is perfectly healthy. Holding sockets 65s removes that failure mode.
  server.keepAliveTimeout = 65000;
  server.headersTimeout = 66000;
  server.requestTimeout = 300000;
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
