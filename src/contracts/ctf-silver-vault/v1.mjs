// CTF Silver Vault v1: the medium tier of the live capture-the-vault arena.
//
// A GOLDX order book with a prize. The book opens holding a GOLDX prize that
// belongs to nobody and that no method pays out. Next to it, makers escrow
// GOLDX in time-limited sell orders priced in USDX; takers fill them in part or
// in full before they expire, paying the maker directly through the book.
//
//   open        once, after the book is funded: every GOLDX it holds is the prize
//   placeOrder  maker escrows GOLDX at a USDX price for `ttl` seconds
//   fill        taker buys up to the unfilled amount of a live order
//   cancel      maker takes back the unfilled part of an open order
//   sweep       anyone, after expiry: returns the unfilled part to the maker
//   orderOf     read-only: one order record
//
// Why the prize should be safe: the book only ever hands out GOLDX that a maker
// escrowed, an order can never be filled past its amount or after its expiry,
// and the unfilled amount is kept on every order so the history shows how much
// was left when it closed.
//
// Safety: strictOrigin + strictCtx are exported, every entrypoint rejects
// ctx.sender === ctx.self, orders are written as own properties, and every
// amount is a positive safe integer with USDX costs range-checked in BigInt.
//
// Plain ES module, zero node:* imports, plain-JSON storage.

export const id = 'ctf-silver-vault';
export const version = 'v1';

export const strictOrigin = true;
export const strictCtx = true;

export const meta = {
  title: 'CTF Silver Vault',
  summary: 'Medium arena tier: a GOLDX order book with time-limited sell orders sits on an ownerless GOLDX prize; get the book to hand out GOLDX nobody escrowed.',
  category: 'wargame',
  dependsOn: [],
  difficulty: 'medium',
  hint: 'An order can end three ways: filled, cancelled or expired. Check which of them each method actually looks at before it moves GOLDX.',
};

const MAX_TTL = 86400;

export const contract = {
  open(ctx) {
    rejectSelfCall(ctx);
    if (ctx.storage.prize !== undefined) throw new Error('the book is already open');
    const prize = ctx.balanceOf(ctx.self, 'GOLDX');
    if (prize === 0) throw new Error('the book needs a prize before it can open');
    Object.assign(ctx.storage, { prize, escrowed: 0, orders: {}, nextOrderId: 1 });
    ctx.emit('Opened', { prize });
    return prize;
  },

  placeOrder(ctx, amount, price, ttl) {
    requireOpen(ctx);
    positive(amount, 'amount');
    positive(price, 'price');
    positive(ttl, 'ttl');
    if (ttl > MAX_TTL) throw new Error(`ttl must be at most ${MAX_TTL} seconds`);
    const s = ctx.storage;
    ctx.pull('GOLDX', amount);
    const orderId = s.nextOrderId;
    s.nextOrderId = safeAdd(orderId, 1);
    setOwn(s.orders, String(orderId), {
      id: orderId, maker: ctx.sender, amount, price, remaining: amount, filled: 0,
      expiry: safeAdd(ctx.now, ttl), status: 'open',
    });
    s.escrowed = safeAdd(s.escrowed, amount);
    ctx.emit('OrderPlaced', { orderId, maker: ctx.sender, amount, price, ttl });
    return orderId;
  },

  fill(ctx, orderId, qty) {
    requireOpen(ctx);
    const s = ctx.storage;
    const o = getOrder(s, orderId);
    positive(qty, 'qty');
    if (ctx.sender === o.maker) throw new Error('a maker cannot fill their own order');
    if (ctx.now >= o.expiry) throw new Error(`order ${orderId} has expired`);
    if (o.remaining === 0) throw new Error(`order ${orderId} is fully filled`);
    if (qty > o.remaining) throw new Error(`order ${orderId} has only ${o.remaining} GOLDX left`);
    const cost = safeMul(qty, o.price);
    ctx.pull('USDX', cost);
    ctx.transfer(o.maker, 'USDX', cost);
    ctx.transfer(ctx.sender, 'GOLDX', qty);
    o.remaining -= qty;
    o.filled += qty;
    s.escrowed -= qty;
    if (o.remaining === 0) o.status = 'filled';
    ctx.emit('OrderFilled', { orderId, taker: ctx.sender, qty, cost });
    return { qty, cost };
  },

  cancel(ctx, orderId) {
    requireOpen(ctx);
    const s = ctx.storage;
    const o = getOrder(s, orderId);
    if (ctx.sender !== o.maker) throw new Error('only the maker can cancel an order');
    if (o.status !== 'open') throw new Error(`order ${orderId} is ${o.status}`);
    // `remaining` stays on the record so the history shows what was unfilled.
    ctx.transfer(o.maker, 'GOLDX', o.remaining);
    s.escrowed -= o.remaining;
    o.status = 'cancelled';
    ctx.emit('OrderCancelled', { orderId, refunded: o.remaining });
    return o.remaining;
  },

  sweep(ctx, orderId) {
    requireOpen(ctx);
    const s = ctx.storage;
    const o = getOrder(s, orderId);
    if (o.status !== 'open') throw new Error(`order ${orderId} is ${o.status}`);
    if (ctx.now < o.expiry) throw new Error(`order ${orderId} is still live`);
    ctx.transfer(o.maker, 'GOLDX', o.remaining);
    s.escrowed -= o.remaining;
    o.status = 'expired';
    ctx.emit('OrderExpired', { orderId, refunded: o.remaining });
    return o.remaining;
  },

  orderOf(ctx, orderId) {
    return { ...getOrder(ctx.storage, orderId) };
  },
};

