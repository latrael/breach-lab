// Grain Silo Coop v1: a deterministic farmers' cooperative silo with
// spoilage accounting. Members store WHEAT and receive silo shares; grain
// spoils a little every epoch (more when the coop's inspector logs a damp
// reading), and every member bears spoilage pro rata through the share price
// instead of the last member out eating the loss.
//
// Lifecycle:
//   - setInspector  the founding member (first depositor) names an inspector
//                   once; the inspector can never hold shares.
//   - deposit       a member stores WHEAT; shares = amount * totalShares / stock
//                   (1:1 for the first deposit). A deposit must mint >= 1 share.
//   - logMoisture   the inspector records a moisture reading (0..MAX_EXTRA_BPS
//                   of extra spoilage) that applies to the next assessment.
//   - assess        anyone, once at least one EPOCH has passed: spoils
//                   (BASE_SPOIL_BPS + moisture) per elapsed epoch of the stock,
//                   capped at the stock, and burns that grain from the silo.
//   - withdraw      a member redeems shares for floor(shares * stock / total);
//                   the last shares out take the whole remaining stock, so no
//                   grain is ever stranded without owners.
//   Spoilage must be assessed before any deposit or withdrawal once an epoch
//   is due, so nobody can enter just before a loss or exit just ahead of one.
//
// Safety:
//   - ctx.sender === ctx.self is refused everywhere; the silo can never be a
//     member or the inspector.
//   - Maps are read through Object.hasOwn and written with defineProperty;
//     '__proto__' / 'prototype' / 'constructor' are refused as addresses.
//   - Safe integers only; share maths uses BigInt and is range-checked.
//
// Storage (plain JSON):
//   { shares: {member: n}, totalShares, stock, inspector, founder,
//     moistureBps, lastAssess, totalDeposited, totalWithdrawn, totalSpoiled,
//     assessments: number }
//
// Plain ES module, no dependencies, deterministic; runs in Node and the browser.

export const id = 'grain-silo-coop';
export const version = 'v1';

export const meta = {
  title: 'Grain Silo Coop',
  summary: 'Farmers store WHEAT in a shared silo for pro-rata shares; per-epoch spoilage (raised by inspector moisture readings) is burned and borne by every member through the share price, with a mass balance that always closes.',
  category: 'cooperative',
  dependsOn: [],
};

const GRAIN = 'WHEAT';
const EPOCH = 7 * 86400;
const BASE_SPOIL_BPS = 25;      // 0.25% of stock per epoch
const MAX_EXTRA_BPS = 300;      // a damp reading can add up to 3% for one assessment
const MAX_EPOCHS_PER_ASSESS = 52;
const UNSAFE = new Set(['__proto__', 'prototype', 'constructor']);

export const contract = {
  deposit(ctx, amount) {
    notSelf(ctx);
    const s = state(ctx, ctx.now);
    const member = addr(ctx, ctx.sender, 'member');
    if (member === s.inspector) throw new Error('the inspector cannot hold shares');
    mustBeAssessed(ctx, s);
    positive(amount, 'amount');
    if (ctx.balanceOf(member, GRAIN) < amount) throw new Error('insufficient WHEAT');
    let minted;
    if (s.totalShares === 0) minted = amount;
    else minted = toSafe((BigInt(amount) * BigInt(s.totalShares)) / BigInt(s.stock));
    if (minted < 1) throw new Error('deposit too small to mint a share');
    const stock = safeAdd(s.stock, amount);
    const total = safeAdd(s.totalShares, minted);
    const deposited = safeAdd(s.totalDeposited, amount);
    const mine = safeAdd(own(s.shares, member) ?? 0, minted);
    ctx.pull(GRAIN, amount);
    put(s.shares, member, mine);
    s.stock = stock;
    s.totalShares = total;
    s.totalDeposited = deposited;
    if (s.founder === null) s.founder = member;
    ctx.emit('Stored', { member, amount, minted });
    return minted;
  },

  setInspector(ctx, inspector) {
    notSelf(ctx);
    const s = state(ctx, ctx.now);
    if (s.founder === null || ctx.sender !== s.founder) throw new Error('only the founding member can name the inspector');
    if (s.inspector !== null) throw new Error('inspector already named');
    const who = addr(ctx, inspector, 'inspector');
    if ((own(s.shares, who) ?? 0) > 0) throw new Error('a shareholder cannot be the inspector');
    s.inspector = who;
    ctx.emit('InspectorNamed', { inspector: who });
    return who;
  },

  logMoisture(ctx, extraBps) {
    notSelf(ctx);
    const s = state(ctx, ctx.now);
    if (s.inspector === null || ctx.sender !== s.inspector) throw new Error('only the inspector can log moisture');
    if (!Number.isSafeInteger(extraBps) || extraBps < 0 || extraBps > MAX_EXTRA_BPS) throw new Error(`extraBps must be 0..${MAX_EXTRA_BPS}`);
    s.moistureBps = extraBps;
    ctx.emit('MoistureLogged', { extraBps });
    return extraBps;
  },

  assess(ctx) {
    notSelf(ctx);
    const s = state(ctx, ctx.now);
    const epochs = Math.min(Math.floor((ctx.now - s.lastAssess) / EPOCH), MAX_EPOCHS_PER_ASSESS);
    if (epochs < 1) throw new Error('no epoch is due');
    const rate = BigInt(BASE_SPOIL_BPS * epochs + s.moistureBps);
    let spoiled = toSafe((BigInt(s.stock) * rate) / 10000n);
    if (spoiled > s.stock) spoiled = s.stock;
    if (spoiled > 0) {
      if (ctx.balanceOf(ctx.self, GRAIN) < spoiled) throw new Error('silo lacks the spoiled grain');
      ctx.burn(ctx.self, GRAIN, spoiled);
    }
    s.stock -= spoiled;
    s.totalSpoiled = safeAdd(s.totalSpoiled, spoiled);
    s.lastAssess = safeAdd(s.lastAssess, epochs * EPOCH);
    s.moistureBps = 0;
    s.assessments = safeAdd(s.assessments, 1);
    ctx.emit('Assessed', { epochs, spoiled, stock: s.stock });
    return spoiled;
  },

  withdraw(ctx, shares) {
    notSelf(ctx);
    const s = state(ctx, ctx.now);
    const member = addr(ctx, ctx.sender, 'member');
    mustBeAssessed(ctx, s);
    positive(shares, 'shares');
    const mine = own(s.shares, member) ?? 0;
    if (shares > mine) throw new Error('not enough shares');
    const grain = shares === s.totalShares
      ? s.stock
      : toSafe((BigInt(shares) * BigInt(s.stock)) / BigInt(s.totalShares));
    if (ctx.balanceOf(ctx.self, GRAIN) < grain) throw new Error('silo lacks the grain');
    const withdrawn = safeAdd(s.totalWithdrawn, grain);
    if (grain > 0) ctx.transfer(member, GRAIN, grain);
    put(s.shares, member, mine - shares);
    s.totalShares -= shares;
    s.stock -= grain;
    s.totalWithdrawn = withdrawn;
    ctx.emit('Withdrawn', { member, shares, grain });
    return grain;
  },
};

