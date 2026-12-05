'use strict';
// TWO-SIDED MAKER (2026-12-05) - the closest Kalshi gets to "writing the bet, keeping the premium".
//
// THE ARITHMETIC. On a binary, buying YES at `yb` and NO at `nb` costs `yb + nb` and pays exactly
// $1.00 at settlement (one side always wins). So a resting bid on BOTH sides locks `1 - yb - nb`
// the moment both legs fill - no forecast, no direction, no model. That locked difference IS the
// premium; and because we POST (maker) the exchange charges nothing for it on this account
// (measured: 0 fee rows across 510 live fills).
//
// THE RISK, plainly: the legs fill independently. A one-legged fill is a directional position,
// and as the maker you are most likely to be filled exactly when the market is leaving you.
// Hence: paper first, judged on settled pairs.
//
// Refuses unless 1 - yb - nb >= min_pair_edge, because each leg carries ~ceil(0.07*p*(1-p)) of
// fee - at p~0.5 that is ~1.75c a leg, ~3.5c a pair.
function create(deps) {
  const FILLSIM = deps.FILLSIM;
  const getState = deps.getState;
  const log = deps.log || function () { };
  const persistTrade = deps.persistTrade;

  const MIN_PAIR_EDGE = 0.05;
  const MAX_MARKETS = 8;
  const TTL_SEC = 120;
  const STRATEGY = 'pair_maker';

  function st() {
    const s = getState();
    if (!s.pair_maker) {
      s.pair_maker = {
        enabled: deps.enabled !== false,
        quotes: {},
        legs: [],
        stats: { scans: 0, quoted: 0, refused_thin: 0, legs_filled: 0, pairs_locked: 0,
          paired_pnl: 0, unpaired: 0, unpaired_pnl: 0, pairs_settled: 0 },
      };
    }
    return s.pair_maker;
  }


  // quotes: [{ ticker, yes_bid, no_bid, close_time }]
  function run(quotes) {
    const h = st();
    if (!h.enabled || !FILLSIM) return;
    h.stats.scans++;
    for (const q of quotes || []) {
      try {
        const yb = Number(q.yes_bid), nb = Number(q.no_bid);
        if (!(yb > 0.02) || !(nb > 0.02)) continue;
        if (yb + nb >= 1.01) { h.stats.refused_thin++; continue; }
        const edge = Number((1 - yb - nb).toFixed(4));
        if (edge < MIN_PAIR_EDGE) { h.stats.refused_thin++; continue; }
        const live = h.legs.filter(l => l.market_id === q.ticker);
        if (live.length >= 2) continue;
        // TTL GUARD MUST WATCH THE QUOTE, NOT THE FILLS (caught by pair_quote.test.js): with no
        // fills yet there are no legs to age out, so a 90s scan loop stacked duplicate orders on
        // the same ticker every pass. A quote older than TTL_SEC may be refreshed; a fresh one
        // may not be duplicated.
        const prev = h.quotes[q.ticker];
        if (prev && Date.now() - prev.at < TTL_SEC * 1000) continue;
        if (Object.keys(h.quotes).length >= MAX_MARKETS && !h.quotes[q.ticker]) continue;
        const post = (side, bid) => {
          if (live.some(l => l.side === side)) return;
          FILLSIM.intent({
            ticker: q.ticker, side, bid: Number(bid.toFixed(2)), qty: 1,
            ttl_ms: TTL_SEC * 1000,
            book: {
              market_id: q.ticker, entry: bid, qty: 1, fair: bid, edge: edge / 2, kelly: 0,
              stop: null, take_profit: null, confidence: 0.5, expiration: q.close_time,
              extra: { side, pair_maker: true, pair_edge: edge },
            },
          });
        };
        post('YES', yb);
        post('NO', nb);
        h.quotes[q.ticker] = { yb, nb, edge, at: Date.now() };
        h.stats.quoted++;
      } catch (e) { }
    }
  }

  // A FILLSIM-confirmed print filled one of our resting bids.
  function bookFill(a) {
    const h = st();
    const x = a.extra || {};
    const side = x.side || 'NO';
    const leg = {
      id: 'pq-' + Math.random().toString(36).slice(2, 8),
      market_id: a.market_id, side,
      entry_price: a.entry, quantity: a.qty,
      cost: Number((a.qty * a.entry).toFixed(4)),
      pair_edge: x.pair_edge != null ? x.pair_edge : null,
      opened: new Date().toISOString(),
    };
    h.legs.push(leg);
    h.stats.legs_filled++;
    const other = h.legs.find(l => l.market_id === a.market_id && l.side !== side);
    if (other) {
      const cost = Number((leg.cost + other.cost).toFixed(4));
      h.stats.pairs_locked++;
      log('pair_locked', {
        market_id: a.market_id,
        yes_px: (side === 'YES' ? leg.entry_price : other.entry_price),
        no_px: (side === 'NO' ? leg.entry_price : other.entry_price),
        locked: Number((1 - cost).toFixed(4)),
      });
    } else {
      log('pair_leg_alone', { market_id: a.market_id, side, px: leg.entry_price });
    }
  }

  // Called for every finalized market, exactly like the harvester's sweep.
  function settleResult(ticker, resultYes) {
    const h = st();
    const legs = h.legs.filter(l => l.market_id === ticker);
    if (!legs.length) return 0;
    const paired = legs.length >= 2;
    let pnl = 0;
    for (const l of legs) {
      const won = (l.side === 'YES') === (resultYes === true);
      const payout = won ? Number(l.quantity) : 0;
      const legPnl = Number((payout - l.cost).toFixed(4));
      pnl = Number((pnl + legPnl).toFixed(4));
      if (persistTrade) {
        try {
          persistTrade({
            market_id: l.market_id, title: null, side: l.side, strategy: STRATEGY,
            entry_price: l.entry_price, exit_price: won ? 1 : 0, quantity: l.quantity,
            cost_basis: l.cost, proceeds: payout, pnl: legPnl,
            exit_reason: 'settled', result: won ? 'won' : 'lost',
            hold_seconds: Math.round((Date.now() - Date.parse(l.opened)) / 1000),
            exit_timestamp: new Date().toISOString(), opened: l.opened,
            fair_at_entry: l.entry_price, edge_at_entry: l.pair_edge,
          });
        } catch (e) { }
      }
    }
    h.legs = h.legs.filter(l => l.market_id !== ticker);
    delete h.quotes[ticker];
    if (paired) {
      h.stats.pairs_settled++;
      h.stats.paired_pnl = Number((h.stats.paired_pnl + pnl).toFixed(4));
      log('pair_settled', { market_id: ticker, pnl, result: resultYes ? 'yes' : 'no' });
    } else {
      h.stats.unpaired++;
      h.stats.unpaired_pnl = Number((h.stats.unpaired_pnl + pnl).toFixed(4));
      log('pair_unpaired_settled', { market_id: ticker, side: legs[0].side, pnl });
    }
    return pnl;
  }

  function snapshot() {
    const h = st();
    const s2 = Object.assign({}, h.stats);
    s2.open_legs = h.legs.length;
    s2.open_markets = Object.keys(h.quotes).length;
    s2.total_pnl = Number((s2.paired_pnl + s2.unpaired_pnl).toFixed(2));
    s2.pair_lock_rate = s2.legs_filled ? Number((2 * s2.pairs_settled / s2.legs_filled).toFixed(3)) : null;
    return { enabled: h.enabled, stats: s2, rules: { min_pair_edge: MIN_PAIR_EDGE, max_markets: MAX_MARKETS, ttl_sec: TTL_SEC } };
  }

  return { run, bookFill, settleResult, snapshot };
}

module.exports = { create };

