// Minimal Solana wallet connect via the Wallet Standard (Phantom, Solflare, Backpack...).
// No adapter libraries. Falls back to the injected window.phantom / window.solflare API.
const wallets = [];
const api = { register: (...ws) => { wallets.push(...ws); return () => {}; } };
window.addEventListener('wallet-standard:register-wallet', (e) => {
  try { e.detail(api); } catch { /* ignore a broken wallet */ }
});
try {
  window.dispatchEvent(new CustomEvent('wallet-standard:app-ready', { detail: api }));
} catch { /* old browsers */ }

export async function connectWallet() {
  const std = wallets.filter(
    (w) => w.features?.['standard:connect'] && (w.chains || []).some((c) => c.startsWith('solana:'))
  );
  const w = std[0];
  if (w) {
    const { accounts } = await w.features['standard:connect'].connect();
    const acc = accounts?.[0] || w.accounts?.[0];
    if (!acc) throw new Error('The wallet did not share an account.');
    return { name: w.name, address: acc.address };
  }
  const injected = window.phantom?.solana || window.solflare || window.solana;
  if (injected?.connect) {
    const r = await injected.connect();
    const pk = r?.publicKey || injected.publicKey;
    return { name: injected.isPhantom ? 'Phantom' : injected.isSolflare ? 'Solflare' : 'Wallet', address: pk.toString() };
  }
  throw new Error('No Solana wallet found in this browser. Install Phantom or Solflare, or paste an address.');
}
