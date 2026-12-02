// Price Oracle v1: a spot-price oracle that reads a pool's reserves.
//
// configure(pool) binds the oracle to one pool address, once. update() calls
// pool.getReserves() (the amm-swap v1 shape { USDX, GOLDX }) and stores the
// USDX value of one GOLDX, scaled by PRICE_SCALE and floored, then bumps the
// round counter. price() returns the last stored price. Invalid calls throw,
// so the chain frame reverts them completely and the last good price stays.
//
// The price is a raw spot read of the pool's current reserves: anyone who can
// move those reserves within a transaction moves the price. That is the v1
// design under study, not an accident of this file.
//
// Plain ES module, no dependencies, deterministic; runs in Node and the browser.

export const id = 'price-oracle';
export const version = 'v1';
export const PRICE_SCALE = 1000000;

function isReserve(n) {
  return Number.isSafeInteger(n) && n >= 0;
}

function hasPool(storage) {
  return typeof storage.pool === 'string' && storage.pool !== '';
}

export const contract = {
  configure(ctx, pool) {
    if (typeof pool !== 'string' || pool === '') {
      throw new Error('pool must be a non-empty string');
    }
    if (ctx.storage.pool !== undefined) {
      throw new Error(`pool already set to '${ctx.storage.pool}'`);
    }
    ctx.storage.pool = pool;
    return pool;
  },

  update(ctx) {
    if (!hasPool(ctx.storage)) {
      throw new Error('no pool configured');
    }
    const r = ctx.call(ctx.storage.pool, 'getReserves');
    if (r === null || typeof r !== 'object') {
      throw new Error('getReserves must return { USDX, GOLDX }');
    }
    const { USDX, GOLDX } = r;
    if (!isReserve(GOLDX) || GOLDX <= 0) {
      throw new Error('GOLDX reserve must be a positive integer');
    }
    if (!isReserve(USDX)) {
      throw new Error('USDX reserve must be a non-negative integer');
    }
    const exact = (BigInt(USDX) * BigInt(PRICE_SCALE)) / BigInt(GOLDX);
    if (exact === 0n) {
      throw new Error('price rounds to 0');
    }
    if (exact > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error('price exceeds the safe integer range');
    }
    const price = Number(exact);
    const round = ctx.storage.round ?? 0;
    ctx.storage.price = price;
    ctx.storage.round = round + 1;
    return price;
  },

  price(ctx) {
    if (!Number.isSafeInteger(ctx.storage.round) || ctx.storage.round <= 0) {
      throw new Error('no price yet: update has not succeeded');
    }
    return ctx.storage.price;
  },
};

export const invariants = [
  {
    name: 'price-valid',
    description: 'Once at least one update has succeeded (round is a positive integer), the stored price is a positive safe integer.',
    check({ state, address }) {
      const s = state.storage[address] ?? {};
      if (!Number.isInteger(s.round) || s.round <= 0) return true;
      return Number.isSafeInteger(s.price) && s.price > 0;
    },
  },
];

// A minimal pool exposing the amm-swap v1 getReserves() shape, reporting the
// USDX and GOLDX it actually holds.
const reservePool = {
  getReserves(ctx) {
    return {
      USDX: ctx.balanceOf(ctx.self, 'USDX'),
      GOLDX: ctx.balanceOf(ctx.self, 'GOLDX'),
    };
  },
};

// Deploys a helper pool holding 200000 USDX and 100 GOLDX, then runs a
// legitimate configure + update through the chain. Throws if any call fails;
// leaves round 1 with price 2000 * PRICE_SCALE and every invariant true.
export function normalUse(chain, address) {
  const pool = `${address}:pool`;
  chain.deploy(pool, reservePool);
  chain.fund(pool, 'USDX', 200000);
  chain.fund(pool, 'GOLDX', 100);
  const configured = chain.execute({ from: 'admin', to: address, method: 'configure', args: [pool] });
  if (!configured.ok) throw new Error(`normalUse configure failed: ${configured.error}`);
  const updated = chain.execute({ from: 'keeper', to: address, method: 'update', args: [] });
  if (!updated.ok) throw new Error(`normalUse update failed: ${updated.error}`);
}
