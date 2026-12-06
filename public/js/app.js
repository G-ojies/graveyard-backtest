import { backtest, DEFAULT_RULES, isDrained } from './engine.js';
import { connectWallet } from './wallet.js';

const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// ---------- formatting ----------
const pct = (x, d = 1) => (x == null || !Number.isFinite(x) ? 'n/a' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(d)}%`);
const pctPlain = (x, d = 1) => (x == null || !Number.isFinite(x) ? 'n/a' : `${x.toFixed(d)}%`);
const usd = (x, d = 0) => (x == null || !Number.isFinite(x) ? 'n/a' : `${x < 0 ? '-' : ''}$${Math.abs(x).toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d })}`);
const usdShort = (x) => {
  if (x == null || !Number.isFinite(x)) return 'n/a';
  const a = Math.abs(x);
  if (a >= 1e6) return `$${(x / 1e6).toFixed(2)}M`;
  if (a >= 1e3) return `$${(x / 1e3).toFixed(1)}k`;
  if (a > 0 && a < 1) return 'under $1';
  return `$${x.toFixed(0)}`;
};
function price(x) {
  if (x == null || !Number.isFinite(x)) return 'n/a';
  if (x >= 1) return x.toPrecision(5);
  const s = x.toExponential(3); // 1.234e-7
  const [m, e] = s.split('e');
  const zeros = -Number(e) - 1;
  if (zeros < 4) return x.toFixed(zeros + 4);
  const sub = String(zeros).split('').map((d) => '₀₁₂₃₄₅₆₇₈₉'[d]).join('');
  return `0.0${sub}${m.replace('.', '').slice(0, 4)}`;
}
const utc = (t) => new Date(t * 1000).toISOString().slice(5, 16).replace('T', ' ');
const cls = (x) => (x > 0 ? 'pos' : x < 0 ? 'neg' : '');
const poolUrl = (a) => `https://www.geckoterminal.com/solana/pools/${a}`;

// ---------- tabs ----------
function showTab(name) {
  document.querySelectorAll('.tabs button').forEach((x) => x.setAttribute('aria-selected', String(x.dataset.tab === name)));
  document.querySelectorAll('.tab').forEach((t) => (t.hidden = t.id !== `tab-${name}`));
}
document.querySelectorAll('.tabs button').forEach((b) =>
  b.addEventListener('click', () => {
    showTab(b.dataset.tab);
    history.replaceState(null, '', b.dataset.tab === 'bt' ? location.pathname : `#${b.dataset.tab}`);
  })
);
const hashTab = location.hash.slice(1).split('?')[0];
if (['bt', 'ex', 'me'].includes(hashTab)) showTab(hashTab);

// ---------- data ----------
let DATA = null;
let POOLS = [];
async function load() {
  const res = await fetch('/data/universe.json');
  DATA = await res.json();
  const m = DATA.meta;
  const K = m.pump_global?.curve_k || null;
  POOLS = DATA.pools.map((p) => ({
    ...p,
    k: p.k.map(([dt, o, h, l, c, v]) => [p.c + dt * 60, o, h, l, c, v]),
    sol: m.sol_usd_hourly,
    curveK: K,
  }));
  $('#datasetBadge').innerHTML = `<b>${m.pools.toLocaleString()}</b> Solana pools created <b>${m.created_from.slice(0, 16).replace('T', ' ')}</b> to <b>${m.created_to.slice(0, 16).replace('T', ' ')}</b> UTC, dead ones included. Snapshot ${m.built_at.slice(0, 16).replace('T', ' ')} UTC. <a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">Data by CoinGecko API</a>`;
  buildDexList();
  renderMethod();
  run();
  // deep links: ?pool=<address> opens the drawer, ?wallet=<address> runs the replay
  const qp = new URLSearchParams(location.search);
  if (qp.get('pool')) openPool(qp.get('pool'));
  if (qp.get('wallet')) {
    showTab('ex');
    $('#addr').value = qp.get('wallet');
    replay();
  }
}

function buildDexList() {
  const counts = {};
  for (const p of POOLS) counts[p.dex] = (counts[p.dex] || 0) + 1;
  const dexes = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  $('#dexList').innerHTML = dexes
    .map(([d, n]) => `<label><input type="checkbox" name="dex" value="${esc(d)}" checked> ${esc(d)} <span class="count">${n}</span></label>`)
    .join('');
}

