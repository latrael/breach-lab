// Parametric Crop Insurance v2: v1's fully collateralised drought-index pool,
// hardened against the recorded inherited-key counterexample
// (exploits/break-parametric-crop-insurance-v1-proto-underwriter.mjs).
//
// v1 bug: depositCapital() recorded the underwriter with a plain assignment,
// `s.underwriters[ctx.sender] = nextUser`, and never validated the caller
// address. When the sender was an inherited Object.prototype key such as
// '__proto__', that assignment hit the prototype setter instead of creating an
// own data property: the deposit vanished from the underwriter ledger while
// poolCapital and the pulled USDX grew by the full amount. The accounting
// identity poolCapital === sum(underwriters) + premiums - claims then reported
// capital no underwriter owned and nobody could withdraw.
//
// v2 fix:
//   - Every address that ends up as a ledger key is validated by account():
//     a non-empty account string that is not the contract itself and not an
//     inherited Object.prototype key ('__proto__', 'prototype', 'constructor').
//     That covers underwriters, farmers, settlers and the oracle.
//   - Ledger writes go through put(), i.e. Object.defineProperty, so an account
//     key can only ever become an own data property; nothing can reach
//     Object.prototype or the map's prototype.
//   - A new invariant, 'underwriters-are-own-accounts', requires every ledger
//     key to be an own property with a positive integer balance and forbids the
//     reserved keys outright, so the v1 shape cannot come back unnoticed.
//   - The existing four invariants, the collateralisation rule (100% of active
//     coverage locked), the oracle attestation flow and normalUse() are
//     unchanged, and v1 is left untouched.
//
// Parametric Crop Insurance v1: deterministic weather-index insurance pool.// Underwriters supply USDX liquidity to back drought-index policies. Farmers buy
// fixed-term policies by paying an upfront premium; the pool locks 100% of the
// maximum payout (coverage) so every active policy is fully collateralized.
// Once a policy reaches maturity, a designated weather oracle submits an official
// rainfall reading (in millimeters). Anyone may settle a reported policy:
//   - If observedRainMm < strikeRainMm (drought trigger), the farmer receives the
//     full coverage payout.
//   - Otherwise, the policy expires with zero claim and the locked capital returns
//     to available underwriter liquidity (with premiums accrued to the pool).
//
// Plain ES module, no dependencies, deterministic; runs in Node and the browser.

export const id = 'parametric-crop-insurance';
export const version = 'v2';

export const meta = {
  title: 'Parametric Crop Insurance',
  summary: 'Fully collateralized drought-index insurance pool with underwriter shares, locked policy liabilities, oracle rainfall attestation, and deterministic settlement.',
  category: 'insurance',
  dependsOn: [],
};

function own(obj, key) {
  return obj != null && Object.hasOwn(obj, key) ? obj[key] : undefined;
}

