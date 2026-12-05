// Engine tests. Synthetic candles are used here on purpose (tests only, never shipped).
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  decisionTime,
  liquidityAt,
  cpSwap,
  simulatePool,
  backtest,
  maxDrawdown,
  median,
} from '../public/js/engine.js';

const C = 1_800_000_000; // created at, minute aligned
const k = (min, o, h, l, c, v = 100) => [C + min * 60, o, h, l, c, v];

// Zero-cost rules so price logic can be checked exactly.
const free = { curveFeePct: 0, ammFeePct: 0, networkFeeUsd: 0, positionUsd: 1, entryDelayMin: 60, minEntryVolumeUsd: 0, takeProfitPct: 50, stopLossPct: 30, maxHoldMin: 60 };
const deep = [[C, 1e12, 1]]; // effectively infinite liquidity

test('decision time rounds up to a whole minute', () => {
  assert.equal(decisionTime(C, 60), C + 3600);
  assert.equal(decisionTime(C + 1, 60), C + 3660);
});

test('liquidity uses the latest observation at or before t, never later', () => {
  const obs = [[C, 1000], [C + 600, 500], [C + 1200, null], [C + 1800, 50]];
  assert.equal(liquidityAt(obs, C - 1), null);
  assert.equal(liquidityAt(obs, C + 599), 1000);
  assert.equal(liquidityAt(obs, C + 1500), 500); // null obs is skipped
  assert.equal(liquidityAt(obs, C + 1800), 50);
});

test('constant product swap: fee and price impact', () => {
  // reserve 2000 => 1000 per side. 100 in, no fee: out = 1000*100/1100
  const a = cpSwap(100, 2000, 0);
  assert.ok(Math.abs(a.outUsd - 90.909090909) < 1e-6);
  assert.ok(Math.abs(a.impactPct - 9.0909090909) < 1e-6);
  const b = cpSwap(100, 2000, 1);
  assert.equal(b.fee, 1);
  assert.ok(Math.abs(b.outUsd - (1000 * 99) / 1099) < 1e-9);
  assert.equal(cpSwap(100, 0, 0).outUsd, 0); // empty pool returns nothing
});

test('no lookahead: entry ignores the candle that is still open at decision time', () => {
  // decision at minute 60. Candle at minute 59 closes exactly at T and counts.
  // A candle starting at minute 60 must not affect entry filters or price.
  const pool = { a: 'p', c: C, obs: deep, k: [k(0, 1, 1, 1, 1, 10), k(59, 1, 1, 1, 2, 10), k(60, 2, 9, 2, 9, 1e9)] };
  const res = simulatePool(pool, { ...free, minEntryVolumeUsd: 20 });
  assert.equal(res.trade.entryPrice, 2);
  assert.equal(res.trade.firstHourVolumeUsd, 20);
  const tooHigh = simulatePool(pool, { ...free, minEntryVolumeUsd: 21 });
  assert.equal(tooHigh.skip, 'volume filter');
});

test('no lookahead: a decision with no closed candles is skipped', () => {
  const pool = { a: 'p', c: C, obs: deep, k: [k(60, 1, 1, 1, 1)] };
  assert.equal(simulatePool(pool, free).skip, 'no trades before decision time');
});

test('take profit fills at the target level', () => {
  const pool = { a: 'p', c: C, obs: deep, k: [k(0, 1, 1, 1, 1), k(61, 1, 1.6, 0.9, 1.5)] };
  const t = simulatePool(pool, free).trade;
  assert.equal(t.reason, 'take profit');
  assert.equal(t.exitPrice, 1.5);
  assert.ok(Math.abs(t.ret - 0.5) < 1e-9);
});

test('stop is assumed to hit first when a candle touches both levels', () => {
  const pool = { a: 'p', c: C, obs: deep, k: [k(0, 1, 1, 1, 1), k(61, 1, 2, 0.5, 1)] };
  const t = simulatePool(pool, free).trade;
  assert.equal(t.reason, 'stop loss');
  assert.ok(Math.abs(t.ret + 0.3) < 1e-9);
});

test('gap through the stop fills at the open, not the stop level', () => {
  const pool = { a: 'p', c: C, obs: deep, k: [k(0, 1, 1, 1, 1), k(61, 0.1, 0.1, 0.05, 0.05)] };
  const t = simulatePool(pool, free).trade;
  assert.equal(t.reason, 'stop loss (gapped)');
  assert.ok(Math.abs(t.ret + 0.9) < 1e-9);
});

test('time exit uses the last close inside the hold window', () => {
  const pool = { a: 'p', c: C, obs: deep, k: [k(0, 1, 1, 1, 1), k(70, 1, 1.1, 0.95, 1.2), k(119, 1.2, 1.2, 1.2, 1.1), k(120, 3, 3, 3, 3)] };
  const t = simulatePool(pool, { ...free, takeProfitPct: 100 }).trade;
  assert.equal(t.reason, 'time exit');
  assert.equal(t.exitT, C + 120 * 60);
  assert.equal(t.exitPrice, 1.1); // candle at minute 120 is outside the window
});

