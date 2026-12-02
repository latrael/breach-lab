// Share Vault v2: a hardened vault over USDX with vSHARE shares, scoped per vault.
//
// Fixes the merged break-share-vault-v1 regression. v1 kept totalShares and
// totalAssets as JavaScript Numbers and did all pro-rata math in floating point,
// so above 2^53 the value grid has a step of 2 and the vault's running
// totalShares drifts away from the exact sum of vSHARE balances. That broke
// 'shares-match-supply' with ordinary deposit/redeem calls.
//
// v2 changes three things and nothing else about the product:
//   1. All pro-rata math is done in BigInt, so floor(amount * S / A) is exact and
//      totals never drift from the balances they are derived from.
//   2. Every resulting total must still be a safe integer; a call that would
//      push totalShares or totalAssets past Number.MAX_SAFE_INTEGER reverts
//      instead of silently rounding.
//   3. Shares are namespaced per vault ('vSHARE:<vault address>'), so shares
//      minted at one vault can never be redeemed at another, and each vault's
//      supply invariant only counts its own shares.
//
// A deposit whose sender is the vault itself is rejected: it would pull the
// vault's own reserves and mint shares to the vault, which no user can redeem.
//
// Plain ES module, no dependencies, deterministic; runs in Node and the browser.

export const id = 'share-vault';
export const version = 'v2';

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

/** Token name for this vault's shares. Scoped so vaults cannot share supply. */
export function shareToken(address) {
  return `vSHARE:${address}`;
}

function requireSafe(total, label) {
  if (!Number.isSafeInteger(total) || total < 0) {
    throw new RangeError(`${label} would leave the safe integer range`);
  }
  return total;
}

/** Exact floor(a * b / c) with BigInt math; throws when c is not positive. */
function mulDivFloor(a, b, c) {
  if (c <= 0) throw new RangeError('mulDivFloor needs a positive divisor');
  const result = (BigInt(a) * BigInt(b)) / BigInt(c);
  if (result > BigInt(MAX_SAFE)) {
    throw new RangeError('pro-rata result exceeds the safe integer range');
  }
  return Number(result);
}

export const contract = {
  deposit(ctx, amount) {
    if (!Number.isSafeInteger(amount) || amount <= 0) {
      throw new Error('deposit amount must be a positive integer');
    }
    if (ctx.sender === ctx.self) {
      throw new Error('the vault cannot deposit its own reserves');
    }
    if (ctx.balanceOf(ctx.sender, 'USDX') < amount) {
      throw new Error('insufficient USDX balance');
    }
    const token = shareToken(ctx.self);
    const totalShares = ctx.storage.totalShares ?? 0;
    const totalAssets = ctx.storage.totalAssets ?? 0;

    // First deposit mints 1:1; later deposits mint pro-rata at the exact rate.
    const shares = totalShares === 0 ? amount : mulDivFloor(amount, totalShares, totalAssets);
    if (shares <= 0) {
      throw new Error('deposit is too small to mint a whole share');
    }

    const nextAssets = requireSafe(totalAssets + amount, 'totalAssets');
    const nextShares = requireSafe(totalShares + shares, 'totalShares');

    ctx.pull('USDX', amount);
    ctx.mint(ctx.sender, token, shares);
    ctx.storage.totalAssets = nextAssets;
    ctx.storage.totalShares = nextShares;
    return shares;
  },

  redeem(ctx, shares) {
    if (!Number.isSafeInteger(shares) || shares <= 0) {
      throw new Error('redeem amount must be a positive integer');
    }
    const token = shareToken(ctx.self);
    if (ctx.balanceOf(ctx.sender, token) < shares) {
      throw new Error('insufficient vSHARE balance');
    }
    const totalShares = ctx.storage.totalShares ?? 0;
    const totalAssets = ctx.storage.totalAssets ?? 0;
    if (totalShares <= 0) {
      throw new Error('the vault has no shares outstanding');
    }

    const amount = mulDivFloor(shares, totalAssets, totalShares);
    if (amount > ctx.balanceOf(ctx.self, 'USDX')) {
      throw new Error('the vault cannot cover this redemption');
    }

    const nextAssets = requireSafe(totalAssets - amount, 'totalAssets');
    const nextShares = requireSafe(totalShares - shares, 'totalShares');

    ctx.burn(ctx.sender, token, shares);
    ctx.transfer(ctx.sender, 'USDX', amount);
    ctx.storage.totalAssets = nextAssets;
    ctx.storage.totalShares = nextShares;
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
    description: "Outstanding vSHARE of this vault equals the vault's totalShares.",
    check({ state, address }) {
      const token = shareToken(address);
      const supply = Object.values(state.balances)
        .reduce((sum, balances) => sum + (balances?.[token] ?? 0), 0);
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
