// Graveyard backtest engine. Pure functions, no I/O. Runs in the browser and in Node tests.
//
// Pool shape (from public/data/universe.json, see scripts/build-dataset.mjs):
//   { a, n, dex, c (created, unix s), obs: [[t, reserveUsd, priceUsd], ...],
//     k: [[t, o, h, l, c, vUsd], ...] minute candles ascending, t = candle start }
//
// Timing rules (no lookahead):
//   decision time T = created + entryDelayMin, rounded UP to the next minute boundary.
//   Entry filters only see candles that have CLOSED by T (t + 60 <= T).
//   Entry price is the pool price at T: the close of the last closed candle.
//   Liquidity at any time t is the latest reserve observation taken at or before t.
//   Exits are checked on candles that start at or after T.

export const MINUTE = 60;

export const DEFAULT_RULES = {
  entryDelayMin: 60,
  minEntryVolumeUsd: 1000,
  minFirstHourChangePct: null, // optional momentum filter, null = off
  takeProfitPct: 50,
  stopLossPct: 30,
  maxHoldMin: 120,
  positionUsd: 100,
  feePct: 0.25, // swap fee per side, percent
  networkFeeUsd: 0.01, // per swap
};

export function decisionTime(createdAt, entryDelayMin) {
  const raw = createdAt + entryDelayMin * MINUTE;
  return Math.ceil(raw / MINUTE) * MINUTE;
}

// Latest non-null reserve observation at or before t. Returns null if none.
export function liquidityAt(obs, t) {
  let best = null;
  for (const o of obs) {
    if (o[0] > t) break;
    if (o[1] != null && Number.isFinite(o[1])) best = o[1];
  }
  return best;
}

// Constant-product swap of `amountInUsd` worth of input into a pool whose total
// reserve is `reserveUsd` (half on each side). Fee is taken from the input.
// Returns the USD value received at the pre-trade mid price and the impact.
export function cpSwap(amountInUsd, reserveUsd, feePct) {
  const afterFee = amountInUsd * (1 - feePct / 100);
  const fee = amountInUsd - afterFee;
  if (!(reserveUsd > 0)) return { outUsd: 0, fee, impactPct: 100, afterFee };
  const x = reserveUsd / 2;
  const outUsd = (x * afterFee) / (x + afterFee);
  return { outUsd, fee, impactPct: (1 - outUsd / afterFee) * 100, afterFee };
}

