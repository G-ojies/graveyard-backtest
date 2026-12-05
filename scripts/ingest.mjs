// Builds the backtest universe from CoinGecko, dead pools included.
//
// 1. Discovery: /onchain/pools/megafilter (pro) sorted by pool creation, one band per
//    hour of pool age. The newest PAGES x 20 pools of each hourly band are taken,
//    whatever happened to them afterwards.
// 2. Minute OHLCV for each pool over [created, created + HORIZON_H].
// 3. Final snapshot: token state incl. launchpad graduation (tokens/multi).
// 4. SOL/USD hourly series for converting prices to SOL.
// 5. On-chain cross-check of a sample of pools against Solana mainnet.
//
// Every response is cached on disk (data/raw/cache), so reruns are free.
// Usage: node scripts/ingest.mjs   (env: AGE_FROM_H, HOURS, PAGES, HORIZON_H)
import fs from 'node:fs';
import path from 'node:path';
import { cachedCall, counts } from '../lib/cache.js';
import { mode } from '../lib/cg.js';
import { checkPoolOnChain, readPumpGlobal, WSOL, STABLES } from '../lib/solana.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const OUT = path.join(ROOT, 'public/data/universe.json');
const AGE_FROM_H = Number(process.env.AGE_FROM_H || 97);
const HOURS = Number(process.env.HOURS || 24);
const PAGES = Number(process.env.PAGES || 4);
const HORIZON_H = Number(process.env.HORIZON_H || 12);
const ONCHAIN_SAMPLE = Number(process.env.ONCHAIN_SAMPLE || 24);
const SOL_USDC_POOL = '58oQChx4yWmvKdwLLZzBi4ChoCc2fqCUWBkwMihLYQo2'; // Raydium SOL/USDC

if (mode() !== 'pro') {
  console.log('No COINGECKO_API_KEY: megafilter needs the pro key. Set it in .env.');
  process.exit(1);
}
const num = (x) => (x == null || x === '' ? null : Number(x));
const sig = (x, d = 6) => (x == null || !Number.isFinite(x) ? null : Number(x.toPrecision(d)));
const rel = (r) => r?.data?.id?.replace(/^solana_/, '') ?? null;
const chunks = (a, n) => Array.from({ length: Math.ceil(a.length / n) }, (_, i) => a.slice(i * n, i * n + n));
// The first run fixes the snapshot time. Reruns reuse cached responses, so they keep it.
const RUN_AT_FILE = path.join(ROOT, 'data/raw/run-at.txt');
if (!fs.existsSync(RUN_AT_FILE)) fs.writeFileSync(RUN_AT_FILE, new Date().toISOString());
const runAt = new Date(fs.readFileSync(RUN_AT_FILE, 'utf8').trim());

// 1. discovery
const found = new Map();
const bands = [];
for (let h = AGE_FROM_H; h < AGE_FROM_H + HOURS; h++) {
  let n = 0;
  for (let pg = 1; pg <= PAGES; pg++) {
    const j = await cachedCall('onchain', `/pools/megafilter?networks=solana&pool_created_hour_min=${h}&pool_created_hour_max=${h + 1}&sort=pool_created_at_desc&page=${pg}`);
    for (const p of j.data || []) {
      const a = p.attributes;
      if (found.has(a.address)) continue;
      n++;
      found.set(a.address, {
        a: a.address,
        n: a.name,
        dex: rel(p.relationships?.dex),
        m: rel(p.relationships?.base_token),
        q: rel(p.relationships?.quote_token),
        c: Math.floor(Date.parse(a.pool_created_at) / 1000),
        fin: {
          r: sig(num(a.reserve_in_usd)),
          v24: sig(num(a.volume_usd?.h24)),
          tx24: (a.transactions?.h24?.buys ?? 0) + (a.transactions?.h24?.sells ?? 0),
          px: sig(num(a.base_token_price_usd)),
          pq: sig(num(a.base_token_price_quote_token)),
          qu: sig(num(a.quote_token_price_usd)),
        },
      });
    }
    if ((j.data || []).length < 20) break;
  }
  bands.push([h, n]);
}
console.log(`discovered ${found.size} pools in ${HOURS} hourly bands; calls`, counts);

const all = [...found.values()];
const quoteKind = (q) => (q === WSOL ? 'SOL' : STABLES[q] ? 'USD' : null);
const pools = all.filter((p) => quoteKind(p.q));
const excludedQuote = all.length - pools.length;

// 2. OHLCV (a few requests in flight; the cache layer paces and retries)
let i = 0;
async function fetchOhlcv(p) {
  const end = p.c + HORIZON_H * 3600 + 60;
  const j = await cachedCall('onchain', `/networks/solana/pools/${p.a}/ohlcv/minute?aggregate=1&limit=1000&currency=usd&before_timestamp=${end}`);
  p.k = (j?.data?.attributes?.ohlcv_list || [])
    .filter((c) => c[0] >= p.c - 60 && c[0] < p.c + HORIZON_H * 3600)
    .sort((a, b) => a[0] - b[0])
    .map(([t, o, h, l, c, v]) => [Math.round((t - p.c) / 60), sig(o), sig(h), sig(l), sig(c), sig(v, 4)]);
  if (++i % 200 === 0) console.log(`ohlcv ${i}/${pools.length}`, counts);
}
const queue = [...pools];
await Promise.all(Array.from({ length: Number(process.env.CONCURRENCY || 6) }, async () => {
  while (queue.length) await fetchOhlcv(queue.shift());
}));

