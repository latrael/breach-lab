// Harberger Registry v2: a Harberger-taxed asset registry.
//
// Every asset has a self-assessed price set by its owner. Ownership is
// permanent ONLY while the owner keeps paying tax: tax accrues continuously
// at 5% of the self-assessed value per year, is settled out of a bond the
// owner posts (10% of the value), and anyone may buy the asset at any time
// for exactly its self-assessed price.
//
// v2 closes exploits/break-harberger-registry-v1-force-feed.mjs. v1's
// 'pool-solvency' demanded held === totalBonds + (collectedTax -
// withdrawnTax) exactly, which assumes USDX only ever arrives through the
// registry's own methods. But the registry cannot refuse a plain transfer:
// the engine credits the recipient without running any of its code. After
// an honest normalUse() (3200 USDX of bonds, tax pool fully withdrawn) a
// helper sent 250 USDX, the registry held 3450 against 3200 owed, and the
// equality failed although no asset, bond or tax entry had changed.
// What v2 changes:
//   - 'pool-solvency' keeps its name and now checks solvency: the registry
//     holds AT LEAST the active bonds plus the unwithdrawn tax, and neither
//     part is negative. A donation only adds USDX, so it can no longer
//     falsify the check, while any USDX lost from what is owed still fails.
//   - Exactness stays on the numbers only the registry writes: the three
//     ledger invariants below are unchanged and still demand equality.
//   - sweepSurplus(token) lets the steward take out what nobody is owed
//     (USDX above bonds plus unwithdrawn tax, or the whole balance of any
//     other token), so force-fed funds are not stuck. It never touches a
//     bond or the tax pool, so the books stay exact.
//   - strictOrigin and strictCtx are exported; the registry makes no
//     ctx.call, so no v1 flow changes because of them.
// Kept: every v1 method, rule, error message, event, the storage layout and
// normalUse(); v1.mjs and the exploit are untouched. Known limit: a surplus
// is by design no longer an invariant failure; it shows up instead as the
// amount sweepSurplus() can move.
//
// Lifecycle of one asset (USDX):
//   1. register   anyone registers an asset with a self-assessed value and
//                 posts a bond of 10% of the value. The first registrant
//                 becomes the steward who may withdraw collected tax.
//   2. topUp      anyone (usually the owner) tops up the bond.
//   3. payTax     the owner settles accrued tax out of the bond.
//   4. setPrice   the owner re-prices the asset; accrued tax is settled
//                 first and the bond is re-sized to 10% of the new value
//                 (the owner tops up the difference, or is refunded it).
//   5. buy        anyone except the owner buys the asset for its exact
//                 self-assessed price: the seller is paid price minus tax
//                 due, the tax due goes to the tax pool, the seller's old
//                 bond is refunded, and the buyer posts a fresh bond.
//   6. foreclose  when accrued tax exceeds the bond, anyone may foreclose:
//                 the buyer pays price plus a fresh bond, the seller keeps
//                 max(0, price - tax due), and the whole old bond plus the
//                 tax due (capped at the price) goes to the tax pool.
//   7. withdrawTax the steward withdraws collected tax from the pool.
//   8. sweepSurplus (v2) the steward takes out tokens that reached the
//                 registry without a registry call; bonds and tax stay.
//
// The tax rate and the bond size make the registry self-enforcing: an owner
// who under-prices an asset invites a cheap buyout; an owner who
// over-prices it pays tax on the inflated value; an owner who stops paying
// tax loses the asset to foreclosure.
//
// Safety:
//   - ctx.sender === ctx.self is rejected on every mutating entrypoint, and
//     the registry's own address can never own an asset (a self-owned asset
//     would let the contract buy from itself and credit unbacked funds).
//   - All maps are read through Object.hasOwn and written with
//     defineProperty; '__proto__', 'prototype' and 'constructor' are refused
//     as addresses, so inherited Object.prototype keys never resolve to data.
//   - Tax is computed with BigInt and floored, so no float rounding can
//     mint or lose a unit; every sum is range-checked as a safe integer.
//
// Storage is plain JSON only:
//   {
//     steward: string|null,
//     assets: { [id]: { owner, value, bond, lastSettledAt, taxPaid,
//                       sellerProceeds, status: 'active', foreclosed: bool } },
//     nextAssetId: number,
//     collectedTax: number, withdrawnTax: number,
//     totalBonds: number, totalPaidToSellers: number, totalForeclosures: number
//   }
//
// Plain ES module, no dependencies, deterministic; runs in Node and the browser.

