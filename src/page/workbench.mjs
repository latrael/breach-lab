// Breach Lab: in-browser transaction & invariant workbench.
//
//   runWorkbenchScenario(scenario)   run a multi-step scenario on a fresh chain
//   encodeWorkbenchHash(scenario)    '#workbench/<base64url JSON>' permalink
//   decodeWorkbenchHash(hash)        the scenario back out of that permalink
//   renderWorkbench(container, opts) interactive composer + results view
//
// A scenario is plain JSON:
//   {
//     contractId: 'share-vault',          // any contract id in manifest.mjs
//     version: 'v3',                      // one of that contract's versions
//     strictOrigin: true,                 // chain rejects contract-origin txs
//     revokeCtxOnExit: true,              // ctx dies when its frame exits
//     funds: [{ account, token, amount }],// play money credited before step 0
//     steps: [
//       { kind: 'fund', account, token, amount },
//       { kind: 'tx', from, method, args?, to? },   // to defaults to the contract
//       { kind: 'advance', seconds },
//     ],
//   }
//
// The contract is deployed at its own id on the real engine
// (src/engine/chain.mjs); every contract it depends on (manifest dependsOn,
// transitively) is deployed at its own id in its latest version, so composed
// contracts can be wired up by tx steps. After every step the contract's
// invariants are checked, so the view shows exactly where a light turns red.
//
// runWorkbenchScenario resolves to
//   { ok, contractId, version, steps, invariants, allHold, reverted, totalGas,
//     events, finalBalances, clock }
// ok is true when the scenario executed, exactly like runScenario in
// agent-api.mjs: a reverted transaction is reported on its own step
// (ok: false, error) and never aborts the run. Bad input rejects with a
// TypeError (wrong type, unknown key) or a RangeError (out-of-range value,
// unknown contract or version).
//
// Every DOM write uses textContent, attributes or element.style; no HTML
// strings are ever parsed. Plain browser ES module: the only imports are the
// repo's own engine and data modules.

import { createChain } from '../engine/chain.mjs';
import { checkInvariants } from '../engine/invariants.mjs';
import { diffBalances } from '../engine/trace.mjs';
import { contracts } from '../data/manifest.mjs';

// ------------------------------------------------------------------ limits

const HASH_PREFIX = '#workbench/';
const MAX_STEPS = 64;
const MAX_FUNDS = 32;
const MAX_ARGS = 16;
const MAX_HASH_LENGTH = 16384;
const ACTOR_RE = /^[A-Za-z0-9_.-]{1,40}$/;
const TOKEN_RE = /^[A-Za-z][A-Za-z0-9:_.-]{0,63}$/;
const METHOD_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const STEP_KINDS = Object.freeze(['tx', 'advance', 'fund']);

/** Contract id -> manifest entry, in manifest order. */
const MANIFEST = new Map(contracts.map((c) => [c.id, c]));

const SCENARIO_KEYS = Object.freeze(['contractId', 'version', 'strictOrigin', 'revokeCtxOnExit', 'funds', 'steps']);
const STEP_KEYS = Object.freeze({
  tx: Object.freeze(['kind', 'from', 'to', 'method', 'args']),
  advance: Object.freeze(['kind', 'seconds']),
  fund: Object.freeze(['kind', 'account', 'token', 'amount']),
});
const FUND_KEYS = Object.freeze(['account', 'token', 'amount']);

/** The scenario a fresh workbench opens with: an honest deposit/redeem flow. */
export const DEFAULT_SCENARIO = Object.freeze({
  contractId: 'share-vault',
  version: 'v3',
  strictOrigin: true,
  revokeCtxOnExit: true,
  funds: Object.freeze([Object.freeze({ account: 'alice', token: 'USDX', amount: 1000 })]),
  steps: Object.freeze([
    Object.freeze({ kind: 'tx', from: 'alice', method: 'deposit', args: Object.freeze([400]) }),
    Object.freeze({ kind: 'advance', seconds: 60 }),
    Object.freeze({ kind: 'tx', from: 'alice', method: 'redeem', args: Object.freeze([200]) }),
  ]),
});

// --------------------------------------------------------------- validation

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function rejectUnknownKeys(obj, allowed, where) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new TypeError(`${where}: unknown key ${JSON.stringify(key)}`);
  }
}

function name(value, re, where, what) {
  if (typeof value !== 'string') throw new TypeError(`${where}: ${what} must be a string, got ${typeof value}`);
  if (!re.test(value)) throw new RangeError(`${where}: ${what} ${JSON.stringify(value)} is not a valid ${what}`);
  return value;
}

function safeInt(value, where, what, min) {
  if (typeof value !== 'number') throw new TypeError(`${where}: ${what} must be a number, got ${typeof value}`);
  if (!Number.isSafeInteger(value) || value < min) {
    throw new RangeError(`${where}: ${what} must be a safe integer >= ${min}, got ${String(value)}`);
  }
  return value;
}

function flag(value, where, what) {
  if (value === undefined) return false;
  if (typeof value !== 'boolean') throw new TypeError(`${where}: ${what} must be a boolean`);
  return value;
}

// True for values that survive a JSON round trip unchanged.
function isJsonSafe(value, seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object' || seen.has(value)) return false;
  seen.add(value);
  const proto = Object.getPrototypeOf(value);
  let ok = false;
  if (Array.isArray(value)) ok = value.every((v) => isJsonSafe(v, seen));
  else if (proto === Object.prototype || proto === null) ok = Object.values(value).every((v) => isJsonSafe(v, seen));
  seen.delete(value);
  return ok;
}

const json = (v) => JSON.parse(JSON.stringify(v));

function normalizeFund(f, where) {
  if (!isRecord(f)) throw new TypeError(`${where} must be an object`);
  rejectUnknownKeys(f, FUND_KEYS, where);
  return {
    account: name(f.account, ACTOR_RE, where, 'account'),
    token: name(f.token, TOKEN_RE, where, 'token'),
    amount: safeInt(f.amount, where, 'amount', 0),
  };
}

