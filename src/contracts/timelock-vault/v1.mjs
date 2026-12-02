// Timelock Vault v1: deposits of USDX locked behind a one-time configured
// delay. A withdrawal is queued, unlocks at ctx.now + delaySeconds, and can
// then be executed exactly once by its owner, or cancelled by its owner
// before execution to release the reserved balance.
//
// Storage is plain JSON only:
//   {
//     configured: boolean,
//     delaySeconds: number,
//     deposits: { [address]: number },
//     queued: { [address]: number },
//     requests: { [id]: { owner, amount, unlockAt, status } },
//     nextId: number,
//     totalDeposits: number
//   }
//
// Plain ES module, no dependencies, deterministic; runs in Node and the browser.

export const id = 'timelock-vault';
export const version = 'v1';

const MAX_SAFE = Number.MAX_SAFE_INTEGER;

function state(ctx) {
  const s = ctx.storage;
  if (s.configured === undefined) s.configured = false;
  if (s.delaySeconds === undefined) s.delaySeconds = 0;
  if (s.deposits === undefined) s.deposits = {};
  if (s.queued === undefined) s.queued = {};
  if (s.requests === undefined) s.requests = {};
  if (s.nextId === undefined) s.nextId = 0;
  if (s.totalDeposits === undefined) s.totalDeposits = 0;
  return s;
}

function requirePositiveSafeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer`);
  }
}

function getRequest(s, requestId) {
  if (!Number.isSafeInteger(requestId) || requestId < 0) {
    throw new Error('requestId must be a non-negative safe integer');
  }
  if (!Object.hasOwn(s.requests, requestId)) {
    throw new Error('withdrawal request does not exist');
  }
  return s.requests[requestId];
}

export const contract = {
  configure(ctx, delaySeconds) {
    const s = state(ctx);
    if (s.configured) {
      throw new Error('timelock-vault is already configured');
    }
    requirePositiveSafeInteger(delaySeconds, 'delaySeconds');
    s.configured = true;
    s.delaySeconds = delaySeconds;
    return delaySeconds;
  },

  deposit(ctx, amount) {
    const s = state(ctx);
    requirePositiveSafeInteger(amount, 'deposit amount');
    if (ctx.sender === ctx.self) {
      throw new Error('the vault cannot deposit its own reserves');
    }
    if (ctx.balanceOf(ctx.sender, 'USDX') < amount) {
      throw new Error('insufficient USDX balance');
    }
    const nextTotal = s.totalDeposits + amount;
    if (!Number.isSafeInteger(nextTotal)) {
      throw new RangeError('totalDeposits would leave the safe integer range');
    }
    ctx.pull('USDX', amount);
    s.deposits[ctx.sender] = (s.deposits[ctx.sender] ?? 0) + amount;
    s.totalDeposits = nextTotal;
    return amount;
  },

  queueWithdraw(ctx, amount) {
    const s = state(ctx);
    requirePositiveSafeInteger(amount, 'withdrawal amount');
    if (!s.configured) {
      throw new Error('timelock-vault is not configured');
    }
    const owner = ctx.sender;
    const available = (s.deposits[owner] ?? 0) - (s.queued[owner] ?? 0);
    if (amount > available) {
      throw new Error('withdrawal exceeds unqueued deposit balance');
    }
    const unlockAt = ctx.now + s.delaySeconds;
    if (!Number.isSafeInteger(unlockAt)) {
      throw new RangeError('unlockAt would leave the safe integer range');
    }
    const requestId = s.nextId;
    s.nextId = requestId + 1;
    s.requests[requestId] = { owner, amount, unlockAt, status: 'pending' };
    s.queued[owner] = (s.queued[owner] ?? 0) + amount;
    return requestId;
  },

  executeWithdraw(ctx, requestId) {
    const s = state(ctx);
    const req = getRequest(s, requestId);
    if (req.status !== 'pending') {
      throw new Error('withdrawal request is not pending');
    }
    if (ctx.sender !== req.owner) {
      throw new Error('only the request owner can execute the withdrawal');
    }
    if (ctx.now < req.unlockAt) {
      throw new Error('withdrawal is still timelocked');
    }
    if (ctx.balanceOf(ctx.self, 'USDX') < req.amount) {
      throw new Error('the vault cannot cover this withdrawal');
    }
    req.status = 'executed';
    s.queued[req.owner] = (s.queued[req.owner] ?? 0) - req.amount;
    s.totalDeposits = s.totalDeposits - req.amount;
    ctx.transfer(req.owner, 'USDX', req.amount);
    return req.amount;
  },

  cancelWithdraw(ctx, requestId) {
    const s = state(ctx);
    const req = getRequest(s, requestId);
    if (req.status !== 'pending') {
      throw new Error('withdrawal request is not pending');
    }
    if (ctx.sender !== req.owner) {
      throw new Error('only the request owner can cancel the withdrawal');
    }
    req.status = 'cancelled';
    s.queued[req.owner] = (s.queued[req.owner] ?? 0) - req.amount;
    return req.amount;
  },
};

export const invariants = [
  {
    name: 'reserves-cover-deposits',
    description: 'The vault holds at least as much USDX as the deposits it still owes.',
    check({ state, address }) {
      const held = state.balances[address]?.USDX ?? 0;
      const owed = state.storage[address]?.totalDeposits ?? 0;
      return held >= owed;
    },
  },
  {
    name: 'queued-within-deposits',
    description: 'The sum of all pending withdrawal requests never exceeds total deposits.',
    check({ state, address }) {
      const storage = state.storage[address] ?? {};
      const total = storage.totalDeposits ?? 0;
      const requests = storage.requests ?? {};
      let pending = 0;
      for (const req of Object.values(requests)) {
        if (req.status === 'pending') pending += req.amount;
      }
      return pending <= total;
    },
  },
];

// Runs a legitimate configure -> deposit -> queue -> advance -> execute happy
// path, plus a queue -> cancel path that releases the reserved balance.
// Throws if any call fails; leaves deposits outstanding with both invariants true.
export function normalUse(chain, address) {
  chain.fund('alice', 'USDX', 1000);
  const configured = chain.execute({ from: 'admin', to: address, method: 'configure', args: [600] });
  if (!configured.ok) throw new Error(`normalUse configure failed: ${configured.error}`);
  const deposited = chain.execute({ from: 'alice', to: address, method: 'deposit', args: [1000] });
  if (!deposited.ok) throw new Error(`normalUse deposit failed: ${deposited.error}`);
  const queued = chain.execute({ from: 'alice', to: address, method: 'queueWithdraw', args: [400] });
  if (!queued.ok) throw new Error(`normalUse queueWithdraw failed: ${queued.error}`);
  chain.advance(600);
  const executed = chain.execute({ from: 'alice', to: address, method: 'executeWithdraw', args: [queued.result] });
  if (!executed.ok) throw new Error(`normalUse executeWithdraw failed: ${executed.error}`);
  const queued2 = chain.execute({ from: 'alice', to: address, method: 'queueWithdraw', args: [600] });
  if (!queued2.ok) throw new Error(`normalUse second queueWithdraw failed: ${queued2.error}`);
  const cancelled = chain.execute({ from: 'alice', to: address, method: 'cancelWithdraw', args: [queued2.result] });
  if (!cancelled.ok) throw new Error(`normalUse cancelWithdraw failed: ${cancelled.error}`);
}
