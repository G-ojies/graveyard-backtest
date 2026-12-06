// Solana mainnet reads: pool reserve cross-checks and wallet swap parsing.
// Free public mainnet endpoints, tried in turn when one rate-limits us.
const PUBLIC_RPCS = ['https://solana-rpc.publicnode.com', 'https://api.mainnet-beta.solana.com'];
export const WSOL = 'So11111111111111111111111111111111111111112';
export const STABLES = {
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: 'USDC',
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: 'USDT',
};
const PUMP_CURVE_PROGRAM = '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P';
const PUMP_AMM_PROGRAM = 'pAMMBay6oceH9fJKBRHGP5D4bD4sWpmSwMn52FMfXEA';
const ATA_RENT_LAMPORTS = 2039280;

export function rpcUrls() {
  const own = (process.env.SOLANA_RPC_URL || '').trim();
  return own ? [own, ...PUBLIC_RPCS] : PUBLIC_RPCS;
}

let rpcId = 0;
export async function rpc(method, params, { retries = 4 } = {}) {
  const urls = rpcUrls();
  for (let i = 0; ; i++) {
    const url = urls[i % urls.length];
    let res;
    try {
      res = await fetch(url, {
        signal: AbortSignal.timeout(10_000),
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params }),
      });
    } catch (e) {
      if (i < retries) {
        await new Promise((r) => setTimeout(r, 500 * 2 ** i));
        continue;
      }
      throw e;
    }
    if ((res.status === 429 || res.status >= 500) && i < retries) {
      await new Promise((r) => setTimeout(r, 400 * 2 ** i));
      continue;
    }
    if (!res.ok) throw new Error(`RPC ${method} HTTP ${res.status}`);
    const j = await res.json();
    if (j.error) {
      if (i < retries && (j.error.code === 429 || j.error.code === -32429 || /rate|too many/i.test(j.error.message))) {
        await new Promise((r) => setTimeout(r, 400 * 2 ** i));
        continue;
      }
      throw new Error(`RPC ${method}: ${j.error.message}`);
    }
    return j.result;
  }
}

function readU64(buf, off) {
  return Number(buf.readBigUInt64LE(off));
}

// Reads the pool straight from chain and returns its depth in SOL.
// Supports pump.fun bonding curves and PumpSwap pools (most of the sampled universe).
export async function checkPoolOnChain(address, dex) {
  const info = await rpc('getAccountInfo', [address, { encoding: 'base64', commitment: 'confirmed' }]);
  const v = info?.value;
  if (!v) return { supported: false, note: 'account not found on chain (closed)' };
  if (v.owner === PUMP_CURVE_PROGRAM) {
    const b = Buffer.from(v.data[0], 'base64');
    // BondingCurve: 8 byte discriminator, then u64 virtual_token, virtual_sol, real_token, real_sol, total_supply, bool complete
    const virtualToken = readU64(b, 8) / 1e6;
    const virtualSol = readU64(b, 16) / 1e9;
    const realToken = readU64(b, 24) / 1e6;
    const realSol = readU64(b, 32) / 1e9;
    const complete = b[48] === 1;
    return {
      supported: true,
      kind: 'pump.fun bonding curve',
      program: v.owner,
      quote_sol: virtualSol,
      real_sol: realSol,
      base_tokens: virtualToken,
      real_tokens: realToken,
      complete,
      price_sol: virtualToken > 0 ? virtualSol / virtualToken : null,
      note: 'Curve prices off virtual reserves. Depth = 2 x virtual SOL.',
    };
  }
  if (v.owner === PUMP_AMM_PROGRAM) {
    const pool = decodePumpSwapPool(Buffer.from(v.data[0], 'base64'));
    const vaults = await rpc('getMultipleAccounts', [[pool.baseVault, pool.quoteVault], { encoding: 'jsonParsed', commitment: 'confirmed' }]);
    const amt = (acc) => Number(acc?.data?.parsed?.info?.tokenAmount?.uiAmountString || 0);
    return { ...orientPumpSwap({ ...pool, baseAmount: amt(vaults.value[0]), quoteAmount: amt(vaults.value[1]) }), program: v.owner };
  }
  return { supported: false, program: v.owner, note: `layout for ${dex} not decoded yet` };
}

// PumpSwap Pool account: disc(8) bump(1) index(2) creator(32) base_mint(32) quote_mint(32)
// lp_mint(32) pool_base_token_account(32) pool_quote_token_account(32) lp_supply(8)
// coin_creator(32) two flag bytes, then a u64 virtual quote reserve at offset 245.
// Graduated pump.fun pools carry about 17.58 virtual SOL there, and swaps price off
// vault balance + that amount (checked against a Sell event's quote_amount_out).
export function decodePumpSwapPool(b) {
  const key = (o) => bs58(b.subarray(o, o + 32));
  const virtualQuoteRaw = b.length >= 253 ? Number(b.readBigUInt64LE(245)) : 0;
  return { baseMint: key(43), quoteMint: key(75), baseVault: key(139), quoteVault: key(171), virtualQuoteRaw };
}

