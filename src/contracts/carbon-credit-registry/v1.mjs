// Carbon Credit Registry v1: a deterministic registry that issues, moves and
// permanently retires project-scoped carbon credits, with a separate
// verifier for issuance and on-chain retirement certificates.
//
// Model:
//   - A developer registers a project (slug, vintage year, issuance cap) and
//     names a verifier, who must be a different address.
//   - Only that verifier can issue credits, in verified batches that carry a
//     monitoring-report code; total issuance can never pass the project cap.
//     Issued credits are minted to the developer as the scoped token
//     'CC:<registry>:<project>' (1 unit = 1 tonne CO2e).
//   - Holders move credits with transfer() (burn from sender, mint to
//     recipient) and retire() them for a named beneficiary: the credits are
//     burned and a numbered certificate records holder, beneficiary, project,
//     vintage, tonnes and time. Retired credits can never come back.
//   - The verifier can suspend a project, which freezes new issuance and
//     transfers but never blocks retirement (retiring only removes supply).
//
// Safety:
//   - ctx.sender === ctx.self is rejected on every mutating entrypoint, and
//     the registry's own address can never be developer, verifier, holder,
//     recipient or beneficiary.
//   - Project, report and beneficiary identifiers are short slugs; all maps
//     are read through Object.hasOwn and written with defineProperty, so
//     inherited Object.prototype keys never resolve to data.
//   - Safe integers only; every sum is range-checked.
//
// Storage is plain JSON only:
//   {
//     projects: { [slug]: { developer, verifier, vintage, cap, issued, retired,
//                           batches: number, suspended: boolean } },
//     batches: [ { project, tonnes, report, at } ],
//     certificates: [ { id, project, vintage, holder, beneficiary, tonnes, at } ],
//     totalIssued: number, totalRetired: number
//   }
//
// Plain ES module, no dependencies, deterministic; runs in Node and the browser.

export const id = 'carbon-credit-registry';
export const version = 'v1';

export const meta = {
  title: 'Carbon Credit Registry',
  summary: 'Projects register a capped vintage, an independent verifier issues tonnes in reported batches, holders transfer scoped credits and retire them for a named beneficiary with a permanent on-chain certificate.',
  category: 'registry',
  dependsOn: [],
};

const SLUG = /^[a-z][a-z0-9-]{2,40}$/;
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const MIN_VINTAGE = 2000;
const MAX_VINTAGE = 2100;

export const contract = {
  // Developer registers a project and names its verifier.
  registerProject(ctx, project, vintage, cap, verifier) {
    notSelf(ctx);
    const s = state(ctx);
    const developer = account(ctx, ctx.sender, 'developer');
    slug(project, 'project');
    account(ctx, verifier, 'verifier');
    if (verifier === developer) throw new Error('verifier must differ from the developer');
    if (!Number.isSafeInteger(vintage) || vintage < MIN_VINTAGE || vintage > MAX_VINTAGE) {
      throw new Error(`vintage must be a year between ${MIN_VINTAGE} and ${MAX_VINTAGE}`);
    }
    positive(cap, 'cap');
    if (own(s.projects, project) !== undefined) throw new Error('project already registered');
    put(s.projects, project, { developer, verifier, vintage, cap, issued: 0, retired: 0, batches: 0, suspended: false });
    ctx.emit('ProjectRegistered', { project, developer, verifier, vintage, cap });
    return project;
  },

  // Verifier issues a verified batch of tonnes to the developer.
  issue(ctx, project, tonnes, report) {
    notSelf(ctx);
    const s = state(ctx);
    const p = getProject(s, project);
    if (ctx.sender !== p.verifier) throw new Error('only the project verifier can issue');
    if (p.suspended) throw new Error('project is suspended');
    positive(tonnes, 'tonnes');
    slug(report, 'report');
    const issued = safeAdd(p.issued, tonnes);
    if (issued > p.cap) throw new Error('issuance would exceed the project cap');
    const totalIssued = safeAdd(s.totalIssued, tonnes);
    ctx.mint(p.developer, token(ctx.self, project), tonnes);
    p.issued = issued;
    p.batches = safeAdd(p.batches, 1);
    s.batches.push({ project, tonnes, report, at: ctx.now });
    s.totalIssued = totalIssued;
    ctx.emit('CreditsIssued', { project, tonnes, report });
    return issued;
  },

  // Holder moves credits to another account.
  transfer(ctx, project, to, tonnes) {
    notSelf(ctx);
    const s = state(ctx);
    const p = getProject(s, project);
    if (p.suspended) throw new Error('project is suspended');
    const from = account(ctx, ctx.sender, 'holder');
    account(ctx, to, 'recipient');
    if (to === from) throw new Error('cannot transfer to yourself');
    positive(tonnes, 'tonnes');
    const t = token(ctx.self, project);
    if (ctx.balanceOf(from, t) < tonnes) throw new Error('insufficient credits');
    ctx.burn(from, t, tonnes);
    ctx.mint(to, t, tonnes);
    ctx.emit('CreditsTransferred', { project, from, to, tonnes });
    return tonnes;
  },

  // Holder permanently retires credits for a beneficiary; returns certificate id.
  retire(ctx, project, tonnes, beneficiary) {
    notSelf(ctx);
    const s = state(ctx);
    const p = getProject(s, project);
    const holder = account(ctx, ctx.sender, 'holder');
    positive(tonnes, 'tonnes');
    slug(beneficiary, 'beneficiary');
    if (beneficiary === ctx.self) throw new Error('beneficiary cannot be the registry itself');
    const t = token(ctx.self, project);
    if (ctx.balanceOf(holder, t) < tonnes) throw new Error('insufficient credits');
    const retired = safeAdd(p.retired, tonnes);
    if (retired > p.issued) throw new Error('cannot retire more than was issued');
    const totalRetired = safeAdd(s.totalRetired, tonnes);
    ctx.burn(holder, t, tonnes);
    p.retired = retired;
    s.totalRetired = totalRetired;
    const certId = s.certificates.length;
    s.certificates.push({ id: certId, project, vintage: p.vintage, holder, beneficiary, tonnes, at: ctx.now });
    ctx.emit('CreditsRetired', { certId, project, holder, beneficiary, tonnes });
    return certId;
  },

  // Verifier suspends or reinstates a project (issuance and transfers only).
  setSuspended(ctx, project, suspended) {
    notSelf(ctx);
    const p = getProject(state(ctx), project);
    if (ctx.sender !== p.verifier) throw new Error('only the project verifier can suspend');
    if (typeof suspended !== 'boolean') throw new Error('suspended must be a boolean');
    p.suspended = suspended;
    return suspended;
  },
};