function readForm() {
  const f = $('#rules');
  const v = (n) => {
    const x = f.elements[n].value;
    return x === '' ? null : Number(x);
  };
  const horizonMin = DATA.meta.horizon_hours * 60;
  const entryDelayMin = Math.min(v('entryDelayMin') ?? 60, horizonMin - 5);
  return {
    rules: {
      ...DEFAULT_RULES,
      entryDelayMin,
      minEntryVolumeUsd: v('minEntryVolumeUsd') ?? 0,
      minFirstHourChangePct: v('minFirstHourChangePct'),
      takeProfitPct: v('takeProfitPct'),
      stopLossPct: v('stopLossPct'),
      maxHoldMin: Math.min(v('maxHoldMin') ?? 60, horizonMin - entryDelayMin),
      positionUsd: v('positionUsd') ?? 100,
      curveFeePct: v('curveFeePct') ?? 0,
      ammFeePct: v('ammFeePct') ?? 0,
      networkFeeUsd: v('networkFeeUsd') ?? 0,
    },
    dexes: new Set([...f.querySelectorAll('input[name=dex]:checked')].map((x) => x.value)),
    aliveLiq: v('aliveLiq') ?? 0,
    aliveVol: v('aliveVol') ?? 0,
  };
}

const isAlive = (p, liq, vol) => !!p.tok && (p.tok.tr ?? 0) >= liq && (p.tok.tv ?? 0) >= vol;

// ---------- backtest ----------
let lastAll = null;
let shown = 50;
function run() {
  const { rules, dexes, aliveLiq, aliveVol } = readForm();
  const universe = POOLS.filter((p) => dexes.has(p.dex));
  const survivors = universe.filter((p) => isAlive(p, aliveLiq, aliveVol));
  const resAll = backtest(universe, rules);
  const resSurv = backtest(survivors, rules);
  const aliveSet = new Set(survivors.map((p) => p.a));
  resAll.trades.forEach((t) => (t.alive = aliveSet.has(t.pool)));
  lastAll = resAll;
  shown = 50;
  renderCard($('#cardSurv'), 'Survivors only', 'surv', resSurv, rules, `${survivors.length.toLocaleString()} of ${universe.length.toLocaleString()} pools still have token liquidity ≥ ${usdShort(aliveLiq)} and 24h volume ≥ ${usdShort(aliveVol)} at the snapshot.`);
  renderCard($('#cardAll'), 'All pools, dead included', 'all', resAll, rules, `${universe.length.toLocaleString()} pools in the window. ${(universe.length - survivors.length).toLocaleString()} of them are dead or near dead today.`);
  const a = resAll.stats, s = resSurv.stats;
  if (a.trades && s.trades) {
    const gap = (s.meanReturn - a.meanReturn) * 100;
    $('#biasLine').innerHTML = `Survivorship bias for this rule: looking only at survivors moves the mean net return by <b class="${cls(gap)}">${gap >= 0 ? '+' : ''}${gap.toFixed(1)} pp</b> and the hit rate from <b>${pctPlain(a.hitRate * 100)}</b> to <b>${pctPlain(s.hitRate * 100)}</b>.`;
  } else {
    $('#biasLine').textContent = 'Not enough trades to compare. Loosen the entry filter.';
  }
  renderEquity(resSurv.trades, resAll.trades);
  renderTrades();
  const sk = Object.entries(resAll.skipped).map(([k, n]) => `${n.toLocaleString()} ${k}`).join(', ');
  $('#skipped').textContent = sk ? `No entry: ${sk}` : '';
}