// PumpSwap pools store either order: most have the token as base and wSOL as quote,
// but some (for example XTEN/SOL) have wSOL as base and the token as quote.
// Returns the SOL side and the token side whatever the on-chain order is.
export function orientPumpSwap({ baseMint, quoteMint, baseAmount, quoteAmount, virtualQuoteRaw = 0 }) {
  const kind = 'PumpSwap pool vaults';
  let sol, tokens, tokenMint, solSide;
  if (quoteMint === WSOL) [sol, tokens, tokenMint, solSide] = [quoteAmount, baseAmount, baseMint, 'quote'];
  else if (baseMint === WSOL) [sol, tokens, tokenMint, solSide] = [baseAmount, quoteAmount, quoteMint, 'base'];
  else {
    return { supported: false, kind, base_mint: baseMint, quote_mint: quoteMint, price_sol: null, note: 'Neither side of this pool is SOL, so there is no SOL price to compare.' };
  }
  // The virtual reserve sits on the quote side; it is SOL only when SOL is the quote.
  const virtualSol = solSide === 'quote' ? virtualQuoteRaw / 1e9 : 0;
  const unmodelled = solSide === 'base' && virtualQuoteRaw > 0;
  const empty = !(sol > 0) || !(tokens > 0);
  let note = `Price = (SOL vault${virtualSol ? ' + virtual SOL' : ''}) / token vault. Depth shown = 2 x real SOL in the vault.`;
  if (solSide === 'base') note += ' This pool stores SOL as its base side.';
  if (unmodelled) note = 'This pool keeps a virtual reserve on its token side, which we do not model, so there is no chain price.';
  if (empty) note = 'A pool vault is empty on chain, so there is no chain price.';
  return {
    supported: true,
    kind,
    sol_side: solSide,
    quote_sol: sol,
    virtual_sol: virtualSol,
    base_tokens: tokens,
    base_mint: tokenMint,
    price_sol: empty || unmodelled ? null : (sol + virtualSol) / tokens,
    note,
  };
}

// Parse one jsonParsed transaction into a swap for `owner`, or null.
// Net change per mint for the owner; native SOL and wSOL are merged.
export function parseSwap(tx, owner) {
  if (!tx || tx.meta?.err) return null;
  const keys = tx.transaction.message.accountKeys.map((k) => (typeof k === 'string' ? k : k.pubkey));
  const idx = keys.indexOf(owner);
  if (idx < 0) return null;
  const deltas = {};
  const add = (mint, amt) => (deltas[mint] = (deltas[mint] || 0) + amt);
  const pre = tx.meta.preTokenBalances || [];
  const post = tx.meta.postTokenBalances || [];
  const preByIdx = new Map(pre.filter((b) => b.owner === owner).map((b) => [b.accountIndex, b]));
  const postByIdx = new Map(post.filter((b) => b.owner === owner).map((b) => [b.accountIndex, b]));
  let createdAccounts = 0;
  for (const i of new Set([...preByIdx.keys(), ...postByIdx.keys()])) {
    const a = preByIdx.get(i);
    const b = postByIdx.get(i);
    const mint = (a || b).mint;
    const before = a ? Number(a.uiTokenAmount.uiAmountString || 0) : 0;
    const after = b ? Number(b.uiTokenAmount.uiAmountString || 0) : 0;
    if (!a && b) createdAccounts++;
    add(mint, after - before);
  }
  const feePaid = idx === 0 ? tx.meta.fee : 0;
  let lamports = tx.meta.postBalances[idx] - tx.meta.preBalances[idx] + feePaid;
  // Rent for token accounts opened in this tx is refundable, not a trade cost.
  lamports += createdAccounts * ATA_RENT_LAMPORTS;
  add(WSOL, lamports / 1e9);
  const moved = Object.entries(deltas).filter(([m, d]) => Math.abs(d) > (m === WSOL ? 1e-6 : 0));
  const out = moved.filter(([, d]) => d < 0);
  const inn = moved.filter(([, d]) => d > 0);
  if (out.length !== 1 || inn.length !== 1) return null;
  const [payMint, payAmt] = out[0];
  const [getMint, getAmt] = inn[0];
  const isCounter = (m) => m === WSOL || STABLES[m];
  let side, token, tokenAmt, counter, counterAmt;
  if (isCounter(payMint) && !isCounter(getMint)) {
    side = 'buy';
    token = getMint;
    tokenAmt = getAmt;
    counter = payMint;
    counterAmt = -payAmt;
  } else if (isCounter(getMint) && !isCounter(payMint)) {
    side = 'sell';
    token = payMint;
    tokenAmt = -payAmt;
    counter = getMint;
    counterAmt = getAmt;
  } else return null;
  return {
    signature: tx.transaction.signatures[0],
    blockTime: tx.blockTime,
    side,
    token,
    tokenAmount: tokenAmt,
    counter: counter === WSOL ? 'SOL' : STABLES[counter],
    counterAmount: counterAmt,
    fillPrice: counterAmt / tokenAmt,
    networkFeeSol: feePaid / 1e9,
  };
}

// pump.fun Global config account: initial virtual reserves (curve K) and protocol fee.
export const PUMP_GLOBAL = '4wTV1YmiEkRvAtNtsSGPtUrqRYQMe5SKy2uB4Jjaxnjf';
export async function readPumpGlobal() {
  const info = await rpc('getAccountInfo', [PUMP_GLOBAL, { encoding: 'base64', commitment: 'confirmed' }]);
  const b = Buffer.from(info.value.data[0], 'base64');
  // discriminator(8) initialized(1) authority(32) fee_recipient(32) then u64 fields
  const o = 8 + 1 + 32 + 32;
  const initVirtualToken = readU64(b, o) / 1e6;
  const initVirtualSol = readU64(b, o + 8) / 1e9;
  const feeBps = readU64(b, o + 32);
  return {
    account: PUMP_GLOBAL,
    initial_virtual_token_reserves: initVirtualToken,
    initial_virtual_sol_reserves: initVirtualSol,
    curve_k: initVirtualToken * initVirtualSol,
    protocol_fee_bps: feeBps,
  };
}

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
export function bs58(bytes) {
  let n = 0n;
  for (const x of bytes) n = n * 256n + BigInt(x);
  let out = '';
  while (n > 0n) {
    out = B58[Number(n % 58n)] + out;
    n /= 58n;
  }
  for (const x of bytes) {
    if (x !== 0) break;
    out = '1' + out;
  }
  return out;
}