function normalizeStep(s, i) {
  const where = `steps[${i}]`;
  if (!isRecord(s)) throw new TypeError(`${where} must be an object`);
  if (typeof s.kind !== 'string') throw new TypeError(`${where}: kind must be a string`);
  if (!STEP_KINDS.includes(s.kind)) throw new RangeError(`${where}: kind must be one of ${STEP_KINDS.join(', ')}, got ${JSON.stringify(s.kind)}`);
  rejectUnknownKeys(s, STEP_KEYS[s.kind], where);
  if (s.kind === 'advance') return { kind: 'advance', seconds: safeInt(s.seconds, where, 'seconds', 1) };
  if (s.kind === 'fund') return { kind: 'fund', ...normalizeFund({ account: s.account, token: s.token, amount: s.amount }, where) };
  const step = { kind: 'tx', from: name(s.from, ACTOR_RE, where, 'from') };
  if (s.to !== undefined) step.to = name(s.to, ACTOR_RE, where, 'to');
  step.method = name(s.method, METHOD_RE, where, 'method');
  const args = s.args === undefined ? [] : s.args;
  if (!Array.isArray(args)) throw new TypeError(`${where}: args must be an array`);
  if (args.length > MAX_ARGS) throw new RangeError(`${where}: at most ${MAX_ARGS} args`);
  if (!isJsonSafe(args)) throw new TypeError(`${where}: args must be plain JSON data`);
  step.args = json(args);
  return step;
}

/**
 * Validate a scenario and return a fresh canonical copy (fixed key order,
 * defaults filled in). Throws TypeError / RangeError on bad input.
 * @param {object} scenario
 * @returns {{ contractId: string, version: string, strictOrigin: boolean,
 *   revokeCtxOnExit: boolean, funds: object[], steps: object[] }}
 */
export function normalizeWorkbenchScenario(scenario) {
  if (!isRecord(scenario)) throw new TypeError('scenario must be an object');
  rejectUnknownKeys(scenario, SCENARIO_KEYS, 'scenario');
  const { contractId, version } = scenario;
  if (typeof contractId !== 'string') throw new TypeError('scenario.contractId must be a string');
  const entry = MANIFEST.get(contractId);
  if (!entry) {
    throw new RangeError(`scenario.contractId ${JSON.stringify(contractId)} is not in manifest.mjs`);
  }
  if (typeof version !== 'string') throw new TypeError('scenario.version must be a string');
  if (!entry.versions.includes(version)) {
    throw new RangeError(`${contractId} has no version ${JSON.stringify(version)} (has ${entry.versions.join(', ')})`);
  }
  const funds = scenario.funds === undefined ? [] : scenario.funds;
  if (!Array.isArray(funds)) throw new TypeError('scenario.funds must be an array');
  if (funds.length > MAX_FUNDS) throw new RangeError(`scenario.funds: at most ${MAX_FUNDS} entries`);
  const steps = scenario.steps;
  if (!Array.isArray(steps)) throw new TypeError('scenario.steps must be an array');
  if (steps.length === 0) throw new RangeError('scenario.steps must hold at least one step');
  if (steps.length > MAX_STEPS) throw new RangeError(`scenario.steps: at most ${MAX_STEPS} steps`);
  return {
    contractId,
    version,
    strictOrigin: flag(scenario.strictOrigin, 'scenario', 'strictOrigin'),
    revokeCtxOnExit: flag(scenario.revokeCtxOnExit, 'scenario', 'revokeCtxOnExit'),
    funds: funds.map((f, i) => normalizeFund(f, `funds[${i}]`)),
    steps: steps.map(normalizeStep),
  };
}

// ------------------------------------------------------------------ engine

const moduleCache = new Map();

/** Import src/contracts/<id>/<version>.mjs; id and version are manifest-checked first. */
async function loadModule(id, version) {
  const key = `${id}/${version}`;
  if (!moduleCache.has(key)) {
    moduleCache.set(key, import(`../contracts/${id}/${version}.mjs`).then((mod) => {
      if (!mod || !mod.contract || !Array.isArray(mod.invariants)) {
        throw new Error(`${id} ${version} does not export contract and invariants`);
      }
      return mod;
    }).catch((err) => {
      moduleCache.delete(key);
      throw err;
    }));
  }
  return moduleCache.get(key);
}

/** Every transitive dependency of a contract id, in manifest order. */
function dependenciesOf(id) {
  const seen = new Set([id]);
  const queue = [id];
  while (queue.length > 0) {
    const entry = MANIFEST.get(queue.shift());
    for (const dep of entry?.meta?.dependsOn ?? []) {
      if (MANIFEST.has(dep) && !seen.has(dep)) {
        seen.add(dep);
        queue.push(dep);
      }
    }
  }
  seen.delete(id);
  return contracts.map((c) => c.id).filter((c) => seen.has(c));
}

function resultJson(value) {
  if (value === undefined) return null;
  return isJsonSafe(value) ? json(value) : String(value);
}

function checkAll(chain, address, mod) {
  const describe = (n) => (mod.invariants.find((x) => x.name === n) || {}).description ?? null;
  return checkInvariants({ state: chain.state, address }, mod.invariants).map((r) => ({
    name: r.name,
    ok: r.ok === true,
    description: describe(r.name),
    error: r.error ?? null,
  }));
}

function stepLabel(s, address) {
  if (s.kind === 'advance') return `advance ${s.seconds}s`;
  if (s.kind === 'fund') return `fund ${s.account} ${s.amount} ${s.token}`;
  const target = s.to && s.to !== address ? `${s.to}.` : '';
  return `${s.from} -> ${target}${s.method}(${s.args.map((a) => JSON.stringify(a)).join(', ')})`;
}

/**
 * Execute a scenario against the real engine on a fresh chain.
 * @param {object} scenario see the header comment
 * @returns {Promise<{ ok: true, contractId: string, version: string,
 *   steps: object[], invariants: object[], allHold: boolean, reverted: number,
 *   totalGas: number, events: object[], finalBalances: object,
 *   clock: { now: number, block: number } }>}
 */
