// Rental Deposit Escrow v2: v1 with strictOrigin and a contract-sender guard on fund().
//
// v1 let a lease name a deployed contract as its tenant. A top-level call in that contract's name then funded
// the lease with ctx.pull(), so money belonging to the contract's users paid the deposit (see
// exploits/break-rental-deposit-escrow-v1-impersonation-drain.mjs). fund() now refuses any sender that is a
// deployed contract. The lease life cycle, invariants and normalUse() are v1's.
//
// The previous version's notes follow.
//
// Rental Deposit Escrow v1: a deterministic security-deposit escrow for a
// lease, with a deduction claim window, tenant dispute and an arbiter
// timeout so the deposit can never be stuck.
//
// Lifecycle of one lease (USDX):
//   1. offer     landlord names tenant, arbiter, deposit and term (seconds).
//   2. fund      the tenant pays the deposit into escrow; the term starts.
//   3. after the term ends the landlord has CLAIM_WINDOW seconds to
//      claimDeductions(amount, reasonCode) for up to the full deposit.
//        - no claim in time  -> anyone may settle: full refund to the tenant.
//   4. on a claim the tenant has RESPONSE_WINDOW seconds to accept or dispute.
//        - accept, or no response in time -> deduction to the landlord,
//          the rest to the tenant.
//   5. on a dispute the arbiter has ARBITER_WINDOW seconds to resolve with a
//      landlord share between 0 and the claimed deduction.
//        - arbiter silent -> anyone may settle: the disputed deduction is
//          split evenly (landlord gets floor(half)), the rest to the tenant.
//   An offered lease the tenant never funds can be cancelled by the landlord.
//
// Every path ends in exactly one settlement whose two payouts add up to the
// deposit, and money only leaves escrow at settlement.
//
// Safety:
//   - ctx.sender === ctx.self is rejected on every mutating entrypoint, and
//     the escrow's own address can never be landlord, tenant or arbiter (a
//     self-funded deposit would be a no-op pull that credits unbacked escrow).
//   - Landlord, tenant and arbiter must be three different addresses.
//   - All maps are read through Object.hasOwn and written with
//     defineProperty; '__proto__', 'prototype' and 'constructor' are refused
//     as addresses, so inherited Object.prototype keys never resolve to data.
//   - Safe integers only; deadlines are checked against ctx.now (the chain's
//     deterministic clock), and every sum is range-checked.
//
// Storage is plain JSON only:
//   {
//     leases: { [id]: { landlord, tenant, arbiter, deposit, term,
//                       status: 'offered'|'active'|'claimed'|'disputed'|'settled'|'cancelled',
//                       fundedAt, endsAt, claimDeadline, deduction, reasonCode,
//                       respondBy, arbiterBy, toLandlord, toTenant, outcome } },
//     nextLeaseId: number,
//     escrowed: number,          // USDX held for funded, unsettled leases
//     totalDeposited: number, totalToLandlords: number, totalToTenants: number
//   }
//
// Plain ES module, no dependencies, deterministic; runs in Node and the browser.

export const id = 'rental-deposit-escrow';
export const version = 'v2';
export const strictOrigin = true;

export const meta = {
  title: 'Rental Deposit Escrow',
  summary: 'Tenants escrow a USDX security deposit for a lease term; landlords claim deductions in a fixed window, tenants accept or dispute, and an arbiter (or an even-split timeout) settles so every deposit is paid out exactly once.',
  category: 'escrow',
  dependsOn: [],
};

const TOKEN = 'USDX';
const CLAIM_WINDOW = 7 * 86400;
const RESPONSE_WINDOW = 3 * 86400;
const ARBITER_WINDOW = 5 * 86400;
const MIN_TERM = 86400;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const OPEN = new Set(['active', 'claimed', 'disputed']);

