// Beehive Honey Coop v1: a deterministic beekeepers' cooperative hive.
// Members store NECTAR and receive hive shares; the hive yields a little
// honey every epoch (more when the beekeeper logs a strong bloom reading),
// and every member shares the yield pro rata through the share price
// instead of the first member out eating the gain.
//
// Lifecycle:
//   - setBeekeeper the founding member (first depositor) names a beekeeper
//                   once; the beekeeper can never hold shares.
//   - deposit       a member stores NECTAR; shares = amount * totalShares / stock
//                   (1:1 for the first deposit). A deposit must mint >= 1 share.
//   - logBloom      the beekeeper records a bloom reading (0..MAX_BLOOM_BPS
//                   of extra yield) that applies to the next accrual.
//   - accrue        anyone, once at least one EPOCH has passed: mints
//                   (BASE_YIELD_BPS + bloom) per elapsed epoch of the stock
//                   as new honey into the hive, capped at 52 epochs per call.
//   - withdraw      a member redeems shares for floor(shares * stock / total);
//                   the last shares out take the whole remaining stock, so no
//                   honey is ever stranded without owners.
//   Yield must be accrued before any deposit or withdrawal once an epoch
//   is due, so nobody can enter just before a yield or exit just ahead of one.
//
// Safety:
//   - ctx.sender === ctx.self is refused everywhere; the hive can never be a
//     member or the beekeeper.
//   - Maps are read through Object.hasOwn and written with defineProperty;
//     '__proto__' / 'prototype' / 'constructor' are refused as addresses.
//   - Safe integers only; share maths uses BigInt and is range-checked.
//   - Every rejection path carries its own error code (E_*).
//
// Storage (plain JSON):
//   { shares: {member: n}, totalShares, stock, beekeeper, founder,
//     bloomBps, lastAccrue, totalDeposited, totalWithdrawn, totalYielded,
//     accruals: number }
//
// Plain ES module, no dependencies, deterministic; runs in Node and the browser.

export const id = 'beehive-honey-coop';
export const version = 'v1';

export const meta = {
  title: 'Beehive Honey Coop',
  summary: 'Beekeepers store NECTAR in a shared hive for pro-rata shares; per-epoch honey yield (raised by beekeeper bloom readings) is minted into the hive and shared by every member through the share price, with a mass balance that always closes.',
  category: 'cooperative',
  dependsOn: [],
};

const NECTAR = 'NECTAR';
const EPOCH = 7 * 86400;
const BASE_YIELD_BPS = 40;      // 0.40% of stock per epoch
const MAX_BLOOM_BPS = 300;      // a strong bloom can add up to 3% for one accrual
const MAX_EPOCHS_PER_ACCRUE = 52;
const UNSAFE = new Set(['__proto__', 'prototype', 'constructor']);

