// Wargame Vault v2: hardened target of the live capture-the-vault game.
//
// v2 closes the three root causes of
// exploits/break-wargame-vault-v1-amm-callback-redeposit.mjs and enables
// strictOrigin and strictCtx:
//   1. Reentrancy lock: deposit, depositGold, withdraw (and mark) take a lock
//      held for the whole call, so code the vault calls out to (amm-swap) can
//      never re-enter a state-mutating method.
//   2. Balance preservation: around the external amm-swap call the vault's USDX
//      balance must not fall (the swap may only add USDX, never pull it out).
//   3. Non-positive deltas: shares are only issued for a strictly positive
//      credited amount, so a negative or zero delta reverts instead of
//      minting or burning shares.
// Everything else (share maths, toll, prize, invariants, normalUse) is v1.
//
// Original v1 description follows.
// ----------------------------------------------------------------------
// Wargame Vault v1: the target of the live capture-the-vault game.
//
// The vault opens with a prize (100,000 USDX on the public daemon) that belongs
// to nobody: it backs shares no account holds, and no method pays it out. Players
// deposit next to it and share one pool with it. To capture the vault, make the
// pool pay out more than the players own. There is no planted bug; the attack
// surface is ordinary share maths, rounding and a call into amm-swap.
//
//   open        once, after the vault is funded: everything it holds is the prize
//   deposit     USDX in, shares out
//   depositGold GOLDX in, sold on amm-swap; shares for the USDX that arrives
//   withdraw    shares in, USDX out, less a 1% toll that stays in the pool
//   mark        anyone, usually the keeper: records the share price as a new floor
//
// Why the prize should be safe: every division rounds in the pool's favour and
// the toll stays behind, so the share price starts at 1 and can only rise.
//
// Nobody owns the vault because the daemon does not check who a sender is: an
// admin could be played by any visitor. `assets` is counted here rather than read
// from the balance, so tokens sent in unasked cannot move the share price.
//
// Plain ES module, deterministic; runs in Node and the browser.

import { contract as ammSwap } from '../amm-swap/v3.mjs';

export const id = 'wargame-vault';
export const version = 'v2';

// v2 hardening: reject spoofed origins and revoke the call context on exit.
export const strictOrigin = true;
export const strictCtx = true;

export const meta = {
  title: 'Wargame Vault',
  summary: 'Hardened v2 of the live capture-the-vault target (reentrancy lock, balance-preserving swap, positive-delta share issue): an ownerless USDX prize shares one pool with player deposits, and whoever gets any of it out wins.',
  category: 'wargame',
  dependsOn: ['amm-swap'],
};

export const contract = {
  open(ctx) {
    rejectSelfCall(ctx);
    if (ctx.storage.prize !== undefined) throw new Error('the vault is already open');
    const prize = ctx.balanceOf(ctx.self, 'USDX');
    if (prize === 0) throw new Error('the vault needs a prize before it can open');
    Object.assign(ctx.storage, { prize, assets: prize, totalShares: prize, shares: {}, floor: { assets: prize, totalShares: prize } });
    return prize;
  },

  deposit(ctx, amount) {
    requireOpen(ctx);
    positive(amount, 'amount');
    return locked(ctx, () => {
      ctx.pull('USDX', amount);
      return issueShares(ctx, amount);
    });
  },

  depositGold(ctx, amount, minUSDX) {
    requireOpen(ctx);
    positive(amount, 'amount');
    return locked(ctx, () => {
      ctx.pull('GOLDX', amount);
      // Credit what arrived, not what the pool says it paid.
      const before = ctx.balanceOf(ctx.self, 'USDX');
      ctx.call('amm-swap', 'swap', 'GOLDX', amount, minUSDX);
      const after = ctx.balanceOf(ctx.self, 'USDX');
      // Balance preservation: the external call may only add USDX, never take it.
      if (after < before) throw new Error('amm-swap reduced the vault USDX balance');
      const credited = after - before;
      // Non-positive credited deltas never reach share issuance.
      if (credited <= 0) throw new Error('amm-swap credited no USDX');
      return issueShares(ctx, credited);
    });
  },

  withdraw(ctx, shares) {
    requireOpen(ctx);
    positive(shares, 'shares');
    return locked(ctx, () => doWithdraw(ctx, shares));
  },

  mark(ctx) {
    requireOpen(ctx);
    if (ctx.storage.entered === true) throw new Error('the vault is busy');
    const { assets, totalShares } = ctx.storage;
    // Never lower the floor: that would erase the evidence of an exploit.
    if (!priceHolds(ctx.storage)) throw new Error('the share price is below its floor');
    ctx.storage.floor = { assets, totalShares };
    return ctx.storage.floor;
  },
};

