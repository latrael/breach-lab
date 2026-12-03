// Bonding Curve v3: a linear bonding curve for CURVE against a USDX reserve.
//
// v2 hardens v1 against the reserve-overflow break proven by
// exploits/break-bonding-curve-v1-reserve-overflow.mjs. v1's buy() pulled USDX
// from ctx.sender without checking that the sender is not the curve itself:
// a call from the curve address moves USDX from the curve to the curve (net
// zero) while storage.reserve and totalSupply still grow, so repeated
// self-buys pushed storage.reserve past 2^53, where float64 addition drifts
// away from the closed-form integral and 'reserve-integral' fails. v2
// therefore rejects every entry point whose caller is the curve address.
//
// v2 also closes the scale hole the self-buys were reaching for: every cost,
// payout, reserve and supply update is computed in BigInt and rejected if the
// result would leave the safe-integer range, so the float64 reserve always
// equals the exact integral over the live supply, at any scale a real buyer
// can reach. Finally, v2 rejects sender names that collide with inherited
// Object.prototype keys ('__proto__', 'constructor', 'toString', ...), which
// would otherwise be stored as prototype mutations instead of own balance
// entries, and reads storage only through own-property checks.
//
// v3 additionally scopes the curve token to the curve address (CURVE:<self>),
// so a second bonding-curve deployment can no longer mint into this curve's
// CURVE supply, as proven by
// exploits/break-bonding-curve-v2-shared-curve-token.mjs. The
// 'supply-matches-holders' invariant sums only this curve's scoped token.
//
// The marginal price of the (S+1)-th CURVE token is BASE_PRICE + SLOPE * S, so
// minting `amount` tokens while supply is S costs the exact integral
//   cost(S, amount) = amount * BASE_PRICE
//                    + SLOPE * (amount * S + amount * (amount - 1) / 2).
// Selling burns tokens and refunds the integral over the top of the curve, so
// the reserve is always exactly the integral over the live supply. Every
// amount is a safe integer; no node:* imports; storage is plain JSON.

export const id = 'bonding-curve';
export const version = 'v3';

export const meta = {
  title: 'Bonding Curve',
  summary: 'Linear bonding curve that mints CURVE tokens against a USDX reserve at a price rising with supply, with exact reserve accounting, self-call rejection, safe-integer bounds and prototype-key-safe addressing.',
  category: 'exchange',
  dependsOn: [],
};

const BASE_PRICE = 10;
const SLOPE = 1;
const MAX_AMOUNT = 1000000;
const curveToken = (self) => `CURVE:${self}`;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

// Exact integer cost of minting `amount` tokens while supply is `supply`:
// the sum of the marginal prices of tokens supply .. supply + amount - 1.
// Computed in BigInt so it stays exact past 2^53.
function mintCostBig(supply, amount) {
  const s = BigInt(supply);
  const a = BigInt(amount);
  return a * BigInt(BASE_PRICE) + BigInt(SLOPE) * (a * s + (a * (a - 1n)) / 2n);
}

function validAmount(amount) {
  return Number.isSafeInteger(amount) && amount > 0 && amount <= MAX_AMOUNT;
}

// Own-property read: inherited Object.prototype keys never read as storage.
const own = (obj, key) => (obj != null && Object.hasOwn(obj, key) ? obj[key] : undefined);

function totals(ctx) {
  return {
    reserve: own(ctx.storage, 'reserve') ?? 0,
    totalSupply: own(ctx.storage, 'totalSupply') ?? 0,
  };
}

// A call whose sender is the curve address moves value from the curve to
// itself: the token transfer is net zero but the ledger still moves, which is
// how v1's recorded reserve outgrew its cash and overflowed. Reject it at
// every entry point. Also reject sender names that collide with inherited
// Object.prototype keys: balances are keyed by address, and a name such as
// '__proto__' would mutate the prototype instead of recording an own entry.
function noSelfCall(ctx, method) {
  if (typeof ctx.sender !== 'string' || ctx.sender === '') {
    throw new Error(`${method} sender must be a non-empty string`);
  }
  if (ctx.sender === ctx.self) {
    throw new Error(`${method} cannot be called by the curve itself`);
  }
  if (ctx.sender in Object.prototype) {
    throw new Error(`${method} sender collides with an Object.prototype key`);
  }
}

// Rejects a ledger update whose result would leave the safe-integer range,
// where float64 addition would silently round and break reserve-integral.
function checkSafe(nextReserve, nextSupply) {
  if (nextReserve < 0n || nextReserve > MAX_SAFE) {
    throw new Error('reserve update would leave the safe-integer range');
  }
  if (nextSupply < 0n || nextSupply > MAX_SAFE) {
    throw new Error('supply update would leave the safe-integer range');
  }
}