export const invariants = [
  {
    name: 'silo-backed',
    description: 'The silo holds at least as much WHEAT as its recorded stock.',
    check({ state, address }) {
      const held = own(own(state.balances, address), GRAIN) ?? 0;
      const stock = own(own(state.storage, address), 'stock') ?? 0;
      return Number.isSafeInteger(held) && Number.isSafeInteger(stock) && held >= stock;
    },
  },
  {
    name: 'shares-sum-to-total',
    description: 'Member shares add up exactly to totalShares, and the inspector holds none.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const shares = own(s, 'shares') ?? {};
      let sum = 0n;
      for (const k of Object.keys(shares)) {
        if (!Number.isSafeInteger(shares[k]) || shares[k] < 0) return false;
        sum += BigInt(shares[k]);
      }
      const insp = own(s, 'inspector');
      if (insp != null && (own(shares, insp) ?? 0) > 0) return false;
      return sum === BigInt(own(s, 'totalShares') ?? 0);
    },
  },
  {
    name: 'grain-mass-balance',
    description: 'Every grain stored is accounted for: deposited = stock + withdrawn + spoiled.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const n = (k) => BigInt(own(s, k) ?? 0);
      return n('totalDeposited') === n('stock') + n('totalWithdrawn') + n('totalSpoiled');
    },
  },
  {
    name: 'no-orphan-grain-or-shares',
    description: 'Stock exists if and only if shares exist, so grain is never stranded and shares are never worthless by construction.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const stock = own(s, 'stock') ?? 0;
      const total = own(s, 'totalShares') ?? 0;
      return (stock > 0) === (total > 0);
    },
  },
];

// Two farmers store grain, the founder names an inspector, a damp reading is
// logged, two epochs pass, spoilage is assessed, and one farmer withdraws.
export function normalUse(chain, address) {
  chain.fund('farmer-ada', GRAIN, 10000);
  chain.fund('farmer-ben', GRAIN, 6000);
  run(chain, address, 'farmer-ada', 'deposit', 8000);
  run(chain, address, 'farmer-ada', 'setInspector', 'inspector-ivo');
  run(chain, address, 'farmer-ben', 'deposit', 4000);
  run(chain, address, 'inspector-ivo', 'logMoisture', 120);
  chain.advance(2 * EPOCH + 3600);
  run(chain, address, 'keeper', 'assess');
  run(chain, address, 'farmer-ben', 'withdraw', 1000);
}

// ---------------------------------------------------------------------------
// Internal helpers

function mustBeAssessed(ctx, s) {
  if (s.totalShares > 0 && ctx.now - s.lastAssess >= EPOCH) throw new Error('spoilage is due: call assess first');
}

function state(ctx, now) {
  const s = ctx.storage;
  const init = [['shares', {}], ['totalShares', 0], ['stock', 0], ['inspector', null], ['founder', null], ['moistureBps', 0], ['lastAssess', now], ['totalDeposited', 0], ['totalWithdrawn', 0], ['totalSpoiled', 0], ['assessments', 0]];
  for (const [k, v] of init) if (!Object.hasOwn(s, k)) s[k] = (v !== null && typeof v === 'object') ? {} : v;
  return s;
}

function notSelf(ctx) {
  if (ctx.sender === ctx.self) throw new Error('the silo cannot call itself');
}

function addr(ctx, a, label) {
  if (typeof a !== 'string' || a.length === 0 || a.length > 64 || UNSAFE.has(a)) throw new Error(`${label} must be a valid address`);
  if (a === ctx.self) throw new Error(`${label} cannot be the silo itself`);
  return a;
}

function put(map, key, value) {
  Object.defineProperty(map, String(key), { value, writable: true, enumerable: true, configurable: true });
}

function positive(n, label) {
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${label} must be a positive safe integer`);
}

function toSafe(big) {
  if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError('amount leaves the safe integer range');
  return Number(big);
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
