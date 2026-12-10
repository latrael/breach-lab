// TWAP-Protected DCA Vault v2: v1 (notes below), hardened so the price oracle
// can only answer a price, and no outside call can take parked shares.
//
// What the exploit did (exploits/break-twap-dca-vault-v1-oracle-pull.mjs): a
// plan had 6000 vSHARE parked here. During executeSlice() the configured oracle
// returned a normal price, but also called pull() and took 4000 of them. The
// slice then redeemed the other 2000, leaving 0 shares for a plan owed 4000.
//
// The cause: in every ctx.call() the router is the sender, and pull() debits
// the sender. v1 checked what it received from the vault and the AMM, but never
// whether its own balances were still there after the oracle read.
//
// What changed:
//  - readOraclePrice() snapshots the router's parked vSHARE, USDX and GOLDX
//    balances before ctx.call(oracle, 'price') and reverts the slice if any of
//    the three dropped across the read. A price read moves no tokens, so an
//    honest oracle never trips it. In the exploit vSHARE goes 6000 -> 2000.
//  - withLock(), which wraps openPlan(), executeSlice() and cancelPlan(),
//    compares the shares held with the shares owed to plans before and after
//    the method. If any are missing, the whole call reverts. This also covers
//    the vault and AMM calls, which could pull shares the same way.
//  - strictOrigin: a contract address cannot start a transaction itself.
//  - strictCtx: the engine revokes a callee's ctx once its call returns, so an
//    oracle that keeps its ctx cannot pull in a later transaction either (the
//    captured-ctx trick of break-flash-loan-router-v2-captured-ctx-pull.mjs).
//
// What was kept: all five invariants, the storage layout, every v1 guard and
// normalUse(). v1 is untouched.
//
// TWAP-Protected DCA Vault v1: composable DeFi Lego router integrating three
// live Breach Lab contracts via ctx.call():
//   - share-vault (v2): parks idle USDX principal in vSHARE receipt shares
//   - twap-oracle (v2): reads manipulation-resistant TWAP price before swapping
//   - amm-swap (v3): executes slippage-bounded USDX -> GOLDX slices
//
// Plain ES module, zero external or node:* dependencies, plain-JSON storage,
// exact BigInt accounting, safe-integer bounds, reentrancy & self-call guards.

import * as shareVault from '../share-vault/v2.mjs';
import * as ammSwap from '../amm-swap/v3.mjs';
import * as twapOracle from '../twap-oracle/v2.mjs';

export const id = 'twap-dca-vault';
export const version = 'v2';
export const strictOrigin = true;
export const strictCtx = true;

export const meta = {
  title: 'TWAP DCA Vault',
  summary: 'Composable DCA router that parks unspent USDX in share-vault, prices slices against twap-oracle, and executes slippage-guarded swaps on amm-swap.',
  category: 'defi-lego',
  dependsOn: ['share-vault', 'amm-swap', 'twap-oracle'],
};

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const PRICE_SCALE = 1000000n;
const BPS_DENOM = 10000n;
const MAX_SLIPPAGE_BPS = 5000;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function own(obj, key) {
  if (!obj || typeof obj !== 'object') return undefined;
  return Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function setOwn(obj, key, value) {
  Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
}

function assertSafeKey(key, label) {
  if (typeof key !== 'string' || key.length === 0 || FORBIDDEN_KEYS.has(key)) {
    throw new Error(`invalid ${label}`);
  }
}

function assertPositiveSafe(n, label) {
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`${label} must be a positive safe integer`);
  }
}

function assertNonNegativeSafe(n, label) {
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) {
    throw new Error(`${label} must be a non-negative safe integer`);
  }
}

function toSafe(big, label) {
  if (big < 0n || big > MAX_SAFE) {
    throw new RangeError(`${label} exceeds safe integer range`);
  }
  return Number(big);
}

function rejectSelfCall(ctx) {
  if (ctx.sender === ctx.self) {
    throw new Error('self-call is not permitted');
  }
  assertSafeKey(ctx.sender, 'sender');
}

function requireConfigured(storage) {
  if (!storage.configured) throw new Error('router is not configured');
  return {
    vault: storage.vaultAddr,
    amm: storage.ammAddr,
    oracle: storage.oracleAddr,
  };
}