export const contract = {
  deposit(ctx, amount) {
    notSelf(ctx);
    const s = state(ctx, ctx.now);
    const member = addr(ctx, ctx.sender, 'member');
    if (member === s.beekeeper) throw new Error('E_BEEKEEPER_SHARES: the beekeeper cannot hold shares');
    mustBeAccrued(ctx, s);
    positive(amount, 'amount');
    if (ctx.balanceOf(member, NECTAR) < amount) throw new Error('E_INSUFFICIENT_NECTAR: insufficient NECTAR');
    let minted;
    if (s.totalShares === 0) minted = amount;
    else minted = toSafe((BigInt(amount) * BigInt(s.totalShares)) / BigInt(s.stock));
    if (minted < 1) throw new Error('E_TOO_SMALL: deposit too small to mint a share');
    const stock = safeAdd(s.stock, amount);
    const total = safeAdd(s.totalShares, minted);
    const deposited = safeAdd(s.totalDeposited, amount);
    const mine = safeAdd(own(s.shares, member) ?? 0, minted);
    ctx.pull(NECTAR, amount);
    put(s.shares, member, mine);
    s.stock = stock;
    s.totalShares = total;
    s.totalDeposited = deposited;
    if (s.founder === null) s.founder = member;
    ctx.emit('Stored', { member, amount, minted });
    return minted;
  },

  setBeekeeper(ctx, beekeeper) {
    notSelf(ctx);
    const s = state(ctx, ctx.now);
    if (s.founder === null || ctx.sender !== s.founder) throw new Error('E_NOT_FOUNDER: only the founding member can name the beekeeper');
    if (s.beekeeper !== null) throw new Error('E_BEEKEEPER_SET: beekeeper already named');
    const who = addr(ctx, beekeeper, 'beekeeper');
    if ((own(s.shares, who) ?? 0) > 0) throw new Error('E_SHAREHOLDER_BEEKEEPER: a shareholder cannot be the beekeeper');
    s.beekeeper = who;
    ctx.emit('BeekeeperNamed', { beekeeper: who });
    return who;
  },

  logBloom(ctx, extraBps) {
    notSelf(ctx);
    const s = state(ctx, ctx.now);
    if (s.beekeeper === null || ctx.sender !== s.beekeeper) throw new Error('E_NOT_BEEKEEPER: only the beekeeper can log bloom');
    if (!Number.isSafeInteger(extraBps) || extraBps < 0 || extraBps > MAX_BLOOM_BPS) throw new Error(`E_BAD_BLOOM: extraBps must be 0..${MAX_BLOOM_BPS}`);
    s.bloomBps = extraBps;
    ctx.emit('BloomLogged', { extraBps });
    return extraBps;
  },

  accrue(ctx) {
    notSelf(ctx);
    const s = state(ctx, ctx.now);
    const epochs = Math.min(Math.floor((ctx.now - s.lastAccrue) / EPOCH), MAX_EPOCHS_PER_ACCRUE);
    if (epochs < 1) throw new Error('E_NO_EPOCH: no epoch is due');
    const rate = BigInt(BASE_YIELD_BPS * epochs + s.bloomBps);
    const yielded = toSafe((BigInt(s.stock) * rate) / 10000n);
    if (yielded > 0) ctx.mint(ctx.self, NECTAR, yielded);
    s.stock = safeAdd(s.stock, yielded);
    s.totalYielded = safeAdd(s.totalYielded, yielded);
    s.lastAccrue = safeAdd(s.lastAccrue, epochs * EPOCH);
    s.bloomBps = 0;
    s.accruals = safeAdd(s.accruals, 1);
    ctx.emit('Accrued', { epochs, yielded, stock: s.stock });
    return yielded;
  },

  withdraw(ctx, shares) {
    notSelf(ctx);
    const s = state(ctx, ctx.now);
    const member = addr(ctx, ctx.sender, 'member');
    mustBeAccrued(ctx, s);
    positive(shares, 'shares');
    const mine = own(s.shares, member) ?? 0;
    if (shares > mine) throw new Error('E_NOT_ENOUGH_SHARES: not enough shares');
    const honey = shares === s.totalShares
      ? s.stock
      : toSafe((BigInt(shares) * BigInt(s.stock)) / BigInt(s.totalShares));
    if (ctx.balanceOf(ctx.self, NECTAR) < honey) throw new Error('E_HIVE_SHORT: hive lacks the honey');
    const withdrawn = safeAdd(s.totalWithdrawn, honey);
    if (honey > 0) ctx.transfer(member, NECTAR, honey);
    put(s.shares, member, mine - shares);
    s.totalShares -= shares;
    s.stock -= honey;
    s.totalWithdrawn = withdrawn;
    ctx.emit('Withdrawn', { member, shares, honey });
    return honey;
  },
};

