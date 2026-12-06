// Re-runs only the on-chain cross-check for the pools already sampled in the dataset
// and rewrites meta.onchain_checks. Everything else in universe.json is left as is.
// Usage: node --env-file=.env scripts/recheck-onchain.mjs
import fs from 'node:fs';
import path from 'node:path';
import { cachedCall } from '../lib/cache.js';
import { checkPoolOnChain } from '../lib/solana.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const OUT = path.join(ROOT, 'public/data/universe.json');
const num = (x) => (x == null || x === '' ? null : Number(x));
const sig = (x, d = 6) => (x == null || !Number.isFinite(x) ? null : Number(x.toPrecision(d)));

const raw = fs.readFileSync(OUT, 'utf8');
const data = JSON.parse(raw);
const sample = data.meta.onchain_checks.map((c) => ({ a: c.a, n: c.n, dex: c.dex }));
const fresh = await cachedCall('onchain', `/networks/solana/pools/multi/${sample.map((p) => p.a).join(',')}?t=${Math.floor(Date.now() / 60000)}`);
const byAddr = Object.fromEntries((fresh.data || []).map((p) => [p.attributes.address, p.attributes]));
const checks = [];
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
      virtual_sol: chk.virtual_sol ? sig(chk.virtual_sol) : undefined,
      kind: chk.kind || null, complete: chk.complete ?? null, supported: chk.supported, note: chk.note,
    });
  } catch (e) {
    checks.push({ a: p.a, n: p.n, dex: p.dex, error: e.message.slice(0, 120) });
  }
  await new Promise((r) => setTimeout(r, 300));
}
data.meta.onchain_checks = checks;
fs.writeFileSync(OUT, JSON.stringify(data));
for (const c of checks) {
  const d = c.cg_price_quote && c.chain_price_quote ? ((c.cg_price_quote / c.chain_price_quote - 1) * 100).toFixed(2) + '%' : 'n/a';
  console.log(c.kind, c.n, d, c.cg_reserve_usd, c.chain_depth_usd, c.error || '');
}