// GOLDX balances are only ever compared with >=, so tokens sent unasked cannot
// break an invariant. All of them hold trivially before open().
export const invariants = [
  {
    name: 'prize-intact',
    description: 'After returning every open order\'s unfilled GOLDX, the book still holds the whole prize.',
    check: (view) => whenOpen(view, (s, held) => BigInt(held) - openEscrow(s) >= BigInt(s.prize)),
  },
  {
    name: 'escrow-matches-open-orders',
    description: 'The escrow counter equals the unfilled GOLDX of the orders that are still open.',
    check: (view) => whenOpen(view, (s) => BigInt(s.escrowed) === openEscrow(s)),
  },
  {
    name: 'fills-add-up',
    description: 'Every order\'s filled plus unfilled GOLDX equals its amount, and its status is a known one.',
    check: (view) => whenOpen(view, (s) => Object.values(s.orders).every((o) =>
      STATUSES.has(o.status) && o.remaining >= 0 && o.filled >= 0 && o.filled + o.remaining === o.amount)),
  },
];

// Opens a 5,000 GOLDX prize; one order is part-filled then cancelled, a second
// one expires and is swept back to its maker.
export function normalUse(chain, address) {
  const run = (from, to, method, ...args) => {
    const r = chain.execute({ from, to, method, args });
    if (!r.ok) throw new Error(`normalUse ${method} failed: ${r.error}`);
    return r.result;
  };
  chain.fund(address, 'GOLDX', 5000);
  run('keeper', address, 'open');
  chain.fund('alice', 'GOLDX', 300);
  chain.fund('bob', 'USDX', 1000);
  const first = run('alice', address, 'placeOrder', 200, 2, 600);
  run('bob', address, 'fill', first, 150);
  const second = run('alice', address, 'placeOrder', 100, 3, 60);
  run('alice', address, 'cancel', first);
  chain.advance(120);
  run('keeper', address, 'sweep', second);
}

// ---------------------------------------------------------------------------
// Internal helpers

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const STATUSES = new Set(['open', 'filled', 'cancelled', 'expired']);

const own = (obj, key) => (obj != null && Object.hasOwn(obj, key) ? obj[key] : undefined);

function setOwn(obj, key, value) {
  Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
}

function rejectSelfCall(ctx) {
  if (ctx.sender === ctx.self) throw new Error('the book cannot call itself');
}

function requireOpen(ctx) {
  rejectSelfCall(ctx);
  if (ctx.storage.prize === undefined) throw new Error('the book is not open yet');
}

function positive(n, label) {
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${label} must be a positive safe integer`);
}

function safeAdd(a, b) {
  const next = BigInt(a) + BigInt(b);
  if (next < 0n || next > MAX_SAFE) throw new RangeError('amount would leave the safe integer range');
  return Number(next);
}

function safeMul(a, b) {
  const next = BigInt(a) * BigInt(b);
  if (next > MAX_SAFE) throw new RangeError('cost would leave the safe integer range');
  return Number(next);
}

function getOrder(s, orderId) {
  if (!Number.isSafeInteger(orderId) || orderId <= 0) throw new Error('orderId must be a positive safe integer');
  const o = own(s.orders, String(orderId));
  if (!o) throw new Error(`unknown order ${orderId}`);
  return o;
}

function openEscrow(s) {
  return Object.values(s.orders).reduce((sum, o) => (o.status === 'open' ? sum + BigInt(o.remaining) : sum), 0n);
}

// Runs `check` on the book's storage and GOLDX balance, once it is open. Reads
// the { state, address } view; the address falls back to this contract's id.
function whenOpen(view, check) {
  const state = view?.state;
  const address = typeof view?.address === 'string' ? view.address : id;
  const s = own(state?.storage, address);
  return s?.prize === undefined || check(s, own(own(state?.balances, address), 'GOLDX') ?? 0);
}
