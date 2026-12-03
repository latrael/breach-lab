// Fishery Quota Registry v1 — transferable catch quotas with overcatch payback.
//
// The problem it solves: a fishing ground collapses when everybody races to
// land as much as possible. Real fisheries answer with a total allowable catch
// (TAC) split into permanent quota shares. This registry runs that scheme: the
// season's catch limit follows the shares, quota can be lent between boats, a
// dock observer records every landing, and whatever is landed over quota is
// fined and taken off the NEXT season's limit, so the stock is always repaid.
//
// Lifecycle:
//   1. openFishery()    a steward sets the TAC, season length, overcatch fine
//                       and dock observer, and receives all TOTAL_SHARES shares.
//   2. transferShares() shares are permanent and move between holders, but only
//                       while both sides have not drawn this season's quota.
//   3. drawQuota()      once per season a holder turns its shares into quota:
//                       floor(shares * limit / TOTAL_SHARES) units.
//   4. lendQuota()      quota units move freely to another boat until the season
//                       ends, when every unused unit expires.
//   5. postBond()       a boat posts USDX before it may land fish.
//   6. recordLanding()  only the observer. Fish inside quota uses the quota up;
//                       fish above it costs `finePerUnit` from the bond. A
//                       landing the bond cannot cover is refused until topped up.
//   7. nextSeason()     anyone, once the season is over: the new limit is the
//                       TAC minus unpaid overcatch. Debt larger than the TAC
//                       closes the season and carries over.
//   8. withdrawBond()   a boat that has landed nothing this season takes it out.
//   9. collectFines()   the steward collects fines to fund the dock.
//
// Why one share can never be drawn twice: a holder that has drawn this season
// can neither send nor receive shares until the next one, so no share can be
// drawn by its seller and again by its buyer.
//
// Safety:
//   - ctx.sender === ctx.self is refused everywhere, and the registry can never
//     be a holder, boat, observer or steward.
//   - Names are read through Object.hasOwn and written with defineProperty, and
//     '__proto__' / 'prototype' / 'constructor' are refused as addresses.
//   - Quota division is done in BigInt and rounds down, so the units drawn can
//     never exceed the season's limit.
//   - No ctx.call, so no reentrancy; bookkeeping checks run before tokens move.
//   - Solvency is an inequality: an unsolicited USDX transfer cannot break it.
//
// Storage (plain JSON):
//   { fisheries: { [name]: {
//       steward, observer, tac, seasonLength, finePerUnit,
//       season, endsAt, limit, debt,          // debt: overcatch not yet repaid
//       drawn, landedInQuota, overcatch,      // this season
//       totalOvercatch, totalRepaid,          // all seasons
//       shares: { [holder]: n },
//       boats: { [boat]: { quota, drew, landed } },
//       bonds: { [boat]: n }, fines } } }
//
// Plain ES module, no dependencies, deterministic; runs in Node and the browser.

export const id = 'fishery-quota-registry';
export const version = 'v1';

export const meta = Object.freeze({
  title: 'Fishery Quota Registry',
  summary:
    'Catch limits split into permanent transferable shares: holders draw seasonal quota, a dock observer records landings, and fish landed over quota is fined and taken off next season\'s limit.',
  category: 'natural-resources',
  dependsOn: Object.freeze([]),
});

export const TOTAL_SHARES = 10000;
const BOND = 'USDX';
const MIN_SEASON = 86400;
const SLUG = /^[a-z][a-z0-9-]{1,40}$/;
const UNSAFE = new Set(['__proto__', 'prototype', 'constructor']);