export async function runWorkbenchScenario(scenario) {
  const sc = normalizeWorkbenchScenario(scenario);
  const mod = await loadModule(sc.contractId, sc.version);
  const address = sc.contractId;
  const chain = createChain({ strictOrigin: sc.strictOrigin, revokeCtxOnExit: sc.revokeCtxOnExit });
  for (const dep of dependenciesOf(address)) {
    const entry = MANIFEST.get(dep);
    const depMod = await loadModule(dep, entry.latest ?? entry.versions[entry.versions.length - 1]);
    chain.deploy(dep, depMod.contract);
  }
  chain.deploy(address, mod.contract);
  for (const f of sc.funds) chain.fund(f.account, f.token, f.amount);

  const steps = sc.steps.map((s, index) => {
    const base = { index, kind: s.kind, label: stepLabel(s, address) };
    let rec;
    if (s.kind === 'tx') {
      const tx = { from: s.from, to: s.to ?? address, method: s.method, args: s.args };
      const out = chain.execute(tx);
      const t = chain.trace[chain.trace.length - 1];
      rec = {
        ...base, ...tx, ok: out.ok, error: out.ok ? null : out.error,
        result: out.ok ? resultJson(out.result) : null,
        gasUsed: t.gasUsed, now: t.now, block: t.block, diff: t.diff, events: t.events,
      };
    } else if (s.kind === 'advance') {
      let error = null;
      try {
        chain.advance(s.seconds);
      } catch (err) {
        error = err && err.message ? err.message : String(err);
      }
      rec = { ...base, seconds: s.seconds, ok: error === null, error, gasUsed: 0, now: chain.now, block: chain.block, diff: [], events: [] };
    } else {
      const before = structuredClone(chain.state.balances);
      let error = null;
      try {
        chain.fund(s.account, s.token, s.amount);
      } catch (err) {
        error = err && err.message ? err.message : String(err);
      }
      rec = {
        ...base, account: s.account, token: s.token, amount: s.amount, ok: error === null, error,
        gasUsed: 0, now: chain.now, block: chain.block, diff: diffBalances(before, chain.state.balances), events: [],
      };
    }
    rec.invariants = checkAll(chain, address, mod);
    rec.allHold = rec.invariants.every((i) => i.ok);
    return rec;
  });

  const invariants = checkAll(chain, address, mod);
  return json({
    ok: true,
    contractId: sc.contractId,
    version: sc.version,
    steps,
    invariants,
    allHold: invariants.every((i) => i.ok),
    reverted: steps.filter((s) => !s.ok).length,
    totalGas: steps.reduce((sum, s) => sum + s.gasUsed, 0),
    events: chain.events,
    finalBalances: chain.state.balances,
    clock: { now: chain.now, block: chain.block },
  });
}

// --------------------------------------------------------------- permalink

function toBase64Url(text) {
  let bin = '';
  for (const b of new TextEncoder().encode(text)) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(text) {
  if (!/^[A-Za-z0-9_-]+$/.test(text) || text.length % 4 === 1) throw new TypeError('workbench hash payload is not base64url');
  const bin = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (text.length % 4)) % 4));
  const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/**
 * Deterministic permalink: the same scenario always gives the same hash, and
 * decodeWorkbenchHash(encodeWorkbenchHash(s)) equals the canonical form of s.
 * @param {object} scenario
 * @returns {string} '#workbench/<base64url of canonical JSON>'
 */
export function encodeWorkbenchHash(scenario) {
  return HASH_PREFIX + toBase64Url(JSON.stringify(normalizeWorkbenchScenario(scenario)));
}

/**
 * Read a scenario back out of a permalink hash. Throws TypeError for a hash
 * that is not a workbench permalink or does not decode, RangeError for one
 * that decodes to an out-of-range scenario.
 * @param {string} hash
 * @returns {object} the canonical scenario
 */
export function decodeWorkbenchHash(hash) {
  if (typeof hash !== 'string') throw new TypeError('decodeWorkbenchHash: hash must be a string');
  if (hash.length > MAX_HASH_LENGTH) throw new RangeError('decodeWorkbenchHash: hash is too long');
  if (!hash.startsWith(HASH_PREFIX)) throw new TypeError(`decodeWorkbenchHash: hash must start with ${HASH_PREFIX}`);
  let parsed;
  try {
    parsed = JSON.parse(fromBase64Url(hash.slice(HASH_PREFIX.length)));
  } catch (err) {
    throw new TypeError(`decodeWorkbenchHash: malformed permalink (${err && err.message ? err.message : String(err)})`);
  }
  return normalizeWorkbenchScenario(parsed);
}

// ----------------------------------------------------------------------- UI

// Inline styles keep the module self-contained; colours come from the page's
// design tokens in styles.css, with fallbacks for any other host page.
const T = {
  ink: 'var(--ink, #1b1d22)', soft: 'var(--ink-soft, #3d4250)', faint: 'var(--ink-faint, #6b7280)',
  surface: 'var(--surface, #ffffff)', sunken: 'var(--surface-sunken, #f4f4f2)', canvas: 'var(--canvas, #fbfbf9)',
  line: 'var(--hairline, #e4e4e0)', lineStrong: 'var(--hairline-strong, #cfcfca)',
  ok: 'var(--ok, #136c3a)', okBright: 'var(--ok-bright, #1fa356)', okTint: 'var(--ok-tint, #e8f6ee)',
  bad: 'var(--bad, #a3231b)', badBright: 'var(--bad-bright, #e0483e)', badTint: 'var(--bad-tint, #fdeceb)',
  mono: 'var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)', radius: 'var(--radius-sm, 8px)',
};