function renderCard(el, title, key, res, rules, who) {
  const s = res.stats;
  const stat = (k, v, c = '') => `<div class="stat"><div class="v ${c}">${v}</div><div class="k">${k}</div></div>`;
  el.innerHTML = `<h3><span class="sw ${key}" style="margin:0"></span>${title}</h3>
  <p class="who">${who}${s.trades && s.trades < 30 ? ` <b>Only ${s.trades} trades: a small sample.</b>` : ''}</p>
  <div class="stats">
    ${stat('Trades', s.trades.toLocaleString())}
    ${stat('Hit rate', s.trades ? pctPlain(s.hitRate * 100) : 'n/a')}
    ${stat('Median return', pct(s.medianReturn), cls(s.medianReturn))}
    ${stat('Mean return', pct(s.meanReturn), cls(s.meanReturn))}
    ${stat('Worst trade', pct(s.worstTrade), cls(s.worstTrade))}
    ${stat('Max drawdown', s.trades ? usd(s.maxDrawdownUsd) : 'n/a', s.maxDrawdownUsd < 0 ? 'neg' : '')}
  </div>
  <div class="assume">Net of costs. ${usd(rules.positionUsd)} per trade. Fees ${rules.curveFeePct}% (pump.fun curve) / ${rules.ammFeePct}% (AMM) per side, ${usd(rules.networkFeeUsd, 2)} network per swap.
  Slippage modelled from pool depth (constant product): avg entry impact <b>${pctPlain(s.avgEntryImpactPct, 2)}</b>, avg total cost <b>${pctPlain(s.avgCostPct, 2)}</b> of the position.
  Before costs the mean price move was ${pct(s.meanMidReturn)}. Total P&amp;L ${usd(s.totalPnlUsd)}.</div>`;
}

