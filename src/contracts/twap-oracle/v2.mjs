// TWAP Oracle v2: a time-weighted average price over an AMM pool.
//
// configure(pool, windowSeconds) binds one pool and a positive window once.
// observe() reads pool.getReserves() ({ USDX, GOLDX }) and records a
// timestamped cumulative price using ctx.now. price() returns the TWAP over
// the configured window, scaled by PRICE_SCALE, so a brief one-second spot
// spike is dampened. Fails before the first observation. Storage stays
// plain JSON (no raw BigInt).
//
// Plain ES module, no dependencies, deterministic; runs in Node and the browser.

export const id = 'twap-oracle';
export const version = 'v2';
export const PRICE_SCALE = 1000000;

function isPositiveSafe(n) {
  return Number.isSafeInteger(n) && n > 0;
}

function isReserve(n) {
  return Number.isSafeInteger(n) && n >= 0;
}

function configured(storage) {
  return typeof storage.pool === 'string' && storage.pool !== '' && isPositiveSafe(storage.windowSeconds);
}

function observationsOf(storage) {
  return storage.observations ?? [];
}

function spotFromReserves(USDX, GOLDX) {
  if (!isReserve(GOLDX) || GOLDX <= 0) {
    throw new Error('GOLDX reserve must be a positive integer');
  }
  if (!isReserve(USDX)) {
    throw new Error('USDX reserve must be a non-negative integer');
  }
  const exact = (BigInt(USDX) * BigInt(PRICE_SCALE)) / BigInt(GOLDX);
  if (exact <= 0n) throw new Error('spot price rounds to 0');
  if (exact > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('spot price exceeds the safe integer range');
  }
  return Number(exact);
}

// Cumulative price at time `at`, interpolating with the last known spot.
function cumulativeAt(observations, at) {
  if (observations.length === 0) throw new Error('no observations');
  const first = observations[0];
  if (at <= first.t) return first.cumulative;
  let prev = first;
  for (let i = 1; i < observations.length; i += 1) {
    const cur = observations[i];
    if (at === cur.t) return cur.cumulative;
    if (at < cur.t) {
      return prev.cumulative + prev.spot * (at - prev.t);
    }
    prev = cur;
  }
  return prev.cumulative + prev.spot * (at - prev.t);
}

function currentCumulative(observations, now) {
  return cumulativeAt(observations, now);
}

function twapFrom(observations, now, windowSeconds) {
  const first = observations[0];
  const last = observations[observations.length - 1];
  if (now < first.t) throw new Error('clock is before the first observation');
  if (now === first.t) return last.spot;
  const start = Math.max(first.t, now - windowSeconds);
  const elapsed = now - start;
  if (elapsed <= 0) return last.spot;
  const cumulNow = currentCumulative(observations, now);
  const cumulStart = cumulativeAt(observations, start);
  const delta = BigInt(cumulNow) - BigInt(cumulStart);
  if (delta < 0n) throw new Error('cumulative price went backwards');
  const avg = delta / BigInt(elapsed);
  if (avg <= 0n) throw new Error('TWAP rounds to 0');
  if (avg > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('TWAP exceeds the safe integer range');
  }
  return Number(avg);
}

export const contract = {
  configure(ctx, pool, windowSeconds) {
    if (typeof pool !== 'string' || pool === '') {
      throw new Error('pool must be a non-empty string');
    }
    if (!isPositiveSafe(windowSeconds)) {
      throw new Error('windowSeconds must be a positive safe integer');
    }
    if (ctx.storage.pool !== undefined) {
      throw new Error('oracle already configured');
    }
    ctx.storage.pool = pool;
    ctx.storage.windowSeconds = windowSeconds;
    ctx.storage.observations = [];
    return { pool, windowSeconds };
  },

  observe(ctx) {
    if (!configured(ctx.storage)) {
      throw new Error('oracle is not configured');
    }
    const reserves = ctx.call(ctx.storage.pool, 'getReserves');
    if (reserves === null || typeof reserves !== 'object') {
      throw new Error('getReserves must return { USDX, GOLDX }');
    }
    const spot = spotFromReserves(reserves.USDX, reserves.GOLDX);
    const observations = [...observationsOf(ctx.storage)];
    const last = observations[observations.length - 1];
    if (last && ctx.now < last.t) {
      throw new Error('observation timestamp went backwards');
    }
    let cumulative = 0;
    if (last) {
      if (ctx.now === last.t) {
        observations[observations.length - 1] = { ...last, spot };
        ctx.storage.observations = observations;
        return spot;
      }
      cumulative = last.cumulative + last.spot * (ctx.now - last.t);
      if (!Number.isSafeInteger(cumulative) || cumulative < 0) {
        throw new Error('cumulative price exceeds the safe integer range');
      }
    }
    observations.push({ t: ctx.now, cumulative, spot });
    ctx.storage.observations = observations;
    return spot;
  },

  price(ctx) {
    const observations = observationsOf(ctx.storage);
    if (observations.length === 0) {
      throw new Error('no price yet: observe has not succeeded');
    }
    return twapFrom(observations, ctx.now, ctx.storage.windowSeconds);
  },
};

export const invariants = [
  {
    name: 'price-positive',
    description: 'Once at least one observation exists, the TWAP at the current last observation time is a positive safe integer.',
    check({ state, address }) {
      const s = state.storage[address] ?? {};
      const observations = observationsOf(s);
      if (observations.length === 0) return true;
      const last = observations[observations.length - 1];
      try {
        const price = twapFrom(observations, last.t, s.windowSeconds);
        return Number.isSafeInteger(price) && price > 0;
      } catch {
        return false;
      }
    },
  },
  {
    name: 'observations-monotonic',
    description: 'Observation timestamps and cumulative prices are non-decreasing, and every stored spot is a positive safe integer.',
    check({ state, address }) {
      const observations = observationsOf(state.storage[address] ?? {});
      let prev = null;
      for (const obs of observations) {
        if (!Number.isSafeInteger(obs.t) || obs.t < 0) return false;
        if (!Number.isSafeInteger(obs.cumulative) || obs.cumulative < 0) return false;
        if (!Number.isSafeInteger(obs.spot) || obs.spot <= 0) return false;
        if (prev) {
          if (obs.t < prev.t) return false;
          if (obs.cumulative < prev.cumulative) return false;
        }
        prev = obs;
      }
      return true;
    },
  },
];

// Deploys an AMM pool, adds balanced liquidity, configures the oracle, and
// records an observation. Throws if any call fails; leaves a positive TWAP
// and both invariants true.
export function normalUse(chain, address) {
  const pool = `${address}:pool`;
  // Importing the real AMM would couple this helper to a sibling contract;
  // a tiny reserves reporter is enough for a legitimate first observation.
  const reservePool = {
    getReserves(ctx) {
      return {
        USDX: ctx.balanceOf(ctx.self, 'USDX'),
        GOLDX: ctx.balanceOf(ctx.self, 'GOLDX'),
      };
    },
  };
  chain.deploy(pool, reservePool);
  chain.fund(pool, 'USDX', 100000);
  chain.fund(pool, 'GOLDX', 100000);
  const configuredCall = chain.execute({ from: 'admin', to: address, method: 'configure', args: [pool, 100] });
  if (!configuredCall.ok) throw new Error(`normalUse configure failed: ${configuredCall.error}`);
  const observed = chain.execute({ from: 'keeper', to: address, method: 'observe', args: [] });
  if (!observed.ok) throw new Error(`normalUse observe failed: ${observed.error}`);
}
