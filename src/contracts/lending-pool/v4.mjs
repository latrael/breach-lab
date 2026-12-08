// Lending Pool v4: lenders supply USDX, borrowers lock GOLDX and borrow USDX.
//
// v4 hardens v3 against a hostile price oracle. v3 read the price with
// ctx.call(oracle, 'price') inside limit(), and inside that call ctx.sender is
// the pool, so an oracle could ctx.pull() the pool's GOLDX (or USDX) and still
// return a valid price (break-lending-pool-v3-oracle-pull: a normal borrow()
// left 0 GOLDX behind 4000 recorded collateral). v4 snapshots the pool's GOLDX
// and USDX balances right before the oracle call and reverts the whole call
// if either balance went down across it, so nothing an oracle does during
// price() can move pool funds out. v4 also opts in to strictOrigin, so no
// contract address can originate a top-level transaction.
//
// v3 hardened v2 against self-addressed calls (supply/depositCollateral from
// the pool address grew the ledger with net-zero transfers); v4 keeps that
// noSelfCall guard on every entry point, and v3's exact BigInt accounting and
// own-property map writes.
//
// Hardening over v1: every ledger update is exact. v1 accumulated its
// running totals in float64, so near 2^53 the additions rounded and the
// totals silently froze while per-account entries kept moving (the merged
// break-defi-suite-v1 counterexample, which also pumped the spot oracle to
// reach that scale). v2 computes each new entry and total in BigInt and
// rejects any update whose result would leave the safe-integer range, so
// the totals always equal the sum of the entries, at any scale.
//
// The oracle's price(), the USDX value of one GOLDX scaled by 1e6, values
// collateral as floor(c * price / 1e6). A borrower may owe up to 50% of that
// value; above 75% anyone may liquidate by repaying the whole debt and taking
// all of the borrower's collateral. Per-account amounts live in the supplied,
// collateral and debt maps, with running totals beside them. Invalid calls
// throw, so the chain frame reverts them completely.
//
// Plain ES module, no dependencies, deterministic; runs in Node and the browser.

export const id = 'lending-pool';
export const version = 'v4';
export const strictOrigin = true;

const PRICE_SCALE = 1000000;
const BORROW_LIMIT = 50; // percent of collateral value
const LIQUIDATION_LIMIT = 75; // percent of collateral value

export const contract = {
  configure(ctx, oracle) {
    if (typeof oracle !== 'string' || oracle === '') throw new Error('oracle must be a non-empty string');
    if (own(ctx.storage, 'oracle') !== undefined) throw new Error('oracle is already configured');
    ctx.storage.oracle = oracle;
  },

  supply(ctx, amount) {
    positive(amount);
    noSelfCall(ctx, 'supply');
    ctx.pull('USDX', amount);
    add(ctx.storage, 'supplied', 'totalSupplied', ctx.sender, amount);
  },

  withdraw(ctx, amount) {
    positive(amount);
    noSelfCall(ctx, 'withdraw');
    if (amount > entry(ctx.storage, 'supplied', ctx.sender)) throw new Error('amount exceeds supplied USDX');
    if (amount > ctx.balanceOf(ctx.self, 'USDX')) throw new Error('pool lacks the USDX');
    ctx.transfer(ctx.sender, 'USDX', amount);
    add(ctx.storage, 'supplied', 'totalSupplied', ctx.sender, -amount);
  },

  depositCollateral(ctx, amount) {
    positive(amount);
    noSelfCall(ctx, 'depositCollateral');
    ctx.pull('GOLDX', amount);
    add(ctx.storage, 'collateral', 'totalCollateral', ctx.sender, amount);
  },

  withdrawCollateral(ctx, amount) {
    positive(amount);
    noSelfCall(ctx, 'withdrawCollateral');
    const collateral = entry(ctx.storage, 'collateral', ctx.sender);
    if (amount > collateral) throw new Error('amount exceeds deposited collateral');
    const debt = entry(ctx.storage, 'debt', ctx.sender);
    if (debt > 0 && debt > limit(ctx, collateral - amount, BORROW_LIMIT)) {
      throw new Error('remaining debt would exceed 50% of the remaining collateral value');
    }
    ctx.transfer(ctx.sender, 'GOLDX', amount);
    add(ctx.storage, 'collateral', 'totalCollateral', ctx.sender, -amount);
  },

  borrow(ctx, amount) {
    positive(amount);
    noSelfCall(ctx, 'borrow');
    const debt = entry(ctx.storage, 'debt', ctx.sender) + amount;
    if (debt > limit(ctx, entry(ctx.storage, 'collateral', ctx.sender), BORROW_LIMIT)) {
      throw new Error('debt would exceed 50% of the collateral value');
    }
    ctx.transfer(ctx.sender, 'USDX', amount);
    add(ctx.storage, 'debt', 'totalDebt', ctx.sender, amount);
  },

  repay(ctx, amount) {
    positive(amount);
    noSelfCall(ctx, 'repay');
    if (amount > entry(ctx.storage, 'debt', ctx.sender)) throw new Error('amount exceeds debt');
    ctx.pull('USDX', amount);
    add(ctx.storage, 'debt', 'totalDebt', ctx.sender, -amount);
  },

  liquidate(ctx, borrower) {
    noSelfCall(ctx, 'liquidate');
    if (typeof borrower !== 'string' || borrower === '') throw new Error('borrower must be a non-empty string');
    if (borrower === ctx.self) throw new Error('the pool cannot liquidate itself');
    const debt = entry(ctx.storage, 'debt', borrower);
    const collateral = entry(ctx.storage, 'collateral', borrower);
    if (!(debt > 0 && debt > limit(ctx, collateral, LIQUIDATION_LIMIT))) {
      throw new Error('borrower is not liquidatable');
    }
    ctx.pull('USDX', debt);
    ctx.transfer(ctx.sender, 'GOLDX', collateral);
    add(ctx.storage, 'debt', 'totalDebt', borrower, -debt);
    add(ctx.storage, 'collateral', 'totalCollateral', borrower, -collateral);
    return collateral;
  },
};