export const contract = {
  // Landlord offers a lease to a named tenant with a named arbiter.
  offer(ctx, tenant, arbiter, deposit, term) {
    notSelf(ctx);
    const s = state(ctx);
    const landlord = party(ctx, ctx.sender, 'landlord');
    party(ctx, tenant, 'tenant');
    party(ctx, arbiter, 'arbiter');
    if (new Set([landlord, tenant, arbiter]).size !== 3) throw new Error('landlord, tenant and arbiter must differ');
    positive(deposit, 'deposit');
    positive(term, 'term');
    if (term < MIN_TERM) throw new Error(`term must be at least ${MIN_TERM} seconds`);
    const leaseId = s.nextLeaseId;
    put(s.leases, leaseId, {
      landlord, tenant, arbiter, deposit, term, status: 'offered',
      fundedAt: null, endsAt: null, claimDeadline: null, deduction: 0, reasonCode: null,
      respondBy: null, arbiterBy: null, toLandlord: 0, toTenant: 0, outcome: null,
    });
    s.nextLeaseId = safeAdd(leaseId, 1);
    ctx.emit('LeaseOffered', { leaseId, landlord, tenant, deposit, term });
    return leaseId;
  },

  // Landlord withdraws an offer the tenant has not funded.
  cancel(ctx, leaseId) {
    notSelf(ctx);
    const lease = getLease(state(ctx), leaseId);
    if (ctx.sender !== lease.landlord) throw new Error('only the landlord can cancel');
    if (lease.status !== 'offered') throw new Error('only an unfunded offer can be cancelled');
    lease.status = 'cancelled';
    lease.outcome = 'cancelled';
    return true;
  },

  // Tenant pays the deposit into escrow; the lease term starts now.
  fund(ctx, leaseId) {
    notSelf(ctx);
    // ctx.pull() debits the sender: a contract's balance belongs to its own users.
    if (ctx.isContract(ctx.sender)) throw new Error('contracts cannot fund a lease');
    const s = state(ctx);
    const lease = getLease(s, leaseId);
    if (ctx.sender !== lease.tenant) throw new Error('only the named tenant can fund');
    if (lease.status !== 'offered') throw new Error('lease is not awaiting funding');
    if (ctx.balanceOf(lease.tenant, TOKEN) < lease.deposit) throw new Error('insufficient USDX for the deposit');
    const escrowed = safeAdd(s.escrowed, lease.deposit);
    const deposited = safeAdd(s.totalDeposited, lease.deposit);
    const endsAt = safeAdd(ctx.now, lease.term);
    const claimDeadline = safeAdd(endsAt, CLAIM_WINDOW);
    ctx.pull(TOKEN, lease.deposit);
    s.escrowed = escrowed;
    s.totalDeposited = deposited;
    lease.status = 'active';
    lease.fundedAt = ctx.now;
    lease.endsAt = endsAt;
    lease.claimDeadline = claimDeadline;
    ctx.emit('LeaseFunded', { leaseId, endsAt });
    return endsAt;
  },

  // After the term, within CLAIM_WINDOW, the landlord claims a deduction.
  claimDeductions(ctx, leaseId, amount, reasonCode) {
    notSelf(ctx);
    const lease = getLease(state(ctx), leaseId);
    if (ctx.sender !== lease.landlord) throw new Error('only the landlord can claim deductions');
    if (lease.status !== 'active') throw new Error('lease is not active');
    if (ctx.now < lease.endsAt) throw new Error('lease term has not ended');
    if (ctx.now > lease.claimDeadline) throw new Error('claim window has closed');
    positive(amount, 'deduction');
    if (amount > lease.deposit) throw new Error('deduction exceeds the deposit');
    if (typeof reasonCode !== 'string' || !/^[a-z][a-z0-9-]{1,31}$/.test(reasonCode)) {
      throw new Error('reasonCode must be a short lowercase code');
    }
    lease.status = 'claimed';
    lease.deduction = amount;
    lease.reasonCode = reasonCode;
    lease.respondBy = safeAdd(ctx.now, RESPONSE_WINDOW);
    ctx.emit('DeductionClaimed', { leaseId, amount, reasonCode });
    return lease.respondBy;
  },

  // Tenant accepts the claimed deduction; the lease settles at once.
  accept(ctx, leaseId) {
    notSelf(ctx);
    const s = state(ctx);
    const lease = getLease(s, leaseId);
    if (ctx.sender !== lease.tenant) throw new Error('only the tenant can accept');
    if (lease.status !== 'claimed') throw new Error('there is no pending claim');
    if (ctx.now > lease.respondBy) throw new Error('response window has closed');
    return payout(ctx, s, leaseId, lease, lease.deduction, 'accepted');
  },

  // Tenant disputes the claim; the arbiter now has ARBITER_WINDOW to rule.
  dispute(ctx, leaseId) {
    notSelf(ctx);
    const lease = getLease(state(ctx), leaseId);
    if (ctx.sender !== lease.tenant) throw new Error('only the tenant can dispute');
    if (lease.status !== 'claimed') throw new Error('there is no pending claim');
    if (ctx.now > lease.respondBy) throw new Error('response window has closed');
    lease.status = 'disputed';
    lease.arbiterBy = safeAdd(ctx.now, ARBITER_WINDOW);
    ctx.emit('DeductionDisputed', { leaseId });
    return lease.arbiterBy;
  },

  // Arbiter awards the landlord between 0 and the claimed deduction.
  resolve(ctx, leaseId, landlordShare) {
    notSelf(ctx);
    const s = state(ctx);
    const lease = getLease(s, leaseId);
    if (ctx.sender !== lease.arbiter) throw new Error('only the arbiter can resolve');
    if (lease.status !== 'disputed') throw new Error('lease is not in dispute');
    if (ctx.now > lease.arbiterBy) throw new Error('arbiter window has closed');
    if (!Number.isSafeInteger(landlordShare) || landlordShare < 0 || landlordShare > lease.deduction) {
      throw new Error('landlordShare must be between 0 and the claimed deduction');
    }
    return payout(ctx, s, leaseId, lease, landlordShare, 'arbitrated');
  },

  // Anyone may close a lease whose current window has run out:
  //   active past claimDeadline -> full refund; claimed past respondBy ->
  //   deduction stands; disputed past arbiterBy -> deduction split evenly.
  settle(ctx, leaseId) {
    notSelf(ctx);
    const s = state(ctx);
    const lease = getLease(s, leaseId);
    if (lease.status === 'active') {
      if (ctx.now <= lease.claimDeadline) throw new Error('claim window is still open');
      return payout(ctx, s, leaseId, lease, 0, 'unclaimed-refund');
    }
    if (lease.status === 'claimed') {
      if (ctx.now <= lease.respondBy) throw new Error('response window is still open');
      return payout(ctx, s, leaseId, lease, lease.deduction, 'tenant-silent');
    }
    if (lease.status === 'disputed') {
      if (ctx.now <= lease.arbiterBy) throw new Error('arbiter window is still open');
      return payout(ctx, s, leaseId, lease, Math.floor(lease.deduction / 2), 'arbiter-timeout-split');
    }
    throw new Error('lease has nothing to settle');
  },
};

