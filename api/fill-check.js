// Step 2: compare one fill with the CoinGecko pool price at the start of that minute.
// The reference is the close of the last minute candle that finished before the fill,
// so the user's own trade never moves the reference.
import { onchain, onchainUrl, publicLabel } from '../lib/cg.js';
import { WSOL } from '../lib/solana.js';
import { cached, send, fail, isAddress } from '../lib/http.js';

const STABLE_MINTS = new Set(['EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB']);

export default async function handler(req, res) {
  const u = new URL(req.url, 'http://x');
  const mint = u.searchParams.get('mint');
  const counter = u.searchParams.get('counter'); // SOL | USDC | USDT
  const t = Number(u.searchParams.get('t'));
  const side = u.searchParams.get('side');
  const fill = Number(u.searchParams.get('price'));
  if (!isAddress(mint) || !['SOL', 'USDC', 'USDT'].includes(counter) || !(t > 0) || !(fill > 0) || !['buy', 'sell'].includes(side)) {
    return send(res, 400, { error: 'bad parameters' });
  }
  const calls = [];
  try {
    const poolsPath = `/networks/solana/tokens/${mint}/pools?page=1`;
    calls.push(publicLabel(onchainUrl(poolsPath)));
    const pools = await cached('tpools:' + mint, 600_000, () => onchain(poolsPath));
    const list = (pools.data || []).map((p) => ({
      address: p.attributes.address,
      name: p.attributes.name,
      reserve: Number(p.attributes.reserve_in_usd) || 0,
      base: p.relationships.base_token.data.id.replace('solana_', ''),
      quote: p.relationships.quote_token.data.id.replace('solana_', ''),
      dex: p.relationships.dex?.data?.id,
    }));
    // SOL fills compare in SOL against a token/SOL pool. Stablecoin fills compare in USD.
    const wantSol = counter === 'SOL';
    const candidates = list
      .filter((p) => (p.base === mint || p.quote === mint))
      .filter((p) => !wantSol || p.base === WSOL || p.quote === WSOL);
    // CoinGecko returns the token's pools ranked by activity; the first match is the main pool.
    const pool = candidates[0];
    if (!pool) return send(res, 200, { status: 'no comparable pool', calls });
    const minute = Math.floor(t / 60) * 60;
    const currency = wantSol ? 'token' : 'usd';
    const ohlcvPath = `/networks/solana/pools/${pool.address}/ohlcv/minute?aggregate=1&limit=10&currency=${currency}&token=${mint}&before_timestamp=${minute}`;
    calls.push(publicLabel(onchainUrl(ohlcvPath)));
    const o = await cached(`o:${pool.address}:${minute}:${currency}`, 3600_000, () => onchain(ohlcvPath));
    const candles = (o.data?.attributes?.ohlcv_list || []).filter((c) => c[0] + 60 <= minute).sort((a, b) => b[0] - a[0]);
    if (!candles.length) return send(res, 200, { status: 'no candle before fill', pool, calls });
    const ref = candles[0][4];
    const staleMin = Math.round((minute - (candles[0][0] + 60)) / 60);
    // Positive cost = you did worse than the pool price.
    const costPct = side === 'buy' ? (fill / ref - 1) * 100 : (1 - fill / ref) * 100;
    send(res, 200, {
      status: 'ok',
      pool,
      reference_price: ref,
      reference_unit: wantSol ? 'SOL per token' : 'USD per token',
      reference_candle_start: candles[0][0],
      reference_age_min: staleMin,
      fill_price: fill,
      cost_pct: costPct,
      calls,
    }, 3600);
  } catch (e) {
    fail(res, e);
  }
}