export const invariants = [
  {
    name: 'collateral-backed',
    description: 'The pool holds at least as much GOLDX as the total collateral it records.',
    check({ state, address }) {
      return balance(state, address, 'GOLDX') >= total(own(state.storage, address), 'totalCollateral');
    },
  },
  {
    name: 'debt-sums',
    description: 'The debts recorded per borrower add up to totalDebt.',
    check({ state, address }) {
      const s = own(state.storage, address);
      const sum = Object.values(own(s, 'debt') ?? {}).reduce((a, n) => a + n, 0);
      return sum === total(s, 'totalDebt');
    },
  },
  {
    name: 'cash-covers-supply',
    description: 'USDX held by the pool plus USDX lent out covers everything lenders supplied.',
    check({ state, address }) {
      const s = own(state.storage, address);
      return balance(state, address, 'USDX') + total(s, 'totalDebt') >= total(s, 'totalSupplied');
    },
  },
];

// Deploys a fixed-price oracle at '<address>-oracle' (1 GOLDX = 0.5 USDX) and
// runs a lender and a borrower through every non-liquidation method with
// chain.execute. Throws if any call fails; leaves an open, healthy loan.
export function normalUse(chain, address) {
  const oracle = `${address}-oracle`;
  chain.deploy(oracle, { price: () => 500000 });
  chain.fund('lender', 'USDX', 10000);
  chain.fund('borrower', 'GOLDX', 4000);
  run(chain, 'admin', address, 'configure', oracle);
  run(chain, 'lender', address, 'supply', 10000);
  run(chain, 'borrower', address, 'depositCollateral', 4000);
  run(chain, 'borrower', address, 'borrow', 1000);
  run(chain, 'borrower', address, 'repay', 400);
  run(chain, 'borrower', address, 'withdrawCollateral', 1000);
  run(chain, 'lender', address, 'withdraw', 5000);
}

// ---------------------------------------------------------------------------
// Internal helpers

function run(chain, from, to, method, ...args) {
  const r = chain.execute({ from, to, method, args });
  if (!r.ok) throw new Error(`normalUse ${method} failed: ${r.error}`);
  return r.result;
}

function positive(n) {
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('amount must be a positive integer');
}

// A call whose sender is the pool address moves value from the pool to itself:
// the token transfer is net zero but the ledger still moves, which is how v2's
// recorded supply outgrew its cash. Reject it at every entry point.
function noSelfCall(ctx, method) {
  if (ctx.sender === ctx.self) throw new Error(`${method} cannot be called by the pool itself`);
}

const own = (obj, key) => (obj != null && Object.hasOwn(obj, key) ? obj[key] : undefined);

const balance = (state, addr, token) => own(own(state.balances, addr), token) ?? 0;

const total = (s, key) => own(s, key) ?? 0;

const entry = (s, map, addr) => own(own(s, map), addr) ?? 0;

// Adds delta to map[addr] and to the matching total. Map keys are defined as
// own properties, so addresses such as '__proto__' are stored like any other.
function add(s, map, totalKey, addr, delta) {
  if (own(s, map) === undefined) s[map] = {};
  const nextEntry = BigInt(entry(s, map, addr)) + BigInt(delta);
  const nextTotal = BigInt(total(s, totalKey)) + BigInt(delta);
  if (
    nextEntry < 0n || nextEntry > BigInt(Number.MAX_SAFE_INTEGER) ||
    nextTotal < 0n || nextTotal > BigInt(Number.MAX_SAFE_INTEGER)
  ) {
    throw new Error('ledger update would leave the safe-integer range');
  }
  Object.defineProperty(s[map], addr, {
    value: Number(nextEntry), writable: true, enumerable: true, configurable: true,
  });
  s[totalKey] = Number(nextTotal);
}

// floor(floor(collateral * price / 1e6) * percent / 100), computed exactly.
function limit(ctx, collateral, percent) {
  const oracle = own(ctx.storage, 'oracle');
  if (oracle === undefined) throw new Error('no oracle configured');
  // The oracle runs with ctx.sender = the pool, so it could pull pool funds.
  // Snapshot both pool balances and revert if either drops across the call.
  const goldBefore = ctx.balanceOf(ctx.self, 'GOLDX');
  const usdBefore = ctx.balanceOf(ctx.self, 'USDX');
  const price = ctx.call(oracle, 'price');
  if (ctx.balanceOf(ctx.self, 'GOLDX') < goldBefore || ctx.balanceOf(ctx.self, 'USDX') < usdBefore) {
    throw new Error('oracle call reduced the pool balances');
  }
  if (!Number.isSafeInteger(price) || price <= 0) throw new Error('oracle price must be a positive integer');
  return Number((BigInt(collateral) * BigInt(price) / BigInt(PRICE_SCALE)) * BigInt(percent) / 100n);
}