export const invariants = [
  {
    name: 'escrow-backed',
    description: 'The escrow holds at least as much USDX as it records for funded, unsettled leases.',
    check({ state, address }) {
      const held = own(own(state.balances, address), TOKEN) ?? 0;
      const escrowed = own(own(state.storage, address), 'escrowed') ?? 0;
      return Number.isSafeInteger(held) && Number.isSafeInteger(escrowed) && held >= escrowed;
    },
  },
  {
    name: 'escrowed-sums-open-deposits',
    description: 'The escrowed total equals the sum of deposits of every active, claimed or disputed lease.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const leases = own(s, 'leases') ?? {};
      let sum = 0n;
      for (const key of Object.keys(leases)) {
        const lease = leases[key];
        if (lease && OPEN.has(lease.status)) sum += BigInt(lease.deposit);
      }
      return sum === BigInt(own(s, 'escrowed') ?? 0);
    },
  },
  {
    name: 'settlements-conserve-deposit',
    description: 'Every settled lease paid out exactly its deposit, the landlord never more than the claimed deduction, and the payout totals match.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const leases = own(s, 'leases') ?? {};
      let toLandlords = 0n;
      let toTenants = 0n;
      for (const key of Object.keys(leases)) {
        const lease = leases[key];
        if (!lease || lease.status !== 'settled') continue;
        if (lease.toLandlord + lease.toTenant !== lease.deposit) return false;
        if (lease.toLandlord > lease.deduction) return false;
        toLandlords += BigInt(lease.toLandlord);
        toTenants += BigInt(lease.toTenant);
      }
      return toLandlords === BigInt(own(s, 'totalToLandlords') ?? 0)
        && toTenants === BigInt(own(s, 'totalToTenants') ?? 0);
    },
  },
];

