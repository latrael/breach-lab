// Timelock Vault v3: hardens v2 against inherited Object.prototype key
// lookups (proven by exploits/break-timelock-vault-v2-inherited-key.mjs) while
// preserving every v2 accounting fix, invariant, and legitimate lifecycle flow.
//
// v2 bug: storage.deposits and storage.queued were plain objects read directly
// via `s.deposits[owner] ?? 0`. For any caller whose address matches an
// inherited Object.prototype key ('constructor', 'toString', 'valueOf',
// 'hasOwnProperty', etc.), the lookup returned a function, making
// `available = fn - fn` evaluate to NaN and letting `amount > NaN` pass false
// so an attacker with zero deposits could queue and drain the vault.
//
// v3 fix:
//  - Every read from per-owner maps (deposits, queued) and requests goes
//    through own-property helpers (`Object.hasOwn`), returning 0 when absent.
//  - Every write defines an own data property (`Object.defineProperty`), so
//    even '__proto__' cannot mutate Object.prototype or escape own storage.
//  - Rejects self-calls (`ctx.sender === ctx.self`) across all mutating
//    entrypoints and uses exact BigInt safe-integer guards on every arithmetic
//    transition so totals cannot drift or overflow.
//
// Plain ES module, no dependencies, deterministic; runs in Node and the browser.

export const id = 'timelock-vault';
export const version = 'v3';

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

const own = (obj, key) => (obj != null && Object.hasOwn(obj, key) ? obj[key] : undefined);

function mapGet(map, key) {
  const val = own(map, key);
  return typeof val === 'number' ? val : 0;
}