export const id = 'harberger-registry';
export const version = 'v2';

// Engine opt-ins: contracts may not start a top-level transaction, and a
// ctx is revoked once its call frame exits.
export const strictOrigin = true;
export const strictCtx = true;

export const meta = {
  title: 'Harberger Registry',
  summary: 'Assets carry a self-assessed price with 5% yearly Harberger tax settled from a 10% bond; anyone may buy an asset at its assessed price, and anyone may foreclose an asset whose tax has outgrown its bond, so prices stay honest and tax stays paid. v2 checks that the registry covers its bonds and tax instead of matching its balance exactly, so force-fed USDX cannot break it, and lets the steward sweep that surplus.',
  category: 'registry',
  dependsOn: [],
};

const TOKEN = 'USDX';
const TAX_NUM = 5n; // 5% per year
const TAX_DEN_YEAR = 100n * 31536000n; // 100 * seconds per year
const BOND_BPS = 1000; // bond is 10% of the self-assessed value
const MAX_VALUE = 1000000000000; // 1e12 USDX cap keeps every product in safe-integer range
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

export const contract = {
  // Register an asset with a self-assessed price and post the 10% bond.
  // The first registrant becomes the steward of the tax pool.
  register(ctx, value) {
    notSelf(ctx);
    const s = state(ctx);
    const owner = party(ctx, ctx.sender, 'owner');
    validValue(value);
    const bond = bondFor(value);
    if (ctx.balanceOf(owner, TOKEN) < bond) throw new Error('insufficient USDX for the bond');
    if (s.steward === null) s.steward = owner;
    ctx.pull(TOKEN, bond);
    const assetId = s.nextAssetId;
    put(s.assets, assetId, {
      owner, value, bond, lastSettledAt: ctx.now, taxPaid: 0,
      sellerProceeds: 0, status: 'active', foreclosed: false,
    });
    s.nextAssetId = safeAdd(assetId, 1);
    s.totalBonds = safeAdd(s.totalBonds, bond);
    ctx.emit('AssetRegistered', { assetId, owner, value, bond });
    return assetId;
  },

  // Top up an asset's bond; anyone may do it, usually the owner.
  topUp(ctx, assetId, amount) {
    notSelf(ctx);
    const s = state(ctx);
    const asset = getAsset(s, assetId);
    positive(amount, 'amount');
    if (ctx.balanceOf(ctx.sender, TOKEN) < amount) throw new Error('insufficient USDX for the top-up');
    ctx.pull(TOKEN, amount);
    asset.bond = safeAdd(asset.bond, amount);
    s.totalBonds = safeAdd(s.totalBonds, amount);
    ctx.emit('BondToppedUp', { assetId, amount, bond: asset.bond });
    return asset.bond;
  },

  // Settle the asset's accrued tax out of its bond.
  payTax(ctx, assetId) {
    notSelf(ctx);
    const s = state(ctx);
    const asset = getAsset(s, assetId);
    if (ctx.sender !== asset.owner) throw new Error('only the owner can pay tax');
    const due = settleTax(s, asset, ctx.now);
    ctx.emit('TaxPaid', { assetId, due });
    return due;
  },

  // Re-price the asset; accrued tax is settled first and the bond is
  // re-sized to 10% of the new value (top up the difference, or be refunded).
  setPrice(ctx, assetId, newValue) {
    notSelf(ctx);
    const s = state(ctx);
    const asset = getAsset(s, assetId);
    if (ctx.sender !== asset.owner) throw new Error('only the owner can re-price');
    validValue(newValue);
    settleTax(s, asset, ctx.now);
    const newBond = bondFor(newValue);
    if (newBond > asset.bond) {
      const topUpAmount = newBond - asset.bond;
      if (ctx.balanceOf(ctx.sender, TOKEN) < topUpAmount) throw new Error('insufficient USDX for the larger bond');
      ctx.pull(TOKEN, topUpAmount);
      s.totalBonds = safeAdd(s.totalBonds, topUpAmount);
    } else if (newBond < asset.bond) {
      const refund = asset.bond - newBond;
      ctx.transfer(asset.owner, TOKEN, refund);
      s.totalBonds = s.totalBonds - refund;
    }
    asset.value = newValue;
    asset.bond = newBond;
    ctx.emit('PriceSet', { assetId, value: newValue, bond: newBond });
    return newBond;
  },

  // Buy the asset for exactly its self-assessed price. The seller is paid
  // price minus tax due, the tax due goes to the pool, the seller's old
  // bond is refunded, and the buyer posts a fresh 10% bond.
  buy(ctx, assetId) {
    notSelf(ctx);
    const s = state(ctx);
    const asset = getAsset(s, assetId);
    const buyer = party(ctx, ctx.sender, 'buyer');
    if (buyer === asset.owner) throw new Error('the owner cannot buy their own asset');
    const price = asset.value;
    const due = taxDue(asset, ctx.now);
    const newBond = bondFor(price);
    const total = safeAdd(price, newBond);
    if (ctx.balanceOf(buyer, TOKEN) < total) throw new Error('insufficient USDX to buy');
    const toSeller = price - due > 0 ? price - due : 0;
    const toPool = due < price ? due : price;
    const oldBond = asset.bond;
    ctx.pull(TOKEN, total);
    if (toSeller > 0) ctx.transfer(asset.owner, TOKEN, toSeller);
    if (oldBond > 0) ctx.transfer(asset.owner, TOKEN, oldBond);
    s.collectedTax = safeAdd(s.collectedTax, toPool);
    s.totalPaidToSellers = safeAdd(s.totalPaidToSellers, toSeller);
    s.totalBonds = s.totalBonds - oldBond + newBond;
    asset.taxPaid = safeAdd(asset.taxPaid, toPool);
    asset.sellerProceeds = safeAdd(asset.sellerProceeds, toSeller);
    asset.owner = buyer;
    asset.bond = newBond;
    asset.lastSettledAt = ctx.now;
    ctx.emit('AssetBought', { assetId, buyer, price, taxDue: toPool, toSeller });
    return { price, taxDue: toPool, toSeller };
  },

  // Foreclose an asset whose accrued tax has outgrown its bond. The buyer
  // pays price plus a fresh bond; the seller keeps max(0, price - tax due)
  // and the whole old bond plus the tax due (capped at the price) goes to
  // the tax pool.
  foreclose(ctx, assetId) {
    notSelf(ctx);
    const s = state(ctx);
    const asset = getAsset(s, assetId);
    const buyer = party(ctx, ctx.sender, 'buyer');
    if (buyer === asset.owner) throw new Error('the owner cannot foreclose their own asset');
    const price = asset.value;
    const due = taxDue(asset, ctx.now);
    if (asset.bond >= due) throw new Error('tax has not outgrown the bond');
    const newBond = bondFor(price);
    const total = safeAdd(price, newBond);
    if (ctx.balanceOf(buyer, TOKEN) < total) throw new Error('insufficient USDX to foreclose');
    const toSeller = price - due > 0 ? price - due : 0;
    const toPool = (due < price ? due : price) + asset.bond;
    const oldBond = asset.bond;
    ctx.pull(TOKEN, total);
    if (toSeller > 0) ctx.transfer(asset.owner, TOKEN, toSeller);
    s.collectedTax = safeAdd(s.collectedTax, toPool);
    s.totalPaidToSellers = safeAdd(s.totalPaidToSellers, toSeller);
    s.totalBonds = s.totalBonds - oldBond + newBond;
    s.totalForeclosures = safeAdd(s.totalForeclosures, 1);
    asset.taxPaid = safeAdd(asset.taxPaid, toPool);
    asset.sellerProceeds = safeAdd(asset.sellerProceeds, toSeller);
    asset.owner = buyer;
    asset.bond = newBond;
    asset.lastSettledAt = ctx.now;
    asset.foreclosed = true;
    ctx.emit('AssetForeclosed', { assetId, buyer, price, taxDue: toPool, toSeller });
    return { price, taxDue: toPool, toSeller };
  },

  // The steward withdraws collected tax from the pool.
  withdrawTax(ctx, amount) {
    notSelf(ctx);
    const s = state(ctx);
    if (s.steward === null) throw new Error('no steward yet');
    if (ctx.sender !== s.steward) throw new Error('only the steward can withdraw tax');
    positive(amount, 'amount');
    const available = s.collectedTax - s.withdrawnTax;
    if (amount > available) throw new Error('amount exceeds collected tax');
    if (ctx.balanceOf(ctx.self, TOKEN) < amount) throw new Error('tax pool lacks the funds');
    ctx.transfer(s.steward, TOKEN, amount);
    s.withdrawnTax = safeAdd(s.withdrawnTax, amount);
    ctx.emit('TaxWithdrawn', { amount });
    return amount;
  },

  // v2: the steward takes out tokens that reached the registry without a
  // registry call, such as a force-fed transfer. Only the balance above what
  // is owed moves: active bonds plus unwithdrawn tax for USDX, nothing for
  // any other token. No ledger entry changes, so every invariant still holds.
  sweepSurplus(ctx, token) {
    notSelf(ctx);
    const s = state(ctx);
    if (s.steward === null) throw new Error('no steward yet');
    if (ctx.sender !== s.steward) throw new Error('only the steward can sweep surplus');
    if (typeof token !== 'string' || token.length === 0 || token.length > 64 || UNSAFE_KEYS.has(token)) {
      throw new Error('token must be a valid token id');
    }
    const owed = token === TOKEN ? s.totalBonds + (s.collectedTax - s.withdrawnTax) : 0;
    const surplus = ctx.balanceOf(ctx.self, token) - owed;
    if (surplus <= 0) throw new Error('no surplus to sweep');
    ctx.transfer(s.steward, token, surplus);
    ctx.emit('SurplusSwept', { token, amount: surplus });
    return surplus;
  },
};

