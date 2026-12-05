// Long-running collector. Builds a survivorship-free universe of new Solana pools.
//
// 1. Samples the CoinGecko new-pools feed (page 1, the 20 newest pools) on a fixed
//    cadence. Every pool seen is kept, whatever happens to it later.
// 2. Re-observes every tracked pool (reserve, price, volume, tx counts) while it is
//    young, so the backtest has a real liquidity time series for slippage.
// 3. When a pool reaches HORIZON_H hours of age, fetches its minute OHLCV for the
//    window [created, created + HORIZON_H].
//
// State lives in data/raw/ (gitignored). scripts/build-dataset.mjs turns it into
// the committed dataset in public/data/.
//
// Usage: node scripts/collect.mjs            (runs until stopped)
//        STOP_NEW_AT=2026-12-06T00:00:00Z node scripts/collect.mjs
import fs from 'node:fs';
import path from 'node:path';
import { onchain, mode, RateLimited } from '../lib/cg.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const RAW = path.join(ROOT, 'data/raw');
const STATE = path.join(RAW, 'collect-state.json');
const OHLCV_DIR = path.join(RAW, 'ohlcv');
fs.mkdirSync(OHLCV_DIR, { recursive: true });

const HORIZON_H = Number(process.env.HORIZON_H || 4);
const NEW_POOLS_EVERY_S = Number(process.env.NEW_POOLS_EVERY_S || 240);
const MIN_GAP_MS = Number(process.env.MIN_GAP_MS || (mode() === 'pro' ? 400 : 4500));
const STOP_NEW_AT = process.env.STOP_NEW_AT ? Date.parse(process.env.STOP_NEW_AT) : Infinity;
const SKIP_OHLCV_BELOW_VOL = 50; // USD, see README: entry filters start at $50

const log = (...a) => {
  const line = `[${new Date().toISOString()}] ${a.join(' ')}`;
  console.log(line);
};

let state = fs.existsSync(STATE)
  ? JSON.parse(fs.readFileSync(STATE, 'utf8'))
  : { started_at: new Date().toISOString(), source_mode: mode(), new_pools_calls: [], pools: {} };

function save() {
  const tmp = STATE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, STATE);
}

let gap = MIN_GAP_MS;
let lastCall = 0;
async function call(p) {
  for (;;) {
    const wait = lastCall + gap - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastCall = Date.now();
    try {
      const j = await onchain(p);
      gap = Math.max(MIN_GAP_MS, Math.floor(gap * 0.9));
      return j;
    } catch (e) {
      if (e instanceof RateLimited) {
        gap = Math.min(60000, gap * 2);
        log('429, gap now', gap, 'ms');
        continue;
      }
      throw e;
    }
  }
}

const num = (x) => (x == null || x === '' ? null : Number(x));
const relId = (r) => r?.data?.id?.replace(/^solana_/, '') ?? null;

function observe(p, t) {
  const a = p.attributes;
  return [
    t,
    num(a.reserve_in_usd),
    num(a.base_token_price_usd),
    num(a.volume_usd?.h1),
    num(a.volume_usd?.h24),
    (a.transactions?.h1?.buys ?? 0) + (a.transactions?.h1?.sells ?? 0),
    (a.transactions?.h24?.buys ?? 0) + (a.transactions?.h24?.sells ?? 0),
    num(a.base_token_price_quote_token),
    num(a.quote_token_price_usd),
  ];
}

async function pollNewPools() {
  const t = Math.floor(Date.now() / 1000);
  const j = await call('/networks/solana/new_pools?page=1&include=dex');
  let added = 0;
  for (const p of j.data || []) {
    const a = p.attributes;
    if (state.pools[a.address]) continue;
    state.pools[a.address] = {
      address: a.address,
      name: a.name,
      dex: relId(p.relationships?.dex),
      base_mint: relId(p.relationships?.base_token),
      quote_mint: relId(p.relationships?.quote_token),
      created_at: Math.floor(Date.parse(a.pool_created_at) / 1000),
      first_seen_at: t,
      fdv_usd_first: num(a.fdv_usd),
      obs: [observe(p, t)],
      ohlcv: null,
    };
    added++;
  }
  state.new_pools_calls.push([t, (j.data || []).length, added]);
  save();
  log(`new_pools: ${added} new, tracked ${Object.keys(state.pools).length}`);
}

