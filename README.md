# Graveyard

Backtest simple memecoin pool strategies on real Solana DEX history, with the dead pools left in.

Most memecoin backtests start from tokens that still exist. The ones that rugged or faded are gone from the list, so the results look far better than anything you could have traded. CoinGecko keeps pools that died. Graveyard samples every new Solana pool in a fixed window, alive or dead, and runs your rule over all of them. The main screen shows the same rule twice: survivors only, and all pools. The gap between the two is the survivorship bias.

The second tab checks your own trading. Connect a Solana wallet (or paste an address) and Graveyard reads your swaps from the last 30 days on chain, then compares each fill with the CoinGecko pool price at that minute. That is what your execution really cost.

Live: https://graveyard-backtest.vercel.app

Built from 1 Dec 2026 for the Long Tail hackathon.

## Who it is for

Solana traders and bot builders who test launch strategies ("buy 30 minutes in if volume so far is above X, take profit at +Y%, stop at -Z%") and want numbers they can trust before risking money. Also anyone who wants to know how much slippage and fees they actually pay.

## What it does

- **Universe**: Solana pools created in a fixed 24 hour window, sampled hour by hour from the CoinGecko megafilter. Filter by DEX or launchpad (pump.fun curve, PumpSwap, Meteora, Raydium...) and by volume traded before entry.
- **Rule**: buy N minutes after pool creation if volume so far is above X (optional momentum filter), exit at +Y%, -Z% or after a max hold.
- **Results**: trades, hit rate, median and mean net return, worst trade, max drawdown, total P&L. Fee, network cost and modelled slippage are printed next to every result, together with the return before costs.
- **Survivors vs all**: side by side, plus the cumulative P&L of both. You set what counts as a survivor (token liquidity and 24h volume at the snapshot).
- **Every trade row** opens the pool: one-minute candles with entry and exit marked, links to the pool on GeckoTerminal and Solscan, and a button that reads the pool on chain right now.
- **My execution**: wallet swaps from Solana RPC, each compared with the CoinGecko pool price.
- **Data and method**: dataset window, sampling, every assumption, the on-chain cross-check table and the exact endpoints.

## The dataset in the repo

`public/data/universe.json` is real CoinGecko API output, built on 5 Dec 2026 (snapshot 20:16 UTC):

- 1,707 Solana pools created between 30 Nov 2026 20:02 and 1 Dec 2026 19:05 UTC (80 newest pools from each hour band, all DEXes, SOL or USDC/USDT quote; 197 pools with other quotes left out).
- 13,393 one-minute candles covering the first 12 hours of each pool. Most pools trade for a few minutes and then never again.
- With the default survivor rule (token liquidity of at least $5,000 four days later), 1,652 of the 1,707 pools (97%) are dead.
- 1,894 CoinGecko API calls in total, every one listed in `data/raw/calls.log` during the build (not committed).

With the default rule (buy 30 minutes in if volume in those 30 minutes is at least $5,000, +50% / -30% / 4 hours, $25 per trade) the survivors-only backtest shows a positive mean and a 37.5% hit rate on a handful of trades, while the same rule over all pools loses money with a hit rate near 12%. The exact figures are on the live page and change as you move the inputs.

## How the numbers are made

- Decision time = pool creation + delay, rounded up to the next minute. Entry filters only see candles that closed before it. No lookahead. Unit tests cover this.
- Entry price = close of the last closed candle (an AMM price stands until someone trades).
- Exits are checked on candles that start after entry. If one candle touches both the stop and the target, the stop is assumed first. A candle that opens past a level fills at its open.
- pump.fun curves that graduate during the hold are valued at the last curve price (graduation time from CoinGecko token data).
- Slippage: constant-product price impact for your position size on entry and exit.
  - pump.fun curve: depth from the curve formula with K read on chain from the pump.fun Global account.
  - AMM pools: today's reserve scaled back by the square root of the price ratio. This assumes no liquidity was added or removed, so it is an estimate and labelled as one. Pools drained below $50 today are skipped and counted on screen.
- Fees per side and network cost are inputs. Defaults: 1.25% on the pump.fun curve (0.95% protocol fee read on chain, plus creator fee), 0.25% on AMM pools, $0.01 per swap. These are assumptions.

## Finding: CoinGecko discovery forgets old dead pools

`scripts/probe-retention.mjs` counts how many new pools the megafilter lists per minute at different ages. On 5 Dec 2026 it was 32 to 55 pools per minute for pools up to 7 days old and 1 to 5 per minute at 8 to 14 days. Dead pools stop being listed after about a week. So the dataset is sampled inside that window, and a rerun later will see a different window. Pool OHLCV for older pools still works when you know the address.

## Finding: prices match on chain, but a pool reserve can be stale