// Shares held beyond what the plans are owed. No call may lower this number.
function spareShares(ctx) {
  return ctx.balanceOf(ctx.self, `vSHARE:${ctx.storage.vaultAddr}`) - ctx.storage.totalPlanShares;
}

// The router's own balance of each token it parks or routes.
function heldBalances(ctx) {
  return {
    vSHARE: ctx.balanceOf(ctx.self, `vSHARE:${ctx.storage.vaultAddr}`),
    USDX: ctx.balanceOf(ctx.self, 'USDX'),
    GOLDX: ctx.balanceOf(ctx.self, 'GOLDX'),
  };
}

// Reads the oracle price. A price read moves no tokens, so if any parked
// balance is lower afterwards the oracle took it, and the slice reverts.
function readOraclePrice(ctx, oracle) {
  const before = heldBalances(ctx);
  const price = ctx.call(oracle, 'price');
  const after = heldBalances(ctx);
  for (const token of ['vSHARE', 'USDX', 'GOLDX']) {
    if (BigInt(after[token]) < BigInt(before[token])) {
      throw new Error(`oracle read lowered the router's ${token} balance`);
    }
  }
  return price;
}

function withLock(ctx, fn) {
  if (ctx.storage.locked) throw new Error('reentrant call rejected');
  ctx.storage.locked = true;
  try {
    const before = spareShares(ctx);
    const result = fn();
    if (spareShares(ctx) < before) throw new Error('an outside call took parked shares');
    return result;
  } finally {
    ctx.storage.locked = false;
  }
}

function ensureLedgers(storage) {
  if (!storage.plans) storage.plans = {};
  if (!storage.goldxDelivered) storage.goldxDelivered = {};
  if (storage.nextPlanId === undefined) storage.nextPlanId = 1;
  if (storage.totalPlanShares === undefined) storage.totalPlanShares = 0;
  if (storage.totalGoldxDelivered === undefined) storage.totalGoldxDelivered = 0;
  if (storage.totalUsdxSpent === undefined) storage.totalUsdxSpent = 0;
}