export const invariants = [
  {
    name: 'supply-matches-ledger',
    description: "For every project, the scoped credit tokens held across all accounts equal issued minus retired.",
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const projects = own(s, 'projects') ?? {};
      for (const slugKey of Object.keys(projects)) {
        const p = projects[slugKey];
        const t = token(address, slugKey);
        let supply = 0n;
        for (const acct of Object.keys(state.balances)) supply += BigInt(own(state.balances[acct], t) ?? 0);
        if (supply !== BigInt(p.issued) - BigInt(p.retired)) return false;
      }
      return true;
    },
  },
  {
    name: 'issuance-within-cap',
    description: 'No project ever issues more than its cap or retires more than it issued, and the registry totals match the projects.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const projects = own(s, 'projects') ?? {};
      let issued = 0n;
      let retired = 0n;
      for (const key of Object.keys(projects)) {
        const p = projects[key];
        if (!(p.retired <= p.issued && p.issued <= p.cap)) return false;
        issued += BigInt(p.issued);
        retired += BigInt(p.retired);
      }
      return issued === BigInt(own(s, 'totalIssued') ?? 0) && retired === BigInt(own(s, 'totalRetired') ?? 0);
    },
  },
  {
    name: 'certificates-sum-retired',
    description: 'Retirement certificates are numbered in order and, per project, add up to the tonnes retired; issued batches add up to the tonnes issued.',
    check({ state, address }) {
      const s = own(state.storage, address) ?? {};
      const projects = own(s, 'projects') ?? {};
      const certs = own(s, 'certificates') ?? [];
      const batches = own(s, 'batches') ?? [];
      const retiredBy = Object.create(null);
      const issuedBy = Object.create(null);
      for (let i = 0; i < certs.length; i++) {
        if (certs[i].id !== i) return false;
        retiredBy[certs[i].project] = (retiredBy[certs[i].project] ?? 0n) + BigInt(certs[i].tonnes);
      }
      for (const b of batches) issuedBy[b.project] = (issuedBy[b.project] ?? 0n) + BigInt(b.tonnes);
      for (const key of Object.keys(projects)) {
        if ((retiredBy[key] ?? 0n) !== BigInt(projects[key].retired)) return false;
        if ((issuedBy[key] ?? 0n) !== BigInt(projects[key].issued)) return false;
      }
      return true;
    },
  },
];

// A developer registers a reforestation project, the verifier issues two
// batches, the developer sells credits to a buyer, and both retire some.
export function normalUse(chain, address) {
  run(chain, address, 'developer', 'registerProject', 'mangrove-restore', 2026, 5000, 'verifier');
  run(chain, address, 'verifier', 'issue', 'mangrove-restore', 1200, 'mr-2026-q1');
  run(chain, address, 'verifier', 'issue', 'mangrove-restore', 800, 'mr-2026-q2');
  run(chain, address, 'developer', 'transfer', 'mangrove-restore', 'buyer', 500);
  run(chain, address, 'buyer', 'retire', 'mangrove-restore', 120, 'acme-logistics');
  run(chain, address, 'developer', 'retire', 'mangrove-restore', 50, 'developer-offset');
}

// ---------------------------------------------------------------------------
// Internal helpers

function state(ctx) {
  const s = ctx.storage;
  if (!Object.hasOwn(s, 'projects')) s.projects = {};
  if (!Object.hasOwn(s, 'batches')) s.batches = [];
  if (!Object.hasOwn(s, 'certificates')) s.certificates = [];
  if (!Object.hasOwn(s, 'totalIssued')) s.totalIssued = 0;
  if (!Object.hasOwn(s, 'totalRetired')) s.totalRetired = 0;
  return s;
}

function token(registry, project) {
  return `CC:${registry}:${project}`;
}

function notSelf(ctx) {
  if (ctx.sender === ctx.self) throw new Error('the registry cannot call itself');
}

function account(ctx, addr, label) {
  if (typeof addr !== 'string' || addr.length === 0 || addr.length > 64 || UNSAFE_KEYS.has(addr)) {
    throw new Error(`${label} must be a valid address`);
  }
  if (addr === ctx.self) throw new Error(`${label} cannot be the registry itself`);
  return addr;
}

function slug(value, label) {
  if (typeof value !== 'string' || !SLUG.test(value) || UNSAFE_KEYS.has(value)) {
    throw new Error(`${label} must be a lowercase slug`);
  }
  return value;
}

function getProject(s, project) {
  slug(project, 'project');
  const p = own(s.projects, project);
  if (p === undefined) throw new Error('unknown project');
  return p;
}

function put(map, key, value) {
  Object.defineProperty(map, key, { value, writable: true, enumerable: true, configurable: true });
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