function renderEquity(survTrades, allTrades) {
  const curve = (tr) => {
    let eq = 0;
    return [0, ...[...tr].sort((a, b) => a.entryT - b.entryT).map((t) => (eq += t.pnlUsd))];
  };
  const a = curve(allTrades), s = curve(survTrades);
  const el = $('#equity');
  const W = el.clientWidth || 800, H = el.clientHeight || 240, pad = { l: 64, r: 12, t: 10, b: 22 };
  const n = Math.max(a.length, s.length) - 1 || 1;
  const lo = Math.min(0, ...a, ...s), hi = Math.max(0, ...a, ...s);
  const x = (i, len) => pad.l + (i / Math.max(len - 1, 1)) * (W - pad.l - pad.r);
  const y = (v) => pad.t + (1 - (v - lo) / (hi - lo || 1)) * (H - pad.t - pad.b);
  const path = (arr) => arr.map((v, i) => `${i ? 'L' : 'M'}${x(i, arr.length).toFixed(1)},${y(v).toFixed(1)}`).join('');
  const ticks = [lo, (lo + hi) / 2, hi].map((v) => `<text x="${pad.l - 8}" y="${y(v) + 4}" text-anchor="end">${usdShort(v)}</text><line x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}" stroke="#222725"/>`).join('');
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Cumulative profit and loss for survivors only and for all pools">
    ${ticks}<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(0)}" y2="${y(0)}" stroke="#3a403c"/>
    <path d="${path(s)}" fill="none" stroke="var(--surv)" stroke-width="2"/>
    <path d="${path(a)}" fill="none" stroke="var(--all)" stroke-width="2"/>
    <text x="${pad.l}" y="${H - 4}">trade 1</text><text x="${W - pad.r}" y="${H - 4}" text-anchor="end">${n.toLocaleString()} trades (all pools)</text>
  </svg>`;
}

function renderTrades() {
  const tr = [...lastAll.trades].sort((a, b) => a.entryT - b.entryT);
  $('#trades tbody').innerHTML = tr
    .slice(0, shown)
    .map(
      (t, i) => `<tr>
    <td><button class="linkish" data-pool="${esc(t.pool)}">${esc(t.name)}</button></td>
    <td>${esc(t.dex)}</td>
    <td><span class="tag ${t.alive ? 'alive' : 'dead'}">${t.alive ? 'alive' : 'dead'}</span></td>
    <td>${utc(t.entryT)}</td>
    <td class="r">${price(t.entryPrice)}</td>
    <td class="r">${usdShort(t.entryLiquidityUsd)}</td>
    <td class="r">${pctPlain(t.entryImpactPct, 2)}</td>
    <td>${esc(t.reason)}</td>
    <td class="r ${cls(t.midReturn)}">${pct(t.midReturn)}</td>
    <td class="r ${cls(t.ret)}">${pct(t.ret)}</td></tr>`
    )
    .join('');
  $('#moreTrades').hidden = shown >= tr.length;
  $('#moreTrades').textContent = `Show more (${(tr.length - shown).toLocaleString()} left)`;
}
$('#moreTrades').addEventListener('click', () => {
  shown += 100;
  renderTrades();
});
$('#trades').addEventListener('click', (e) => {
  const b = e.target.closest('[data-pool]');
  if (b) openPool(b.dataset.pool);
});

let timer;
$('#rules').addEventListener('input', () => {
  clearTimeout(timer);
  timer = setTimeout(run, 150);
});

// ---------- pool drawer ----------
function openPool(addr) {
  const p = POOLS.find((x) => x.a === addr);
  if (!p) return;
  const t = lastAll.trades.find((x) => x.pool === addr);
  $('#dTitle').textContent = `${p.n} (${p.dex})`;
  drawCandles($('#dChart'), p, t);
  const tok = p.tok || {};
  const check = (DATA.meta.onchain_checks || []).find((c) => c.a === p.a && c.supported);
  let snapDrained = '';
  if (check && isDrained(check.cg_reserve_usd, check.chain_depth_usd)) {
    snapDrained = `CoinGecko lists ${usdShort(check.cg_reserve_usd)} reserve, but the vaults on chain held ${usdShort(check.chain_depth_usd)} when this dataset was built.`;
  } else if (isDrained(p.fin?.r, tok.tr)) {
    snapDrained = `CoinGecko lists ${usdShort(p.fin?.r)} pool reserve, but its token liquidity for this coin is ${usdShort(tok.tr)}. The pool looks emptied. Reading the vaults on chain below.`;
  }
  $('#dBody').innerHTML = `<dl class="kv">
    <dt>Pool</dt><dd><a href="${poolUrl(p.a)}" target="_blank" rel="noopener">${esc(p.a)}</a></dd>
    <dt>Created</dt><dd>${new Date(p.c * 1000).toISOString().replace('T', ' ').slice(0, 19)} UTC</dd>
    <dt>Candles in window</dt><dd>${p.k.length} one-minute candles over ${DATA.meta.horizon_hours}h</dd>
    ${t ? `<dt>Trade</dt><dd>entry ${price(t.entryPrice)} at ${utc(t.entryT)}, exit ${price(t.exitPrice)} at ${utc(t.exitT)} (${esc(t.reason)}), depth ${usdShort(t.entryLiquidityUsd)} then ${usdShort(t.exitLiquidityUsd)}, net ${pct(t.ret)}</dd>` : ''}
    <dt>Today (snapshot)</dt><dd>pool reserve ${usdShort(p.fin?.r)}, pool 24h volume ${usdShort(p.fin?.v24)}, token liquidity ${usdShort(tok.tr)}, token 24h volume ${usdShort(tok.tv)}</dd>
    ${snapDrained ? `<dt>Drained</dt><dd class="neg">${snapDrained}</dd>` : ''}
    ${tok.lp ? `<dt>Launchpad</dt><dd>${tok.lp.done ? `graduated ${tok.lp.at ? utc(tok.lp.at) : ''}` : `${tok.lp.pct ?? 0}% of curve filled, never graduated`}</dd>` : ''}
    <dt>Links</dt><dd><a href="${poolUrl(p.a)}" target="_blank" rel="noopener">Pool on GeckoTerminal</a> · <a href="https://solscan.io/account/${esc(p.a)}" target="_blank" rel="noopener">Pool account on Solscan</a> · <a href="https://solscan.io/token/${esc(p.m)}" target="_blank" rel="noopener">Token</a></dd>
  </dl>
  <p><button id="chainNow" class="ghost">Read this pool on chain now</button></p><div id="chainOut" class="small"></div>
  <p class="small muted">Data by <a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">CoinGecko API</a>. Chain reads via Solana RPC.</p>`;
  $('#chainNow').addEventListener('click', () => chainCheck(p));
  $('#drawer').showModal();
  if (snapDrained && !check) chainCheck(p);
}
$('#dClose').addEventListener('click', () => $('#drawer').close());