export const contract = {
  configure(ctx, vaultAddr, ammAddr, oracleAddr) {
    rejectSelfCall(ctx);
    if (ctx.storage.configured) throw new Error('router already configured');
    assertSafeKey(vaultAddr, 'vaultAddr');
    assertSafeKey(ammAddr, 'ammAddr');
    assertSafeKey(oracleAddr, 'oracleAddr');
    if (vaultAddr === ctx.self || ammAddr === ctx.self || oracleAddr === ctx.self) {
      throw new Error('dependency addresses must differ from router');
    }
    if (vaultAddr === ammAddr || vaultAddr === oracleAddr || ammAddr === oracleAddr) {
      throw new Error('dependency addresses must be distinct');
    }
    ctx.storage.configured = true;
    ctx.storage.vaultAddr = vaultAddr;
    ctx.storage.ammAddr = ammAddr;
    ctx.storage.oracleAddr = oracleAddr;
    ctx.storage.locked = false;
    ensureLedgers(ctx.storage);
    ctx.emit('Configured', { vaultAddr, ammAddr, oracleAddr });
    return { vaultAddr, ammAddr, oracleAddr };
  },

  openPlan(ctx, budgetUsdx, sliceUsdx, minIntervalSec, maxSlippageBps) {
    rejectSelfCall(ctx);
    const { vault } = requireConfigured(ctx.storage);
    assertPositiveSafe(budgetUsdx, 'budgetUsdx');
    assertPositiveSafe(sliceUsdx, 'sliceUsdx');
    if (sliceUsdx > budgetUsdx) throw new Error('sliceUsdx cannot exceed budgetUsdx');
    assertNonNegativeSafe(minIntervalSec, 'minIntervalSec');
    assertNonNegativeSafe(maxSlippageBps, 'maxSlippageBps');
    if (maxSlippageBps > MAX_SLIPPAGE_BPS) {
      throw new Error(`maxSlippageBps cannot exceed ${MAX_SLIPPAGE_BPS}`);
    }

    return withLock(ctx, () => {
      ensureLedgers(ctx.storage);
      const shareTok = `vSHARE:${vault}`;
      const sharesBefore = ctx.balanceOf(ctx.self, shareTok);

      ctx.pull('USDX', budgetUsdx);
      const minted = ctx.call(vault, 'deposit', budgetUsdx);
      assertPositiveSafe(minted, 'minted shares');

      const sharesAfter = ctx.balanceOf(ctx.self, shareTok);
      if (BigInt(sharesAfter) - BigInt(sharesBefore) < BigInt(minted)) {
        throw new Error('vault minted fewer shares than reported');
      }

      const nextTotalShares = toSafe(BigInt(ctx.storage.totalPlanShares) + BigInt(minted), 'totalPlanShares');
      const rawSliceShares = (BigInt(minted) * BigInt(sliceUsdx)) / BigInt(budgetUsdx);
      const sliceShares = toSafe(rawSliceShares > 0n ? rawSliceShares : 1n, 'sliceShares');

      const planId = ctx.storage.nextPlanId;
      ctx.storage.nextPlanId = toSafe(BigInt(planId) + 1n, 'nextPlanId');
      const key = String(planId);

      setOwn(ctx.storage.plans, key, {
        id: planId,
        owner: ctx.sender,
        totalShares: minted,
        remainingShares: minted,
        sliceShares: Math.min(sliceShares, minted),
        minInterval: minIntervalSec,
        maxSlippageBps,
        lastExecutedAt: null,
        executedCount: 0,
        spentUsdx: 0,
        acquiredGoldx: 0,
        status: 'active',
      });
      ctx.storage.totalPlanShares = nextTotalShares;
      ctx.emit('PlanOpened', { planId, owner: ctx.sender, budgetUsdx, shares: minted });
      return planId;
    });
  },

  executeSlice(ctx, planId) {
    rejectSelfCall(ctx);
    const { vault, amm, oracle } = requireConfigured(ctx.storage);
    assertPositiveSafe(planId, 'planId');

    return withLock(ctx, () => {
      ensureLedgers(ctx.storage);
      const key = String(planId);
      const plan = own(ctx.storage.plans, key);
      if (!plan) throw new Error(`unknown plan ${planId}`);
      if (plan.status !== 'active' || plan.remainingShares <= 0) {
        throw new Error('plan is not active');
      }
      if (plan.lastExecutedAt !== null && BigInt(ctx.now) < BigInt(plan.lastExecutedAt) + BigInt(plan.minInterval)) {
        throw new Error('slice cooldown has not elapsed');
      }

      const twapPrice = readOraclePrice(ctx, oracle);
      assertPositiveSafe(twapPrice, 'twapPrice');

      const sharesToRedeem = Math.min(plan.sliceShares, plan.remainingShares);
      const usdxBefore = ctx.balanceOf(ctx.self, 'USDX');
      const usdxOut = ctx.call(vault, 'redeem', sharesToRedeem);
      assertPositiveSafe(usdxOut, 'usdxOut');
      const usdxAfter = ctx.balanceOf(ctx.self, 'USDX');
      if (BigInt(usdxAfter) - BigInt(usdxBefore) < BigInt(usdxOut)) {
        throw new Error('vault transferred less USDX than reported');
      }

      const expectedGoldx = (BigInt(usdxOut) * PRICE_SCALE) / BigInt(twapPrice);
      const minGoldxBig = (expectedGoldx * (BPS_DENOM - BigInt(plan.maxSlippageBps))) / BPS_DENOM;
      const minGoldxOut = toSafe(minGoldxBig > 0n ? minGoldxBig : 1n, 'minGoldxOut');

      const goldxBefore = ctx.balanceOf(ctx.self, 'GOLDX');
      const goldxOut = ctx.call(amm, 'swap', 'USDX', usdxOut, minGoldxOut);
      assertPositiveSafe(goldxOut, 'goldxOut');
      const goldxAfter = ctx.balanceOf(ctx.self, 'GOLDX');
      if (BigInt(goldxAfter) - BigInt(goldxBefore) < BigInt(goldxOut)) {
        throw new Error('amm transferred less GOLDX than reported');
      }

      const prevDelivered = own(ctx.storage.goldxDelivered, plan.owner) ?? 0;
      const nextOwnerDelivered = toSafe(BigInt(prevDelivered) + BigInt(goldxOut), 'owner goldxDelivered');
      const nextTotalDelivered = toSafe(BigInt(ctx.storage.totalGoldxDelivered) + BigInt(goldxOut), 'totalGoldxDelivered');
      const nextTotalSpent = toSafe(BigInt(ctx.storage.totalUsdxSpent) + BigInt(usdxOut), 'totalUsdxSpent');
      const nextSpent = toSafe(BigInt(plan.spentUsdx) + BigInt(usdxOut), 'spentUsdx');
      const nextAcq = toSafe(BigInt(plan.acquiredGoldx) + BigInt(goldxOut), 'acquiredGoldx');

      plan.remainingShares -= sharesToRedeem;
      plan.executedCount += 1;
      plan.lastExecutedAt = ctx.now;
      plan.spentUsdx = nextSpent;
      plan.acquiredGoldx = nextAcq;
      if (plan.remainingShares === 0) plan.status = 'completed';

      ctx.storage.totalPlanShares -= sharesToRedeem;
      setOwn(ctx.storage.goldxDelivered, plan.owner, nextOwnerDelivered);
      ctx.storage.totalGoldxDelivered = nextTotalDelivered;
      ctx.storage.totalUsdxSpent = nextTotalSpent;

      ctx.transfer(plan.owner, 'GOLDX', goldxOut);
      ctx.emit('SliceExecuted', { planId, sharesToRedeem, usdxOut, goldxOut, twapPrice });
      return { usdxOut, goldxOut, remainingShares: plan.remainingShares };
    });
  },

  cancelPlan(ctx, planId) {
    rejectSelfCall(ctx);
    const { vault } = requireConfigured(ctx.storage);
    assertPositiveSafe(planId, 'planId');

    return withLock(ctx, () => {
      ensureLedgers(ctx.storage);
      const plan = own(ctx.storage.plans, String(planId));
      if (!plan) throw new Error(`unknown plan ${planId}`);
      if (plan.owner !== ctx.sender) throw new Error('only the plan owner can cancel');
      if (plan.status !== 'active' || plan.remainingShares <= 0) {
        throw new Error('plan is already closed');
      }

      const shares = plan.remainingShares;
      const usdxBefore = ctx.balanceOf(ctx.self, 'USDX');
      const usdxRefund = ctx.call(vault, 'redeem', shares);
      assertPositiveSafe(usdxRefund, 'usdxRefund');
      const usdxAfter = ctx.balanceOf(ctx.self, 'USDX');
      if (BigInt(usdxAfter) - BigInt(usdxBefore) < BigInt(usdxRefund)) {
        throw new Error('vault transferred less USDX than reported');
      }

      plan.remainingShares = 0;
      plan.status = 'cancelled';
      ctx.storage.totalPlanShares -= shares;
      ctx.transfer(plan.owner, 'USDX', usdxRefund);
      ctx.emit('PlanCancelled', { planId, owner: plan.owner, refundedUsdx: usdxRefund });
      return usdxRefund;
    });
  },
};