export const invariants = [
  {
    name: 'pool-solvency',
    description: 'The registry holds at least the bonds of active assets plus the unwithdrawn collected tax, and neither is negative. v1 demanded an exact match, which any unsolicited transfer broke; extra USDX is surplus the steward can sweep.',
    check({ state, address }) {
      const held = own(own(state.balances, address), TOKEN) ?? 0;
      const s = own(state.storage, address) ?? {};
      const bonds = own(s, 'totalBonds') ?? 0;
      const pool = (own(s, 'collectedTax') ?? 0) - (own(s, 'withdrawnTax') ?? 0);
      // v2: cover, not equality. A donation can only raise held; a loss of
      // owed USDX (or a negative bond total or tax pool) still fails.
      return Number.isSafeInteger(held) && Number.isSafeInteger(bonds) && Number.isSafeInteger(pool)
        && bonds >= 0 && pool >= 0 && held >= bonds + pool;
    },
  },
  {
    name: 'bonds-sum-active-assets',
    description: 'The recorded bond total equals the sum of the bonds of every active asset.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const assets = own(s, 'assets') ?? {};
      let sum = 0n;
      for (const key of Object.keys(assets)) {
        const asset = assets[key];
        if (asset && asset.status === 'active') sum += BigInt(asset.bond);
      }
      return sum === BigInt(own(s, 'totalBonds') ?? 0);
    },
  },
  {
    name: 'tax-ledger-conserved',
    description: 'Collected tax equals the sum of the tax settled on every asset.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const assets = own(s, 'assets') ?? {};
      let sum = 0n;
      for (const key of Object.keys(assets)) {
        const asset = assets[key];
        if (asset) sum += BigInt(asset.taxPaid);
      }
      return sum === BigInt(own(s, 'collectedTax') ?? 0);
    },
  },
  {
    name: 'sale-proceeds-conserved',
    description: 'Total paid to sellers equals the sum of the seller proceeds recorded on every asset.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const assets = own(s, 'assets') ?? {};
      let sum = 0n;
      for (const key of Object.keys(assets)) {
        const asset = assets[key];
        if (asset) sum += BigInt(asset.sellerProceeds);
      }
      return sum === BigInt(own(s, 'totalPaidToSellers') ?? 0);
    },
  },
];