function obsDue(pl, now) {
  const age = now - pl.created_at;
  if (age > (HORIZON_H + 0.5) * 3600) return null;
  const last = pl.obs[pl.obs.length - 1][0];
  const every = age < 5400 ? 600 : 1200;
  return last + every - now; // <= 0 means overdue
}

async function refreshObs() {
  const now = Math.floor(Date.now() / 1000);
  const due = Object.values(state.pools)
    .map((pl) => [pl, obsDue(pl, now)])
    .filter(([, d]) => d !== null && d <= 0)
    .sort((x, y) => x[1] - y[1])
    .slice(0, 30)
    .map(([pl]) => pl);
  if (!due.length) return false;
  const j = await call(`/networks/solana/pools/multi/${due.map((p) => p.address).join(',')}`);
  const t = Math.floor(Date.now() / 1000);
  const got = new Set();
  for (const p of j.data || []) {
    const pl = state.pools[p.attributes.address];
    if (!pl) continue;
    pl.obs.push(observe(p, t));
    got.add(pl.address);
  }
  // Pools the API no longer returns are recorded as missing, not dropped.
  for (const pl of due) if (!got.has(pl.address)) pl.obs.push([t, null, null, null, null, null, null, null, null]);
  save();
  log(`obs: refreshed ${got.size}/${due.length}`);
  return true;
}

async function fetchOhlcv() {
  const now = Math.floor(Date.now() / 1000);
  const ready = Object.values(state.pools)
    .filter((pl) => !pl.ohlcv && now - pl.created_at >= HORIZON_H * 3600 + 120)
    .sort((a, b) => a.created_at - b.created_at);
  if (!ready.length) return false;
  const pl = ready[0];
  const maxVol = Math.max(0, ...pl.obs.map((o) => o[4] ?? 0));
  if (maxVol < SKIP_OHLCV_BELOW_VOL) {
    pl.ohlcv = { status: 'skipped_low_volume', max_h24_volume_usd: maxVol };
    save();
    return true;
  }
  const end = pl.created_at + HORIZON_H * 3600 + 60;
  const j = await call(
    `/networks/solana/pools/${pl.address}/ohlcv/minute?aggregate=1&limit=1000&currency=usd&before_timestamp=${end}`
  );
  const list = j?.data?.attributes?.ohlcv_list || [];
  fs.writeFileSync(
    path.join(OHLCV_DIR, `${pl.address}.json`),
    JSON.stringify({ fetched_at: Math.floor(Date.now() / 1000), before_timestamp: end, ohlcv_list: list, meta: j.meta || null })
  );
  pl.ohlcv = { status: 'ok', candles: list.length, fetched_at: Math.floor(Date.now() / 1000) };
  save();
  log(`ohlcv: ${pl.name} ${list.length} candles`);
  return true;
}

let lastNew = 0;
log(`collector start, mode=${mode()}, horizon=${HORIZON_H}h, gap=${MIN_GAP_MS}ms`);
for (;;) {
  try {
    const now = Date.now();
    if (now < STOP_NEW_AT && now - lastNew >= NEW_POOLS_EVERY_S * 1000) {
      lastNew = now;
      await pollNewPools();
      continue;
    }
    if (await refreshObs()) continue;
    if (await fetchOhlcv()) continue;
    const pending = Object.values(state.pools).filter((p) => !p.ohlcv).length;
    if (now >= STOP_NEW_AT && pending === 0) {
      log('done: all pools have OHLCV or were skipped');
      break;
    }
    await new Promise((r) => setTimeout(r, 5000));
  } catch (e) {
    log('error:', e.message);
    await new Promise((r) => setTimeout(r, 10000));
  }
}
