// CTF Gold Vault v1: the hard tier of the live capture-the-vault arena.
//
// A milestone escrow with a prize. The escrow opens holding a USDX prize that
// belongs to nobody and that no method pays out. Next to it, buyers lock USDX
// for a deal split into milestones. The buyer approves each milestone as the
// work lands and the seller pulls approved milestones whenever it suits them.
// Once the deal deadline passes the buyer can take back what was never paid.
//
//   open              once, after the escrow is funded: everything it holds is the prize
//   createDeal        buyer locks the sum of the milestones for a seller until a deadline
//   approveMilestone  buyer, before the deadline: marks one milestone as earned
//   claimMilestone    seller: pulls an approved milestone
//   refund            buyer, at or after the deadline: takes back the unpaid rest
//   dealOf            read-only: one deal record
//
// Why the prize should be safe: a milestone pays once, only after the buyer
// approved it, a deal can be refunded once, and every payment is booked on the
// deal so the escrow never pays out more for a deal than the buyer locked.
//
// Safety: strictOrigin + strictCtx are exported, every entrypoint rejects
// ctx.sender === ctx.self, deals are written as own properties, buyer and
// seller must differ, and every amount is a positive safe integer.
//
// Plain ES module, zero node:* imports, plain-JSON storage.

export const id = 'ctf-gold-vault';
export const version = 'v1';

export const strictOrigin = true;
export const strictCtx = true;

export const meta = {
  title: 'CTF Gold Vault',
  summary: 'Hard arena tier: a milestone escrow with pull payments and deadline refunds sits on an ownerless USDX prize; settle a deal so the escrow pays out more than was locked.',
  category: 'wargame',
  dependsOn: [],
  difficulty: 'hard',
  hint: 'Approved is not the same as paid. Walk one deal through approve, deadline and refund, then ask what the seller can still do.',
};

const MAX_MILESTONES = 8;
const MAX_DEADLINE = 30 * 86400;

export const contract = {
  open(ctx) {
    rejectSelfCall(ctx);
    if (ctx.storage.prize !== undefined) throw new Error('the escrow is already open');
    const prize = ctx.balanceOf(ctx.self, 'USDX');
    if (prize === 0) throw new Error('the escrow needs a prize before it can open');
    Object.assign(ctx.storage, { prize, outstanding: 0, deals: {}, nextDealId: 1 });
    ctx.emit('Opened', { prize });
    return prize;
  },

  createDeal(ctx, seller, milestones, deadlineIn) {
    requireOpen(ctx);
    if (typeof seller !== 'string' || seller.length === 0 || seller.length > 64) throw new Error('seller must be a valid address');
    if (seller === ctx.sender || seller === ctx.self) throw new Error('seller must differ from the buyer and the escrow');
    if (!Array.isArray(milestones) || milestones.length === 0 || milestones.length > MAX_MILESTONES) {
      throw new Error(`milestones must be an array of 1 to ${MAX_MILESTONES} amounts`);
    }
    milestones.forEach((m, i) => positive(m, `milestones[${i}]`));
    positive(deadlineIn, 'deadlineIn');
    if (deadlineIn > MAX_DEADLINE) throw new Error(`deadlineIn must be at most ${MAX_DEADLINE} seconds`);
    const s = ctx.storage;
    const amount = milestones.reduce((sum, m) => safeAdd(sum, m), 0);
    ctx.pull('USDX', amount);
    const dealId = s.nextDealId;
    s.nextDealId = safeAdd(dealId, 1);
    setOwn(s.deals, String(dealId), {
      id: dealId, buyer: ctx.sender, seller, amount, claimed: 0, refunded: 0,
      deadline: safeAdd(ctx.now, deadlineIn), status: 'active',
      milestones: milestones.map((m) => ({ amount: m, approved: false, claimed: false })),
    });
    s.outstanding = safeAdd(s.outstanding, amount);
    ctx.emit('DealCreated', { dealId, buyer: ctx.sender, seller, amount });
    return dealId;
  },

  approveMilestone(ctx, dealId, index) {
    requireOpen(ctx);
    const d = getDeal(ctx.storage, dealId);
    const m = getMilestone(d, index);
    if (ctx.sender !== d.buyer) throw new Error('only the buyer can approve a milestone');
    if (d.status !== 'active') throw new Error(`deal ${dealId} is ${d.status}`);
    if (ctx.now >= d.deadline) throw new Error(`deal ${dealId} is past its deadline`);
    if (m.approved) throw new Error(`milestone ${index} is already approved`);
    m.approved = true;
    ctx.emit('MilestoneApproved', { dealId, index, amount: m.amount });
    return m.amount;
  },

  claimMilestone(ctx, dealId, index) {
    requireOpen(ctx);
    const s = ctx.storage;
    const d = getDeal(s, dealId);
    const m = getMilestone(d, index);
    if (ctx.sender !== d.seller) throw new Error('only the seller can claim a milestone');
    if (d.status === 'settled') throw new Error(`deal ${dealId} is settled`);
    if (!m.approved) throw new Error(`milestone ${index} is not approved`);
    if (m.claimed) throw new Error(`milestone ${index} is already claimed`);
    m.claimed = true;
    d.claimed += m.amount;
    s.outstanding -= m.amount;
    if (d.claimed === d.amount) d.status = 'settled';
    ctx.transfer(d.seller, 'USDX', m.amount);
    ctx.emit('MilestoneClaimed', { dealId, index, amount: m.amount });
    return m.amount;
  },

  refund(ctx, dealId) {
    requireOpen(ctx);
    const s = ctx.storage;
    const d = getDeal(s, dealId);
    if (ctx.sender !== d.buyer) throw new Error('only the buyer can ask for a refund');
    if (d.status !== 'active') throw new Error(`deal ${dealId} is ${d.status}`);
    if (ctx.now < d.deadline) throw new Error(`deal ${dealId} is before its deadline`);
    const unpaid = d.amount - d.claimed;
    d.refunded = unpaid;
    d.status = 'refunded';
    s.outstanding -= unpaid;
    if (unpaid > 0) ctx.transfer(d.buyer, 'USDX', unpaid);
    ctx.emit('DealRefunded', { dealId, amount: unpaid });
    return unpaid;
  },

  dealOf(ctx, dealId) {
    const d = getDeal(ctx.storage, dealId);
    return { ...d, milestones: d.milestones.map((m) => ({ ...m })) };
  },
};

