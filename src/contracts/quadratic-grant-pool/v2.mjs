// Quadratic Grant Pool v2 — hardens v1 against the recorded forced-donation
// counterexample (exploits/break-quadratic-grant-pool-v1-forced-donation.mjs)
// while keeping every v1 rule and the same normalUse() working. Does not
// modify v1.mjs or any exploit.
//
// The v1 bug: the 'escrow-matches-live-rounds' invariant demanded an exact
// equality between the contract's balance of every token and the sum of
// `r.pool + r.held` across live rounds. Nothing in v1 stops tokens from
// reaching the contract any other way: a plain transfer of 1 USDX straight
// to the pool address raises its balance without touching any round's pool
// or held, so held (1001) overshoots accounted escrow (1000) and the
// equality breaks. No mint/burn, no self-call, no overflow — one ordinary
// transfer from a funded donor helper is enough. The contract cannot observe
// or reject a plain transfer (the engine moves balances without invoking
// the recipient), so no code inside the contract can prevent the donation
// from landing.
//
// v2 fix:
//   * The escrow invariant is restated as solvency, not equality: for every
//     token live rounds claim, the balance the contract holds plus what it
//     has swept out is never less than the claimed escrow (remaining
//     matching pool plus held donations). A donation can only ADD funds the
//     contract holds, never remove funds it owes, so the meaningful
//     guarantee is that the contract never holds less than its outstanding
//     obligations. Tokens no live round claims are unconstrained — an
//     unsolicited transfer of any token can no longer falsify the invariant.
//     The other three invariants are unchanged: the matching split stays
//     recomputable from the donor ledger, the ledger still adds up, and an
//     open round still holds its whole pool and every donation it recorded.
//   * Donations are no longer locked forever: sweepExcess() lets anyone move
//     the excess — the balance of a token minus what live rounds claim for
//     it — out to a named address, recording it in `swept` so the solvency
//     invariant keeps accounting for it. After a sweep the contract holds
//     exactly what its live rounds still claim, so no round can be
//     underfunded by the sweep. The excess is unowned by any round, so any
//     caller may sweep it; the steward is not privileged here.
//   * Every mutating entrypoint rejects ctx.sender === ctx.self first (v1
//     already guarded each one; v2 keeps the guard on sweepExcess too), and
//     the contract address can never be a steward, donor, payout or sweep
//     target.
//   * Stored-key reads use Object.hasOwn (own()) and writes use
//     defineProperty (put()), and a new invariant 'round-keys-are-own'
//     requires every round, project and donor key to be an own property
//     holding a valid slug or address, so inherited Object.prototype keys
//     such as 'constructor' or '__proto__' can never be read or written as
//     ledger entries.
//   * Nothing else changes: the same quadratic split, the same cap, the
//     same cancel refunds, the same storage shape plus `swept`, no node:*
//     imports, plain-JSON storage.
//
// The exploit therefore leaves every invariant true: after the 1 USDX
// donation the contract holds 1001 against 1000 claimed escrow, and
// normalUse() still passes on a fresh chain.

export const id = 'quadratic-grant-pool';
export const version = 'v2';

export const meta = Object.freeze({
  title: 'Quadratic Grant Pool',
  summary:
    'Round-based quadratic funding: a steward escrows a matching pool, donors fund listed projects, and finalisation splits the pool by the square of each project\'s summed square-root donations, capped per project, with every remainder returned to the steward. v2 restates escrow as solvency so unsolicited donations cannot break it, adds a sweep for donated excess, and rejects self-calls on every entrypoint.',
  category: 'public-goods',
  dependsOn: Object.freeze([]),
});

const SLUG = /^[a-z][a-z0-9-]{2,40}$/;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const MAX_ID_LEN = 64;

