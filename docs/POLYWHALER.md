# PolyWhaler — cross-venue whale flow (C7)

PolyWhaler (polywhaler.com, powered by the public Polymarket data API) publishes
Polymarket's **largest prints** with the three fields Kalshi's public API will
not give us:

| Field | Meaning |
|---|---|
| `outcome` | which side of the market the print bought (Yes/No or Up/Down) |
| `proxyWallet` | the wallet that printed |
| `traderQuality` | `smartMoneyScore`, `winRate`, `isConfirmedInsider`, `tier` |

The Kai lanes trade Kalshi BTC/ETH/XRP/HYPE up-down books. Polymarket runs the
same macro question at the same time. When PolyWhaler shows informed money
lifting **one side** of the Polymarket BTC book, that is a cross-venue
confirmation of the side our Kalshi model already likes — and when it leans hard
the other way it is a reason **not to press**.

## The law (non-negotiable)

* **Veto + confirmation only.** PolyWhaler is **never an entry trigger and never
  a sizer.** A lane must first pass its own fair-value, calibration, price-band,
  trading-hours and rehab gates. PolyWhaler can only stop a candidate those
  gates already accepted.
* **Fail-open by construction.** Any fetch, parse or schema surprise returns an
  empty fold (a `null` signal). A dead feed can never block a trade or crash the
  server.
* **Cached, never per tick.** One fold every 5 minutes (module cache + a backoff
  fence on HTTP 429). Rate-limiting this host costs nothing.
* **Read-only.** No code path in this module or its MCP server can place a
  Polymarket or Kalshi order.

## Files

| File | Role |
|---|---|
| `polywhaler.js` | Pure module: fetch (direct → read-only text proxy fallback), fold, per-asset bias, veto/confirm signal, wallet leaderboard. No fs/timers/state. |
| `tools/polywhaler-mcp.js` | Zero-dependency **MCP server** (stdio JSON-RPC 2.0) exposing the module to any MCP client. |
| `server.js` | Wires the module into the live server (below). |

## Server wiring (`server.js`)

* `runPolywhalerScan()` folds the feed once every 5 minutes
  (`state.polywhaler.scan_interval_ms`), plus a 15 s warm-up fetch on boot.
  The fold is persisted to `state.polywhaler.last`.
* `polywhalerSignal(asset, side)` returns the veto/confirm signal and is called
  from the **two booking paths**:
  * the per-asset lane entry (`server.js` ~L2439) — `pwSig.veto` skips the
    candidate, `pwSig.aligned && pwSig.strong` logs `polywhaler_confirm`;
  * the certainty/sniper scanner entry (~L4271) — same law, so the strongest
    lane also takes the strongest external check.
* HTTP surface:
  * `GET  /api/polywhaler` → status, config, per-asset bias, top prints, signals
  * `POST /api/polywhaler/refresh` → force a fetch now
  * `POST /api/polywhaler/toggle` → operator kill switch (`{enabled:false}`);
    optionally sets `veto_usd` / `min_usd`

### Config (defaults in `polywhaler.js:DEFAULTS`, override in `state.polywhaler`)

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | master switch |
| `time` | `1d` | PolyWhaler query window (`1h`/`6h`/`1d`/`7d`) |
| `window_min` | `60` | only prints inside this lookback drive the bias |
| `min_usd` | `1000` | ignore dust |
| `min_signal_usd` | `5000` | below this the bias is "no signal" |
| `veto_usd` | `25000` | opposing net flow that can veto an accepted entry |
| `min_trades` | `5` | a 1-print "bias" is noise, never a veto |
| `smart_score` | `60` | `smartMoneyScore` that earns extra weight |
| `cache_ms` | `300000` | fold cache (5 min) |
| `max_trades` / `top_n` | `5000` / `25` | fold limits |

## MCP server usage

The MCP server speaks newline-delimited JSON-RPC 2.0 over stdio and needs no
dependencies beyond the repo's Node install.

Verify it manually (no MCP client required):

```powershell
# list tools
'{ "jsonrpc":"2.0","id":1,"method":"tools/list" }' | node tools/polywhaler-mcp.js
# ask for BTC bias + the YES/NO signals the lanes use
'{ "jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"polywhaler_bias","arguments":{"asset":"BTC","side":"YES"}} }' | node tools/polywhaler-mcp.js
```

### Tools exposed

| Tool | Args | Returns |
|---|---|---|
| `polywhaler_status` | — | cache/source/backoff/error state |
| `polywhaler_bias` | `asset?`, `side?` | per-asset signed flow, or the veto/confirm signal for a side |
| `polywhaler_trades` | `asset?`, `side?`, `limit?` | largest normalized prints |
| `polywhaler_whales` | `limit?` | wallet leaderboard by notional + net direction |

### Register it in an MCP client

OpenCode (`~/.config/opencode/opencode.json`) / most clients use a `mcp` block:

```json
{
  "mcp": {
    "polywhaler": {
      "type": "local",
      "enabled": true,
      "command": ["node", "C:\\Users\\Device\\GitReposMine\\Kai-Mirror\\tools\\polywhaler-mcp.js"]
    }
  }
}
```

Claude Desktop uses `mcpServers`:

```json
{
  "mcpServers": {
    "polywhaler": {
      "command": "node",
      "args": ["C:\\Users\\Device\\GitReposMine\\Kai-Mirror\\tools\\polywhaler-mcp.js"]
    }
  }
}
```

## Tests

```bash
node polywhaler.test.js   # direction math + the fail-open veto law (no network)
```

## Relationship to the Kalshi whale logger

The `whale_prints` table + `runWhaleScan()` + `whale_wake.js` are the
**Kalshi-side** whale-burst learn sweep (C2). PolyWhaler is a **separate,
cross-venue** feed that folds into `state.polywhaler` and only supplies the
entry veto/confirm. The two do not share a table; the join is by asset + side.
