// Disk cache + call counter for ingest scripts. Every CoinGecko response is stored
// under data/raw/cache so reruns cost no API calls. Calls are logged with counts.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { onchain, core, mode, RateLimited } from './cg.js';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const DIR = path.join(ROOT, 'data/raw/cache');
const LOG = path.join(ROOT, 'data/raw/calls.log');
fs.mkdirSync(DIR, { recursive: true });

export const counts = { network: 0, cached: 0 };
const MIN_GAP_MS = Number(process.env.MIN_GAP_MS || (mode() === 'pro' ? 150 : 4500));
let gap = MIN_GAP_MS;
let last = 0;

export async function cachedCall(kind, p) {
  const f = path.join(DIR, crypto.createHash('sha1').update(kind + p).digest('hex') + '.json');
  if (fs.existsSync(f)) {
    counts.cached++;
    return JSON.parse(fs.readFileSync(f, 'utf8'));
  }
  for (let attempt = 0; ; attempt++) {
    const w = last + gap - Date.now();
    if (w > 0) await new Promise((r) => setTimeout(r, w));
    last = Date.now();
    try {
      const j = await (kind === 'core' ? core(p) : onchain(p));
      counts.network++;
      gap = Math.max(MIN_GAP_MS, Math.floor(gap * 0.9));
      fs.writeFileSync(f, JSON.stringify(j));
      fs.appendFileSync(LOG, `${new Date().toISOString()} ${mode()} ${kind} ${p}\n`);
      return j;
    } catch (e) {
      if (e instanceof RateLimited) {
        gap = Math.min(60000, gap * 2);
        continue;
      }
      if (attempt < 10 && !(e.status >= 400 && e.status < 500)) {
        await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)));
        continue;
      }
      throw e;
    }
  }
}