export const invariants = [
  {
    name: 'hive-backed',
    description: 'The hive holds at least as much NECTAR as its recorded stock.',
    check({ state, address }) {
      const held = own(own(state.balances, address), NECTAR) ?? 0;
      const stock = own(own(state.storage, address), 'stock') ?? 0;
      return Number.isSafeInteger(held) && Number.isSafeInteger(stock) && held >= stock;
    },
  },
  {
    name: 'shares-sum-to-total',
    description: 'Member shares add up exactly to totalShares, and the beekeeper holds none.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const shares = own(s, 'shares') ?? {};
      let sum = 0n;
      for (const k of Object.keys(shares)) {
        if (!Number.isSafeInteger(shares[k]) || shares[k] < 0) return false;
        sum += BigInt(shares[k]);
      }
      const keeper = own(s, 'beekeeper');
      if (keeper != null && (own(shares, keeper) ?? 0) > 0) return false;
      return sum === BigInt(own(s, 'totalShares') ?? 0);
    },
  },
  {
    name: 'honey-mass-balance',
    description: 'Every unit of honey is accounted for: deposited + yielded = stock + withdrawn.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const n = (k) => BigInt(own(s, k) ?? 0);
      return n('totalDeposited') + n('totalYielded') === n('stock') + n('totalWithdrawn');
    },
  },
  {
    name: 'no-orphan-honey-or-shares',
    description: 'Stock exists if and only if shares exist, so honey is never stranded and shares are never worthless by construction.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const stock = own(s, 'stock') ?? 0;
      const total = own(s, 'totalShares') ?? 0;
      return (stock > 0) === (total > 0);
    },
  },
  {
    name: 'founder-and-bloom-sane',
    description: 'A founder exists exactly once nectar has been deposited, the pending bloom reading stays in range, and no yield exists before the first accrual.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const founder = own(s, 'founder');
      const deposited = own(s, 'totalDeposited') ?? 0;
      const bloom = own(s, 'bloomBps') ?? 0;
      const yielded = own(s, 'totalYielded') ?? 0;
      const accruals = own(s, 'accruals') ?? 0;
      if ((founder === null) !== (deposited === 0)) return false;
      if (!Number.isSafeInteger(bloom) || bloom < 0 || bloom > MAX_BLOOM_BPS) return false;
      if (!Number.isSafeInteger(accruals) || accruals < 0) return false;
      if (accruals === 0 && yielded !== 0) return false;
      return true;
    },
  },
];

// Two beekeepers store nectar, the founder names a beekeeper, a strong bloom
// is logged, two epochs pass, yield is accrued, and one member withdraws.
export function normalUse(chain, address) {
  chain.fund('keeper-ada', NECTAR, 10000);
  chain.fund('keeper-ben', NECTAR, 6000);
  run(chain, address, 'keeper-ada', 'deposit', 8000);
  run(chain, address, 'keeper-ada', 'setBeekeeper', 'beekeeper-ida');
  run(chain, address, 'keeper-ben', 'deposit', 4000);
  run(chain, address, 'beekeeper-ida', 'logBloom', 120);
  chain.advance(2 * EPOCH + 3600);
  run(chain, address, 'keeper', 'accrue');
  run(chain, address, 'keeper-ben', 'withdraw', 1000);
}

// ---------------------------------------------------------------------------
// Internal helpers

function mustBeAccrued(ctx, s) {
  if (s.totalShares > 0 && ctx.now - s.lastAccrue >= EPOCH) throw new Error('E_ACCRUAL_DUE: yield is due: call accrue first');
}

function state(ctx, now) {
  const s = ctx.storage;
  const init = [['shares', {}], ['totalShares', 0], ['stock', 0], ['beekeeper', null], ['founder', null], ['bloomBps', 0], ['lastAccrue', now], ['totalDeposited', 0], ['totalWithdrawn', 0], ['totalYielded', 0], ['accruals', 0]];
  for (const [k, v] of init) if (!Object.hasOwn(s, k)) s[k] = (v !== null && typeof v === 'object') ? {} : v;
  return s;
}

function notSelf(ctx) {
  if (ctx.sender === ctx.self) throw new Error('E_SELF_CALL: the hive cannot call itself');
}

function addr(ctx, a, label) {
  if (typeof a !== 'string' || a.length === 0 || a.length > 64 || UNSAFE.has(a)) throw new Error(`E_BAD_ADDRESS: ${label} must be a valid address`);
  if (a === ctx.self) throw new Error(`E_ADDR_IS_SELF: ${label} cannot be the hive itself`);
  return a;
}

function put(map, key, value) {
  Object.defineProperty(map, String(key), { value, writable: true, enumerable: true, configurable: true });
}

function positive(n, label) {
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`E_BAD_AMOUNT: ${label} must be a positive safe integer`);
}

function toSafe(big) {
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('E_OVERFLOW: amount leaves the safe integer range');
  return Number(big);
}

function safeAdd(a, b) {
  const next = a + b;
  if (!Number.isSafeInteger(next)) throw new RangeError('E_OVERFLOW: amount leaves the safe integer range');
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
