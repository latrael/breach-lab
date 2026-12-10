// Milestone Payroll v1: an escrow router that composes three live Breach
// Lab contracts to pay project work with a locked completion bonus.
//
//   - salary-stream (v2): the project wage is streamed to the worker per
//     second via ctx.call('createStream'), so pay vests linearly and the
//     worker withdraws directly from the stream.
//   - timelock-vault (v3): the completion bonus is parked via
//     ctx.call('deposit') and can only leave after the vault delay, via
//     queueWithdraw + executeWithdraw, so an employer cannot claw it back
//     early and a worker cannot take it before the milestone window ends.
//   - price-oracle (v1): quoteInGoldx() reads the spot price via
//     ctx.call('price') so quotes can be shown in GOLDX terms.
//
// An employer funds a project in one call: the router pulls wage + bonus,
// opens the salary stream for the wage, and locks the bonus in the
// timelock vault under the router's own deposit. After the vault delay
// anyone can queue the bonus release; once unlocked, executing the
// release pays the bonus straight to the worker.
//
// Safety: strictOrigin + strictCtx are exported (top-level calls come
// from EOAs only, and no callback ctx survives its frame); every mutating
// entrypoint rejects ctx.sender === ctx.self; per-project records live
// behind own-property helpers and '__proto__' / 'prototype' /
// 'constructor' are refused as addresses; all amounts are positive safe
// integers and every ledger update is range-checked in BigInt.
//
// Plain ES module, zero node:* imports, plain-JSON storage.

import * as salaryStream from '../salary-stream/v2.mjs';
import * as timelockVault from '../timelock-vault/v3.mjs';
import * as priceOracle from '../price-oracle/v1.mjs';

export const id = 'milestone-payroll';
export const version = 'v1';

export const strictOrigin = true;
export const strictCtx = true;

export const meta = {
  title: 'Milestone Payroll',
  summary: 'Composable payroll escrow: wages stream per-second through salary-stream while a completion bonus sits timelocked in timelock-vault, with price-oracle quotes for GOLDX-denominated offers.',
  category: 'payments',
  dependsOn: ['salary-stream', 'timelock-vault', 'price-oracle'],
};

const PRICE_SCALE = 1000000n;
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

const own = (obj, key) => (obj != null && Object.hasOwn(obj, key) ? obj[key] : undefined);

function put(map, key, value) {
  Object.defineProperty(map, String(key), { value, writable: true, enumerable: true, configurable: true });
}

function state(ctx) {
  const s = ctx.storage;
  if (!Object.hasOwn(s, 'configured')) s.configured = false;
  if (!Object.hasOwn(s, 'projects')) s.projects = {};
  if (!Object.hasOwn(s, 'nextProjectId')) s.nextProjectId = 1;
  if (!Object.hasOwn(s, 'totalIn')) s.totalIn = 0;
  if (!Object.hasOwn(s, 'totalStreamed')) s.totalStreamed = 0;
  if (!Object.hasOwn(s, 'totalBonusLocked')) s.totalBonusLocked = 0;
  if (!Object.hasOwn(s, 'totalBonusPaid')) s.totalBonusPaid = 0;
  return s;
}

function notSelf(ctx) {
  if (ctx.sender === ctx.self) throw new Error('the router cannot call itself');
}

function account(value, label) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 64 || UNSAFE_KEYS.has(value)) {
    throw new Error(`${label} must be a valid address`);
  }
  return value;
}

