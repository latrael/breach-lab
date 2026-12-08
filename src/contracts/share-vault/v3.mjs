// Share Vault v3: hardens v2 against cross-vault pull drains.
//
// Fixes the break-share-vault-v2-cross-vault-pull exploit. v2 rejected
// self-deposits (ctx.sender === ctx.self), but allowed a top-level transaction
// to spoof a vault's own address as `from` when calling a second vault, and
// allowed deployed contracts to be debited by ctx.pull() in deposit().
//
// v3 closes both sides of the cross-vault pull surface while keeping all v2
// BigInt pro-rata math, safe-integer bounds, per-vault share namespacing,
// invariants, and normalUse() intact:
//   1. Exports `strictOrigin = true` so the chain rejects any top-level
//      transaction whose `from` is a deployed contract address.
//   2. Enforces a contract-sender / cross-vault pull guard via
//      `ctx.isContract(ctx.sender)` on deposit() and redeem(), so no deployed
//      contract (including another vault) can have its reserves pulled or
//      shares redeemed directly.
//
// Plain ES module, no dependencies, deterministic; runs in Node and the browser.

export const id = 'share-vault';
export const version = 'v3';
export const strictOrigin = true;

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

/** Token name for this vault's shares. Scoped so vaults cannot share supply. */
export function shareToken(address) {
  return `vSHARE:${address}`;
}

function own(obj, key) {
  return obj != null && Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function requireSafe(total, label) {
  if (!Number.isSafeInteger(total) || total < 0) {
    throw new RangeError(`${label} would leave the safe integer range`);
  }
  return total;
}

function rejectContractCaller(ctx, action) {
  if (ctx.sender === ctx.self) {
    throw new Error(`the vault cannot ${action} its own reserves`);
  }
  if (typeof ctx.isContract === 'function' && ctx.isContract(ctx.sender)) {
    throw new Error(`deployed contracts cannot ${action} via cross-vault pull`);
  }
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
    rejectContractCaller(ctx, 'deposit');
    if (ctx.balanceOf(ctx.sender, 'USDX') < amount) {
      throw new Error('insufficient USDX balance');
    }
    const token = shareToken(ctx.self);
    const totalShares = own(ctx.storage, 'totalShares') ?? 0;
    const totalAssets = own(ctx.storage, 'totalAssets') ?? 0;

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
    rejectContractCaller(ctx, 'redeem');
    const token = shareToken(ctx.self);
    if (ctx.balanceOf(ctx.sender, token) < shares) {
      throw new Error('insufficient vSHARE balance');
    }
    const totalShares = own(ctx.storage, 'totalShares') ?? 0;
    const totalAssets = own(ctx.storage, 'totalAssets') ?? 0;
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
      const held = own(own(state.balances, address), 'USDX') ?? 0;
      const owed = own(own(state.storage, address), 'totalAssets') ?? 0;
      return held >= owed;
    },
  },
  {
    name: 'shares-match-supply',
    description: "Outstanding vSHARE of this vault equals the vault's totalShares.",
    check({ state, address }) {
      const token = shareToken(address);
      const supply = Object.values(state.balances)
        .reduce((sum, balances) => sum + BigInt(own(balances, token) ?? 0), 0n);
      const total = own(own(state.storage, address), 'totalShares') ?? 0;
      return supply === BigInt(total);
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