async function chainCheck(p) {
  const out = $('#chainOut');
  out.textContent = 'Reading CoinGecko pool state and the pool account on Solana...';
  try {
    const r = await fetch(`/api/pool?address=${encodeURIComponent(p.a)}`);
    const j = await r.json();
    if (!r.ok) throw new Error(j.error || r.status);
    const c = j.onchain || {};
    const chainPx = c.supported && c.price_sol > 0 ? c.price_sol : null;
    const chainDepth = j.chain_depth_usd ?? null;
    const drained = isDrained(j.reserve_in_usd, chainDepth);
    const diff = chainPx && j.price_quote > 0 && !drained ? (j.price_quote / chainPx - 1) * 100 : null;
    let diffWhy = '';
    if (diff == null) {
      if (drained) diffWhy = 'No comparison: the vaults are empty, so any chain price is only leftover dust.';
      else if (!c.supported) diffWhy = `No comparison: ${c.note || 'this pool type cannot be read on chain yet.'}`;
      else if (!chainPx) diffWhy = `No comparison: ${c.note || 'no chain price.'}`;
      else diffWhy = 'No comparison: CoinGecko has no current price for this pool.';
    }
    const sideTxt = c.kind === 'pump.fun bonding curve' ? 'virtual SOL on the curve' : 'SOL in the pool vault';
    out.innerHTML = `<dl class="kv">
      <dt>CoinGecko now</dt><dd>price ${price(j.price_quote)} SOL, reserve ${usdShort(j.reserve_in_usd)}, ${j.tx_h24} trades in 24h</dd>
      <dt>On chain now</dt><dd>${c.supported ? `${esc(c.kind)}: ${c.quote_sol.toFixed(3)} ${sideTxt}${c.virtual_sol ? ` plus ${c.virtual_sol.toFixed(3)} virtual SOL` : ''}${chainDepth != null ? ` (depth ${usdShort(chainDepth)})` : ''}, ${chainPx ? `price ${price(chainPx)} SOL` : 'no chain price'}${c.complete ? ', curve complete' : ''}` : esc(c.note || 'not supported')}</dd>
      ${drained ? `<dt>Drained</dt><dd class="neg">CoinGecko lists ${usdShort(j.reserve_in_usd)} reserve, but the vaults on chain hold ${usdShort(chainDepth)}. Liquidity was pulled. Treat this pool as dead.</dd>` : ''}
      <dt>Price difference</dt><dd>${diff != null ? `${diff.toFixed(2)}% (CoinGecko vs chain; small gaps are trades between the two reads)` : esc(diffWhy)}</dd>
      <dt>Recent trades</dt><dd>${j.trades.length ? j.trades.slice(0, 5).map((t) => `${t.kind} ${usd(t.usd, 2)} ${t.t.slice(5, 16).replace('T', ' ')}`).join(' · ') : 'none in the last 24h'}</dd>
    </dl>`;
  } catch (e) {
    out.textContent = `Could not read the pool: ${e.message}`;
  }
}