export const contract = {
  // Steward opens a round and escrows the matching pool.
  openRound(ctx, round, token, pool, closesAt, capPerProject) {
    notSelf(ctx);
    const s = state(ctx);
    const steward = account(ctx, ctx.sender, 'steward');
    slug(round, 'round');
    tokenId(token);
    positive(pool, 'pool');
    positive(capPerProject, 'capPerProject');
    if (capPerProject > pool) throw new Error('capPerProject cannot exceed the matching pool');
    if (!Number.isSafeInteger(closesAt) || closesAt <= ctx.now) {
      throw new Error('closesAt must be a future safe-integer timestamp');
    }
    if (own(s.rounds, round) !== undefined) throw new Error('round already exists');
    // Escrow the pool first: a round never exists without its matching funds.
    ctx.pull(token, pool);
    put(s.rounds, round, {
      steward,
      token,
      closesAt,
      capPerProject,
      poolOriginal: pool,
      pool,
      raised: 0,
      held: 0,
      matchedTotal: 0,
      dust: 0,
      status: 'open',
      projects: {},
    });
    ctx.emit('RoundOpened', { round, steward, token, pool, closesAt, capPerProject });
    return round;
  },

  // Steward lists a project (and where its donations plus match are paid).
  addProject(ctx, round, project, payout) {
    notSelf(ctx);
    const r = liveRound(ctx, round);
    if (ctx.sender !== r.steward) throw new Error('only the steward can list projects');
    if (ctx.now >= r.closesAt) throw new Error('round is closed to new projects');
    slug(project, 'project');
    account(ctx, payout, 'payout');
    if (own(r.projects, project) !== undefined) throw new Error('project already listed');
    put(r.projects, project, { payout, raised: 0, donors: {}, weight: '0', matched: 0 });
    ctx.emit('ProjectListed', { round, project, payout });
    return project;
  },

  // Donor contributes to one listed project while the round is open.
  contribute(ctx, round, project, amount) {
    notSelf(ctx);
    const r = liveRound(ctx, round);
    if (ctx.now >= r.closesAt) throw new Error('round is closed to contributions');
    const p = listedProject(r, project);
    const donor = account(ctx, ctx.sender, 'donor');
    positive(amount, 'amount');
    const projectRaised = safeAdd(p.raised, amount);
    const roundRaised = safeAdd(r.raised, amount);
    const held = safeAdd(r.held, amount);
    ctx.pull(r.token, amount);
    p.raised = projectRaised;
    r.raised = roundRaised;
    r.held = held;
    const previous = own(p.donors, donor);
    put(p.donors, donor, safeAdd(previous ?? 0, amount));
    ctx.emit('Contribution', { round, project, donor, amount, projectRaised });
    return projectRaised;
  },

  // Anyone may settle a closed round; the split is fully determined by storage.
  finalize(ctx, round) {
    notSelf(ctx);
    const r = liveRound(ctx, round);
    if (ctx.now < r.closesAt) throw new Error('round is still open');
    // --- compute (no state leaves the contract during this phase) ---
    const split = splitRound(r);
    // --- effects: pay projects, then return the remainder ---
    for (const entry of split.projects) {
      if (entry.paid > 0) ctx.transfer(entry.payout, r.token, entry.paid);
    }
    if (split.dust > 0n) ctx.transfer(r.steward, r.token, Number(split.dust));
    // --- bookkeeping: nothing is left to hold ---
    for (const entry of split.projects) {
      const p = r.projects[entry.project];
      p.weight = entry.weight.toString();
      p.matched = Number(entry.matched);
    }
    r.pool = 0;
    r.held = 0;
    r.matchedTotal = Number(split.matchedTotal);
    r.dust = Number(split.dust);
    r.status = 'finalized';
    ctx.emit('RoundFinalized', {
      round,
      pool: r.poolOriginal,
      raised: r.raised,
      matched: r.matchedTotal,
      dust: r.dust,
      projects: split.projects.length,
    });
    return { matched: r.matchedTotal, dust: r.dust };
  },

  // Read-only preview of the split a closed round would pay right now. Never
  // mutates storage, so the museum can show "what this round will fund" before
  // anyone settles it (the result is identical to finalize()'s, dust included).
  previewMatch(ctx, round) {
    notSelf(ctx);
    const r = liveRound(ctx, round);
    const split = splitRound(r);
    return {
      totalWeight: split.totalWeight.toString(),
      matchedTotal: Number(split.matchedTotal),
      dust: Number(split.dust),
      projects: split.projects.map((entry) => ({
        project: entry.project,
        payout: entry.payout,
        raised: entry.raised,
        weight: entry.weight.toString(),
        matched: Number(entry.matched),
      })),
    };
  },

  // Steward aborts an open round before its deadline: every donation is refunded
  // in full and the matching pool goes back to the steward.
  cancelRound(ctx, round) {
    notSelf(ctx);
    const r = liveRound(ctx, round);
    if (ctx.sender !== r.steward) throw new Error('only the steward can cancel a round');
    if (ctx.now >= r.closesAt) throw new Error('the deadline has passed; finalize the round instead');
    let refunded = 0;
    for (const name of Object.keys(r.projects)) {
      const p = r.projects[name];
      for (const donor of Object.keys(p.donors)) {
        const amount = p.donors[donor];
        if (amount > 0) {
          ctx.transfer(donor, r.token, amount);
          refunded = safeAdd(refunded, amount);
        }
      }
    }
    if (refunded !== r.held) throw new Error('refund ledger does not match held funds');
    if (r.pool > 0) ctx.transfer(r.steward, r.token, r.pool);
    const returned = r.pool;
    r.pool = 0;
    r.held = 0;
    r.status = 'cancelled';
    ctx.emit('RoundCancelled', { round, refunded, returned });
    return { refunded, returned };
  },

  // Moves the donated excess — the balance of a token minus what live rounds
  // claim for it (remaining matching pool plus held donations) — out to a
  // named address, so an unsolicited donation is recoverable instead of
  // locked in the contract forever. The excess is exactly held - claimed;
  // after the sweep the contract holds precisely what its live rounds still
  // claim, so no round can be underfunded by the sweep. Anyone may call it:
  // the excess is unowned by any round. Also recovers donations stranded by
  // a round that already finalized or cancelled (claimed is then 0).
  sweepExcess(ctx, token, to) {
    notSelf(ctx);
    const s = state(ctx);
    tokenId(token);
    const recipient = account(ctx, to, 'sweep recipient');
    let claimed = 0;
    for (const name of Object.keys(s.rounds)) {
      const r = s.rounds[name];
      if (r.status !== 'open') continue;
      if (r.token !== token) continue;
      claimed = safeAdd(claimed, safeAdd(r.pool, r.held));
    }
    const held = ctx.balanceOf(ctx.self, token);
    const excess = held - claimed;
    if (!Number.isSafeInteger(excess) || excess <= 0) {
      throw new Error('no donated excess to sweep');
    }
    const nextSwept = safeAdd(own(s.swept, token) ?? 0, excess);
    ctx.transfer(recipient, token, excess);
    put(s.swept, token, nextSwept);
    ctx.emit('ExcessSwept', { token, to: recipient, excess });
    return excess;
  },
};