The on-chain cross-check reads pools straight from Solana and compares them with CoinGecko at the same moment. In the check run on 6 Dec 2026, 11 pump.fun curves matched CoinGecko with a median gap of 0.10%; 10 of them were within 0.61% and one was 7.6% apart. 5 PumpSwap pools matched with a median gap of 1.73% and all within 2.1%. PumpSwap prices count the pool's virtual SOL reserve (about 17.6 SOL on graduated pools, stored in the pool account), as the program does when it prices a swap.

The reserve figure is where CoinGecko can be stale. One pool, XTEN/SOL, still shows about $185k of reserve on CoinGecko while its vaults on chain hold less than $1. The trade drawer flags pools like this as drained, and the backtest uses token-level liquidity to catch stale pool reserves.

## Setup

Requires Node 20.

```bash
cp .env.example .env          # add COINGECKO_API_KEY (pro / analyst key)
npm test                      # engine unit tests
npm run ingest                # rebuild public/data/universe.json (about 2,000 API calls)
npx vercel dev                # run the site and the api/ routes locally
```

Without a key, the live routes fall back to the keyless public API (`api.geckoterminal.com/api/v2`, same CoinGecko data, rate limited). The ingest needs the pro key because the megafilter is pro only. Every ingest response is cached in `data/raw/cache`, so reruns cost nothing, and `data/raw/calls.log` lists every call.

Env vars: `COINGECKO_API_KEY`, optional `SOLANA_RPC_URL` (default: public mainnet RPC). The key stays on the server. The browser only calls our own `/api/*` routes.

## How CoinGecko API is used

Base: `https://pro-api.coingecko.com/api/v3` with header `x-cg-pro-api-key` (keyless fallback `https://api.geckoterminal.com/api/v2`). Client: `lib/cg.js`.

| Endpoint | Where | Why |
|---|---|---|
| `GET /onchain/pools/megafilter?networks=solana&pool_created_hour_min&pool_created_hour_max&sort=pool_created_at_desc&page` | ingest | discover every new pool in each hour band, dead or alive; current reserve, volume and price |
| `GET /onchain/networks/solana/pools/{address}/ohlcv/minute?aggregate=1&limit=1000&currency=usd&before_timestamp` | ingest | first 12 hours of one-minute candles per pool |
| `GET /onchain/networks/solana/tokens/multi/{addresses}` | ingest | token liquidity and volume at the snapshot (survivor test), launchpad graduation time |
| `GET /onchain/networks/solana/pools/{SOL-USDC pool}/ohlcv/hour` | ingest | SOL/USD by hour for the depth model |
| `GET /onchain/networks/solana/pools/multi/{addresses}` | ingest | fresh prices for the on-chain cross-check |
| `GET /onchain/networks/solana/pools/{address}` and `/trades` | `api/pool.js` | live pool view in the trade drawer |
| `GET /onchain/networks/solana/tokens/{mint}/pools` | `api/fill-check.js` | find the pool to compare a wallet fill against |
| `GET /onchain/networks/solana/pools/{address}/ohlcv/minute?...&token={mint}&before_timestamp` | `api/fill-check.js` | pool price at the start of the fill minute |

## How Solana is used

- **Every pool is a Solana DEX pool.** Prices, candles and liquidity are Solana onchain data.
- **On-chain cross-check** (`lib/solana.js`): during ingest a sample of pump.fun curves and PumpSwap pools is read straight from mainnet (`getAccountInfo` on the bonding curve or PumpSwap pool account, `getMultipleAccounts` on the PumpSwap vaults; PumpSwap pools are read in either mint order and include their virtual SOL reserve) and compared with CoinGecko at the same moment. The table is on the Data and method tab. Every trade drawer can repeat the read live.
- **Curve constants from chain**: the pump.fun Global account gives the initial virtual reserves (K) and the protocol fee used by the slippage model.
- **Wallet**: connect Phantom, Solflare or any Wallet Standard wallet (no adapter libraries). Read only, nothing is signed.
- **Execution replay**: `getSignaturesForAddress` + `getTransaction` (jsonParsed), parse the owner's token and SOL balance changes into swaps, then compare each fill with the CoinGecko pool price.

## Screenshots

See `docs/screenshots/`.

## Limits

- One 24 hour window of launches, first 12 hours of each pool. Rerun the ingest to sample another window.
- AMM depth history is modelled from today's reserve, not observed, and today's CoinGecko reserve can be stale for quiet pools. Curve depth is exact up to the fee.
- The wallet replay reads at most 40 recent transactions on the public RPC and only compares swaps against SOL, USDC or USDT.
- Not financial advice.

## Layout

```
api/            Vercel functions: pool.js, wallet-swaps.js, fill-check.js, status.js
lib/            cg.js (CoinGecko client), solana.js (RPC, pool decode, swap parse), cache.js, http.js
public/         static site; js/engine.js is the backtest engine (shared with tests)
public/data/    universe.json, the committed dataset (real API output, build time inside)
scripts/        ingest.mjs, probe-retention.mjs, recheck-onchain.mjs (redo only the on-chain cross-check)
test/           engine tests (node --test)
```