function drawCandles(el, p, t) {
  const k = p.k;
  const W = el.clientWidth || 860, H = el.clientHeight || 300, pad = { l: 78, r: 10, t: 10, b: 22 };
  if (!k.length) {
    el.innerHTML = '<p class="muted">No trades in the window: CoinGecko has no candles for this pool.</p>';
    return;
  }
  const t0 = p.c, t1 = p.c + DATA.meta.horizon_hours * 3600;
  const lows = k.map((c) => c[3]).filter((v) => v > 0), highs = k.map((c) => c[2]);
  let lo = Math.log10(Math.min(...lows)), hi = Math.log10(Math.max(...highs));
  if (hi - lo < 1e-6) { hi += 0.05; lo -= 0.05; }
  const x = (tt) => pad.l + ((tt - t0) / (t1 - t0)) * (W - pad.l - pad.r);
  const y = (v) => pad.t + (1 - (Math.log10(v) - lo) / (hi - lo)) * (H - pad.t - pad.b);
  const bw = Math.max(1, ((W - pad.l - pad.r) / (t1 - t0)) * 60 * 0.8);
  const bars = k.map(([tt, o, h, l, c]) => {
    const col = c >= o ? 'var(--pos)' : 'var(--neg)';
    return `<line x1="${x(tt + 30)}" x2="${x(tt + 30)}" y1="${y(h)}" y2="${y(l)}" stroke="${col}"/><rect x="${x(tt + 30) - bw / 2}" y="${Math.min(y(o), y(c))}" width="${bw}" height="${Math.max(1, Math.abs(y(o) - y(c)))}" fill="${col}"/>`;
  }).join('');
  const marks = t
    ? `<line x1="${x(t.entryT)}" x2="${x(t.entryT)}" y1="${pad.t}" y2="${H - pad.b}" stroke="var(--surv)" stroke-dasharray="3 3"/><text x="${x(t.entryT) + 4}" y="${pad.t + 10}" style="fill:var(--surv)">entry</text>
       <line x1="${x(t.exitT)}" x2="${x(t.exitT)}" y1="${pad.t}" y2="${H - pad.b}" stroke="var(--all)" stroke-dasharray="3 3"/><text x="${x(t.exitT) + 4}" y="${pad.t + 22}" style="fill:var(--all)">exit</text>`
    : '';
  const yt = [hi, (hi + lo) / 2, lo].map((v) => `<text x="${pad.l - 6}" y="${y(10 ** v) + 4}" text-anchor="end">${price(10 ** v)}</text>`).join('');
  const xt = [0, 3, 6, 9, 12].filter((h) => h <= DATA.meta.horizon_hours).map((h) => `<text x="${x(t0 + h * 3600)}" y="${H - 6}" text-anchor="middle">+${h}h</text>`).join('');
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="One-minute candles, log scale, USD">${yt}${xt}${bars}${marks}</svg>`;
}

// ---------- method tab ----------
function crossSummary(checks) {
  const by = {};
  for (const c of checks) {
    if (!(c.cg_price_quote > 0 && c.chain_price_quote > 0)) continue;
    (by[c.kind] ||= []).push(Math.abs(c.cg_price_quote / c.chain_price_quote - 1) * 100);
  }
  return Object.entries(by)
    .map(([k, xs]) => {
      const s = [...xs].sort((a, b) => a - b);
      return `${esc(k)}: ${s.length} checked, median price gap ${s[Math.floor(s.length / 2)].toFixed(2)}%, largest ${s[s.length - 1].toFixed(1)}%.`;
    })
    .join(' ');
}

function renderMethod() {
  const m = DATA.meta;
  const checks = m.onchain_checks.filter((c) => c.supported);
  const rows = checks
    .map((c) => {
      const d = c.cg_price_quote && c.chain_price_quote ? (c.cg_price_quote / c.chain_price_quote - 1) * 100 : null;
      return `<tr><td><a href="${poolUrl(c.a)}" target="_blank" rel="noopener">${esc(c.n)}</a></td><td>${esc(c.kind)}</td><td class="r">${price(c.cg_price_quote)}</td><td class="r">${price(c.chain_price_quote)}</td><td class="r">${d == null ? 'n/a' : d.toFixed(2) + '%'}</td><td class="r">${usdShort(c.cg_reserve_usd)}</td><td class="r">${usdShort(c.chain_depth_usd)}</td></tr>`;
    })
    .join('');
  const dead = POOLS.filter((p) => !isAlive(p, 5000, 0)).length;
  $('#method').innerHTML = `
  <h2>Data and method</h2>
  <p>${esc(m.sampling)}</p>
  <p>Pools created ${m.created_from.replace('T', ' ').slice(0, 16)} to ${m.created_to.replace('T', ' ').slice(0, 16)} UTC. ${m.pools.toLocaleString()} pools, ${m.candles.toLocaleString()} one-minute candles over the first ${m.horizon_hours} hours of each pool. With the default survivor rule, ${dead.toLocaleString()} of them (${((dead / m.pools) * 100).toFixed(0)}%) are dead or near dead at the snapshot (${m.built_at.replace('T', ' ').slice(0, 16)} UTC). ${m.excluded_non_sol_usd_quote} pools quoted in other tokens were left out. Built with ${m.api_calls.network.toLocaleString()} CoinGecko API calls.</p>
  <h3>Why the window is recent</h3>
  <p>The megafilter lists 30 to 55 new Solana pools per minute for pools up to about 7 days old, and only 1 to 5 per minute for pools 8 to 14 days old. Older dead pools stop showing up in discovery. So a backtest over older launches found through discovery would already be survivor-biased. We sample inside the 7 day window and keep every pool we find.</p>
  <h3>How a trade is simulated</h3>
  <ul>
    <li>Decision time is pool creation plus the delay, rounded up to the next minute. Entry filters only see one-minute candles that closed before it. No lookahead.</li>
    <li>Entry price is the pool price at decision time: the close of the last closed candle. An AMM price stands until someone trades.</li>
    <li>Exits are checked on candles that start after entry. If one candle touches both the stop and the target, we assume the stop hit first. A candle that opens past a level fills at its open.</li>
    <li>A pump.fun curve that graduates during the hold is valued at its last curve price. Graduation times come from CoinGecko token data.</li>
    <li>Slippage: constant-product price impact for your position size, on entry and on exit. pump.fun curve depth comes from the curve formula with K read on chain from the pump.fun Global account${m.pump_global ? ` (${m.pump_global.initial_virtual_sol_reserves} virtual SOL x ${m.pump_global.initial_virtual_token_reserves.toLocaleString()} virtual tokens, protocol fee ${m.pump_global.protocol_fee_bps} bps)` : ''}. AMM pool depth is today's reserve scaled back by the square root of the price ratio, which assumes no liquidity was added or removed. This is an estimate. Pools drained below $50 today are skipped because their past depth cannot be modelled.</li>
    <li>SOL/USD comes from the Raydium SOL/USDC pool, hourly, using the last completed hour.</li>
    <li>Fees per side and network cost are inputs. The defaults are assumptions, shown next to every result.</li>
  </ul>
  <h3>On-chain cross-check</h3>
  <p>For a sample of pools we read the pool account straight from Solana mainnet and compared it with CoinGecko at the same moment${checks.length ? ` (checked ${esc(checks[0].checked_at.slice(0, 16).replace('T', ' '))} UTC)` : ''}.</p>
  <div class="table-wrap"><table><thead><tr><th>Pool</th><th>Type</th><th class="r">CoinGecko price (SOL)</th><th class="r">On-chain price (SOL)</th><th class="r">Diff</th><th class="r">CoinGecko reserve</th><th class="r">On-chain depth</th></tr></thead><tbody>${rows || '<tr><td colspan="7">No checks in this build.</td></tr>'}</tbody></table></div>
  <p>${crossSummary(checks)}</p>
  <p class="small muted">On-chain price for a curve is virtual SOL / virtual tokens. For a PumpSwap pool it is (SOL in the vault + the pool's virtual SOL reserve) / tokens in the vault, which is how the program prices swaps. On-chain depth is 2 x the SOL side: virtual SOL for curves, real SOL in the vault for PumpSwap. CoinGecko reports a different reserve figure for curves, which is why we model curve depth from K instead. The trade drawer can re-read any pool on chain, and flags a pool as drained when its vaults hold almost nothing while CoinGecko still lists a reserve.</p>
  <h3>CoinGecko endpoints used</h3>
  <ul>${m.endpoints.map((e) => `<li><code>${esc(e)}</code></li>`).join('')}<li><code>GET /onchain/networks/solana/pools/{address}</code> and <code>/trades</code> (live pool view)</li><li><code>GET /onchain/networks/solana/tokens/{mint}/pools</code> and pool <code>ohlcv/minute</code> (execution check)</li></ul>
  <p><a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">Data by CoinGecko API</a></p>`;
}

// ---------- execution check ----------
let wallet = null;
$('#connect').addEventListener('click', async () => {
  try {
    wallet = await connectWallet();
    $('#addr').value = wallet.address;
    $('#connect').textContent = `${wallet.name}: ${wallet.address.slice(0, 4)}...${wallet.address.slice(-4)}`;
    replay();
  } catch (e) {
    $('#exStatus').textContent = e.message;
  }
});
$('#runReplay').addEventListener('click', () => replay());

async function replay() {
  const address = $('#addr').value.trim();
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address)) {
    $('#exStatus').textContent = 'That does not look like a Solana address.';
    return;
  }
  const st = $('#exStatus');
  st.textContent = 'Reading recent transactions from Solana RPC...';
  $('#exSummary').innerHTML = '';
  $('#exTablePanel').hidden = true;
  let j;
  try {
    const r = await fetch(`/api/wallet-swaps?address=${address}&days=30`);
    j = await r.json();
    if (!r.ok) throw new Error(j.error || r.status);
  } catch (e) {
    st.textContent = `Could not read the wallet: ${e.message}`;
    return;
  }
  const swaps = j.swaps;
  st.textContent = `${j.transactions_read} transactions read${j.capped ? ' (capped)' : ''}${j.read_errors ? `, ${j.read_errors} could not be read` : ''}${j.skipped_for_time ? `, ${j.skipped_for_time} skipped to stay inside the time limit` : ''}. ${swaps.length} swaps found. Comparing each with CoinGecko...`;
  if (!swaps.length) return;
  $('#exTablePanel').hidden = false;
  const tbody = $('#fills tbody');
  tbody.innerHTML = '';
  const costs = [];
  for (const s of swaps) {
    const tr = document.createElement('tr');
    tr.innerHTML = `<td>${utc(s.blockTime)}</td><td>${s.side}</td><td><a href="https://solscan.io/token/${esc(s.token)}" target="_blank" rel="noopener">${esc(s.token.slice(0, 4))}...${esc(s.token.slice(-4))}</a></td><td class="r">${s.tokenAmount.toLocaleString('en-US', { maximumFractionDigits: 2 })}</td><td class="r">${price(s.fillPrice)} ${s.counter === 'SOL' ? 'SOL' : 'USD'}</td><td class="r">...</td><td class="r">...</td><td><a href="https://solscan.io/tx/${esc(s.signature)}" target="_blank" rel="noopener">tx</a></td>`;
    tbody.appendChild(tr);
    let fc = null;
    for (let attempt = 0; attempt < 4; attempt++) {
      const r = await fetch(`/api/fill-check?mint=${s.token}&counter=${s.counter}&t=${s.blockTime}&side=${s.side}&price=${s.fillPrice}`);
      fc = await r.json();
      if (r.status !== 429) break;
      await new Promise((ok) => setTimeout(ok, 3000 * (attempt + 1)));
    }
    const cells = tr.querySelectorAll('td');
    if (fc?.status === 'ok') {
      costs.push(fc.cost_pct);
      cells[5].innerHTML = `${price(fc.reference_price)}${fc.reference_age_min > 5 ? ` <span class="muted small">(${fc.reference_age_min} min old)</span>` : ''}`;
      cells[6].innerHTML = `<span class="${fc.cost_pct > 0 ? 'neg' : 'pos'}">${fc.cost_pct.toFixed(2)}%</span>`;
      cells[7].insertAdjacentHTML('beforeend', ` · <a href="${poolUrl(fc.pool.address)}" target="_blank" rel="noopener">pool</a>`);
    } else {
      cells[5].textContent = fc?.status || fc?.error || 'n/a';
      cells[6].textContent = 'n/a';
    }
    renderExSummary(costs, swaps.length);
  }
  st.textContent = `Done. ${costs.length} of ${swaps.length} swaps matched to a CoinGecko pool candle.`;
}