export const contract = {
  openFishery(ctx, name, observer, tac, seasonLength, finePerUnit) {
    notSelf(ctx);
    const s = state(ctx);
    const steward = account(ctx, ctx.sender, 'steward');
    if (typeof name !== 'string' || !SLUG.test(name) || UNSAFE.has(name)) throw new Error('name must be a short lowercase slug');
    if (own(s.fisheries, name) !== undefined) throw new Error('fishery already exists');
    account(ctx, observer, 'observer');
    if (observer === steward) throw new Error('the steward cannot observe its own fishery');
    positive(tac, 'tac');
    positive(finePerUnit, 'finePerUnit');
    if (!Number.isSafeInteger(seasonLength) || seasonLength < MIN_SEASON) throw new Error(`seasonLength must be at least ${MIN_SEASON} seconds`);
    const f = {
      steward, observer, tac, seasonLength, finePerUnit,
      season: 1, endsAt: safeAdd(ctx.now, seasonLength), limit: tac, debt: 0,
      drawn: 0, landedInQuota: 0, overcatch: 0, totalOvercatch: 0, totalRepaid: 0,
      shares: {}, boats: {}, bonds: {}, fines: 0,
    };
    put(f.shares, steward, TOTAL_SHARES);
    put(s.fisheries, name, f);
    ctx.emit('FisheryOpened', { name, steward, observer, tac });
    return name;
  },

  transferShares(ctx, name, to, shares) {
    notSelf(ctx);
    const f = fishery(ctx, name);
    account(ctx, to, 'recipient');
    if (to === f.observer) throw new Error('the observer cannot hold quota shares');
    if (to === ctx.sender) throw new Error('cannot transfer shares to yourself');
    positive(shares, 'shares');
    const mine = own(f.shares, ctx.sender) ?? 0;
    if (shares > mine) throw new Error('not enough shares');
    if (boatView(f, ctx.sender).drew || boatView(f, to).drew) throw new Error('shares are frozen for holders that drew quota this season');
    setOrDrop(f.shares, ctx.sender, mine - shares);
    put(f.shares, to, (own(f.shares, to) ?? 0) + shares);
    ctx.emit('SharesTransferred', { name, from: ctx.sender, to, shares });
    return shares;
  },

  drawQuota(ctx, name) {
    notSelf(ctx);
    const f = openSeason(ctx, name);
    const shares = own(f.shares, ctx.sender) ?? 0;
    if (shares === 0) throw new Error('no quota shares');
    const b = boatRow(f, ctx.sender);
    if (b.drew) throw new Error('quota already drawn this season');
    const units = Number((BigInt(shares) * BigInt(f.limit)) / BigInt(TOTAL_SHARES));
    if (units === 0) throw new Error('these shares draw no quota this season');
    b.drew = true;
    b.quota = safeAdd(b.quota, units);
    f.drawn = safeAdd(f.drawn, units);
    ctx.emit('QuotaDrawn', { name, holder: ctx.sender, units, season: f.season });
    return units;
  },

  lendQuota(ctx, name, to, units) {
    notSelf(ctx);
    const f = openSeason(ctx, name);
    account(ctx, to, 'recipient');
    if (to === f.observer) throw new Error('the observer cannot hold quota');
    if (to === ctx.sender) throw new Error('cannot lend quota to yourself');
    positive(units, 'units');
    if (units > boatView(f, ctx.sender).quota) throw new Error('not enough quota');
    boatRow(f, ctx.sender).quota -= units;
    boatRow(f, to).quota += units;
    ctx.emit('QuotaLent', { name, from: ctx.sender, to, units });
    return units;
  },

  postBond(ctx, name, amount) {
    notSelf(ctx);
    const f = fishery(ctx, name);
    const boat = account(ctx, ctx.sender, 'boat');
    if (boat === f.observer) throw new Error('the observer cannot fish');
    positive(amount, 'amount');
    const bond = safeAdd(own(f.bonds, boat) ?? 0, amount);
    ctx.pull(BOND, amount);
    put(f.bonds, boat, bond);
    ctx.emit('BondPosted', { name, boat, amount });
    return bond;
  },

  recordLanding(ctx, name, boat, units) {
    notSelf(ctx);
    const f = openSeason(ctx, name);
    if (ctx.sender !== f.observer) throw new Error('only the dock observer records landings');
    positive(units, 'units');
    const bond = typeof boat === 'string' ? own(f.bonds, boat) : undefined;
    if (bond === undefined) throw new Error('the boat has posted no bond');
    const inQuota = Math.min(units, boatView(f, boat).quota);
    const over = units - inQuota;
    const fine = over === 0 ? 0 : toSafe(BigInt(over) * BigInt(f.finePerUnit));
    if (fine > bond) throw new Error('the bond does not cover this overcatch: top it up before landing');
    const b = boatRow(f, boat);
    const landed = safeAdd(b.landed, units);
    const overcatch = safeAdd(f.overcatch, over);
    const totalOvercatch = safeAdd(f.totalOvercatch, over);
    const debt = safeAdd(f.debt, over);
    const fines = safeAdd(f.fines, fine);
    b.quota -= inQuota;
    b.landed = landed;
    f.landedInQuota += inQuota;
    f.overcatch = overcatch;
    f.totalOvercatch = totalOvercatch;
    f.debt = debt;
    f.fines = fines;
    put(f.bonds, boat, bond - fine);
    ctx.emit('Landed', { name, boat, units, over, fine });
    return { inQuota, over, fine };
  },

  nextSeason(ctx, name) {
    notSelf(ctx);
    const f = fishery(ctx, name);
    if (ctx.now < f.endsAt) throw new Error('the season is still open');
    const endsAt = safeAdd(ctx.now, f.seasonLength);
    const repaid = Math.min(f.debt, f.tac);
    f.totalRepaid = safeAdd(f.totalRepaid, repaid);
    f.debt -= repaid;
    f.limit = f.tac - repaid;
    f.season += 1;
    f.endsAt = endsAt;
    f.drawn = 0;
    f.landedInQuota = 0;
    f.overcatch = 0;
    f.boats = {}; // unused quota expires with the season
    ctx.emit('SeasonOpened', { name, season: f.season, limit: f.limit, repaid });
    return f.limit;
  },

  withdrawBond(ctx, name, amount) {
    notSelf(ctx);
    const f = fishery(ctx, name);
    positive(amount, 'amount');
    const bond = own(f.bonds, ctx.sender) ?? 0;
    if (amount > bond) throw new Error('not enough bond');
    if (boatView(f, ctx.sender).landed > 0) throw new Error('a boat that landed fish keeps its bond until the next season');
    ctx.transfer(ctx.sender, BOND, amount);
    setOrDrop(f.bonds, ctx.sender, bond - amount);
    ctx.emit('BondWithdrawn', { name, boat: ctx.sender, amount });
    return amount;
  },

  collectFines(ctx, name) {
    notSelf(ctx);
    const f = fishery(ctx, name);
    if (ctx.sender !== f.steward) throw new Error('only the steward collects fines');
    const amount = f.fines;
    if (amount === 0) throw new Error('no fines to collect');
    ctx.transfer(f.steward, BOND, amount);
    f.fines = 0;
    ctx.emit('FinesCollected', { name, amount });
    return amount;
  },
};

