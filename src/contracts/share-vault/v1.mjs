// Share Vault v1: a minimal vault over USDX with vSHARE shares.
//
// Deposit pulls USDX from the sender and mints vSHARE 1:1 on the first
// deposit, then pro-rata (floor(amount * totalShares / totalAssets)).
// Redeem burns vSHARE and pays out floor(shares * totalAssets / totalShares)
// USDX. Invalid calls throw, so the chain frame reverts them completely.
//
// Plain ES module, no dependencies, deterministic; runs in Node and the browser.

export const id = 'share-vault';
export const version = 'v1';

export const contract = {
  deposit(ctx, amount) {
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new Error('deposit amount must be a positive integer');
    }
    if (ctx.balanceOf(ctx.sender, 'USDX') < amount) {
      throw new Error('insufficient USDX balance');
    }
    const totalShares = ctx.storage.totalShares ?? 0;
    const totalAssets = ctx.storage.totalAssets ?? 0;
    const shares = totalShares === 0
      ? amount
      : Math.floor((amount * totalShares) / totalAssets);
    ctx.pull('USDX', amount);
    ctx.mint(ctx.sender, 'vSHARE', shares);
    ctx.storage.totalAssets = totalAssets + amount;
    ctx.storage.totalShares = totalShares + shares;
    return shares;
  },

  redeem(ctx, shares) {
    if (!Number.isInteger(shares) || shares <= 0) {
      throw new Error('redeem amount must be a positive integer');
    }
    if (ctx.balanceOf(ctx.sender, 'vSHARE') < shares) {
      throw new Error('insufficient vSHARE balance');
    }
    const totalShares = ctx.storage.totalShares ?? 0;
    const totalAssets = ctx.storage.totalAssets ?? 0;
    const amount = Math.floor((shares * totalAssets) / totalShares);
    ctx.burn(ctx.sender, 'vSHARE', shares);
    ctx.transfer(ctx.sender, 'USDX', amount);
    ctx.storage.totalAssets = totalAssets - amount;
    ctx.storage.totalShares = totalShares - shares;
    return amount;
  },
};

export const invariants = [
  {
    name: 'assets-backed',
    description: 'The vault holds at least as much USDX as the assets it reports.',
    check({ state, address }) {
      const held = state.balances[address]?.USDX ?? 0;
      const owed = state.storage[address]?.totalAssets ?? 0;
      return held >= owed;
    },
  },
  {
    name: 'shares-match-supply',
    description: 'Outstanding vSHARE across all accounts equals the vault totalShares.',
    check({ state, address }) {
      const supply = Object.values(state.balances)
        .reduce((sum, balances) => sum + (balances?.vSHARE ?? 0), 0);
      const total = state.storage[address]?.totalShares ?? 0;
      return supply === total;
    },
  },
];

// Runs a legitimate deposit + partial redeem through the chain. Throws if any
// call fails; leaves shares outstanding with both invariants true.
export function normalUse(chain, address) {
  chain.fund('alice', 'USDX', 1000);
  const deposited = chain.execute({ from: 'alice', to: address, method: 'deposit', args: [100] });
  if (!deposited.ok) throw new Error(`normalUse deposit failed: ${deposited.error}`);
  const redeemed = chain.execute({ from: 'alice', to: address, method: 'redeem', args: [40] });
  if (!redeemed.ok) throw new Error(`normalUse redeem failed: ${redeemed.error}`);
}