function renderExSummary(costs, n) {
  if (!costs.length) return;
  const sorted = [...costs].sort((a, b) => a - b);
  const med = sorted[Math.floor(sorted.length / 2)];
  const mean = costs.reduce((a, b) => a + b, 0) / costs.length;
  const worst = sorted[sorted.length - 1];
  $('#exSummary').innerHTML = `<article class="panel card" style="grid-column: 1 / -1"><h3>Execution cost vs CoinGecko pool price</h3>
  <div class="stats" style="margin-top:10px">
  <div class="stat"><div class="v">${costs.length} / ${n}</div><div class="k">Swaps compared</div></div>
  <div class="stat"><div class="v ${med > 0 ? 'neg' : 'pos'}">${med.toFixed(2)}%</div><div class="k">Median cost</div></div>
  <div class="stat"><div class="v ${mean > 0 ? 'neg' : 'pos'}">${mean.toFixed(2)}%</div><div class="k">Mean cost</div></div>
  <div class="stat"><div class="v ${worst > 0 ? 'neg' : 'pos'}">${worst.toFixed(2)}%</div><div class="k">Worst fill</div></div>
  </div><div class="assume">Cost = how much worse your fill was than the pool price at the start of that minute (positive is worse). It includes price impact, swap fees, priority tips and any MEV. SOL fills are compared in SOL against a token/SOL pool. Reference prices: <a href="https://www.coingecko.com/en/api" target="_blank" rel="noopener">Data by CoinGecko API</a>.</div></article>`;
}

load().catch((e) => {
  $('#datasetBadge').textContent = `Could not load the dataset: ${e.message}`;
});
