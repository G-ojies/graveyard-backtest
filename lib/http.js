// Small helpers shared by the serverless routes.
import { RateLimited } from './cg.js';

const cache = new Map();
export async function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  if (hit && hit.exp > Date.now()) return hit.val;
  const val = await fn();
  cache.set(key, { val, exp: Date.now() + ttlMs });
  if (cache.size > 2000) cache.delete(cache.keys().next().value);
  return val;
}

export function send(res, status, body, maxAge = 0) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.setHeader('cache-control', maxAge ? `public, s-maxage=${maxAge}, max-age=${Math.min(maxAge, 60)}` : 'no-store');
  res.end(JSON.stringify(body));
}

export function fail(res, e) {
  if (e instanceof RateLimited) return send(res, 429, { error: 'CoinGecko rate limit reached. Retry in a few seconds.', retryAfter: e.retryAfter || 5 });
  return send(res, 502, { error: e.message || String(e) });
}

export const isAddress = (s) => typeof s === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);