// Two leases: the first ends in an accepted deduction, the second in a
// dispute the arbiter resolves. Throws if any call fails.
export function normalUse(chain, address) {
  chain.fund('tenant-a', TOKEN, 1500);
  chain.fund('tenant-b', TOKEN, 2000);
  const term = 30 * 86400;
  const a = run(chain, address, 'landlord', 'offer', 'tenant-a', 'arbiter', 1500, term);
  const b = run(chain, address, 'landlord', 'offer', 'tenant-b', 'arbiter', 2000, term);
  run(chain, address, 'tenant-a', 'fund', a);
  run(chain, address, 'tenant-b', 'fund', b);
  chain.advance(term + 3600);
  run(chain, address, 'landlord', 'claimDeductions', a, 200, 'cleaning');
  run(chain, address, 'tenant-a', 'accept', a);
  run(chain, address, 'landlord', 'claimDeductions', b, 900, 'wall-damage');
  run(chain, address, 'tenant-b', 'dispute', b);
  run(chain, address, 'arbiter', 'resolve', b, 400);
}

// ---------------------------------------------------------------------------
// Internal helpers

function payout(ctx, s, leaseId, lease, toLandlord, outcome) {
  const toTenant = lease.deposit - toLandlord;
  if (!Number.isSafeInteger(toTenant) || toTenant < 0) throw new Error('payout exceeds the deposit');
  if (ctx.balanceOf(ctx.self, TOKEN) < lease.deposit) throw new Error('escrow lacks the deposit');
  const escrowed = s.escrowed - lease.deposit;
  if (escrowed < 0) throw new Error('escrow accounting underflow');
  const totalL = safeAdd(s.totalToLandlords, toLandlord);
  const totalT = safeAdd(s.totalToTenants, toTenant);
  if (toLandlord > 0) ctx.transfer(lease.landlord, TOKEN, toLandlord);
  if (toTenant > 0) ctx.transfer(lease.tenant, TOKEN, toTenant);
  s.escrowed = escrowed;
  s.totalToLandlords = totalL;
  s.totalToTenants = totalT;
  lease.status = 'settled';
  lease.toLandlord = toLandlord;
  lease.toTenant = toTenant;
  lease.outcome = outcome;
  ctx.emit('LeaseSettled', { leaseId, toLandlord, toTenant, outcome });
  return { toLandlord, toTenant, outcome };
}

function state(ctx) {
  const s = ctx.storage;
  for (const [k, v] of [['leases', null], ['nextLeaseId', 0], ['escrowed', 0], ['totalDeposited', 0], ['totalToLandlords', 0], ['totalToTenants', 0]]) {
    if (!Object.hasOwn(s, k)) s[k] = v === null ? {} : v;
  }
  return s;
}

function notSelf(ctx) {
  if (ctx.sender === ctx.self) throw new Error('the escrow cannot call itself');
}

function party(ctx, addr, label) {
  if (typeof addr !== 'string' || addr.length === 0 || addr.length > 64 || UNSAFE_KEYS.has(addr)) {
    throw new Error(`${label} must be a valid address`);
  }
  if (addr === ctx.self) throw new Error(`${label} cannot be the escrow itself`);
  return addr;
}

function getLease(s, leaseId) {
  if (!Number.isSafeInteger(leaseId) || leaseId < 0) throw new Error('leaseId must be a non-negative safe integer');
  const lease = own(s.leases, String(leaseId));
  if (lease === undefined) throw new Error('lease does not exist');
  return lease;
}

function put(map, key, value) {
  Object.defineProperty(map, String(key), { value, writable: true, enumerable: true, configurable: true });
}

function positive(n, label) {
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${label} must be a positive safe integer`);
}

function safeAdd(a, b) {
  const next = a + b;
  if (!Number.isSafeInteger(next)) throw new RangeError('amount leaves the safe integer range');
  return next;
}

function own(obj, key) {
  return obj != null && Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function run(chain, to, from, method, ...args) {
  const r = chain.execute({ from, to, method, args });
  if (!r.ok) throw new Error(`normalUse ${method} failed: ${r.error}`);
  return r.result;
}