// 3. token snapshot
const mints = [...new Set(pools.map((p) => p.m).filter(Boolean))];
const tok = {};
for (const c of chunks(mints, 30)) {
  const j = await cachedCall('onchain', `/networks/solana/tokens/multi/${c.join(',')}`);
  for (const t of j.data || []) {
    const a = t.attributes;
    const lp = a.launchpad_details || null;
    tok[a.address] = {
      sym: a.symbol,
      tr: sig(num(a.total_reserve_in_usd)),
      tv: sig(num(a.volume_usd?.h24)),
      fdv: sig(num(a.fdv_usd)),
      lp: lp ? { pct: num(lp.graduation_percentage), done: !!lp.completed, at: lp.completed_at ? Math.floor(Date.parse(lp.completed_at) / 1000) : null, dest: lp.migrated_destination_pool_address || null } : null,
    };
  }
}
console.log(`tokens: ${Object.keys(tok).length}; calls`, counts);

// 4. SOL/USD hourly
const solJ = await cachedCall('onchain', `/networks/solana/pools/${SOL_USDC_POOL}/ohlcv/hour?aggregate=1&limit=1000&currency=usd&before_timestamp=${Math.floor(runAt.getTime() / 3600000) * 3600}`);
const solHourly = (solJ.data?.attributes?.ohlcv_list || []).map((c) => [c[0], sig(c[4])]).sort((a, b) => a[0] - b[0]);

// 5. on-chain checks (fresh CoinGecko numbers + chain read at the same moment)
let pumpGlobal = null;
try {
  pumpGlobal = await readPumpGlobal();
} catch (e) {
  console.log('pump global read failed', e.message);
}
const solNow = solHourly.length ? solHourly[solHourly.length - 1][1] : null;
const live = pools.filter((p) => ['pump-fun', 'pumpswap'].includes(p.dex) && p.fin.tx24 > 0);
const step = Math.max(1, Math.floor(live.length / ONCHAIN_SAMPLE));
const sample = live.filter((_, idx) => idx % step === 0).slice(0, ONCHAIN_SAMPLE);
const checks = [];
if (sample.length) {
  const fresh = await cachedCall('onchain', `/networks/solana/pools/multi/${sample.map((p) => p.a).join(',')}?t=${Math.floor(Date.now() / 60000)}`);
  const byAddr = Object.fromEntries((fresh.data || []).map((p) => [p.attributes.address, p.attributes]));
  for (const p of sample) {
    const a = byAddr[p.a];
    try {
      const chk = await checkPoolOnChain(p.a, p.dex);
      const qu = num(a?.quote_token_price_usd);
      checks.push({
        a: p.a, n: p.n, dex: p.dex, checked_at: new Date().toISOString(),
        cg_reserve_usd: sig(num(a?.reserve_in_usd)),
        cg_price_quote: sig(num(a?.base_token_price_quote_token)),
        chain_price_quote: sig(chk.price_sol),
        chain_depth_usd: chk.supported && qu ? sig(2 * chk.quote_sol * qu) : null,
        kind: chk.kind || null, complete: chk.complete ?? null, supported: chk.supported, note: chk.note,
      });
    } catch (e) {
      checks.push({ a: p.a, n: p.n, dex: p.dex, error: e.message.slice(0, 120) });
    }
    await new Promise((r) => setTimeout(r, 300));
  }
}
console.log(`on-chain checks: ${checks.filter((c) => c.supported).length}/${checks.length} ok`);

// assemble
let candles = 0;
const out = pools.map((p) => {
  const t = tok[p.m] || null;
  const g = t?.lp?.done && t.lp.dest && t.lp.dest !== p.a && t.lp.at ? t.lp.at : null;
  candles += p.k.length;
  return { a: p.a, n: p.n, dex: p.dex, m: p.m, qs: quoteKind(p.q), kind: p.dex === 'pump-fun' ? 'curve' : 'amm', c: p.c, g, k: p.k, fin: p.fin, tok: t };
});
const created = out.map((p) => p.c);
const dataset = {
  meta: {
    title: 'Solana pools created in a fixed window, sampled from the CoinGecko megafilter',
    built_at: runAt.toISOString(),
    source_mode: mode(),
    created_from: new Date(Math.min(...created) * 1000).toISOString(),
    created_to: new Date(Math.max(...created) * 1000).toISOString(),
    sampling: `For each hour of pool age from ${AGE_FROM_H}h to ${AGE_FROM_H + HOURS}h before ${runAt.toISOString()}, the newest ${PAGES * 20} pools listed by the megafilter (sorted by pool_created_at). Every pool is kept, alive or dead.`,
    bands,
    horizon_hours: HORIZON_H,
    pools: out.length,
    excluded_non_sol_usd_quote: excludedQuote,
    candles,
    // every network call ever made for this dataset is one line in data/raw/calls.log
    api_calls: { network: fs.readFileSync(path.join(ROOT, 'data/raw/calls.log'), 'utf8').split('\n').filter((l) => l.includes(' pro ') || l.includes(' keyless ')).length },
    endpoints: [
      'GET /onchain/pools/megafilter?networks=solana&pool_created_hour_min&pool_created_hour_max&sort=pool_created_at_desc&page',
      'GET /onchain/networks/solana/pools/{address}/ohlcv/minute?aggregate=1&limit=1000&currency=usd&before_timestamp',
      'GET /onchain/networks/solana/tokens/multi/{addresses}',
      'GET /onchain/networks/solana/pools/{SOL/USDC pool}/ohlcv/hour',
      'GET /onchain/networks/solana/pools/multi/{addresses}',
    ],
    sol_usd_hourly: solHourly,
    pump_global: pumpGlobal,
    onchain_checks: checks,
  },
  pools: out,
};
fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(dataset));
console.log(`wrote ${OUT}: ${out.length} pools, ${candles} candles, ${(fs.statSync(OUT).size / 1e6).toFixed(2)} MB; calls`, counts);
