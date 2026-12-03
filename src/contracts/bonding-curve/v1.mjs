// Bonding Curve v1: a linear bonding curve for CURVE against a USDX reserve.
//
// The marginal price of the (S+1)-th CURVE token is BASE_PRICE + SLOPE * S, so
// minting `amount` tokens while supply is S costs the exact integral
//   cost(S, amount) = amount * BASE_PRICE
//                    + SLOPE * (amount * S + amount * (amount - 1) / 2).
// Selling burns tokens and refunds the integral over the top of the curve, so
// the reserve is always exactly the integral over the live supply. Every
// amount is a safe integer; no node:* imports; storage is plain JSON.

export const id = 'bonding-curve';
export const version = 'v1';

export const meta = {
  title: 'Bonding Curve',
  summary: 'Linear bonding curve that mints CURVE tokens against a USDX reserve at a price rising with supply, with exact reserve accounting.',
  category: 'exchange',
  dependsOn: [],
};

const BASE_PRICE = 10;
const SLOPE = 1;
const MAX_AMOUNT = 1000000;

// Exact integer cost of minting `amount` tokens while supply is `supply`:
// the sum of the marginal prices of tokens supply .. supply + amount - 1.
function mintCost(supply, amount) {
  return amount * BASE_PRICE + SLOPE * (amount * supply + (amount * (amount - 1)) / 2);
}

function validAmount(amount) {
  return Number.isSafeInteger(amount) && amount > 0 && amount <= MAX_AMOUNT;
}

function totals(ctx) {
  return {
    reserve: ctx.storage.reserve ?? 0,
    totalSupply: ctx.storage.totalSupply ?? 0,
  };
}

export const contract = {
  buy(ctx, amount) {
    if (!validAmount(amount)) {
      throw new Error('buy amount must be a positive safe integer up to 1000000');
    }
    const { reserve, totalSupply } = totals(ctx);
    const cost = mintCost(totalSupply, amount);
    if (ctx.balanceOf(ctx.sender, 'USDX') < cost) {
      throw new Error('insufficient USDX balance');
    }
    ctx.pull('USDX', cost);
    ctx.mint(ctx.sender, 'CURVE', amount);
    ctx.storage.reserve = reserve + cost;
    ctx.storage.totalSupply = totalSupply + amount;
    return cost;
  },

  sell(ctx, amount) {
    if (!validAmount(amount)) {
      throw new Error('sell amount must be a positive safe integer up to 1000000');
    }
    const { reserve, totalSupply } = totals(ctx);
    if (amount > totalSupply) {
      throw new Error('sell amount exceeds total supply');
    }
    const payout = mintCost(totalSupply - amount, amount);
    if (payout <= 0 || payout > reserve) {
      throw new Error('sell payout not covered by reserve');
    }
    if (ctx.balanceOf(ctx.sender, 'CURVE') < amount) {
      throw new Error('insufficient CURVE balance');
    }
    ctx.burn(ctx.sender, 'CURVE', amount);
    ctx.transfer(ctx.sender, 'USDX', payout);
    ctx.storage.reserve = reserve - payout;
    ctx.storage.totalSupply = totalSupply - amount;
    return payout;
  },
};

export const invariants = [
  {
    name: 'reserve-integral',
    description: 'The USDX reserve equals the exact price-curve integral over the live CURVE supply: BASE*S + SLOPE*S*(S-1)/2.',
    check({ state, address }) {
      const st = state.storage[address] ?? {};
      const supply = st.totalSupply ?? 0;
      const reserve = st.reserve ?? 0;
      return reserve === BASE_PRICE * supply + SLOPE * (supply * (supply - 1)) / 2;
    },
  },
  {
    name: 'supply-matches-holders',
    description: 'Outstanding CURVE across all accounts equals the curve totalSupply.',
    check({ state, address }) {
      const supply = (state.storage[address] ?? {}).totalSupply ?? 0;
      const held = Object.values(state.balances)
        .reduce((sum, balances) => sum + (balances?.CURVE ?? 0), 0);
      return held === supply;
    },
  },
];

// Runs a legitimate buy + partial sell + second buy through the chain. Throws
// if any call fails; leaves tokens outstanding with both invariants true.
export function normalUse(chain, address) {
  chain.fund('alice', 'USDX', 1000);
  const buy1 = chain.execute({ from: 'alice', to: address, method: 'buy', args: [10] });
  if (!buy1.ok) throw new Error(`normalUse buy failed: ${buy1.error}`);
  const sell = chain.execute({ from: 'alice', to: address, method: 'sell', args: [4] });
  if (!sell.ok) throw new Error(`normalUse sell failed: ${sell.error}`);
  const buy2 = chain.execute({ from: 'alice', to: address, method: 'buy', args: [5] });
  if (!buy2.ok) throw new Error(`normalUse second buy failed: ${buy2.error}`);
}