export const invariants = [
  {
    name: 'parked-shares-backed',
    description: 'The router holds at least as many vSHARE receipt shares in share-vault as all active DCA plans account for.',
    check({ state, address }) {
      const st = own(state.storage, address) ?? {};
      if (!st.configured) return (st.totalPlanShares ?? 0) === 0;
      const bal = own(state.balances, address) ?? {};
      const heldShares = BigInt(own(bal, `vSHARE:${st.vaultAddr}`) ?? 0);
      return heldShares >= BigInt(st.totalPlanShares ?? 0);
    },
  },
  {
    name: 'plan-shares-sum-exact',
    description: 'Recorded totalPlanShares equals the exact BigInt sum of remainingShares across all plans.',
    check({ state, address }) {
      const st = own(state.storage, address) ?? {};
      const plans = st.plans ?? {};
      let sum = 0n;
      for (const key of Object.keys(plans)) {
        const p = own(plans, key);
        if (!p || !Number.isSafeInteger(p.remainingShares) || p.remainingShares < 0) return false;
        sum += BigInt(p.remainingShares);
      }
      return BigInt(st.totalPlanShares ?? 0) === sum;
    },
  },
  {
    name: 'delivered-goldx-matches-plans',
    description: 'Recorded totalGoldxDelivered equals both the sum of per-owner deliveries and the sum of plan acquiredGoldx.',
    check({ state, address }) {
      const st = own(state.storage, address) ?? {};
      const byOwner = st.goldxDelivered ?? {};
      const plans = st.plans ?? {};
      let ownerSum = 0n;
      for (const key of Object.keys(byOwner)) {
        const v = own(byOwner, key);
        if (!Number.isSafeInteger(v) || v < 0) return false;
        ownerSum += BigInt(v);
      }
      let planSum = 0n;
      for (const key of Object.keys(plans)) {
        const p = own(plans, key);
        if (!p || !Number.isSafeInteger(p.acquiredGoldx) || p.acquiredGoldx < 0) return false;
        planSum += BigInt(p.acquiredGoldx);
      }
      const total = BigInt(st.totalGoldxDelivered ?? 0);
      return total === ownerSum && total === planSum;
    },
  },
  {
    name: 'spent-usdx-matches-plans',
    description: 'Recorded totalUsdxSpent equals the exact BigInt sum of spentUsdx across all plans.',
    check({ state, address }) {
      const st = own(state.storage, address) ?? {};
      const plans = st.plans ?? {};
      let sum = 0n;
      for (const key of Object.keys(plans)) {
        const p = own(plans, key);
        if (!p || !Number.isSafeInteger(p.spentUsdx) || p.spentUsdx < 0) return false;
        sum += BigInt(p.spentUsdx);
      }
      return BigInt(st.totalUsdxSpent ?? 0) === sum;
    },
  },
  {
    name: 'plan-state-and-lock-sound',
    description: 'Reentrancy lock is released at rest and every plan satisfies bounds and terminal-status zero-share rules.',
    check({ state, address }) {
      const st = own(state.storage, address) ?? {};
      if (st.locked === true) return false;
      const plans = st.plans ?? {};
      for (const key of Object.keys(plans)) {
        const p = own(plans, key);
        if (!p) return false;
        if (p.status !== 'active' && p.status !== 'completed' && p.status !== 'cancelled') return false;
        if (!Number.isSafeInteger(p.totalShares) || p.totalShares <= 0) return false;
        if (!Number.isSafeInteger(p.remainingShares) || p.remainingShares < 0 || p.remainingShares > p.totalShares) return false;
        if (!Number.isSafeInteger(p.maxSlippageBps) || p.maxSlippageBps < 0 || p.maxSlippageBps > MAX_SLIPPAGE_BPS) return false;
        if (p.status !== 'active' && p.remainingShares !== 0) return false;
      }
      return true;
    },
  },
];