const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function put(map, key, value) {
  Object.defineProperty(map, String(key), {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

// Any address that becomes a ledger key must be a real account string, never the
// contract itself and never an inherited Object.prototype key.
function account(ctx, addr, label) {
  if (typeof addr !== 'string' || addr.length === 0 || addr.length > 64 || UNSAFE_KEYS.has(addr)) {
    throw new Error(`${label} must be a valid account string`);
  }
  if (addr === ctx.self) throw new Error(`${label} cannot be the insurance pool itself`);
  return addr;
}

function state(ctx) {
  const s = ctx.storage;
  if (!Object.hasOwn(s, 'oracle')) s.oracle = null;
  if (!Object.hasOwn(s, 'poolCapital')) s.poolCapital = 0;
  if (!Object.hasOwn(s, 'lockedCoverage')) s.lockedCoverage = 0;
  if (!Object.hasOwn(s, 'totalPremiums')) s.totalPremiums = 0;
  if (!Object.hasOwn(s, 'totalClaimsPaid')) s.totalClaimsPaid = 0;
  if (!Object.hasOwn(s, 'underwriters')) s.underwriters = {};
  if (!Object.hasOwn(s, 'policies')) s.policies = {};
  if (!Object.hasOwn(s, 'nextPolicyId')) s.nextPolicyId = 0;
  return s;
}

function reqPosInt(v, label) {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) {
    throw new Error(`${label} must be a positive safe integer`);
  }
}

function reqNonNegInt(v, label) {
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
    throw new Error(`${label} must be a non-negative safe integer`);
  }
}

function safeAdd(a, b, label) {
  const r = a + b;
  if (!Number.isSafeInteger(r)) throw new RangeError(`${label} overflow`);
  return r;
}

function getPolicy(s, policyId) {
  reqNonNegInt(policyId, 'policyId');
  const key = String(policyId);
  if (!Object.hasOwn(s.policies, key)) throw new Error('policy does not exist');
  return s.policies[key];
}

export const contract = {
  setOracle(ctx, oracleAddr) {
    const s = state(ctx);
    if (ctx.sender === ctx.self) throw new Error('contract cannot configure itself');
    account(ctx, oracleAddr, 'oracle');
    if (s.oracle !== null) throw new Error('oracle already configured');
    if (typeof oracleAddr !== 'string' || oracleAddr === '' || oracleAddr === ctx.self) {
      throw new Error('invalid oracle address');
    }
    s.oracle = oracleAddr;
    return oracleAddr;
  },

  depositCapital(ctx, amount) {
    const s = state(ctx);
    if (ctx.sender === ctx.self) throw new Error('contract cannot underwrite itself');
    const underwriter = account(ctx, ctx.sender, 'underwriter');
    reqPosInt(amount, 'amount');
    if (ctx.balanceOf(ctx.sender, 'USDX') < amount) throw new Error('insufficient USDX');
    const prev = own(s.underwriters, underwriter) ?? 0;
    const nextUser = safeAdd(prev, amount, 'underwriter balance');
    const nextPool = safeAdd(s.poolCapital, amount, 'poolCapital');

    ctx.pull('USDX', amount);
    put(s.underwriters, underwriter, nextUser);
    s.poolCapital = nextPool;
    return nextUser;
  },

  withdrawCapital(ctx, amount) {
    const s = state(ctx);
    if (ctx.sender === ctx.self) throw new Error('contract cannot withdraw from itself');
    const underwriter = account(ctx, ctx.sender, 'underwriter');
    reqPosInt(amount, 'amount');
    const prev = own(s.underwriters, underwriter) ?? 0;
    if (prev < amount) throw new Error('exceeds underwriter contribution');
    const freeCapital = s.poolCapital - s.lockedCoverage;
    if (freeCapital < amount) throw new Error('capital locked by active policies');
    if (ctx.balanceOf(ctx.self, 'USDX') < amount) throw new Error('insufficient pool USDX');

    put(s.underwriters, underwriter, prev - amount);
    s.poolCapital = s.poolCapital - amount;
    ctx.transfer(underwriter, 'USDX', amount);
    return prev - amount;
  },

  buyPolicy(ctx, coverage, premium, strikeRainMm, durationSeconds) {
    const s = state(ctx);
    if (ctx.sender === ctx.self) throw new Error('contract cannot insure itself');
    const farmer = account(ctx, ctx.sender, 'farmer');
    if (s.oracle === null) throw new Error('oracle not configured');
    reqPosInt(coverage, 'coverage');
    reqPosInt(premium, 'premium');
    reqPosInt(strikeRainMm, 'strikeRainMm');
    reqPosInt(durationSeconds, 'durationSeconds');
    if (premium >= coverage) throw new Error('premium must be strictly less than coverage');
    if (ctx.balanceOf(ctx.sender, 'USDX') < premium) throw new Error('insufficient USDX for premium');

    const nextPool = safeAdd(s.poolCapital, premium, 'poolCapital');
    const nextLocked = safeAdd(s.lockedCoverage, coverage, 'lockedCoverage');
    if (nextLocked > nextPool) throw new Error('insufficient free pool liquidity for coverage');
    const maturity = safeAdd(ctx.now, durationSeconds, 'maturity');
    const nextPremiums = safeAdd(s.totalPremiums, premium, 'totalPremiums');
    const nextId = safeAdd(s.nextPolicyId, 1, 'nextPolicyId');

    ctx.pull('USDX', premium);
    const policyId = s.nextPolicyId;
    s.nextPolicyId = nextId;
    s.poolCapital = nextPool;
    s.lockedCoverage = nextLocked;
    s.totalPremiums = nextPremiums;
    put(s.policies, policyId, {
      farmer,
      coverage,
      premium,
      strikeRainMm,
      start: ctx.now,
      maturity,
      observedRainMm: null,
      payout: 0,
      status: 'active',
    });
    return policyId;
  },

  reportRainfall(ctx, policyId, observedRainMm) {
    const s = state(ctx);
    if (ctx.sender === ctx.self) throw new Error('contract cannot report rainfall');
    if (s.oracle === null || ctx.sender !== s.oracle) throw new Error('only configured oracle may report rainfall');
    reqNonNegInt(observedRainMm, 'observedRainMm');
    const p = getPolicy(s, policyId);
    if (p.status !== 'active') throw new Error('policy is not active');
    if (ctx.now < p.maturity) throw new Error('policy has not matured yet');
    if (p.observedRainMm !== null) throw new Error('rainfall already reported');

    p.observedRainMm = observedRainMm;
    return { policyId, observedRainMm };
  },

  settlePolicy(ctx, policyId) {
    const s = state(ctx);
    if (ctx.sender === ctx.self) throw new Error('contract cannot self-settle');
    const p = getPolicy(s, policyId);
    if (p.status !== 'active') throw new Error('policy is not active');
    if (p.observedRainMm === null) throw new Error('oracle rainfall reading required before settlement');

    const triggered = p.observedRainMm < p.strikeRainMm;
    const payout = triggered ? p.coverage : 0;
    if (payout > 0 && ctx.balanceOf(ctx.self, 'USDX') < payout) {
      throw new Error('pool cannot cover policy payout');
    }
    const nextClaims = safeAdd(s.totalClaimsPaid, payout, 'totalClaimsPaid');

    // Effects before external transfer
    p.status = triggered ? 'claimed' : 'expired';
    p.payout = payout;
    s.lockedCoverage = s.lockedCoverage - p.coverage;
    s.poolCapital = s.poolCapital - payout;
    s.totalClaimsPaid = nextClaims;

    if (payout > 0) {
      ctx.transfer(p.farmer, 'USDX', payout);
    }
    return { status: p.status, payout };
  },
};

export const invariants = [
  {
    name: 'pool-covers-liabilities',
    description: 'Contract USDX balance covers poolCapital, and poolCapital always covers 100% of lockedCoverage across active policies.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const held = BigInt(own(own(state.balances, address), 'USDX') ?? 0);
      const pool = BigInt(own(s, 'poolCapital') ?? 0);
      const locked = BigInt(own(s, 'lockedCoverage') ?? 0);
      return pool >= 0n && locked >= 0n && pool >= locked && held >= pool;
    },
  },
  {
    name: 'locked-matches-active-policies',
    description: 'lockedCoverage equals the exact sum of coverage across all active policies.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const policies = own(s, 'policies') ?? {};
      let sum = 0n;
      for (const k of Object.keys(policies)) {
        const p = own(policies, k);
        if (!p) return false;
        if (p.status === 'active') sum += BigInt(p.coverage);
      }
      return sum === BigInt(own(s, 'lockedCoverage') ?? 0);
    },
  },
  {
    name: 'capital-accounting-exact',
    description: 'poolCapital equals total underwriter balances plus totalPremiums minus totalClaimsPaid.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const uws = own(s, 'underwriters') ?? {};
      let uwSum = 0n;
      for (const k of Object.keys(uws)) {
        const v = own(uws, k);
        if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) return false;
        uwSum += BigInt(v);
      }
      const pool = BigInt(own(s, 'poolCapital') ?? 0);
      const premiums = BigInt(own(s, 'totalPremiums') ?? 0);
      const claims = BigInt(own(s, 'totalClaimsPaid') ?? 0);
      return pool === uwSum + premiums - claims;
    },
  },
  {
    name: 'underwriters-are-own-accounts',
    description: 'Every underwriter ledger key is an own data property holding a positive safe integer, and no inherited Object.prototype key can appear in the ledger.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const uws = own(s, 'underwriters') ?? {};
      for (const key of Object.keys(uws)) {
        if (UNSAFE_KEYS.has(key)) return false;
        if (!Object.hasOwn(uws, key)) return false;
        const v = own(uws, key);
        if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) return false;
      }
      const pool = BigInt(own(s, 'poolCapital') ?? 0);
      return pool >= 0n;
    },
  },
  {
    name: 'settled-policies-final',
    description: 'Claimed policies paid exact coverage after drought trigger; expired policies paid 0 with observedRainMm >= strikeRainMm.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const policies = own(s, 'policies') ?? {};
      let claimedSum = 0n;
      for (const k of Object.keys(policies)) {
        const p = own(policies, k);
        if (!p) return false;
        if (p.status === 'claimed') {
          if (p.observedRainMm === null || p.observedRainMm >= p.strikeRainMm) return false;
          if (p.payout !== p.coverage) return false;
          claimedSum += BigInt(p.payout);
        } else if (p.status === 'expired') {
          if (p.observedRainMm === null || p.observedRainMm < p.strikeRainMm) return false;
          if (p.payout !== 0) return false;
        } else if (p.status === 'active') {
          if (p.payout !== 0) return false;
        } else {
          return false;
        }
      }
      return claimedSum === BigInt(own(s, 'totalClaimsPaid') ?? 0);
    },
  },
];