const S = {
  root: { display: 'grid', gap: '0.9rem', minWidth: '0', color: T.ink },
  panel: { display: 'grid', gap: '0.65rem', minWidth: '0', padding: '0.9rem 1rem', border: `1px solid ${T.line}`, borderRadius: T.radius, background: T.surface },
  head: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', justifyContent: 'space-between', gap: '0.4rem 1rem' },
  title: { margin: '0', fontSize: '1rem', fontWeight: '600' },
  kicker: { fontFamily: T.mono, fontSize: '0.66rem', letterSpacing: '0.09em', textTransform: 'uppercase', color: T.faint },
  hint: { margin: '0', color: T.faint, fontSize: '0.8rem', lineHeight: '1.5', overflowWrap: 'anywhere' },
  grid: { display: 'grid', gap: '0.6rem', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 11rem), 1fr))', minWidth: '0' },
  field: { display: 'grid', gap: '0.25rem', minWidth: '0' },
  label: { fontSize: '0.76rem', color: T.faint },
  input: { font: 'inherit', fontSize: '0.84rem', color: T.ink, background: T.surface, border: `1px solid ${T.lineStrong}`, borderRadius: '7px', padding: '0.4rem 0.55rem', width: '100%', maxWidth: '100%', minWidth: '0', boxSizing: 'border-box' },
  toggle: { display: 'flex', alignItems: 'center', gap: '0.5rem', minHeight: '2.3rem', padding: '0.3rem 0.65rem', border: `1px solid ${T.lineStrong}`, borderRadius: '7px', fontSize: '0.82rem', cursor: 'pointer', minWidth: '0' },
  rows: { display: 'grid', gap: '0.45rem', margin: '0', padding: '0', listStyle: 'none', minWidth: '0' },
  row: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.4rem', padding: '0.45rem 0.5rem', border: `1px solid ${T.line}`, borderRadius: '7px', background: T.sunken, minWidth: '0' },
  idx: { fontFamily: T.mono, fontSize: '0.72rem', color: T.faint, minWidth: '1.6rem' },
  bar: { display: 'flex', flexWrap: 'wrap', gap: '0.4rem', alignItems: 'center' },
  btn: { minHeight: '2.2rem', padding: '0.35rem 0.75rem', borderRadius: '7px', border: `1px solid ${T.lineStrong}`, background: T.surface, color: T.soft, cursor: 'pointer', font: 'inherit', fontSize: '0.8rem', maxWidth: '100%' },
  btnIcon: { minHeight: '2rem', minWidth: '2rem', padding: '0.2rem 0.45rem', borderRadius: '6px', border: `1px solid ${T.line}`, background: T.surface, color: T.soft, cursor: 'pointer', font: 'inherit', fontSize: '0.78rem' },
  btnPrimary: { minHeight: '2.4rem', padding: '0.4rem 1.1rem', borderRadius: '7px', border: `1px solid ${T.ink}`, background: T.ink, color: T.canvas, cursor: 'pointer', font: 'inherit', fontSize: '0.85rem', fontWeight: '600' },
  alert: { margin: '0', padding: '0.55rem 0.75rem', borderRadius: '7px', border: `1px solid ${T.badBright}`, background: T.badTint, color: T.bad, fontSize: '0.8rem', overflowWrap: 'anywhere' },
  stats: { display: 'grid', gap: '0.5rem', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 7.5rem), 1fr))' },
  stat: { display: 'grid', gap: '0.1rem', padding: '0.5rem 0.65rem', borderRadius: '7px', background: T.sunken, minWidth: '0' },
  statValue: { fontFamily: T.mono, fontSize: '1.05rem', fontWeight: '600', overflowWrap: 'anywhere' },
  lights: { display: 'flex', flexWrap: 'wrap', gap: '0.4rem', margin: '0', padding: '0', listStyle: 'none' },
  light: { display: 'inline-flex', alignItems: 'center', gap: '0.45rem', padding: '0.3rem 0.65rem', borderRadius: '999px', fontSize: '0.78rem', maxWidth: '100%', overflowWrap: 'anywhere' },
  dot: { flex: '0 0 auto', width: '0.7rem', height: '0.7rem', borderRadius: '50%' },
  card: { display: 'grid', gap: '0.5rem', padding: '0.7rem 0.85rem', borderRadius: '7px', border: `1px solid ${T.line}`, background: T.surface, minWidth: '0' },
  cardHead: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: '0.35rem 0.6rem', minWidth: '0' },
  code: { fontFamily: T.mono, fontSize: '0.8rem', overflowWrap: 'anywhere', minWidth: '0' },
  tag: { fontFamily: T.mono, fontSize: '0.68rem', letterSpacing: '0.05em', textTransform: 'uppercase', padding: '0.12rem 0.45rem', borderRadius: '5px', border: `1px solid ${T.line}`, color: T.faint },
  scroll: { overflowX: 'auto', maxWidth: '100%', minWidth: '0' },
  table: { width: '100%', borderCollapse: 'collapse', fontFamily: T.mono, fontSize: '0.75rem' },
  th: { textAlign: 'left', fontWeight: '500', color: T.faint, padding: '0.25rem 0.5rem 0.25rem 0', borderBottom: `1px solid ${T.line}`, whiteSpace: 'nowrap' },
  td: { padding: '0.25rem 0.5rem 0.25rem 0', borderBottom: `1px solid ${T.line}`, overflowWrap: 'anywhere', verticalAlign: 'top' },
};

function make(doc, tag, { cls, text, attrs, style } = {}) {
  const node = doc.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  if (attrs) for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null && v !== false) node.setAttribute(k, v === true ? '' : String(v));
  if (style) Object.assign(node.style, style);
  return node;
}

const fmtInt = (n) => (typeof n === 'number' ? n.toLocaleString('en-US') : String(n));
const fmtDelta = (n) => (n > 0 ? `+${fmtInt(n)}` : n < 0 ? `-${fmtInt(-n)}` : '0');
const errText = (err) => (err && err.message ? err.message : String(err));

let instances = 0;

/**
 * Render the workbench into container.
 * @param {HTMLElement} container
 * @param {{ scenario?: object, hash?: string, autorun?: boolean,
 *           onRun?: (result: object, scenario: object) => void }} [opts]
 *   scenario or hash pick the opening scenario (else a '#workbench/' address
 *   bar hash, else DEFAULT_SCENARIO); autorun (default true) runs it at once.
 * @returns {{ run(): Promise<object|null>, getScenario(): object,
 *   setScenario(s: object): void, getHash(): string, fromHash: boolean, element: HTMLElement }}
 */
