// Live view of one pool: CoinGecko pool state, recent trades, and an on-chain reserve read.
import { onchain, onchainUrl, publicLabel } from '../lib/cg.js';
import { checkPoolOnChain } from '../lib/solana.js';
import { cached, send, fail, isAddress } from '../lib/http.js';

export default async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  const address = url.searchParams.get('address');
  if (!isAddress(address)) return send(res, 400, { error: 'bad pool address' });
  try {
    const poolPath = `/networks/solana/pools/${address}?include=dex`;
    const tradesPath = `/networks/solana/pools/${address}/trades`;
    const pool = await cached('pool:' + address, 60_000, () => onchain(poolPath));
    const trades = await cached('trades:' + address, 60_000, () => onchain(tradesPath).catch((e) => ({ error: e.message })));
    const a = pool.data.attributes;
    const dex = pool.data.relationships?.dex?.data?.id;
    let chain = null;
    try {
      chain = await cached('chain:' + address, 30_000, () => checkPoolOnChain(address, dex));
    } catch (e) {
      chain = { supported: false, note: 'RPC error: ' + e.message };
    }
    // CoinGecko's quote token for a SOL pool is SOL, whatever order the pool uses on chain.
    const solUsd = Number(a.quote_token_price_usd) || null;
    const chainDepthUsd = chain?.supported && solUsd ? 2 * chain.quote_sol * solUsd : null;
    send(res, 200, {
      address,
      name: a.name,
      dex,
      reserve_in_usd: Number(a.reserve_in_usd),
      price_usd: Number(a.base_token_price_usd),
      price_quote: Number(a.base_token_price_quote_token),
      volume_h24: Number(a.volume_usd?.h24),
      tx_h24: (a.transactions?.h24?.buys ?? 0) + (a.transactions?.h24?.sells ?? 0),
      quote_usd: solUsd,
      trades: (trades.data || []).slice(0, 20).map((t) => ({
        t: t.attributes.block_timestamp,
        kind: t.attributes.kind,
        usd: Number(t.attributes.volume_in_usd),
        tx: t.attributes.tx_hash,
      })),
      onchain: chain,
      chain_depth_usd: chainDepthUsd,
      calls: [publicLabel(onchainUrl(poolPath)), publicLabel(onchainUrl(tradesPath)), 'Solana RPC getAccountInfo / getMultipleAccounts'],
      fetched_at: new Date().toISOString(),
    }, 30);
  } catch (e) {
    fail(res, e);
  }
}