export const invariants = [
  {
    name: 'bonds-and-fines-are-backed',
    description: 'The registry holds at least every bond plus every uncollected fine.',
    check({ state: st, address }) {
      let need = 0n;
      for (const f of fisheries(st, address)) need += BigInt(f.fines) + sum(f.bonds);
      return BigInt(own(own(st.balances, address), BOND) ?? 0) >= need;
    },
  },
  {
    name: 'shares-are-conserved',
    description: 'Every fishery always has exactly 10,000 quota shares, and its observer holds none.',
    check({ state: st, address }) {
      return fisheries(st, address).every((f) => sum(f.shares) === BigInt(TOTAL_SHARES) && own(f.shares, f.observer) === undefined);
    },
  },
  {
    name: 'quota-never-exceeds-the-limit',
    description: 'Quota drawn this season stays within the catch limit, and every drawn unit is either unused or landed.',
    check({ state: st, address }) {
      return fisheries(st, address).every((f) => {
        let unused = 0n;
        for (const b of Object.values(f.boats)) {
          if (!Number.isSafeInteger(b.quota) || b.quota < 0) return false;
          unused += BigInt(b.quota);
        }
        return f.drawn <= f.limit && BigInt(f.drawn) === unused + BigInt(f.landedInQuota);
      });
    },
  },
  {
    name: 'overcatch-is-always-repaid',
    description: 'All fish ever landed over quota has been taken off a later season limit or is still owed to the stock.',
    check({ state: st, address }) {
      return fisheries(st, address).every((f) => f.debt >= 0 && f.limit >= 0 && f.limit <= f.tac
        && BigInt(f.totalOvercatch) === BigInt(f.totalRepaid) + BigInt(f.debt));
    },
  },
];