function mapSet(map, key, value) {
  Object.defineProperty(map, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function safeAdd(a, b, label) {
  const next = BigInt(a) + BigInt(b);
  if (next < 0n || next > MAX_SAFE) {
    throw new RangeError(`${label} would leave the safe integer range`);
  }
  return Number(next);
}

function safeSub(a, b, label) {
  const next = BigInt(a) - BigInt(b);
  if (next < 0n || next > MAX_SAFE) {
    throw new RangeError(`${label} underflows or leaves the safe integer range`);
  }
  return Number(next);
}

function state(ctx) {
  const s = ctx.storage;
  if (own(s, 'configured') === undefined) s.configured = false;
  if (own(s, 'delaySeconds') === undefined) s.delaySeconds = 0;
  if (own(s, 'deposits') === undefined) s.deposits = {};
  if (own(s, 'queued') === undefined) s.queued = {};
  if (own(s, 'requests') === undefined) s.requests = {};
  if (own(s, 'nextId') === undefined) s.nextId = 0;
  if (own(s, 'totalDeposits') === undefined) s.totalDeposits = 0;
  return s;
}

function requirePositiveSafeInteger(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive safe integer`);
  }
}

function requireNotSelf(ctx) {
  if (ctx.sender === ctx.self) {
    throw new Error('the vault cannot call itself');
  }
}

function getRequest(s, requestId) {
  if (!Number.isSafeInteger(requestId) || requestId < 0) {
    throw new Error('requestId must be a non-negative safe integer');
  }
  const key = String(requestId);
  if (!Object.hasOwn(s.requests, key)) {
    throw new Error('withdrawal request does not exist');
  }
  return s.requests[key];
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
    requireNotSelf(ctx);
    requirePositiveSafeInteger(amount, 'deposit amount');
    if (ctx.balanceOf(ctx.sender, 'USDX') < amount) {
      throw new Error('insufficient USDX balance');
    }
    const owner = ctx.sender;
    const nextOwnerDeposit = safeAdd(mapGet(s.deposits, owner), amount, 'owner deposit');
    const nextTotal = safeAdd(s.totalDeposits, amount, 'totalDeposits');
    ctx.pull('USDX', amount);
    mapSet(s.deposits, owner, nextOwnerDeposit);
    s.totalDeposits = nextTotal;
    return amount;
  },

  queueWithdraw(ctx, amount) {
    const s = state(ctx);
    requireNotSelf(ctx);
    requirePositiveSafeInteger(amount, 'withdrawal amount');
    if (!s.configured) {
      throw new Error('timelock-vault is not configured');
    }
    const owner = ctx.sender;
    const deposited = mapGet(s.deposits, owner);
    const queued = mapGet(s.queued, owner);
    const available = safeSub(deposited, queued, 'available balance');
    if (amount > available) {
      throw new Error('withdrawal exceeds unqueued deposit balance');
    }
    const unlockAt = safeAdd(ctx.now, s.delaySeconds, 'unlockAt');
    const nextQueued = safeAdd(queued, amount, 'owner queued');
    const requestId = s.nextId;
    const nextId = safeAdd(requestId, 1, 'nextId');
    s.nextId = nextId;
    mapSet(s.requests, String(requestId), { owner, amount, unlockAt, status: 'pending' });
    mapSet(s.queued, owner, nextQueued);
    return requestId;
  },

  executeWithdraw(ctx, requestId) {
    const s = state(ctx);
    requireNotSelf(ctx);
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
    const nextDeposit = safeSub(mapGet(s.deposits, req.owner), req.amount, 'owner deposit');
    const nextQueued = safeSub(mapGet(s.queued, req.owner), req.amount, 'owner queued');
    const nextTotal = safeSub(s.totalDeposits, req.amount, 'totalDeposits');
    req.status = 'executed';
    mapSet(s.deposits, req.owner, nextDeposit);
    mapSet(s.queued, req.owner, nextQueued);
    s.totalDeposits = nextTotal;
    ctx.transfer(req.owner, 'USDX', req.amount);
    return req.amount;
  },

  cancelWithdraw(ctx, requestId) {
    const s = state(ctx);
    requireNotSelf(ctx);
    const req = getRequest(s, requestId);
    if (req.status !== 'pending') {
      throw new Error('withdrawal request is not pending');
    }
    if (ctx.sender !== req.owner) {
      throw new Error('only the request owner can cancel the withdrawal');
    }
    const nextQueued = safeSub(mapGet(s.queued, req.owner), req.amount, 'owner queued');
    req.status = 'cancelled';
    mapSet(s.queued, req.owner, nextQueued);
    return req.amount;
  },
};

export const invariants = [
  {
    name: 'reserves-cover-deposits',
    description: 'The vault holds at least as much USDX as the deposits it still owes.',
    check({ state, address }) {
      const held = own(own(state.balances, address), 'USDX') ?? 0;
      const owed = own(own(state.storage, address), 'totalDeposits') ?? 0;
      return BigInt(held) >= BigInt(owed);
    },
  },
  {
    name: 'queued-within-deposits',
    description: 'The sum of all pending withdrawal requests never exceeds total deposits.',
    check({ state, address }) {
      const storage = own(state.storage, address) ?? {};
      const total = BigInt(own(storage, 'totalDeposits') ?? 0);
      const requests = own(storage, 'requests') ?? {};
      let pending = 0n;
      for (const req of Object.values(requests)) {
        if (req && req.status === 'pending') pending += BigInt(req.amount);
      }
      return pending <= total;
    },
  },
];

export function normalUse(chain, address) {
  chain.fund('alice', 'USDX', 1000);
  const configured = chain.execute({ from: 'admin', to: address, method: 'configure', args: [600] });
  if (!configured.ok) throw new Error(`normalUse configure failed: ${configured.error}`);
  const deposited = chain.execute({ from: 'alice', to: address, method: 'deposit', args: [1000] });
  if (!deposited.ok) throw new Error(`normalUse deposit failed: ${deposited.error}`);
  const first = chain.execute({ from: 'alice', to: address, method: 'queueWithdraw', args: [400] });
  if (!first.ok) throw new Error(`normalUse first queue failed: ${first.error}`);
  chain.advance(600);
  const executed = chain.execute({ from: 'alice', to: address, method: 'executeWithdraw', args: [first.result] });
  if (!executed.ok) throw new Error(`normalUse execute failed: ${executed.error}`);
  const second = chain.execute({ from: 'alice', to: address, method: 'queueWithdraw', args: [300] });
  if (!second.ok) throw new Error(`normalUse second queue failed: ${second.error}`);
  const cancelled = chain.execute({ from: 'alice', to: address, method: 'cancelWithdraw', args: [second.result] });
  if (!cancelled.ok) throw new Error(`normalUse cancelWithdraw failed: ${cancelled.error}`);
}
