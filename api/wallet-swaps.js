// Step 1 of "replay my last 30 days": read the wallet's recent transactions from
// Solana RPC and keep the ones that are swaps (one asset out, one asset in).
import { rpc, parseSwap } from '../lib/solana.js';
import { send, isAddress, cached } from '../lib/http.js';

const MAX_SIGS = 120;
const MAX_TX = 40;
const BUDGET_MS = 40_000; // stay inside the function time limit and return what we have

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: n }, async () => {
      while (i < items.length) {
        const j = i++;
        try {
          out[j] = await fn(items[j]);
        } catch (e) {
          out[j] = { error: e.message };
        }
      }
    })
  );
  return out;
}

export default async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  const address = url.searchParams.get('address');
  const days = Math.min(30, Math.max(1, Number(url.searchParams.get('days') || 30)));
  if (!isAddress(address)) return send(res, 400, { error: 'bad wallet address' });
  try {
    const result = await cached(`swaps:${address}:${days}`, 120_000, async () => {
      const since = Math.floor(Date.now() / 1000) - days * 86400;
      const sigs = await rpc('getSignaturesForAddress', [address, { limit: MAX_SIGS, commitment: 'confirmed' }]);
      const recent = sigs.filter((s) => !s.err && s.blockTime && s.blockTime >= since);
      const picked = recent.slice(0, MAX_TX);
      const started = Date.now();
      let timedOut = 0;
      const txs = await pool(picked, 2, async (s) => {
        if (Date.now() - started > BUDGET_MS) {
          timedOut++;
          return null;
        }
        await new Promise((r) => setTimeout(r, 100));
        return rpc('getTransaction', [s.signature, { encoding: 'jsonParsed', maxSupportedTransactionVersion: 1, commitment: 'confirmed' }]);
      });
      const swaps = [];
      let failed = 0;
      for (const tx of txs) {
        if (tx === null) continue;
        if (!tx || tx.error) {
          failed++;
          continue;
        }
        const s = parseSwap(tx, address);
        if (s) swaps.push(s);
      }
      return {
        address,
        days,
        signatures_seen: sigs.length,
        in_window: recent.length,
        transactions_read: picked.length - failed - timedOut,
        skipped_for_time: timedOut,
        read_errors: failed,
        capped: recent.length > MAX_TX,
        swaps,
      };
    });
    send(res, 200, result);
  } catch (e) {
    send(res, 502, { error: 'Solana RPC: ' + e.message });
  }
}