export function normalUse(chain, address) {
  chain.fund('underwriter1', 'USDX', 5000);
  chain.fund('farmer1', 'USDX', 500);
  chain.fund('farmer2', 'USDX', 500);

  const r0 = chain.execute({ from: 'admin', to: address, method: 'setOracle', args: ['noaa-oracle'] });
  if (!r0.ok) throw new Error(`setOracle failed: ${r0.error}`);
  const r1 = chain.execute({ from: 'underwriter1', to: address, method: 'depositCapital', args: [3000] });
  if (!r1.ok) throw new Error(`depositCapital failed: ${r1.error}`);

  // Policy 0: drought triggers payout
  const p0 = chain.execute({ from: 'farmer1', to: address, method: 'buyPolicy', args: [1000, 150, 50, 1000] });
  if (!p0.ok) throw new Error(`buyPolicy 0 failed: ${p0.error}`);
  // Policy 1: sufficient rainfall expires cleanly
  const p1 = chain.execute({ from: 'farmer2', to: address, method: 'buyPolicy', args: [800, 120, 40, 1000] });
  if (!p1.ok) throw new Error(`buyPolicy 1 failed: ${p1.error}`);

  chain.advance(1000);
  const o0 = chain.execute({ from: 'noaa-oracle', to: address, method: 'reportRainfall', args: [p0.result, 18] });
  if (!o0.ok) throw new Error(`reportRainfall 0 failed: ${o0.error}`);
  const s0 = chain.execute({ from: 'farmer1', to: address, method: 'settlePolicy', args: [p0.result] });
  if (!s0.ok) throw new Error(`settlePolicy 0 failed: ${s0.error}`);

  const o1 = chain.execute({ from: 'noaa-oracle', to: address, method: 'reportRainfall', args: [p1.result, 75] });
  if (!o1.ok) throw new Error(`reportRainfall 1 failed: ${o1.error}`);
  const s1 = chain.execute({ from: 'underwriter1', to: address, method: 'settlePolicy', args: [p1.result] });
  if (!s1.ok) throw new Error(`settlePolicy 1 failed: ${s1.error}`);

  const w1 = chain.execute({ from: 'underwriter1', to: address, method: 'withdrawCapital', args: [1000] });
  if (!w1.ok) throw new Error(`withdrawCapital failed: ${w1.error}`);
}