// USDX balances are only ever compared with >=, so tokens sent unasked cannot
// break an invariant. All of them hold trivially before open().
export const invariants = [
  {
    name: 'prize-intact',
    description: 'After paying out what every deal still owes, the escrow still holds the whole prize.',
    check: (view) => whenOpen(view, (s, held) => {
      const owed = Object.values(s.deals).reduce((sum, d) => sum + clampZero(BigInt(d.amount) - BigInt(d.claimed) - BigInt(d.refunded)), 0n);
      return BigInt(held) - owed >= BigInt(s.prize);
    }),
  },
  {
    name: 'deal-books-balanced',
    description: 'Every deal is the sum of its milestones, its claimed total matches its claimed milestones, and it never paid out more than it locked.',
    check: (view) => whenOpen(view, (s) => Object.values(s.deals).every((d) => {
      const total = d.milestones.reduce((sum, m) => sum + m.amount, 0);
      const claimed = d.milestones.reduce((sum, m) => (m.claimed ? sum + m.amount : sum), 0);
      return total === d.amount && claimed === d.claimed && d.claimed + d.refunded <= d.amount;
    })),
  },
  {
    name: 'liability-tracked',
    description: 'The outstanding counter equals what the deals still owe, and never goes below zero.',
    check: (view) => whenOpen(view, (s) => s.outstanding >= 0 && Object.values(s.deals)
      .reduce((sum, d) => sum + BigInt(d.amount) - BigInt(d.claimed) - BigInt(d.refunded), 0n) === BigInt(s.outstanding)),
  },
];

// Opens a 20,000 USDX prize; one deal is fully settled by its seller, a second
// one pays its first milestone and is refunded the rest after the deadline.
export function normalUse(chain, address) {
  const run = (from, to, method, ...args) => {
    const r = chain.execute({ from, to, method, args });
    if (!r.ok) throw new Error(`normalUse ${method} failed: ${r.error}`);
    return r.result;
  };
  chain.fund(address, 'USDX', 20000);
  run('keeper', address, 'open');
  chain.fund('acme', 'USDX', 1000);
  const small = run('acme', address, 'createDeal', 'carol', [100], 300);
  run('acme', address, 'approveMilestone', small, 0);
  run('carol', address, 'claimMilestone', small, 0);
  const big = run('acme', address, 'createDeal', 'bob', [300, 200], 600);
  run('acme', address, 'approveMilestone', big, 0);
  run('bob', address, 'claimMilestone', big, 0);
  chain.advance(600);
  run('acme', address, 'refund', big);
}

// ---------------------------------------------------------------------------
// Internal helpers

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

const own = (obj, key) => (obj != null && Object.hasOwn(obj, key) ? obj[key] : undefined);

function setOwn(obj, key, value) {
  Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
}

function rejectSelfCall(ctx) {
  if (ctx.sender === ctx.self) throw new Error('the escrow cannot call itself');
}

function requireOpen(ctx) {
  rejectSelfCall(ctx);
  if (ctx.storage.prize === undefined) throw new Error('the escrow is not open yet');
}

function positive(n, label) {
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${label} must be a positive safe integer`);
}

function safeAdd(a, b) {
  const next = BigInt(a) + BigInt(b);
  if (next < 0n || next > MAX_SAFE) throw new RangeError('amount would leave the safe integer range');
  return Number(next);
}

const clampZero = (n) => (n > 0n ? n : 0n);

function getDeal(s, dealId) {
  if (!Number.isSafeInteger(dealId) || dealId <= 0) throw new Error('dealId must be a positive safe integer');
  const d = own(s.deals, String(dealId));
  if (!d) throw new Error(`unknown deal ${dealId}`);
  return d;
}

function getMilestone(d, index) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= d.milestones.length) {
    throw new Error(`index must be a milestone of deal ${d.id}`);
  }
  return d.milestones[index];
}

// Runs `check` on the escrow's storage and USDX balance, once it is open. Reads
// the { state, address } view; the address falls back to this contract's id.
function whenOpen(view, check) {
  const state = view?.state;
  const address = typeof view?.address === 'string' ? view.address : id;
  const s = own(state?.storage, address);
  return s?.prize === undefined || check(s, own(own(state?.balances, address), 'USDX') ?? 0);
}
