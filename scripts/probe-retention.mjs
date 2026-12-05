// Measures how many new pools per minute the megafilter still lists at different ages.
// Used to pick a window CoinGecko has not pruned yet. Cached, ~3 calls per age.
import { cachedCall, counts } from '../lib/cache.js';
const ages = (process.argv[2] || '24,48,72,96,120,144,168,192,216,240,288,336').split(',').map(Number);
for (const h of ages) {
  let ts = [];
  for (let pg = 1; pg <= 3; pg++) {
    const j = await cachedCall('onchain', `/pools/megafilter?networks=solana&pool_created_hour_min=${h}&pool_created_hour_max=${h + 1}&sort=pool_created_at_desc&page=${pg}`);
    ts.push(...(j.data || []).map((p) => Date.parse(p.attributes.pool_created_at)));
    if ((j.data || []).length < 20) break;
  }
  const span = (Math.max(...ts) - Math.min(...ts)) / 60000;
  console.log(`age ${h}h: ${ts.length} pools over ${span.toFixed(1)} min = ${(ts.length / Math.max(span, 1)).toFixed(1)}/min`);
}
console.log('calls', counts);
