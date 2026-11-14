'use strict';

// Near-expiry family: in the final 5 minutes, when the market is statistically decided, buy the favoured side.

const V2_SERIES = new Set(['KXETH15M', 'KXHYPE15M', 'KXBTCD', 'KXETHD', 'KXXRPD']);

module.exports = [
  {
    name: 'near_expiry_certainty',
    description: 'tau<=300s and |z|>=2: buy the favoured side (fair>=0.5) if its ask<=0.95. Taker at ask.',
    decide(ctx) {
      if (ctx.tau_sec > 300) return null;
      if (!(Math.abs(ctx.z) >= 2)) return null;
      const side = ctx.fair_yes >= 0.5 ? 'YES' : 'NO';
      const ask = side === 'YES' ? ctx.quotes.yes_ask : ctx.quotes.no_ask;
      if (ask > 0.95) return null;
      return { side, qty: 1, limit_price: ask };
    },
  },
  {
    // V2 (2026-11-11): the parent's own per-series table convicted KXHYPE
    // hourly (n=223, ev -0.037, pnl -8.20 of the parent's -8.94 total) plus
    // KXBTC15M (-0.018) and KXXRP15M (-0.116), while KXETH15M/KXHYPE15M/
    // KXBTCD/KXETHD/KXXRPD were all positive at avg prices <= 0.93. V2 =
    // parent rules + convicted-series exclusion + 0.93 ask cap (above 0.93,
    // fee + loss asymmetry swallows the margin; every winning series averaged
    // <= 0.93). HONESTY NOTE: the filter was derived from the SAME 14d window
    // the verdict is computed on - treat PROVEN here as hypothesis-grade,
    // not out-of-sample proof. The live certainty lane trades this thesis
    // with vaccine gating for the real proof.
    name: 'near_expiry_certainty_v2',
    description: 'Parent + convicted-series exclusion (no KXHYPE hourly/KXBTC15M/KXXRP15M) + ask<=0.93. Filter in-window derived - hypothesis grade.',
    decide(ctx) {
      if (!V2_SERIES.has(ctx.series)) return null;
      if (ctx.tau_sec > 300) return null;
      if (!(Math.abs(ctx.z) >= 2)) return null;
      const side = ctx.fair_yes >= 0.5 ? 'YES' : 'NO';
      const ask = side === 'YES' ? ctx.quotes.yes_ask : ctx.quotes.no_ask;
      if (ask > 0.93) return null;
      return { side, qty: 1, limit_price: ask };
    },
  },
];
