// CTF Bronze Vault v1: the easy tier of the live capture-the-vault arena.
//
// A USDX share vault opens with a prize that belongs to nobody: it backs prize
// shares no account holds, and no method pays them out. Players deposit next to
// it and redeem from the same pool. Shares carry three extra decimals
// (SHARE_SCALE), so one USDX buys about 1,000 shares and a holder can redeem a
// part of a USDX worth of shares.
//
//   open           once, after the vault is funded: everything it holds is the prize
//   deposit        USDX in, shares out, rounded down
//   redeem         shares in, USDX out, less a 0.3% exit fee that stays in the pool
//   previewRedeem  read-only: what redeem would pay for a share amount right now
//   sharesOf       read-only: shares held by an account
//
// Why the prize should be safe: the exit fee stays behind, so the share price
// starts at 1/SHARE_SCALE USDX and should only rise. `assets` is counted here
// rather than read from the balance, so a donation cannot move the share price.
//
// Safety: strictOrigin + strictCtx are exported, every entrypoint rejects
// ctx.sender === ctx.self, and per-account records are written as own
// properties so an address like '__proto__' cannot reach the prototype.
//
// Plain ES module, zero node:* imports, plain-JSON storage.

export const id = 'ctf-bronze-vault';
export const version = 'v1';

export const strictOrigin = true;
export const strictCtx = true;

export const meta = {
  title: 'CTF Bronze Vault',
  summary: 'Easy arena tier: a prize-backed USDX share vault with fine-grained shares and a small exit fee; make the pool pay out more than the players own.',
  category: 'wargame',
  dependsOn: [],
  difficulty: 'easy',
  hint: 'Compare how many decimals a share has with how many a USDX has, then look at which way each conversion rounds and what the fee is on the smallest redemption.',
};

const SHARE_SCALE = 1000;
const FEE_BPS = 30;
const BPS = 10000;

export const contract = {
  open(ctx) {
    rejectSelfCall(ctx);
    if (ctx.storage.prize !== undefined) throw new Error('the vault is already open');
    const prize = ctx.balanceOf(ctx.self, 'USDX');
    if (prize === 0) throw new Error('the vault needs a prize before it can open');
    const prizeShares = prize * SHARE_SCALE;
    positive(prizeShares, 'prize shares');
    Object.assign(ctx.storage, { prize, prizeShares, assets: prize, totalShares: prizeShares, shares: {}, feesKept: 0 });
    ctx.emit('Opened', { prize, prizeShares });
    return prize;
  },

  deposit(ctx, amount) {
    requireOpen(ctx);
    positive(amount, 'amount');
    const s = ctx.storage;
    const minted = mulDivDown(amount, s.totalShares, s.assets);
    if (minted === 0) throw new Error('the deposit is too small to buy a share');
    ctx.pull('USDX', amount);
    setOwn(s.shares, ctx.sender, safeAdd(own(s.shares, ctx.sender) ?? 0, minted));
    s.totalShares = safeAdd(s.totalShares, minted);
    s.assets = safeAdd(s.assets, amount);
    ctx.emit('Deposit', { account: ctx.sender, amount, shares: minted });
    return minted;
  },

  redeem(ctx, shares) {
    requireOpen(ctx);
    positive(shares, 'shares');
    const s = ctx.storage;
    const held = own(s.shares, ctx.sender) ?? 0;
    if (shares > held) throw new Error(`cannot redeem ${shares} shares, ${ctx.sender} holds ${held}`);
    const { gross, fee, paid } = quote(s, shares);
    if (paid === 0) throw new Error('these shares are worth less than the exit fee');
    setOwn(s.shares, ctx.sender, held - shares);
    s.totalShares -= shares;
    s.assets -= paid;
    s.feesKept = safeAdd(s.feesKept, fee);
    ctx.transfer(ctx.sender, 'USDX', paid);
    ctx.emit('Redeem', { account: ctx.sender, shares, gross, fee, paid });
    return paid;
  },

  previewRedeem(ctx, shares) {
    requireOpen(ctx);
    positive(shares, 'shares');
    return quote(ctx.storage, shares);
  },

  sharesOf(ctx, account) {
    if (typeof account !== 'string' || account.length === 0) throw new Error('account must be a non-empty string');
    return own(ctx.storage.shares, account) ?? 0;
  },
};

// Balances are only ever compared with >=, so sending the vault tokens it did not
// ask for cannot break an invariant. All of them hold trivially before open().
export const invariants = [
  {
    name: 'prize-intact',
    description: 'After paying every player what their shares are worth, the vault still holds the whole prize.',
    check: (view) => whenOpen(view, (s, held) => {
      const owed = (BigInt(s.totalShares - s.prizeShares) * BigInt(s.assets)) / BigInt(s.totalShares);
      return BigInt(held) - owed >= BigInt(s.prize);
    }),
  },
  {
    name: 'assets-backed',
    description: 'The vault holds at least the USDX its books say is in the pool.',
    check: (view) => whenOpen(view, (s, held) => held >= s.assets),
  },
  {
    name: 'shares-add-up',
    description: 'The prize shares plus every player\'s shares equal the total share supply.',
    check: (view) => whenOpen(view, (s) =>
      Object.values(s.shares).reduce((sum, n) => sum + BigInt(n), BigInt(s.prizeShares)) === BigInt(s.totalShares)),
  },
];

// Opens a 10,000 USDX prize, then one player deposits and redeems half, and a
// second player deposits.
export function normalUse(chain, address) {
  const run = (from, to, method, ...args) => {
    const r = chain.execute({ from, to, method, args });
    if (!r.ok) throw new Error(`normalUse ${method} failed: ${r.error}`);
    return r.result;
  };
  chain.fund(address, 'USDX', 10000);
  run('keeper', address, 'open');
  chain.fund('alice', 'USDX', 2000);
  chain.fund('bob', 'USDX', 1000);
  const shares = run('alice', address, 'deposit', 2000);
  run('alice', address, 'previewRedeem', shares / 2);
  run('alice', address, 'redeem', shares / 2);
  run('bob', address, 'deposit', 1000);
}

// ---------------------------------------------------------------------------
// Internal helpers

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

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

function safeAdd(a, b) {
  const next = BigInt(a) + BigInt(b);
  if (next < 0n || next > MAX_SAFE) throw new RangeError('amount would leave the safe integer range');
  return Number(next);
}

const mulDivDown = (a, b, c) => Number((BigInt(a) * BigInt(b)) / BigInt(c));

// Redemptions round to the next whole USDX so a holder is never short-changed
// by dust; the exit fee is taken from that gross amount.
function quote(s, shares) {
  const num = BigInt(shares) * BigInt(s.assets);
  const den = BigInt(s.totalShares);
  const gross = Number((num + den - 1n) / den);
  const fee = Number((BigInt(gross) * BigInt(FEE_BPS)) / BigInt(BPS));
  return { gross, fee, paid: gross - fee };
}

// Runs `check` on the vault's storage and USDX balance, once it is open. Reads
// the { state, address } view; the address falls back to this contract's id.
function whenOpen(view, check) {
  const state = view?.state;
  const address = typeof view?.address === 'string' ? view.address : id;
  const s = own(state?.storage, address);
  return s?.prize === undefined || check(s, own(own(state?.balances, address), 'USDX') ?? 0);
}