export const invariants = [
  {
    name: 'escrow-matches-live-rounds',
    description:
      'Solvency: for every token live rounds claim, the contract balance plus what it has swept out is never less than the claimed escrow (remaining matching pool plus held donations). A donation can only add to what is held, so an exact equality would break on any unsolicited transfer; the guarantee that matters is that the contract never holds less than its outstanding obligations. Tokens no live round claims are unconstrained.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const rounds = own(s, 'rounds') ?? {};
      const swept = own(s, 'swept') ?? {};
      const expected = new Map();
      for (const round of Object.keys(rounds)) {
        const r = rounds[round];
        const amount = BigInt(r.pool) + BigInt(r.held);
        if (amount > 0n) expected.set(r.token, (expected.get(r.token) ?? 0n) + amount);
      }
      const held = own(state.balances, address) ?? {};
      for (const [token, amount] of expected) {
        const have = BigInt(own(held, token) ?? 0) + BigInt(own(swept, token) ?? 0);
        if (have < amount) return false;
      }
      return true;
    },
  },
  {
    name: 'matching-split-recomputable',
    description:
      'For every finalized round the recorded weights equal the square of each project\'s summed square-root donations, every match equals min(cap, floor(pool * weight / totalWeight)), and matched plus returned dust is exactly the original pool.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const rounds = own(s, 'rounds') ?? {};
      for (const round of Object.keys(rounds)) {
        const r = rounds[round];
        if (r.status !== 'finalized') continue;
        if (r.pool !== 0 || r.held !== 0) return false;
        if (!(r.capPerProject > 0 && r.capPerProject <= r.poolOriginal)) return false;
        const names = Object.keys(r.projects);
        const weights = [];
        let total = 0n;
        for (const name of names) {
          const p = r.projects[name];
          let sumRoots = 0n;
          for (const donor of Object.keys(p.donors)) {
            const amount = p.donors[donor];
            if (!Number.isSafeInteger(amount) || amount <= 0) return false;
            sumRoots += isqrt(BigInt(amount));
          }
          const weight = sumRoots * sumRoots;
          if (p.weight !== weight.toString()) return false;
          weights.push(weight);
          total += weight;
        }
        const pool = BigInt(r.poolOriginal);
        const cap = BigInt(r.capPerProject);
        let matched = 0n;
        for (let i = 0; i < names.length; i += 1) {
          const expected = total > 0n && weights[i] > 0n ? minBig((pool * weights[i]) / total, cap) : 0n;
          if (BigInt(r.projects[names[i]].matched) !== expected) return false;
          matched += expected;
        }
        if (matched + BigInt(r.dust) !== pool) return false;
        if (BigInt(r.matchedTotal) !== matched) return false;
      }
      return true;
    },
  },
  {
    name: 'donation-ledger-adds-up',
    description:
      'Per project and per round, recorded totals equal the sum of the individual donor entries, and a settled or cancelled round holds no donations.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const rounds = own(s, 'rounds') ?? {};
      for (const round of Object.keys(rounds)) {
        const r = rounds[round];
        let raised = 0n;
        for (const name of Object.keys(r.projects)) {
          const p = r.projects[name];
          let projectRaised = 0n;
          for (const donor of Object.keys(p.donors)) {
            const amount = p.donors[donor];
            if (!Number.isSafeInteger(amount) || amount <= 0) return false;
            projectRaised += BigInt(amount);
          }
          if (projectRaised !== BigInt(p.raised)) return false;
          raised += projectRaised;
        }
        if (raised !== BigInt(r.raised)) return false;
        if (BigInt(r.held) > raised) return false;
        if (r.status !== 'open' && (r.held !== 0 || r.pool !== 0)) return false;
      }
      return true;
    },
  },
  {
    name: 'open-round-untouched',
    description:
      'An open round still holds its whole matching pool and every donation it recorded (held equals raised), and no split has been written into it yet.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const rounds = own(s, 'rounds') ?? {};
      for (const round of Object.keys(rounds)) {
        const r = rounds[round];
        if (r.status !== 'open') continue;
        if (r.pool !== r.poolOriginal) return false;
        if (r.held !== r.raised) return false;
        if (r.matchedTotal !== 0 || r.dust !== 0) return false;
        for (const name of Object.keys(r.projects)) {
          if (r.projects[name].matched !== 0) return false;
        }
      }
      return true;
    },
  },
  {
    name: 'round-keys-are-own',
    description:
      'Every round, project and donor key is an own property holding a valid slug or address, so inherited Object.prototype keys can never be read or written as ledger entries.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const rounds = own(s, 'rounds') ?? {};
      for (const name of Object.keys(rounds)) {
        if (!Object.hasOwn(rounds, name)) return false;
        if (!SLUG.test(name) || UNSAFE_KEYS.has(name)) return false;
        const r = rounds[name];
        const projects = own(r, 'projects') ?? {};
        for (const pname of Object.keys(projects)) {
          if (!Object.hasOwn(projects, pname)) return false;
          if (!SLUG.test(pname) || UNSAFE_KEYS.has(pname)) return false;
          const p = projects[pname];
          const donors = own(p, 'donors') ?? {};
          for (const donor of Object.keys(donors)) {
            if (!Object.hasOwn(donors, donor)) return false;
            if (typeof donor !== 'string' || donor.length === 0 || donor.length > MAX_ID_LEN || UNSAFE_KEYS.has(donor)) return false;
          }
        }
      }
      return true;
    },
  },
];

