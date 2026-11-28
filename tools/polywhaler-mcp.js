#!/usr/bin/env node
'use strict';
// ===========================================================================
// POLYWHALER MCP SERVER (stdio, zero dependencies)
// ---------------------------------------------------------------------------
// Exposes the cross-venue whale flow in polywhaler.js to any MCP client
// (OpenCode, Claude Desktop, etc.) over newline-delimited JSON-RPC 2.0.
//
// Tools:
//   polywhaler_status  - cache/source/backoff state
//   polywhaler_bias    - per-asset signed flow, or the veto signal for a side
//   polywhaler_trades  - the largest normalized prints (asset/side filters)
//   polywhaler_whales  - wallet leaderboard by notional + net direction
//
// The server is read-only. It cannot place a Polymarket or Kalshi order.
// ===========================================================================
const readline = require('readline');
const pw = require('../polywhaler.js');

const SERVER = { name: 'polywhaler', version: '1.0.0' };
const PROTOCOL = '2024-11-05';

const TOOLS = [
  {
    name: 'polywhaler_status',
    description: 'Health of the PolyWhaler feed: last fetch, source (direct or proxy), trade count, last error and backoff. Read-only.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'polywhaler_bias',
    description: 'Signed whale notional per crypto asset over a lookback window. Positive = informed money leaning UP/YES. With asset+side, returns the alignment/veto signal the Kai lanes use. Read-only; never an order trigger.',
    inputSchema: {
      type: 'object',
      properties: {
        asset: { type: 'string', enum: ['BTC', 'ETH', 'SOL', 'XRP', 'HYPE'] },
        side: { type: 'string', enum: ['YES', 'NO'], description: 'Kalshi side to test against the flow' },
        window_min: { type: 'integer', minimum: 5, maximum: 1440, default: 60 },
        min_usd: { type: 'number', minimum: 0, default: 1000 },
        veto_usd: { type: 'number', minimum: 0, default: 25000 },
        time: { type: 'string', enum: ['1h', '6h', '1d', '7d'], default: '1d' },
        force: { type: 'boolean', default: false, description: 'Bypass the 5-minute cache' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'polywhaler_trades',
    description: 'Largest normalized PolyWhaler prints in the window: outcome, side, notional, wallet, smartMoneyScore, winRate, insider flag. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        asset: { type: 'string', enum: ['BTC', 'ETH', 'SOL', 'XRP', 'HYPE'] },
        side: { type: 'string', enum: ['BUY', 'SELL'] },
        window_min: { type: 'integer', minimum: 5, maximum: 1440, default: 60 },
        min_usd: { type: 'number', minimum: 0, default: 1000 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
        time: { type: 'string', enum: ['1h', '6h', '1d', '7d'], default: '1d' },
        force: { type: 'boolean', default: false },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'polywhaler_whales',
    description: 'Wallet leaderboard from PolyWhaler prints: volume, net direction, trade count, smartMoneyScore, winRate, confirmed-insider flag. Read-only.',
    inputSchema: {
      type: 'object',
      properties: {
        window_min: { type: 'integer', minimum: 5, maximum: 1440, default: 60 },
        min_usd: { type: 'number', minimum: 0, default: 1000 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
        time: { type: 'string', enum: ['1h', '6h', '1d', '7d'], default: '1d' },
        force: { type: 'boolean', default: false },
      },
      additionalProperties: false,
    },
  },
];

function text(value) {
  return { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] };
}
function fail(message) {
  return { content: [{ type: 'text', text: String(message) }], isError: true };
}

function cleanArgs(args) {
  const out = {};
  for (const [k, v] of Object.entries(args || {})) {
    if (v !== null && v !== undefined && v !== '') out[k] = v;
  }
  return out;
}

async function refresh(args) {
  const a = cleanArgs(args);
  const r = await pw.refresh({
    time: a.time, window_min: a.window_min, min_usd: a.min_usd,
    veto_usd: a.veto_usd, top_n: a.limit, force: a.force === true,
  });
  return r;
}

async function callTool(name, args) {
  const a = cleanArgs(args);
  if (name === 'polywhaler_status') {
    return text({ ok: !pw.status().error, ...pw.status(), defaults: pw.DEFAULTS });
  }
  if (name === 'polywhaler_bias') {
    const r = await refresh(a);
    if (!r.ok && !r.fold) return fail('PolyWhaler unavailable: ' + (r.error || 'no data'));
    if (a.asset) {
      const sig = pw.signal(r.fold, a.asset, a.side || 'YES', {
        veto_usd: a.veto_usd, min_usd: a.min_usd, min_trades: a.min_trades,
      });
      return text({ at: r.fold.at, source: r.source, cached: r.cached, error: r.error || null, signal: sig });
    }
    const assets = Object.values(r.fold.assets || {}).map(x => ({
      asset: x.asset, n: x.n, bias_usd: x.bias_usd, smart_bias_usd: x.smart_bias_usd,
      yes_usd: x.yes_usd, no_usd: x.no_usd, last_at: x.last_at,
    }));
    return text({ at: r.fold.at, source: r.source, cached: r.cached, error: r.error || null, window_min: r.fold.window_min, min_usd: r.fold.min_usd, n: r.fold.n, assets });
  }
  if (name === 'polywhaler_trades') {
    const r = await refresh(a);
    if (!r.ok && !r.fold) return fail('PolyWhaler unavailable: ' + (r.error || 'no data'));
    let rows = (r.fold.top || []).slice();
    if (a.asset) rows = rows.filter(x => x.asset === String(a.asset).toUpperCase());
    if (a.side) rows = rows.filter(x => x.side === String(a.side).toUpperCase());
    return text({ at: r.fold.at, source: r.source, cached: r.cached, error: r.error || null, n: rows.length, trades: rows.slice(0, a.limit || 25) });
  }
  if (name === 'polywhaler_whales') {
    const r = await refresh(a);
    if (!r.ok && !r.fold) return fail('PolyWhaler unavailable: ' + (r.error || 'no data'));
    const raw = pw.cachedTrades() || [];
    const rows = pw.whales(raw, {
      window_min: a.window_min, min_usd: a.min_usd, top_n: a.limit,
    });
    return text({ at: r.fold.at, source: r.source, cached: r.cached, error: r.error || null, n: rows.length, whales: rows });
  }
  return fail('Unknown tool: ' + name);
}

async function handle(msg) {
  const method = msg.method;
  const id = msg.id;
  if (method === 'initialize') {
    return { jsonrpc: '2.0', id, result: { protocolVersion: PROTOCOL, capabilities: { tools: {} }, serverInfo: SERVER } };
  }
  if (method === 'notifications/initialized' || method === 'initialized') return null;
  if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
  if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  if (method === 'tools/call') {
    const params = msg.params || {};
    try {
      const result = await callTool(params.name, params.arguments);
      return { jsonrpc: '2.0', id, result };
    } catch (e) {
      return { jsonrpc: '2.0', id, result: fail(String((e && e.message) || e)) };
    }
  }
  if (id === undefined || id === null) return null;
  return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } };
}

function send(obj) {
  if (!obj) return;
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', async (line) => {
  const raw = line.trim();
  if (!raw) return;
  let msg;
  try { msg = JSON.parse(raw); }
  catch (e) { send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }); return; }
  try { send(await handle(msg)); }
  catch (e) { send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: String((e && e.message) || e) } }); }
});
rl.on('close', () => process.exit(0));
process.stderr.write('polywhaler-mcp ' + SERVER.version + ' ready (read-only)\n');