function positive(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${label} must be a positive safe integer`);
}

function add(a, b, label) {
  const next = BigInt(a) + BigInt(b);
  if (next < 0n || next > MAX_SAFE) throw new RangeError(`${label} would leave the safe integer range`);
  return Number(next);
}

function requireConfigured(s) {
  if (!s.configured) throw new Error('router is not configured');
  return { stream: s.streamAddr, vault: s.vaultAddr, oracle: s.oracleAddr };
}

function getProject(s, projectId) {
  if (!Number.isSafeInteger(projectId) || projectId <= 0) throw new Error('projectId must be a positive safe integer');
  const p = own(s.projects, String(projectId));
  if (!p) throw new Error(`unknown project ${projectId}`);
  return p;
}

export const contract = {
  configure(ctx, streamAddr, vaultAddr, oracleAddr) {
    notSelf(ctx);
    const s = state(ctx);
    if (s.configured) throw new Error('router already configured');
    account(streamAddr, 'streamAddr');
    account(vaultAddr, 'vaultAddr');
    account(oracleAddr, 'oracleAddr');
    if (streamAddr === ctx.self || vaultAddr === ctx.self || oracleAddr === ctx.self) {
      throw new Error('dependency addresses must differ from the router');
    }
    if (streamAddr === vaultAddr || streamAddr === oracleAddr || vaultAddr === oracleAddr) {
      throw new Error('dependency addresses must be distinct');
    }
    s.configured = true;
    s.streamAddr = streamAddr;
    s.vaultAddr = vaultAddr;
    s.oracleAddr = oracleAddr;
    ctx.emit('Configured', { streamAddr, vaultAddr, oracleAddr });
    return { streamAddr, vaultAddr, oracleAddr };
  },

  // Employer funds one project: wage streams to the worker, bonus locks
  // in the timelock vault. Returns the new project id.
  fundProject(ctx, employee, wageTotal, wageDuration, bonus) {
    notSelf(ctx);
    const s = state(ctx);
    const { stream, vault } = requireConfigured(s);
    account(employee, 'employee');
    if (employee === ctx.self) throw new Error('employee cannot be the router');
    positive(wageTotal, 'wageTotal');
    positive(wageDuration, 'wageDuration');
    positive(bonus, 'bonus');
    if (wageTotal % wageDuration !== 0) throw new Error('wageTotal must divide evenly by wageDuration');

    const total = add(wageTotal, bonus, 'project total');
    if (ctx.balanceOf(ctx.sender, 'USDX') < total) throw new Error('insufficient USDX to fund the project');
    ctx.pull('USDX', total);

    const streamId = ctx.call(stream, 'createStream', employee, wageTotal, wageDuration);
    ctx.call(vault, 'deposit', bonus);

    const projectId = s.nextProjectId;
    s.nextProjectId = add(projectId, 1, 'nextProjectId');
    put(s.projects, projectId, {
      id: projectId,
      employer: ctx.sender,
      employee,
      wageTotal,
      streamId,
      bonus,
      bonusRequestId: null,
      bonusPaid: 0,
      status: 'active',
    });
    s.totalIn = add(s.totalIn, total, 'totalIn');
    s.totalStreamed = add(s.totalStreamed, wageTotal, 'totalStreamed');
    s.totalBonusLocked = add(s.totalBonusLocked, bonus, 'totalBonusLocked');
    ctx.emit('ProjectFunded', { projectId, employee, wageTotal, bonus, streamId });
    return projectId;
  },

  // Queue the bonus release in the timelock vault (starts its delay).
  queueBonusRelease(ctx, projectId) {
    notSelf(ctx);
    const s = state(ctx);
    const { vault } = requireConfigured(s);
    const p = getProject(s, projectId);
    if (p.status !== 'active') throw new Error('project bonus is not locked');
    const requestId = ctx.call(vault, 'queueWithdraw', p.bonus);
    p.bonusRequestId = requestId;
    p.status = 'release-queued';
    ctx.emit('BonusReleaseQueued', { projectId, requestId });
    return requestId;
  },

  // Execute a matured bonus release and pay the worker.
  executeBonusRelease(ctx, projectId) {
    notSelf(ctx);
    const s = state(ctx);
    const { vault } = requireConfigured(s);
    const p = getProject(s, projectId);
    if (p.status !== 'release-queued') throw new Error('project bonus release is not queued');
    ctx.call(vault, 'executeWithdraw', p.bonusRequestId);
    ctx.transfer(p.employee, 'USDX', p.bonus);
    p.bonusPaid = p.bonus;
    p.status = 'bonus-paid';
    s.totalBonusLocked = add(s.totalBonusLocked, -p.bonus, 'totalBonusLocked');
    s.totalBonusPaid = add(s.totalBonusPaid, p.bonus, 'totalBonusPaid');
    ctx.emit('BonusPaid', { projectId, employee: p.employee, bonus: p.bonus });
    return p.bonus;
  },

  // Read-only quote: how much GOLDX an amount of USDX buys at the oracle's
  // current spot price.
  quoteInGoldx(ctx, usdxAmount) {
    const s = state(ctx);
    const { oracle } = requireConfigured(s);
    positive(usdxAmount, 'usdxAmount');
    const price = ctx.call(oracle, 'price');
    if (!Number.isSafeInteger(price) || price <= 0) throw new Error('oracle price is not usable');
    return Number((BigInt(usdxAmount) * PRICE_SCALE) / BigInt(price));
  },
};

export const invariants = [
  {
    name: 'funds-conserved',
    description: 'Every USDX pulled into the router is accounted for: streamed wages + locked bonuses + paid bonuses + the USDX balance the router still holds.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const held = own(own(state.balances, address), 'USDX') ?? 0;
      const totalIn = BigInt(own(s, 'totalIn') ?? 0);
      const accounted = BigInt(own(s, 'totalStreamed') ?? 0)
        + BigInt(own(s, 'totalBonusLocked') ?? 0)
        + BigInt(own(s, 'totalBonusPaid') ?? 0)
        + BigInt(held);
      return totalIn === accounted;
    },
  },
  {
    name: 'bonus-backed-by-vault',
    description: 'The router deposit recorded in the timelock vault always covers the bonuses the router still reports as locked.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      if (!own(s, 'configured')) return (own(s, 'totalBonusLocked') ?? 0) === 0;
      const vaultStorage = own(state.storage, own(s, 'vaultAddr')) ?? {};
      const deposits = own(vaultStorage, 'deposits') ?? {};
      const parked = own(deposits, address) ?? 0;
      return BigInt(parked) >= BigInt(own(s, 'totalBonusLocked') ?? 0);
    },
  },
  {
    name: 'project-ledgers-add-up',
    description: 'Per-project records sum exactly to the router totals, and a paid project was paid exactly its recorded bonus.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const projects = own(s, 'projects') ?? {};
      let streamed = 0n;
      let locked = 0n;
      let paid = 0n;
      for (const key of Object.keys(projects)) {
        const p = projects[key];
        if (!p) return false;
        streamed += BigInt(p.wageTotal);
        if (p.status === 'active' || p.status === 'release-queued') locked += BigInt(p.bonus);
        if (p.status === 'bonus-paid') {
          if (p.bonusPaid !== p.bonus) return false;
          paid += BigInt(p.bonus);
        }
        if (p.status !== 'active' && p.status !== 'release-queued' && p.status !== 'bonus-paid') return false;
      }
      return streamed === BigInt(own(s, 'totalStreamed') ?? 0)
        && locked === BigInt(own(s, 'totalBonusLocked') ?? 0)
        && paid === BigInt(own(s, 'totalBonusPaid') ?? 0);
    },
  },
];

// Deploys the three dependencies, wires the router, funds one project,
// quotes it in GOLDX, and releases the bonus after the vault delay.
export function normalUse(chain, address) {
  chain.deploy('salary-stream', salaryStream.contract);
  chain.deploy('timelock-vault', timelockVault.contract);
  chain.deploy('price-oracle', priceOracle.contract);
  const pool = 'price-oracle:pool';
  chain.deploy(pool, {
    getReserves(ctx) {
      return { USDX: ctx.balanceOf(ctx.self, 'USDX'), GOLDX: ctx.balanceOf(ctx.self, 'GOLDX') };
    },
  });
  chain.fund(pool, 'USDX', 100000);
  chain.fund(pool, 'GOLDX', 100);
  chain.fund('acme', 'USDX', 10000);

  const run = (from, to, method, ...args) => {
    const r = chain.execute({ from, to, method, args });
    if (!r.ok) throw new Error(`normalUse ${method} failed: ${r.error}`);
    return r.result;
  };

  run('admin', 'timelock-vault', 'configure', 50);
  run('admin', 'price-oracle', 'configure', pool);
  run('keeper', 'price-oracle', 'update');
  run('admin', address, 'configure', 'salary-stream', 'timelock-vault', 'price-oracle');
  const projectId = run('acme', address, 'fundProject', 'bob', 1000, 100, 100);
  const quote = run('acme', address, 'quoteInGoldx', 1000);
  if (quote !== 1) throw new Error(`normalUse unexpected GOLDX quote: ${quote}`);
  run('keeper', address, 'queueBonusRelease', projectId);
  chain.advance(50);
  run('keeper', address, 'executeBonusRelease', projectId);
}
