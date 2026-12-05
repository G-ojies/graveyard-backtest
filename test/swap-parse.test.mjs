// parseSwap tests on hand-built transaction shapes (jsonParsed layout).
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSwap, WSOL } from '../lib/solana.js';

const OWNER = 'Owner1111111111111111111111111111111111111';
const MINT = 'Mint11111111111111111111111111111111111111';
const USDC = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const bal = (accountIndex, mint, ui, owner = OWNER) => ({ accountIndex, mint, owner, uiTokenAmount: { uiAmountString: String(ui) } });
const tx = ({ pre, post, preTok = [], postTok = [], fee = 5000 }) => ({
  blockTime: 1800000000,
  transaction: { signatures: ['sig'], message: { accountKeys: [{ pubkey: OWNER }, { pubkey: 'Pool' }] } },
  meta: { err: null, fee, preBalances: [pre, 0], postBalances: [post, 0], preTokenBalances: preTok, postTokenBalances: postTok },
});

test('buy with SOL into a new token account: rent is added back, fee excluded', () => {
  // paid 1 SOL + 5000 lamports fee + 2039280 rent, got 1000 tokens
  const t = tx({ pre: 5e9, post: 5e9 - 1e9 - 5000 - 2039280, postTok: [bal(2, MINT, 1000)] });
  const s = parseSwap(t, OWNER);
  assert.equal(s.side, 'buy');
  assert.equal(s.counter, 'SOL');
  assert.ok(Math.abs(s.counterAmount - 1) < 1e-9);
  assert.equal(s.tokenAmount, 1000);
  assert.ok(Math.abs(s.fillPrice - 0.001) < 1e-12);
});

test('sell for USDC', () => {
  const t = tx({ pre: 1e9, post: 1e9 - 5000, preTok: [bal(2, MINT, 500), bal(3, USDC, 10)], postTok: [bal(2, MINT, 0), bal(3, USDC, 60)] });
  const s = parseSwap(t, OWNER);
  assert.equal(s.side, 'sell');
  assert.equal(s.counter, 'USDC');
  assert.equal(s.tokenAmount, 500);
  assert.equal(s.fillPrice, 0.1);
});

test('wSOL and native SOL are merged', () => {
  const t = tx({ pre: 1e9, post: 1e9 - 5000, preTok: [bal(2, WSOL, 2)], postTok: [bal(2, WSOL, 0.5), bal(3, MINT, 300)] });
  const s = parseSwap(t, OWNER);
  // only rent for the new MINT account is added back as SOL, so counter = 1.5 - 0.00203928
  assert.equal(s.side, 'buy');
  assert.ok(Math.abs(s.counterAmount - (1.5 - 0.00203928)) < 1e-9);
});

test('plain transfers and failed transactions are not swaps', () => {
  assert.equal(parseSwap(tx({ pre: 2e9, post: 1e9 - 5000 }), OWNER), null);
  const failed = tx({ pre: 1e9, post: 1e9 - 5000, postTok: [bal(2, MINT, 1)] });
  failed.meta.err = { InstructionError: [0, 'x'] };
  assert.equal(parseSwap(failed, OWNER), null);
});