// Two assets: the first is re-priced (tax settled from its bond) and then
// bought out; the second is left untaxed for three years until its tax
// outgrows its bond, then foreclosed; the steward withdraws the tax pool.
// Throws if any call fails.
export function normalUse(chain, address) {
  chain.fund('alice', TOKEN, 100000);
  chain.fund('bob', TOKEN, 100000);
  chain.fund('carol', TOKEN, 100000);
  const a = run(chain, address, 'alice', 'register', 10000);
  const b = run(chain, address, 'bob', 'register', 20000);
  chain.advance(30 * 86400);
  run(chain, address, 'alice', 'setPrice', a, 12000);
  run(chain, address, 'carol', 'buy', a);
  chain.advance(3 * 365 * 86400);
  run(chain, address, 'carol', 'foreclose', b);
  // Tax pool: 41 settled on A at re-price + 3082 due on B + 2000 forfeited
  // bond on B = 5123.
  run(chain, address, 'alice', 'withdrawTax', 5123);
}

// ---------------------------------------------------------------------------
// Internal helpers

// Tax accrued since lastSettledAt: floor(value * 5% * elapsed / 1 year).
function taxDue(asset, now) {
  const elapsed = now - asset.lastSettledAt;
  if (elapsed <= 0) return 0;
  const due = (BigInt(asset.value) * TAX_NUM * BigInt(elapsed)) / TAX_DEN_YEAR;
  return Number(due);
}