function doWithdraw(ctx, shares) {
    const s = ctx.storage;
    const held = own(s.shares, ctx.sender) ?? 0;
    if (shares > held) throw new Error(`cannot withdraw ${shares} shares, ${ctx.sender} holds ${held}`);
    const paid = mulDiv(mulDiv(shares, s.assets, s.totalShares), 99, 100);
    if (paid === 0) throw new Error('these shares are worth less than the toll');
    setOwn(s.shares, ctx.sender, held - shares);
    s.totalShares -= shares;
    s.assets -= paid;
    ctx.transfer(ctx.sender, 'USDX', paid);
    return paid;
}

// Reentrancy lock held for the whole state-mutating call; released on exit.
function locked(ctx, fn) {
  const s = ctx.storage;
  if (s.entered === true) throw new Error('reentrant call rejected');
  s.entered = true;
  try {
    return fn();
  } finally {
    s.entered = false;
  }
}

// Balances are only ever compared with >=, so sending the vault tokens it did not
// ask for cannot break an invariant. All of them hold trivially before open().
export const invariants = [
  {
    name: 'prize-intact',
    description: 'After paying every player what their shares are worth, the vault still holds the whole prize.',
    check: ({ state, address }) => whenOpen(state, address, (s, held) => {
      const owed = (BigInt(s.totalShares - s.prize) * BigInt(s.assets)) / BigInt(s.totalShares);
      return BigInt(held) - owed >= BigInt(s.prize);
    }),
  },
  {
    name: 'assets-backed',
    description: 'The vault holds at least the USDX its books say is in the pool.',
    check: ({ state, address }) => whenOpen(state, address, (s, held) => held >= s.assets),
  },
  {
    name: 'shares-add-up',
    description: 'The prize shares plus every player\'s shares equal the total share supply.',
    check: ({ state, address }) => whenOpen(state, address, (s) =>
      Object.values(s.shares).reduce((sum, n) => sum + BigInt(n), BigInt(s.prize)) === BigInt(s.totalShares)),
  },
  {
    name: 'share-price-never-falls',
    description: 'One share is never worth less than at the last recorded price floor.',
    check: ({ state, address }) => whenOpen(state, address, priceHolds),
  },
];

export function normalUse(chain, address) {
  const run = (from, to, method, ...args) => {
    const r = chain.execute({ from, to, method, args });
    if (!r.ok) throw new Error(`normalUse ${method} failed: ${r.error}`);
    return r.result;
  };
  chain.deploy('amm-swap', ammSwap);
  chain.fund('maker', 'USDX', 50000);
  chain.fund('maker', 'GOLDX', 50000);
  run('maker', 'amm-swap', 'addLiquidity', 50000, 50000);

  chain.fund(address, 'USDX', 100000);
  run('keeper', address, 'open');
  chain.fund('alice', 'USDX', 5000);
  chain.fund('bob', 'GOLDX', 5000);
  const shares = run('alice', address, 'deposit', 5000);
  run('bob', address, 'depositGold', 5000, 4000);
  run('alice', address, 'withdraw', shares);
  run('keeper', address, 'mark');
}

// ---------------------------------------------------------------------------
// Internal helpers

const own = (obj, key) => (obj != null && Object.hasOwn(obj, key) ? obj[key] : undefined);

// A plain assignment to '__proto__' would be lost, and any player may pick that name.
function setOwn(obj, key, value) {
  Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
}

function rejectSelfCall(ctx) {
  if (ctx.sender === ctx.self) throw new Error('the vault cannot call itself');
}

function requireOpen(ctx) {
  rejectSelfCall(ctx);
  if (ctx.storage.prize === undefined) throw new Error('the vault is not open yet');
}

function positive(n, label) {
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${label} must be a positive safe integer`);
}

// Rounds down. Results stay safe integers: no share is worth less than 1 USDX, so
// shares never outnumber assets, and the vault's own balance covers those.
const mulDiv = (a, b, c) => Number((BigInt(a) * BigInt(b)) / BigInt(c));

function issueShares(ctx, amount) {
  const s = ctx.storage;
  positive(amount, 'credited amount');
  const minted = mulDiv(amount, s.totalShares, s.assets);
  if (minted === 0) throw new Error('the deposit is too small to buy a share');
  setOwn(s.shares, ctx.sender, (own(s.shares, ctx.sender) ?? 0) + minted);
  s.totalShares += minted;
  s.assets += amount;
  return minted;
}

// Cross-multiplied, so the comparison is exact.
function priceHolds({ assets, totalShares, floor }) {
  return BigInt(assets) * BigInt(floor.totalShares) >= BigInt(floor.assets) * BigInt(totalShares);
}

// Runs `check` on the vault's storage and USDX balance, once it is open.
function whenOpen(state, address, check) {
  const s = own(state.storage, address);
  return s?.prize === undefined || check(s, own(own(state.balances, address), 'USDX') ?? 0);
}
