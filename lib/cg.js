// CoinGecko client. One switch: pro key if COINGECKO_API_KEY is set,
// otherwise the keyless public endpoints (same CoinGecko data, rate limited).
// The key is only ever read on the server. It never reaches the browser.

const PRO_BASE = 'https://pro-api.coingecko.com/api/v3';
const PUBLIC_BASE = 'https://api.coingecko.com/api/v3';
const KEYLESS_ONCHAIN = 'https://api.geckoterminal.com/api/v2';

export function apiKey() {
  return (process.env.COINGECKO_API_KEY || '').trim();
}

export function mode() {
  return apiKey() ? 'pro' : 'keyless';
}

// path for onchain data, e.g. "/networks/solana/new_pools?page=1"
export function onchainUrl(path) {
  return apiKey() ? `${PRO_BASE}/onchain${path}` : `${KEYLESS_ONCHAIN}${path}`;
}

// path for core v3 data, e.g. "/simple/price?ids=solana&vs_currencies=usd"
export function coreUrl(path) {
  return apiKey() ? `${PRO_BASE}${path}` : `${PUBLIC_BASE}${path}`;
}

function headers() {
  const h = { accept: 'application/json' };
  const k = apiKey();
  if (k) h['x-cg-pro-api-key'] = k;
  return h;
}

// Describe a URL for logs and UI without ever including a key.
export function publicLabel(url) {
  return url.replace(/x_cg_pro_api_key=[^&]+/g, 'x_cg_pro_api_key=***');
}

export class RateLimited extends Error {
  constructor(retryAfter) {
    super('CoinGecko rate limit');
    this.retryAfter = retryAfter;
  }
}

export async function getJson(url, { timeoutMs = 20000 } = {}) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { headers: headers(), signal: ctl.signal });
    if (res.status === 429) {
      throw new RateLimited(Number(res.headers.get('retry-after')) || 0);
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      const err = new Error(`HTTP ${res.status} for ${publicLabel(url)}: ${body.slice(0, 200)}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export const onchain = (path, opts) => getJson(onchainUrl(path), opts);
export const core = (path, opts) => getJson(coreUrl(path), opts);