// Settle accrued tax out of the bond; reverts when the bond is too small.
function settleTax(s, asset, now) {
  const due = taxDue(asset, now);
  if (due > 0) {
    if (asset.bond < due) throw new Error('bond is too small to cover accrued tax; top up or accept foreclosure');
    asset.bond = asset.bond - due;
    s.totalBonds = s.totalBonds - due;
    s.collectedTax = safeAdd(s.collectedTax, due);
    asset.taxPaid = safeAdd(asset.taxPaid, due);
  }
  asset.lastSettledAt = now;
  return due;
}

function bondFor(value) {
  return Math.max(1, Math.floor((value * BOND_BPS) / 10000));
}

function state(ctx) {
  const s = ctx.storage;
  for (const [k, v] of [['steward', null], ['assets', null], ['nextAssetId', 0], ['collectedTax', 0], ['withdrawnTax', 0], ['totalBonds', 0], ['totalPaidToSellers', 0], ['totalForeclosures', 0]]) {
    if (!Object.hasOwn(s, k)) s[k] = v === null ? (k === 'assets' ? {} : null) : v;
  }
  return s;
}

function notSelf(ctx) {
  if (ctx.sender === ctx.self) throw new Error('the registry cannot call itself');
}

function party(ctx, addr, label) {
  if (typeof addr !== 'string' || addr.length === 0 || addr.length > 64 || UNSAFE_KEYS.has(addr)) {
    throw new Error(`${label} must be a valid address`);
  }
  if (addr === ctx.self) throw new Error(`${label} cannot be the registry itself`);
  return addr;
}

function getAsset(s, assetId) {
  if (!Number.isSafeInteger(assetId) || assetId < 0) throw new Error('assetId must be a non-negative safe integer');
  const asset = own(s.assets, String(assetId));
  if (asset === undefined) throw new Error('asset does not exist');
  if (asset.status !== 'active') throw new Error('asset is not active');
  return asset;
}

function put(map, key, value) {
  Object.defineProperty(map, String(key), { value, writable: true, enumerable: true, configurable: true });
}

function validValue(value) {
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_VALUE) {
    throw new Error(`value must be a positive safe integer up to ${MAX_VALUE}`);
  }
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