export function simulatePool(pool, rules) {
  const r = { ...DEFAULT_RULES, ...rules };
  const T = decisionTime(pool.c, r.entryDelayMin);
  const candles = pool.k || [];
  const closed = candles.filter((k) => k[0] + MINUTE <= T);
  if (!closed.length) return { skip: 'no trades before decision time' };
  const vol = closed.reduce((s, k) => s + (k[5] || 0), 0);
  if (vol < r.minEntryVolumeUsd) return { skip: 'volume filter' };
  const P = closed[closed.length - 1][4];
  if (!(P > 0)) return { skip: 'no price' };
  if (r.minFirstHourChangePct != null) {
    const first = closed[0][1];
    const chg = (P / first - 1) * 100;
    if (!(chg >= r.minFirstHourChangePct)) return { skip: 'momentum filter' };
  }
  const L0 = liquidityAt(pool.obs, T);
  if (L0 == null) return { skip: 'no liquidity observation' };

  // Entry: buy positionUsd of token. Value at mid of what we receive:
  const buy = cpSwap(r.positionUsd, L0, r.feePct);
  const qty = buy.outUsd / P; // tokens received
  const entryEffPrice = r.positionUsd / qty;
  const entrySlipUsd = buy.afterFee - buy.outUsd;

  const tp = r.takeProfitPct != null ? P * (1 + r.takeProfitPct / 100) : Infinity;
  const sl = r.stopLossPct != null ? P * (1 - r.stopLossPct / 100) : -Infinity;
  const tEnd = T + r.maxHoldMin * MINUTE;

  let exit = null;
  let lastClose = P;
  let tradesAfter = 0;
  for (const k of candles) {
    const [t, o, h, l, c] = k;
    if (t < T) continue;
    if (t + MINUTE > tEnd) break;
    tradesAfter++;
    if (o <= sl) exit = { t, price: o, reason: 'stop loss (gapped)' };
    else if (o >= tp) exit = { t, price: o, reason: 'take profit (gapped)' };
    else if (l <= sl) exit = { t, price: sl, reason: 'stop loss' }; // stop checked first: worst case
    else if (h >= tp) exit = { t, price: tp, reason: 'take profit' };
    if (exit) break;
    lastClose = c;
  }
  if (!exit) {
    exit = {
      t: tEnd,
      price: lastClose,
      reason: tradesAfter ? 'time exit' : 'time exit (no trades after entry)',
    };
  }
  const Lx = liquidityAt(pool.obs, exit.t);
  const grossOutUsd = qty * exit.price; // value at mid
  const sell = cpSwap(grossOutUsd, Lx ?? 0, r.feePct);
  const exitSlipUsd = sell.afterFee - sell.outUsd;
  const proceeds = Math.max(0, sell.outUsd - r.networkFeeUsd);
  const cost = r.positionUsd + r.networkFeeUsd;
  const ret = proceeds / cost - 1;
  return {
    trade: {
      pool: pool.a,
      name: pool.n,
      dex: pool.dex,
      entryT: T,
      entryPrice: P,
      entryEffPrice,
      entryLiquidityUsd: L0,
      entryImpactPct: buy.impactPct,
      firstHourVolumeUsd: vol,
      exitT: exit.t,
      exitPrice: exit.price,
      exitLiquidityUsd: Lx,
      exitImpactPct: sell.impactPct,
      reason: exit.reason,
      midReturn: exit.price / P - 1,
      ret,
      pnlUsd: proceeds - cost,
      feesUsd: buy.fee + sell.fee,
      slippageUsd: entrySlipUsd + exitSlipUsd,
      networkUsd: 2 * r.networkFeeUsd,
    },
  };
}

export function median(xs) {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Max peak-to-trough fall of cumulative P&L, trades taken in entry order with equal stake.
export function maxDrawdown(trades) {
  const ordered = [...trades].sort((a, b) => a.entryT - b.entryT || (a.pool < b.pool ? -1 : 1));
  let eq = 0;
  let peak = 0;
  let dd = 0;
  for (const t of ordered) {
    eq += t.pnlUsd;
    peak = Math.max(peak, eq);
    dd = Math.min(dd, eq - peak);
  }
  return dd;
}

export function summarize(trades, rules) {
  const r = { ...DEFAULT_RULES, ...rules };
  const rets = trades.map((t) => t.ret);
  const n = trades.length;
  const sum = (f) => trades.reduce((s, t) => s + f(t), 0);
  return {
    trades: n,
    hitRate: n ? trades.filter((t) => t.ret > 0).length / n : null,
    medianReturn: median(rets),
    meanReturn: n ? rets.reduce((a, b) => a + b, 0) / n : null,
    meanMidReturn: n ? sum((t) => t.midReturn) / n : null,
    worstTrade: n ? Math.min(...rets) : null,
    bestTrade: n ? Math.max(...rets) : null,
    totalPnlUsd: sum((t) => t.pnlUsd),
    maxDrawdownUsd: maxDrawdown(trades),
    maxDrawdownStakes: maxDrawdown(trades) / r.positionUsd,
    avgFeesUsd: n ? sum((t) => t.feesUsd) / n : null,
    avgSlippageUsd: n ? sum((t) => t.slippageUsd) / n : null,
    avgEntryImpactPct: n ? sum((t) => t.entryImpactPct) / n : null,
    avgCostPct: n ? (sum((t) => t.feesUsd + t.slippageUsd + t.networkUsd) / n / r.positionUsd) * 100 : null,
  };
}

export function backtest(pools, rules) {
  const trades = [];
  const skipped = {};
  for (const p of pools) {
    const res = simulatePool(p, rules);
    if (res.trade) trades.push(res.trade);
    else skipped[res.skip] = (skipped[res.skip] || 0) + 1;
  }
  return { trades, skipped, stats: summarize(trades, rules) };
}