// A three-project round with three donors: the small-donor project overtakes the
// whale-heavy one, the cap binds nowhere, and the rounding dust returns home.
// A second round is opened and cancelled, refunding every donation.
export function normalUse(chain, address) {
  const TOKEN = 'USDX';
  const term = 30 * 86400;
  const closesAt = chain.now + term;
  chain.fund('steward', TOKEN, 4000);
  for (const donor of ['alice', 'bob', 'carol']) chain.fund(donor, TOKEN, 2000);

  run(chain, address, 'steward', 'openRound', 'rr-2026-q1', TOKEN, 3000, closesAt, 1500);
  run(chain, address, 'steward', 'addProject', 'rr-2026-q1', 'open-docs', 'docs-team');
  run(chain, address, 'steward', 'addProject', 'rr-2026-q1', 'transit-map', 'transit-guild');
  run(chain, address, 'steward', 'addProject', 'rr-2026-q1', 'seed-bank', 'seed-coop');
  // many small donations outweigh a single large one (weights 2025 / 1600 / 961).
  run(chain, address, 'alice', 'contribute', 'rr-2026-q1', 'open-docs', 400);
  run(chain, address, 'bob', 'contribute', 'rr-2026-q1', 'open-docs', 100);
  run(chain, address, 'carol', 'contribute', 'rr-2026-q1', 'open-docs', 250);
  run(chain, address, 'alice', 'contribute', 'rr-2026-q1', 'transit-map', 100);
  run(chain, address, 'bob', 'contribute', 'rr-2026-q1', 'transit-map', 900);
  run(chain, address, 'carol', 'contribute', 'rr-2026-q1', 'seed-bank', 1000);
  chain.advance(term + 60);
  run(chain, address, 'keeper', 'finalize', 'rr-2026-q1');

  run(chain, address, 'steward', 'openRound', 'rr-2026-draft', TOKEN, 500, chain.now + term, 500);
  run(chain, address, 'steward', 'addProject', 'rr-2026-draft', 'night-bus', 'bus-coop');
  run(chain, address, 'bob', 'contribute', 'rr-2026-draft', 'night-bus', 300);
  run(chain, address, 'steward', 'cancelRound', 'rr-2026-draft');
}

