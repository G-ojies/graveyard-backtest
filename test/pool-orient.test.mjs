// PumpSwap orientation and drained-pool flag. Mints and amounts below are taken from
// real pool reads (XTEN/SOL stores wSOL as its base side); tests only, never shipped.
import test from 'node:test';
import assert from 'node:assert/strict';
import { orientPumpSwap, decodePumpSwapPool, bs58, WSOL } from '../lib/solana.js';
import { isDrained } from '../public/js/engine.js';

const XTEN = '82B14d4Wt3UpA7nFf5weMcUCNHkwDFt1Dhz1SZS95mYp';
const TOKEN = 'FFGYqqDdULAQfjg1uUm1usfE8fJSLyKnVBpqZsPGpump';

test('token as base, SOL as quote (usual PumpSwap order)', () => {
  const r = orientPumpSwap({ baseMint: TOKEN, quoteMint: WSOL, baseAmount: 656_121_628.99, quoteAmount: 17.2 });
  assert.equal(r.supported, true);
  assert.equal(r.sol_side, 'quote');
  assert.equal(r.quote_sol, 17.2);
  assert.equal(r.base_mint, TOKEN);
  assert.ok(Math.abs(r.price_sol - 17.2 / 656_121_628.99) < 1e-18);
});

test('SOL as base, token as quote (XTEN order) is read the right way round', () => {
  const r = orientPumpSwap({ baseMint: WSOL, quoteMint: XTEN, baseAmount: 40, quoteAmount: 2_000_000 });
  assert.equal(r.supported, true);
  assert.equal(r.sol_side, 'base');
  assert.equal(r.quote_sol, 40);
  assert.equal(r.base_tokens, 2_000_000);
  assert.equal(r.base_mint, XTEN);
  assert.equal(r.price_sol, 40 / 2_000_000);
});

test('empty vault gives no chain price', () => {
  const r = orientPumpSwap({ baseMint: WSOL, quoteMint: XTEN, baseAmount: 0, quoteAmount: 0.02355 });
  assert.equal(r.supported, true);
  assert.equal(r.price_sol, null);
});

test('neither side SOL is unsupported with a plain reason and no price', () => {
  const r = orientPumpSwap({ baseMint: TOKEN, quoteMint: XTEN, baseAmount: 1, quoteAmount: 1 });
  assert.equal(r.supported, false);
  assert.equal(r.price_sol, null);
  assert.match(r.note, /Neither side/);
});

test('decodePumpSwapPool reads mints and vaults at their offsets', () => {
  const b = Buffer.alloc(301);
  const put = (o, fill) => b.fill(fill, o, o + 32);
  put(43, 1); put(75, 2); put(139, 3); put(171, 4);
  const d = decodePumpSwapPool(b);
  assert.equal(d.baseMint, bs58(Buffer.alloc(32, 1)));
  assert.equal(d.quoteMint, bs58(Buffer.alloc(32, 2)));
  assert.equal(d.baseVault, bs58(Buffer.alloc(32, 3)));
  assert.equal(d.quoteVault, bs58(Buffer.alloc(32, 4)));
});

test('isDrained flags a large listed reserve with empty vaults', () => {
  const solUsd = 74;
  assert.equal(isDrained(184_877, 2 * 1e-9 * solUsd), true);
  assert.equal(isDrained(184_877, 3_000), true); // under 5% of listed
  assert.equal(isDrained(3_664, 2_667), false); // healthy, gap from trading
  assert.equal(isDrained(500, 0), false); // too small a listing to call
  assert.equal(isDrained(184_877, null), false); // no chain read
});