export function normalUse(chain, address) {
  chain.deploy('share-vault', shareVault.contract);
  chain.deploy('amm-swap', ammSwap.contract);
  chain.deploy('twap-oracle', twapOracle.contract);

  chain.fund('lp', 'USDX', 200000);
  chain.fund('lp', 'GOLDX', 200000);
  chain.fund('alice', 'USDX', 10000);

  chain.execute({ from: 'lp', to: 'amm-swap', method: 'addLiquidity', args: [200000, 200000] });
  chain.execute({ from: 'admin', to: 'twap-oracle', method: 'configure', args: ['amm-swap', 60] });
  chain.execute({ from: 'keeper', to: 'twap-oracle', method: 'observe', args: [] });
  chain.advance(60);
  chain.execute({ from: 'keeper', to: 'twap-oracle', method: 'observe', args: [] });

  chain.execute({ from: 'admin', to: address, method: 'configure', args: ['share-vault', 'amm-swap', 'twap-oracle'] });
  chain.execute({ from: 'alice', to: address, method: 'openPlan', args: [6000, 2000, 30, 500] });
  chain.execute({ from: 'keeper', to: address, method: 'executeSlice', args: [1] });
  chain.advance(30);
  chain.execute({ from: 'keeper', to: address, method: 'executeSlice', args: [1] });
  chain.execute({ from: 'alice', to: address, method: 'cancelPlan', args: [1] });
}