export function renderWorkbench(container, opts = {}) {
  if (!container || typeof container.replaceChildren !== 'function' || !container.ownerDocument) {
    throw new TypeError('renderWorkbench needs a DOM element container');
  }
  if (!isRecord(opts)) throw new TypeError('renderWorkbench options must be an object');
  if (opts.onRun !== undefined && typeof opts.onRun !== 'function') throw new TypeError('opts.onRun must be a function');
  const doc = container.ownerDocument;
  const win = doc.defaultView;
  const uid = `wb${++instances}`;

  // ---- opening scenario
  let opening = DEFAULT_SCENARIO;
  let fromHash = false;
  if (opts.scenario !== undefined) opening = normalizeWorkbenchScenario(opts.scenario);
  else if (opts.hash !== undefined) {
    opening = decodeWorkbenchHash(opts.hash);
    fromHash = true;
  } else {
    const h = win && win.location && typeof win.location.hash === 'string' ? win.location.hash : '';
    if (h.startsWith(HASH_PREFIX)) {
      try {
        opening = decodeWorkbenchHash(h);
        fromHash = true;
      } catch {
        opening = DEFAULT_SCENARIO;
      }
    }
  }

  // ---- editable model: numbers and args stay as typed text until Run
  const toModel = (sc) => ({
    contractId: sc.contractId,
    version: sc.version,
    strictOrigin: sc.strictOrigin === true,
    revokeCtxOnExit: sc.revokeCtxOnExit === true,
    funds: (sc.funds ?? []).map((f) => ({ account: f.account, token: f.token, amount: String(f.amount) })),
    steps: sc.steps.map((s) => ({
      kind: s.kind,
      from: s.from ?? 'alice',
      to: s.to ?? '',
      method: s.method ?? '',
      args: JSON.stringify(s.args ?? []),
      seconds: String(s.seconds ?? 60),
      account: s.account ?? 'alice',
      token: s.token ?? 'USDX',
      amount: String(s.amount ?? 1000),
    })),
  });
  let model = toModel(opening);

  const toScenario = () => {
    const num = (text, where) => {
      const t = String(text).trim();
      if (!/^-?\d+$/.test(t)) throw new RangeError(`${where} must be a whole number`);
      return Number(t);
    };
    return normalizeWorkbenchScenario({
      contractId: model.contractId,
      version: model.version,
      strictOrigin: model.strictOrigin,
      revokeCtxOnExit: model.revokeCtxOnExit,
      funds: model.funds.map((f, i) => ({ account: f.account.trim(), token: f.token.trim(), amount: num(f.amount, `Funding row ${i + 1}: amount`) })),
      steps: model.steps.map((s, i) => {
        if (s.kind === 'advance') return { kind: 'advance', seconds: num(s.seconds, `Step ${i + 1}: seconds`) };
        if (s.kind === 'fund') return { kind: 'fund', account: s.account.trim(), token: s.token.trim(), amount: num(s.amount, `Step ${i + 1}: amount`) };
        let args;
        try {
          args = JSON.parse(s.args.trim() === '' ? '[]' : s.args);
        } catch (err) {
          throw new TypeError(`Step ${i + 1}: args must be a JSON array (${errText(err)})`);
        }
        const tx = { kind: 'tx', from: s.from.trim(), method: s.method.trim(), args };
        if (s.to.trim() !== '') tx.to = s.to.trim();
        return tx;
      }),
    });
  };

  // ---- shell
  const root = make(doc, 'div', { cls: 'workbench', attrs: { 'data-workbench': uid }, style: S.root });
  const head = make(doc, 'div', { style: S.head });
  const titleBox = make(doc, 'div', { style: { display: 'grid', gap: '0.15rem', minWidth: '0' } });
  titleBox.append(
    make(doc, 'span', { text: 'Workbench', style: S.kicker }),
    make(doc, 'h4', { text: 'Compose transactions, watch every invariant', style: S.title }),
  );
  head.append(titleBox, make(doc, 'p', { text: 'Runs on the real Breach Lab engine with play money, entirely in your browser.', style: { ...S.hint, maxWidth: '34rem' } }));

  // ---- contract config
  const config = make(doc, 'section', { cls: 'wb-config', attrs: { 'aria-label': 'Contract and chain settings' }, style: S.panel });
  const field = (labelText, control, id) => {
    const f = make(doc, 'div', { style: S.field });
    f.append(make(doc, 'label', { text: labelText, attrs: { for: id }, style: S.label }), control);
    return f;
  };
  const contractSel = make(doc, 'select', { cls: 'wb-contract', attrs: { id: `${uid}-contract` }, style: S.input });
  for (const c of contracts) contractSel.append(make(doc, 'option', { text: `${c.meta?.title ?? c.id} (${c.id})`, attrs: { value: c.id } }));
  const versionSel = make(doc, 'select', { cls: 'wb-version', attrs: { id: `${uid}-version` }, style: S.input });
  const toggle = (key, text, hintText) => {
    const lab = make(doc, 'label', { cls: 'wb-toggle', attrs: { title: hintText }, style: S.toggle });
    const box = make(doc, 'input', { cls: `wb-${key}`, attrs: { type: 'checkbox', 'data-flag': key } });
    box.checked = model[key];
    box.addEventListener('change', () => { model[key] = box.checked; markDirty(); });
    lab.append(box, make(doc, 'span', { text, style: S.code }));
    return { lab, box };
  };
  const strictT = toggle('strictOrigin', 'strictOrigin', 'Reject top-level transactions whose sender is a deployed contract');
  const revokeT = toggle('revokeCtxOnExit', 'revokeCtxOnExit', 'Revoke a call frame ctx as soon as that frame exits');
  const toggles = make(doc, 'div', { style: { ...S.field, alignContent: 'end' } });
  toggles.append(make(doc, 'span', { text: 'Chain options', style: S.label }));
  const toggleRow = make(doc, 'div', { style: S.bar });
  toggleRow.append(strictT.lab, revokeT.lab);
  toggles.append(toggleRow);
  const configGrid = make(doc, 'div', { style: S.grid });
  configGrid.append(field('Contract', contractSel, `${uid}-contract`), field('Version', versionSel, `${uid}-version`), toggles);
  const summary = make(doc, 'p', { cls: 'wb-summary', style: S.hint });
  config.append(configGrid, summary);

  const methodsList = make(doc, 'datalist', { attrs: { id: `${uid}-methods` } });
  const fillVersions = () => {
    const entry = MANIFEST.get(model.contractId);
    versionSel.replaceChildren(...entry.versions.map((v) => make(doc, 'option', { text: v === entry.latest ? `${v} (latest)` : v, attrs: { value: v } })));
    versionSel.value = model.version;
    summary.textContent = entry.meta?.summary ?? '';
    const deps = dependenciesOf(model.contractId);
    if (deps.length > 0) summary.textContent += ` Also deployed at their own ids (latest): ${deps.join(', ')}.`;
  };
  const fillMethods = () => {
    const want = `${model.contractId}/${model.version}`;
    loadModule(model.contractId, model.version).then((mod) => {
      if (`${model.contractId}/${model.version}` !== want) return;
      const names = Object.keys(mod.contract).filter((k) => typeof mod.contract[k] === 'function').sort();
      methodsList.replaceChildren(...names.map((n) => make(doc, 'option', { attrs: { value: n } })));
    }).catch(() => methodsList.replaceChildren());
  };
  contractSel.addEventListener('change', () => {
    model.contractId = contractSel.value;
    model.version = MANIFEST.get(model.contractId).latest;
    fillVersions();
    fillMethods();
    renderSteps();
    markDirty();
  });
  versionSel.addEventListener('change', () => { model.version = versionSel.value; fillMethods(); markDirty(); });

  // ---- composer
  const textInput = (value, label, onInput, extra = {}) => {
    const el = make(doc, 'input', { attrs: { type: 'text', 'aria-label': label, spellcheck: 'false', autocomplete: 'off', ...extra.attrs }, style: { ...S.input, ...extra.style } });
    el.value = value;
    el.addEventListener('input', () => { onInput(el.value); markDirty(); });
    return el;
  };
  const iconBtn = (text, label, onClick, disabled) => {
    const b = make(doc, 'button', { text, attrs: { type: 'button', 'aria-label': label, title: label, disabled: disabled ? true : undefined }, style: { ...S.btnIcon, opacity: disabled ? '0.4' : '1' } });
    b.addEventListener('click', onClick);
    return b;
  };
  const grow = (rem) => ({ flex: `1 1 ${rem}rem`, width: 'auto' });

  const fundsPanel = make(doc, 'section', { cls: 'wb-funds', attrs: { 'aria-label': 'Starting balances' }, style: S.panel });
  const fundsList = make(doc, 'ol', { style: S.rows });
  const renderFunds = () => {
    fundsList.replaceChildren(...model.funds.map((f, i) => {
      const li = make(doc, 'li', { cls: 'wb-fund-row', style: S.row });
      li.append(
        textInput(f.account, `Funding row ${i + 1} account`, (v) => { f.account = v; }, { style: grow(6) }),
        textInput(f.amount, `Funding row ${i + 1} amount`, (v) => { f.amount = v; }, { attrs: { inputmode: 'numeric' }, style: grow(5) }),
        textInput(f.token, `Funding row ${i + 1} token`, (v) => { f.token = v; }, { style: grow(5) }),
        iconBtn('Remove', `Remove funding row ${i + 1}`, () => { model.funds.splice(i, 1); renderFunds(); markDirty(); }),
      );
      return li;
    }));
    if (model.funds.length === 0) fundsList.append(make(doc, 'li', { text: 'No starting balances: every account begins at zero.', style: { ...S.hint, padding: '0.5rem', border: `1px dashed ${T.lineStrong}`, borderRadius: '7px' } }));
  };
  const addFund = make(doc, 'button', { cls: 'wb-add-fund', text: '+ Starting balance', attrs: { type: 'button' }, style: S.btn });
  addFund.addEventListener('click', () => { model.funds.push({ account: 'bob', token: 'USDX', amount: '1000' }); renderFunds(); markDirty(); });
  const fundsHead = make(doc, 'div', { style: S.head });
  fundsHead.append(make(doc, 'span', { text: 'Starting balances (account, amount, token)', style: S.kicker }), addFund);
  fundsPanel.append(fundsHead, fundsList);

  const stepsPanel = make(doc, 'section', { cls: 'wb-steps', attrs: { 'aria-label': 'Step sequence' }, style: S.panel });
  const stepsList = make(doc, 'ol', { style: S.rows });
  const renderSteps = () => {
    stepsList.replaceChildren(...model.steps.map((s, i) => {
      const li = make(doc, 'li', { cls: 'wb-step-row', attrs: { 'data-kind': s.kind }, style: S.row });
      const kindSel = make(doc, 'select', { attrs: { 'aria-label': `Step ${i + 1} kind` }, style: { ...S.input, width: 'auto', flex: '0 0 auto' } });
      for (const k of STEP_KINDS) kindSel.append(make(doc, 'option', { text: k, attrs: { value: k } }));
      kindSel.value = s.kind;
      kindSel.addEventListener('change', () => { s.kind = kindSel.value; renderSteps(); markDirty(); });
      li.append(make(doc, 'span', { text: String(i + 1).padStart(2, '0'), style: S.idx }), kindSel);
      if (s.kind === 'tx') {
        li.append(
          textInput(s.from, `Step ${i + 1} sender`, (v) => { s.from = v; }, { attrs: { placeholder: 'from' }, style: grow(5) }),
          textInput(s.method, `Step ${i + 1} method`, (v) => { s.method = v; }, { attrs: { placeholder: 'method', list: `${uid}-methods` }, style: grow(7) }),
          textInput(s.args, `Step ${i + 1} args as JSON array`, (v) => { s.args = v; }, { attrs: { placeholder: '[args]' }, style: { ...grow(6), fontFamily: T.mono } }),
          textInput(s.to, `Step ${i + 1} target address (empty = the contract)`, (v) => { s.to = v; }, { attrs: { placeholder: `to: ${model.contractId}` }, style: grow(6) }),
        );
      } else if (s.kind === 'advance') {
        li.append(
          textInput(s.seconds, `Step ${i + 1} seconds to advance`, (v) => { s.seconds = v; }, { attrs: { inputmode: 'numeric' }, style: grow(5) }),
          make(doc, 'span', { text: 'seconds, mines one block', style: { ...S.hint, flex: '1 1 8rem' } }),
        );
      } else {
        li.append(
          textInput(s.account, `Step ${i + 1} account`, (v) => { s.account = v; }, { style: grow(5) }),
          textInput(s.amount, `Step ${i + 1} amount`, (v) => { s.amount = v; }, { attrs: { inputmode: 'numeric' }, style: grow(5) }),
          textInput(s.token, `Step ${i + 1} token`, (v) => { s.token = v; }, { style: grow(5) }),
        );
      }
      const move = (to) => () => { const [x] = model.steps.splice(i, 1); model.steps.splice(to, 0, x); renderSteps(); markDirty(); };
      const tools = make(doc, 'span', { style: { display: 'inline-flex', gap: '0.25rem', marginLeft: 'auto' } });
      tools.append(
        iconBtn('Up', `Move step ${i + 1} up`, move(i - 1), i === 0),
        iconBtn('Down', `Move step ${i + 1} down`, move(i + 1), i === model.steps.length - 1),
        iconBtn('Remove', `Remove step ${i + 1}`, () => { model.steps.splice(i, 1); renderSteps(); markDirty(); }, model.steps.length === 1),
      );
      li.append(tools);
      return li;
    }));
  };
  const addBar = make(doc, 'div', { style: S.bar });
  const blank = { from: 'alice', to: '', method: '', args: '[]', seconds: '60', account: 'alice', token: 'USDX', amount: '1000' };
  for (const k of STEP_KINDS) {
    const b = make(doc, 'button', { cls: `wb-add-${k}`, text: `+ ${k === 'tx' ? 'Transaction' : k === 'advance' ? 'Advance time' : 'Fund'}`, attrs: { type: 'button', 'data-add-step': k }, style: S.btn });
    b.addEventListener('click', () => {
      if (model.steps.length >= MAX_STEPS) return;
      model.steps.push({ ...blank, kind: k });
      renderSteps();
      markDirty();
    });
    addBar.append(b);
  }
  const stepsHead = make(doc, 'div', { style: S.head });
  stepsHead.append(make(doc, 'span', { text: 'Step sequence', style: S.kicker }), addBar);
  stepsPanel.append(stepsHead, stepsList, methodsList);

  // ---- actions + permalink
  const actions = make(doc, 'div', { style: { ...S.bar, justifyContent: 'space-between' } });
  const runBtn = make(doc, 'button', { cls: 'wb-run', text: 'Run scenario', attrs: { type: 'button', 'data-workbench-action': 'run' }, style: S.btnPrimary });
  const resetBtn = make(doc, 'button', { cls: 'wb-reset', text: 'Load example', attrs: { type: 'button' }, style: S.btn });
  const linkBox = make(doc, 'div', { style: { ...S.bar, flex: '1 1 18rem', flexWrap: 'nowrap', minWidth: '0' } });
  const linkInput = make(doc, 'input', { cls: 'wb-permalink', attrs: { type: 'text', readonly: true, 'aria-label': 'Permalink to this scenario' }, style: { ...S.input, fontFamily: T.mono, fontSize: '0.74rem', flex: '1 1 auto' } });
  const copyBtn = make(doc, 'button', { cls: 'wb-copy', text: 'Copy link', attrs: { type: 'button' }, style: { ...S.btn, flex: '0 0 auto' } });
  linkBox.append(linkInput, copyBtn);
  const leftActions = make(doc, 'div', { style: S.bar });
  leftActions.append(runBtn, resetBtn);
  actions.append(leftActions, linkBox);
  const status = make(doc, 'p', { cls: 'wb-status', attrs: { role: 'status', 'aria-live': 'polite' }, style: S.hint });

  // ---- results
  const results = make(doc, 'section', { cls: 'wb-results', attrs: { 'aria-label': 'Workbench results', 'aria-live': 'polite' }, style: S.panel });

  const light = (inv, compact) => {
    const li = make(doc, 'li', {
      cls: 'wb-light',
      attrs: { 'data-ok': String(inv.ok), title: inv.description ?? inv.name },
      style: { ...S.light, background: inv.ok ? T.okTint : T.badTint, color: inv.ok ? T.ok : T.bad, ...(compact ? { padding: '0.15rem 0.5rem', fontSize: '0.72rem' } : {}) },
    });
    li.append(
      make(doc, 'span', { attrs: { 'aria-hidden': 'true' }, style: { ...S.dot, background: inv.ok ? T.okBright : T.badBright, boxShadow: `0 0 0 3px ${inv.ok ? T.okTint : T.badTint}, 0 0 8px ${inv.ok ? T.okBright : T.badBright}` } }),
      make(doc, 'span', { text: `${inv.ok ? 'holds' : 'BROKEN'}: ${inv.name}`, style: { overflowWrap: 'anywhere' } }),
    );
    return li;
  };
  const table = (cols, rows) => {
    const wrap = make(doc, 'div', { style: S.scroll });
    const t = make(doc, 'table', { style: S.table });
    const thead = make(doc, 'thead');
    const tr = make(doc, 'tr');
    for (const c of cols) tr.append(make(doc, 'th', { text: c, attrs: { scope: 'col' }, style: S.th }));
    thead.append(tr);
    const tbody = make(doc, 'tbody');
    for (const r of rows) {
      const row = make(doc, 'tr');
      for (const cell of r) row.append(make(doc, 'td', { text: cell.text, style: { ...S.td, ...cell.style } }));
      tbody.append(row);
    }
    t.append(thead, tbody);
    wrap.append(t);
    return wrap;
  };
  const deltaStyle = (d) => ({ color: d > 0 ? T.ok : d < 0 ? T.bad : T.faint, fontWeight: '600', whiteSpace: 'nowrap' });
  const stat = (labelText, value, tone) => {
    const s = make(doc, 'div', { style: S.stat });
    s.append(make(doc, 'span', { text: labelText, style: S.kicker }), make(doc, 'span', { text: value, style: { ...S.statValue, color: tone ?? T.ink } }));
    return s;
  };

  const stepCard = (s) => {
    const card = make(doc, 'li', { cls: 'wb-step', attrs: { 'data-ok': String(s.ok), 'data-kind': s.kind }, style: { ...S.card, borderLeft: `3px solid ${s.ok ? (s.allHold ? T.okBright : T.badBright) : T.badBright}`, borderLeftStyle: s.ok ? 'solid' : 'dashed' } });
    const h = make(doc, 'div', { style: S.cardHead });
    h.append(
      make(doc, 'span', { text: String(s.index + 1).padStart(2, '0'), style: S.idx }),
      make(doc, 'span', { text: s.kind, style: S.tag }),
      make(doc, 'code', { text: s.label, style: { ...S.code, flex: '1 1 12rem' } }),
      make(doc, 'span', { cls: 'wb-step-state', text: s.ok ? 'ok' : 'reverted', style: { ...S.tag, color: s.ok ? T.ok : T.bad, borderColor: s.ok ? T.okBright : T.badBright, background: s.ok ? T.okTint : T.badTint } }),
      make(doc, 'span', { cls: 'wb-step-gas', text: `gas ${fmtInt(s.gasUsed)}`, style: S.tag }),
      make(doc, 'span', { text: `t=${fmtInt(s.now)}s #${s.block}`, style: S.tag }),
    );
    card.append(h);
    if (!s.ok) card.append(make(doc, 'p', { cls: 'wb-step-error', text: s.error, style: S.alert }));
    if (s.kind === 'tx' && s.ok && s.result !== null) card.append(make(doc, 'p', { text: `returned ${JSON.stringify(s.result)}`, style: { ...S.hint, fontFamily: T.mono } }));
    if (s.diff.length > 0) {
      card.append(table(['account', 'token', 'before', 'after', 'change'], s.diff.map((d) => [
        { text: d.address }, { text: d.token }, { text: fmtInt(d.before) }, { text: fmtInt(d.after) }, { text: fmtDelta(d.delta), style: deltaStyle(d.delta) },
      ])));
    } else if (s.ok && s.kind !== 'advance') {
      card.append(make(doc, 'p', { text: 'No balance changed.', style: S.hint }));
    }
    if (s.events.length > 0) {
      const ev = make(doc, 'ul', { cls: 'wb-step-events', style: { ...S.rows, gap: '0.2rem' } });
      for (const e of s.events) ev.append(make(doc, 'li', { text: `event ${e.name} @${e.address} ${JSON.stringify(e.data)}`, style: S.code }));
      card.append(ev);
    }
    const lights = make(doc, 'ul', { cls: 'wb-step-invariants', attrs: { 'aria-label': `Invariants after step ${s.index + 1}` }, style: S.lights });
    for (const inv of s.invariants) lights.append(light(inv, true));
    card.append(lights);
    return card;
  };

  const showResult = (res) => {
    const verdict = res.allHold ? 'All invariants hold' : 'Invariant broken';
    const banner = make(doc, 'div', { cls: 'wb-verdict', attrs: { 'data-hold': String(res.allHold) }, style: { ...S.head, padding: '0.6rem 0.8rem', borderRadius: '7px', background: res.allHold ? T.okTint : T.badTint, color: res.allHold ? T.ok : T.bad } });
    banner.append(
      make(doc, 'strong', { text: verdict, style: { fontSize: '0.95rem' } }),
      make(doc, 'span', { text: `${res.contractId} ${res.version}`, style: S.code }),
    );
    const stats = make(doc, 'div', { cls: 'wb-stats', style: S.stats });
    stats.append(
      stat('Total gas', fmtInt(res.totalGas)),
      stat('Steps', `${res.steps.length - res.reverted} / ${res.steps.length} ok`, res.reverted ? T.bad : T.ok),
      stat('Events', fmtInt(res.events.length)),
      stat('Clock', `${fmtInt(res.clock.now)}s #${res.clock.block}`),
    );
    const lights = make(doc, 'ul', { cls: 'wb-invariants', attrs: { 'aria-label': 'Final invariants' }, style: S.lights });
    for (const inv of res.invariants) lights.append(light(inv, false));
    const steps = make(doc, 'ol', { cls: 'wb-trace', style: S.rows });
    for (const s of res.steps) steps.append(stepCard(s));
    const balRows = [];
    for (const acct of Object.keys(res.finalBalances).sort()) {
      for (const token of Object.keys(res.finalBalances[acct]).sort()) balRows.push([{ text: acct }, { text: token }, { text: fmtInt(res.finalBalances[acct][token]) }]);
    }
    results.replaceChildren(
      banner,
      stats,
      make(doc, 'span', { text: 'Invariants after the last step', style: S.kicker }),
      lights,
      make(doc, 'span', { text: 'Per-step trace', style: S.kicker }),
      steps,
      make(doc, 'span', { text: 'Final balances', style: S.kicker }),
      balRows.length ? table(['account', 'token', 'balance'], balRows) : make(doc, 'p', { text: 'No balances.', style: S.hint }),
    );
  };
  const showError = (err) => {
    results.replaceChildren(make(doc, 'p', { cls: 'wb-error', text: `Cannot run: ${errText(err)}`, attrs: { role: 'alert' }, style: S.alert }));
  };
  const showEmpty = () => {
    results.replaceChildren(make(doc, 'p', { text: 'Press Run scenario: the per-step trace, balance changes, gas, events and invariant lights appear here.', style: { ...S.hint, padding: '1rem', border: `1px dashed ${T.lineStrong}`, borderRadius: '7px', textAlign: 'center' } }));
  };

  // ---- behaviour
  let runSeq = 0;
  let dirty = false;
  function markDirty() {
    dirty = true;
    status.textContent = 'Edited: press Run scenario to see the new result.';
    updateLink();
  }
  function hrefFor(hash) {
    try {
      if (win && win.location && /^https?:$|^file:$/.test(win.location.protocol)) return `${win.location.origin === 'null' ? '' : win.location.origin}${win.location.pathname}${win.location.search}${hash}`;
    } catch { /* opaque origin */ }
    return hash;
  }
  function updateLink() {
    try {
      linkInput.value = hrefFor(encodeWorkbenchHash(toScenario()));
      linkInput.removeAttribute('aria-invalid');
    } catch (err) {
      linkInput.value = '';
      linkInput.setAttribute('aria-invalid', 'true');
      linkInput.placeholder = `Fix the scenario first: ${errText(err)}`;
    }
  }

  const run = async () => {
    const seq = ++runSeq;
    let scenario;
    try {
      scenario = toScenario();
    } catch (err) {
      showError(err);
      status.textContent = 'The scenario has an input error.';
      return null;
    }
    runBtn.disabled = true;
    status.textContent = 'Running…';
    try {
      const res = await runWorkbenchScenario(scenario);
      if (seq !== runSeq) return res;
      dirty = false;
      showResult(res);
      status.textContent = `Ran ${res.steps.length} step${res.steps.length === 1 ? '' : 's'}: ${res.reverted} reverted, ${fmtInt(res.totalGas)} gas, ${res.allHold ? 'every invariant holds' : 'an invariant is broken'}.`;
      if (opts.onRun) opts.onRun(res, scenario);
      return res;
    } catch (err) {
      if (seq === runSeq) {
        showError(err);
        status.textContent = 'The run failed.';
      }
      return null;
    } finally {
      if (seq === runSeq) runBtn.disabled = false;
    }
  };

  const sync = () => {
    contractSel.value = model.contractId;
    fillVersions();
    fillMethods();
    strictT.box.checked = model.strictOrigin;
    revokeT.box.checked = model.revokeCtxOnExit;
    renderFunds();
    renderSteps();
    updateLink();
  };
  const setScenario = (sc) => {
    model = toModel(normalizeWorkbenchScenario(sc));
    sync();
    dirty = true;
  };

  runBtn.addEventListener('click', () => { run(); });
  resetBtn.addEventListener('click', () => { setScenario(DEFAULT_SCENARIO); run(); });
  copyBtn.addEventListener('click', () => {
    if (!linkInput.value) return;
    const done = () => { copyBtn.textContent = 'Copied'; win?.setTimeout?.(() => { copyBtn.textContent = 'Copy link'; }, 1600); };
    const clip = win?.navigator?.clipboard;
    if (clip && typeof clip.writeText === 'function') clip.writeText(linkInput.value).then(done, () => { linkInput.select(); });
    else linkInput.select();
  });

  sync();
  showEmpty();
  status.textContent = fromHash ? 'Loaded from the permalink.' : '';
  root.append(head, config, fundsPanel, stepsPanel, actions, status, results);
  container.replaceChildren(root);
  if (opts.autorun !== false) run();

  return {
    run,
    getScenario: () => toScenario(),
    setScenario,
    getHash: () => encodeWorkbenchHash(toScenario()),
    get dirty() { return dirty; },
    fromHash,
    element: root,
  };
}