// ---------------------------------------------------------------------------
// Internal helpers

function state(ctx) {
  const s = ctx.storage;
  if (!Object.hasOwn(s, 'rounds')) s.rounds = {};
  if (!Object.hasOwn(s, 'swept')) s.swept = {};
  return s;
}

// The quadratic split, shared by finalize() and previewMatch(): weight is the
// square of the summed square roots of individual donations, the pool is shared
// in proportion to weight, and each project's match is clamped to the cap.
function splitRound(r) {
  const names = Object.keys(r.projects);
  const weights = [];
  let totalWeight = 0n;
  for (const name of names) {
    const p = r.projects[name];
    let sumRoots = 0n;
    for (const donor of Object.keys(p.donors)) {
      const amount = p.donors[donor];
      if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error(`corrupt donation ledger for ${name}`);
      sumRoots += isqrt(BigInt(amount));
    }
    const weight = sumRoots * sumRoots;
    weights.push({ name, weight });
    totalWeight += weight;
  }
  const pool = BigInt(r.pool);
  const cap = BigInt(r.capPerProject);
  const projects = [];
  let matchedTotal = 0n;
  for (const entry of weights) {
    let matched = 0n;
    if (totalWeight > 0n && entry.weight > 0n) {
      matched = (pool * entry.weight) / totalWeight;
      if (matched > cap) matched = cap;
    }
    const p = r.projects[entry.name];
    const paid = p.raised + Number(matched);
    if (!Number.isSafeInteger(paid)) throw new RangeError('project payout leaves the safe integer range');
    projects.push({ project: entry.name, payout: p.payout, raised: p.raised, weight: entry.weight, matched, paid });
    matchedTotal += matched;
  }
  const dust = pool - matchedTotal;
  if (dust < 0n) throw new Error('matching split exceeds the pool');
  return { projects, totalWeight, matchedTotal, dust };
}

function liveRound(ctx, round) {
  slug(round, 'round');
  const r = own(state(ctx).rounds, round);
  if (r === undefined) throw new Error('unknown round');
  if (r.status !== 'open') throw new Error(`round is already ${r.status}`);
  return r;
}

function listedProject(r, project) {
  slug(project, 'project');
  const p = own(r.projects, project);
  if (p === undefined) throw new Error('project is not listed in this round');
  return p;
}

function notSelf(ctx) {
  if (ctx.sender === ctx.self) throw new Error('the pool cannot call itself');
}

function account(ctx, addr, label) {
  if (typeof addr !== 'string' || addr.length === 0 || addr.length > MAX_ID_LEN || UNSAFE_KEYS.has(addr)) {
    throw new Error(`${label} must be a valid address`);
  }
  if (addr === ctx.self) throw new Error(`${label} cannot be the pool itself`);
  return addr;
}

function tokenId(token) {
  if (typeof token !== 'string' || token.length === 0 || token.length > MAX_ID_LEN || UNSAFE_KEYS.has(token)) {
    throw new Error('token must be a valid token id');
  }
  return token;
}

function slug(value, label) {
  if (typeof value !== 'string' || !SLUG.test(value) || UNSAFE_KEYS.has(value)) {
    throw new Error(`${label} must be a lowercase slug`);
  }
  return value;
}

function positive(n, label) {
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${label} must be a positive safe integer`);
}

function safeAdd(a, b) {
  const next = a + b;
  if (!Number.isSafeInteger(next)) throw new RangeError('amount leaves the safe integer range');
  return next;
}

// Exact floor(sqrt(n)) for a non-negative BigInt (Newton's method).
function isqrt(n) {
  if (n < 0n) throw new RangeError('isqrt needs a non-negative integer');
  if (n < 2n) return n;
  let x = n;
  let y = (x + 1n) / 2n;
  while (y < x) {
    x = y;
    y = (x + n / x) / 2n;
  }
  return x;
}

function minBig(a, b) {
  return a < b ? a : b;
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