export const contract = {
  buy(ctx, amount) {
    if (!validAmount(amount)) {
      throw new Error('buy amount must be a positive safe integer up to 1000000');
    }
    noSelfCall(ctx, 'buy');
    const { reserve, totalSupply } = totals(ctx);
    const cost = mintCostBig(totalSupply, amount);
    if (cost <= 0n || cost > MAX_SAFE) {
      throw new Error('buy cost would leave the safe-integer range');
    }
    checkSafe(BigInt(reserve) + cost, BigInt(totalSupply) + BigInt(amount));
    if (ctx.balanceOf(ctx.sender, 'USDX') < Number(cost)) {
      throw new Error('insufficient USDX balance');
    }
    ctx.pull('USDX', Number(cost));
    ctx.mint(ctx.sender, curveToken(ctx.self), amount);
    ctx.storage.reserve = reserve + Number(cost);
    ctx.storage.totalSupply = totalSupply + amount;
    return Number(cost);
  },

  sell(ctx, amount) {
    if (!validAmount(amount)) {
      throw new Error('sell amount must be a positive safe integer up to 1000000');
    }
    noSelfCall(ctx, 'sell');
    const { reserve, totalSupply } = totals(ctx);
    if (amount > totalSupply) {
      throw new Error('sell amount exceeds total supply');
    }
    const payout = mintCostBig(totalSupply - amount, amount);
    if (payout <= 0n || payout > MAX_SAFE || payout > BigInt(reserve)) {
      throw new Error('sell payout not covered by reserve');
    }
    checkSafe(BigInt(reserve) - payout, BigInt(totalSupply) - BigInt(amount));
    if (ctx.balanceOf(ctx.sender, curveToken(ctx.self)) < amount) {
      throw new Error('insufficient CURVE balance');
    }
    ctx.burn(ctx.sender, curveToken(ctx.self), amount);
    ctx.transfer(ctx.sender, 'USDX', Number(payout));
    ctx.storage.reserve = reserve - Number(payout);
    ctx.storage.totalSupply = totalSupply - amount;
    return Number(payout);
  },
};

export const invariants = [
  {
    name: 'reserve-integral',
    description: 'The USDX reserve equals the exact price-curve integral over the live CURVE supply: BASE*S + SLOPE*S*(S-1)/2.',
    check({ state, address }) {
      const st = own(state.storage, address) ?? {};
      const supply = own(st, 'totalSupply') ?? 0;
      const reserve = own(st, 'reserve') ?? 0;
      return reserve === BASE_PRICE * supply + SLOPE * (supply * (supply - 1)) / 2;
    },
  },
  {
    name: 'supply-matches-holders',
    description: 'Outstanding scoped CURVE across all accounts equals the curve totalSupply.',
    check({ state, address }) {
      const supply = own(own(state.storage, address) ?? {}, 'totalSupply') ?? 0;
      const token = curveToken(address);
      const held = Object.values(state.balances)
        .reduce((sum, balances) => sum + (own(balances, token) ?? 0), 0);
      return held === supply;
    },
  },
  {
    name: 'reserve-safe-range',
    description: 'The reserve and totalSupply stay inside the safe-integer range, so float64 reserve accounting cannot drift from the exact integral.',
    check({ state, address }) {
      const st = own(state.storage, address) ?? {};
      const supply = own(st, 'totalSupply') ?? 0;
      const reserve = own(st, 'reserve') ?? 0;
      return Number.isSafeInteger(supply) && Number.isSafeInteger(reserve);
    },
  },
];

// Runs a legitimate buy + partial sell + second buy through the chain. Throws
// if any call fails; leaves tokens outstanding with all invariants true.
export function normalUse(chain, address) {
  chain.fund('alice', 'USDX', 1000);
  const buy1 = chain.execute({ from: 'alice', to: address, method: 'buy', args: [10] });
  if (!buy1.ok) throw new Error(`normalUse buy failed: ${buy1.error}`);
  const sell = chain.execute({ from: 'alice', to: address, method: 'sell', args: [4] });
  if (!sell.ok) throw new Error(`normalUse sell failed: ${sell.error}`);
  const buy2 = chain.execute({ from: 'alice', to: address, method: 'buy', args: [5] });
  if (!buy2.ok) throw new Error(`normalUse second buy failed: ${buy2.error}`);
}