test('dead pool: no trades after entry exits at the standing pool price', () => {
  const pool = { a: 'p', c: C, obs: deep, k: [k(0, 1, 1, 1, 1)] };
  const t = simulatePool(pool, free).trade;
  assert.equal(t.reason, 'time exit (no trades after entry)');
  assert.ok(Math.abs(t.ret) < 1e-9);
});

test('fees, slippage and network cost all reduce the return', () => {
  // reserve 2000 at entry and exit, flat price, $100 position, 1% fee, $0.5 network per swap
  const pool = { a: 'p', c: C, obs: [[C, 2000, 1]], k: [k(0, 1, 1, 1, 1)] };
  const t = simulatePool(pool, { ...free, positionUsd: 100, ammFeePct: 1, networkFeeUsd: 0.5 }).trade;
  const buyOut = (1000 * 99) / (1000 + 99);
  const sellIn = buyOut * 0.99;
  const sellOut = (1000 * sellIn) / (1000 + sellIn);
  const expected = (sellOut - 0.5) / 100.5 - 1;
  assert.ok(Math.abs(t.ret - expected) < 1e-12);
  assert.ok(t.slippageUsd > 0 && t.feesUsd > 1.9 && t.networkUsd === 1);
  assert.equal(t.midReturn, 0);
});

test('exit liquidity comes from the observation before the exit, so a drained pool hurts', () => {
  const obs = [[C, 2000], [C + 90 * 60, 20]];
  const pool = { a: 'p', c: C, obs, k: [k(0, 1, 1, 1, 1)] };
  const t = simulatePool(pool, { ...free, positionUsd: 100 }).trade;
  assert.equal(t.exitLiquidityUsd, 20);
  assert.ok(t.ret < -0.8);
});

test('summary stats and drawdown', () => {
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([1, 2, 3, 4]), 2.5);
  const trades = [
    { entryT: 1, pnlUsd: 10, pool: 'a' },
    { entryT: 2, pnlUsd: -30, pool: 'b' },
    { entryT: 3, pnlUsd: 5, pool: 'c' },
    { entryT: 4, pnlUsd: -10, pool: 'd' },
  ];
  assert.equal(maxDrawdown(trades), -35);
  const pools = [
    { a: 'x', c: C, obs: deep, k: [k(0, 1, 1, 1, 1), k(61, 1, 1.6, 1, 1.5)] },
    { a: 'y', c: C, obs: deep, k: [k(0, 1, 1, 1, 1), k(61, 1, 1, 0.5, 0.6)] },
    { a: 'z', c: C, obs: deep, k: [] },
  ];
  const res = backtest(pools, free);
  assert.equal(res.stats.trades, 2);
  assert.equal(res.stats.hitRate, 0.5);
  assert.equal(res.skipped['no trades before decision time'], 1);
  assert.ok(Math.abs(res.stats.meanReturn - 0.1) < 1e-9);
});

test('pump.fun curve depth follows from price and K', async () => {
  const { depthAt } = await import('../public/js/engine.js');
  const K = 30 * 1.073e9; // initial virtual SOL x virtual tokens
  const sol = [[C - 7200, 40], [C - 3600, 50], [C, 999]]; // hour starts
  const priceSol = 30 / 1.073e9; // launch price
  const pool = { kind: 'curve', qs: 'SOL', curveK: K, sol };
  // at C+60 the last completed hour is [C-3600, C) with close 50; the open hour is not used
  const d = depthAt(pool, C + 60, priceSol * 50);
  assert.ok(Math.abs(d - 2 * 30 * 50) < 1e-6);
});

test('AMM depth is scaled back from today by sqrt(price), drained pools are not modelled', async () => {
  const { depthAt } = await import('../public/js/engine.js');
  const pool = { kind: 'amm', qs: 'USD', fin: { r: 2000, pq: 4, qu: 1 } };
  assert.ok(Math.abs(depthAt(pool, C, 1) - 1000) < 1e-9); // price 4x lower => quote reserve 2x lower
  assert.equal(depthAt({ ...pool, fin: { r: 10, pq: 4, qu: 1 } }, C, 1), null);
  // stale pool reserve but the token has no liquidity left: treated as drained
  assert.equal(depthAt({ ...pool, tok: { tr: 0 } }, C, 1), null);
});

test('curve fee applies to curve pools, AMM fee to the rest', () => {
  const mk = (kind) => ({ a: 'p', kind, c: C, obs: deep, k: [k(0, 1, 1, 1, 1)] });
  const r = { ...free, curveFeePct: 1, ammFeePct: 0 };
  assert.equal(simulatePool(mk('curve'), r).trade.feePct, 1);
  assert.equal(simulatePool(mk('amm'), r).trade.feePct, 0);
});

test('a curve that graduates during the hold exits at graduation', () => {
  const pool = { a: 'p', c: C, g: C + 90 * 60, obs: deep, k: [k(0, 1, 1, 1, 1), k(70, 1, 1.2, 1, 1.2), k(100, 9, 9, 9, 9)] };
  const t = simulatePool(pool, { ...free, takeProfitPct: 1000, maxHoldMin: 120 }).trade;
  assert.equal(t.reason, 'curve graduated');
  assert.equal(t.exitT, C + 90 * 60);
  assert.equal(t.exitPrice, 1.2);
});
