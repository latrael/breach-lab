// AMM Swap v1: a USDX/GOLDX constant-product pool with a 0.3% swap fee.
//
// Liquidity is added and removed pro-rata against the LP token 'aLP'; swaps
// pay out floor(amountIn * 997 * reserveOut / (reserveIn * 1000 + amountIn * 997)).
// kLast records the product after each liquidity change, and swaps may only
// leave it non-decreasing. Invalid calls throw, so the chain frame reverts
// them completely.
//
// Plain ES module, no dependencies, deterministic; runs in Node and the browser.

export const id = 'amm-swap';
export const version = 'v1';

const isPositiveInteger = (n) => Number.isSafeInteger(n) && n > 0;
const computeK = (rU, rG) => BigInt(rU) * BigInt(rG);

export const contract = {
  addLiquidity(ctx, usdx, goldx) {
    if (!isPositiveInteger(usdx) || !isPositiveInteger(goldx)) {
      throw new Error('addLiquidity amounts must be positive integers');
    }
    const totalLP = ctx.storage.totalLP ?? 0;
    const reserveUSDX = ctx.storage.reserveUSDX ?? 0;
    const reserveGOLDX = ctx.storage.reserveGOLDX ?? 0;
    const minted = totalLP === 0
      ? usdx
      : Math.min(
        Math.floor((usdx * totalLP) / reserveUSDX),
        Math.floor((goldx * totalLP) / reserveGOLDX),
      );
    if (!isPositiveInteger(minted)) {
      throw new Error('liquidity minted must be a positive integer');
    }
    ctx.pull('USDX', usdx);
    ctx.pull('GOLDX', goldx);
    ctx.mint(ctx.sender, 'aLP', minted);
    const nextUSDX = reserveUSDX + usdx;
    const nextGOLDX = reserveGOLDX + goldx;
    ctx.storage.reserveUSDX = nextUSDX;
    ctx.storage.reserveGOLDX = nextGOLDX;
    ctx.storage.totalLP = totalLP + minted;
    ctx.storage.kLast = nextUSDX * nextGOLDX;
    return minted;
  },

  removeLiquidity(ctx, lp) {
    if (!isPositiveInteger(lp)) {
      throw new Error('removeLiquidity amount must be a positive integer');
    }
    const totalLP = ctx.storage.totalLP ?? 0;
    const reserveUSDX = ctx.storage.reserveUSDX ?? 0;
    const reserveGOLDX = ctx.storage.reserveGOLDX ?? 0;
    if (totalLP === 0 || lp > totalLP) {
      throw new Error('cannot remove more liquidity than exists');
    }
    const usdxOut = Math.floor((lp * reserveUSDX) / totalLP);
    const goldxOut = Math.floor((lp * reserveGOLDX) / totalLP);
    ctx.burn(ctx.sender, 'aLP', lp);
    ctx.transfer(ctx.sender, 'USDX', usdxOut);
    ctx.transfer(ctx.sender, 'GOLDX', goldxOut);
    const nextUSDX = reserveUSDX - usdxOut;
    const nextGOLDX = reserveGOLDX - goldxOut;
    ctx.storage.reserveUSDX = nextUSDX;
    ctx.storage.reserveGOLDX = nextGOLDX;
    ctx.storage.totalLP = totalLP - lp;
    ctx.storage.kLast = nextUSDX * nextGOLDX;
    return { usdx: usdxOut, goldx: goldxOut };
  },

  swap(ctx, tokenIn, amountIn, minOut) {
    if (tokenIn !== 'USDX' && tokenIn !== 'GOLDX') {
      throw new Error("tokenIn must be 'USDX' or 'GOLDX'");
    }
    if (!isPositiveInteger(amountIn)) {
      throw new Error('amountIn must be a positive integer');
    }
    if (!Number.isSafeInteger(minOut) || minOut < 0) {
      throw new Error('minOut must be a non-negative safe integer');
    }
    const reserveUSDX = ctx.storage.reserveUSDX ?? 0;
    const reserveGOLDX = ctx.storage.reserveGOLDX ?? 0;
    const tokenOut = tokenIn === 'USDX' ? 'GOLDX' : 'USDX';
    const reserveIn = tokenIn === 'USDX' ? reserveUSDX : reserveGOLDX;
    const reserveOut = tokenIn === 'USDX' ? reserveGOLDX : reserveUSDX;
    if (reserveIn <= 0 || reserveOut <= 0) {
      throw new Error('the pool has no liquidity');
    }
    const out = Math.floor((amountIn * 997 * reserveOut) / (reserveIn * 1000 + amountIn * 997));
    if (out === 0 || out < minOut) {
      throw new Error('swap output is zero or below minOut');
    }
    ctx.pull(tokenIn, amountIn);
    ctx.transfer(ctx.sender, tokenOut, out);
    if (tokenIn === 'USDX') {
      ctx.storage.reserveUSDX = reserveUSDX + amountIn;
      ctx.storage.reserveGOLDX = reserveGOLDX - out;
    } else {
      ctx.storage.reserveGOLDX = reserveGOLDX + amountIn;
      ctx.storage.reserveUSDX = reserveUSDX - out;
    }
    return out;
  },

  getReserves(ctx) {
    return {
      USDX: ctx.storage.reserveUSDX ?? 0,
      GOLDX: ctx.storage.reserveGOLDX ?? 0,
    };
  },
};

export const invariants = [
  {
    name: 'reserves-backed',
    description: 'The pool holds at least the USDX and GOLDX its reserves report.',
    check({ state, address }) {
      const balances = state.balances[address] ?? {};
      const storage = state.storage[address] ?? {};
      return (balances.USDX ?? 0) >= (storage.reserveUSDX ?? 0)
        && (balances.GOLDX ?? 0) >= (storage.reserveGOLDX ?? 0);
    },
  },
  {
    name: 'lp-match-supply',
    description: 'Outstanding aLP across all accounts equals the pool totalLP.',
    check({ state, address }) {
      const supply = Object.values(state.balances)
        .reduce((sum, balances) => sum + (balances?.aLP ?? 0), 0);
      const total = state.storage[address]?.totalLP ?? 0;
      return supply === total;
    },
  },
  {
    name: 'k-non-decreasing',
    description: 'The reserve product never falls below the last recorded kLast.',
    check({ state, address }) {
      const storage = state.storage[address] ?? {};
      const k = computeK(storage.reserveUSDX ?? 0, storage.reserveGOLDX ?? 0);
      return k >= BigInt(storage.kLast ?? 0);
    },
  },
];

// Runs a legitimate addLiquidity + swap + removeLiquidity flow through the
// chain. Throws if any call fails; leaves every invariant true.
export function normalUse(chain, address) {
  chain.fund('alice', 'USDX', 100000);
  chain.fund('alice', 'GOLDX', 100000);
  const added = chain.execute({
    from: 'alice',
    to: address,
    method: 'addLiquidity',
    args: [10000, 20000],
  });
  if (!added.ok) throw new Error(`normalUse addLiquidity failed: ${added.error}`);
  const swapped = chain.execute({
    from: 'alice',
    to: address,
    method: 'swap',
    args: ['USDX', 1000, 1],
  });
  if (!swapped.ok) throw new Error(`normalUse swap failed: ${swapped.error}`);
  const removed = chain.execute({
    from: 'alice',
    to: address,
    method: 'removeLiquidity',
    args: [Math.floor(added.result / 2)],
  });
  if (!removed.ok) throw new Error(`normalUse removeLiquidity failed: ${removed.error}`);
}