// Two boats fish a season; one lands 50 over quota, pays for it, and the next
// season opens 50 units smaller.
export function normalUse(chain, address) {
  const BAY = 'north-bay';
  chain.fund('boat-mira', BOND, 500);
  chain.fund('boat-sol', BOND, 500);
  run(chain, address, 'harbour-trust', 'openFishery', BAY, 'observer-ines', 1000, 90 * 86400, 2);
  run(chain, address, 'harbour-trust', 'transferShares', BAY, 'boat-mira', 6000);
  run(chain, address, 'harbour-trust', 'transferShares', BAY, 'boat-sol', 4000);
  run(chain, address, 'boat-mira', 'drawQuota', BAY);
  run(chain, address, 'boat-sol', 'drawQuota', BAY);
  run(chain, address, 'boat-mira', 'lendQuota', BAY, 'boat-sol', 100);
  run(chain, address, 'boat-mira', 'postBond', BAY, 200);
  run(chain, address, 'boat-sol', 'postBond', BAY, 200);
  run(chain, address, 'observer-ines', 'recordLanding', BAY, 'boat-mira', 450);
  run(chain, address, 'observer-ines', 'recordLanding', BAY, 'boat-sol', 550);
  chain.advance(90 * 86400);
  run(chain, address, 'keeper', 'nextSeason', BAY);
  run(chain, address, 'harbour-trust', 'collectFines', BAY);
  run(chain, address, 'boat-sol', 'withdrawBond', BAY, 100);
}

// ---------------------------------------------------------------------------
// Internal helpers

function state(ctx) {
  if (!Object.hasOwn(ctx.storage, 'fisheries')) ctx.storage.fisheries = {};
  return ctx.storage;
}

function fisheries(st, address) {
  return Object.values(own(own(st.storage, address), 'fisheries') ?? {});
}

function fishery(ctx, name) {
  const f = typeof name === 'string' ? own(state(ctx).fisheries, name) : undefined;
  if (f === undefined) throw new Error('no such fishery');
  return f;
}

function openSeason(ctx, name) {
  const f = fishery(ctx, name);
  if (ctx.now >= f.endsAt) throw new Error('the season is over: open the next one first');
  return f;
}

function boatView(f, who) {
  return own(f.boats, who) ?? { quota: 0, drew: false, landed: 0 };
}

function boatRow(f, who) {
  if (own(f.boats, who) === undefined) put(f.boats, who, { quota: 0, drew: false, landed: 0 });
  return f.boats[who];
}

function notSelf(ctx) {
  if (ctx.sender === ctx.self) throw new Error('the registry cannot call itself');
}

function account(ctx, a, label) {
  if (typeof a !== 'string' || a.length === 0 || a.length > 64 || UNSAFE.has(a)) throw new Error(`${label} must be a valid address`);
  if (a === ctx.self) throw new Error(`${label} cannot be the registry`);
  return a;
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

function sum(map) {
  return Object.values(map).reduce((a, n) => a + BigInt(n), 0n);
}

function setOrDrop(map, key, value) {
  if (value === 0) delete map[key];
  else put(map, key, value);
}

function put(map, key, value) {
  Object.defineProperty(map, key, { value, writable: true, enumerable: true, configurable: true });
}

function own(obj, key) {
  return obj != null && Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function run(chain, to, from, method, ...args) {
  const r = chain.execute({ from, to, method, args });
  if (!r.ok) throw new Error(`normalUse ${method} failed: ${r.error}`);
  return r.result;
}
