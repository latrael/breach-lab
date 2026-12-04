// Breach Lab mempool: deterministic transaction ordering and atomic bundles.
//
// Plain ES module, no dependencies (no node:* imports), runs in Node and the
// browser. Nothing here reads wall-clock time or randomness, so the same
// submissions always produce the same order, trace and profit numbers.
//
//   createMempool(chain)       pending pool: submit, pending, ordered, remove,
//                              clear, mine (execute in gas-price order).
//   orderByGasPrice(txs)       new array sorted by descending gasPrice; equal
//                              prices keep submission (input) order.
//   executeBundle(chain, txs, opts)
//                              runs txs in the given order, e.g.
//                              [frontRun, victimTx, backRun], and reports
//                              { ok, bundleResults, attackerProfit,
//                                victimSlippage, invariants, ... }.
//
// A bundle is atomic by default: if any tx fails, or an invariant fails after
// the bundle, balances, storage, trace and events are rolled back to what they
// were before the bundle (the clock is never touched by execute, so it needs
// no rollback). Pass { atomic: false } to keep the effects of the txs that ran.
//
// Profit and slippage are net balance changes per token, as plain objects
// ({ USDC: 12, ETH: -3 }, zero entries omitted). Pass opts.token to get a
// single number instead.

import { checkInvariants } from './invariants.mjs';

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function priceOf(tx, i) {
  if (!isRecord(tx)) throw new TypeError(`transaction ${i} must be an object`);
  const p = tx.gasPrice === undefined ? 0 : tx.gasPrice;
  if (typeof p !== 'number' || !Number.isFinite(p) || p < 0) {
    throw new RangeError(`transaction ${i}: gasPrice must be a non-negative finite number, got ${String(p)}`);
  }
  return p;
}

/**
 * Sort transactions by descending gasPrice. Ties keep submission order.
 * A missing gasPrice counts as 0. Does not mutate the input.
 * @param {Array<{ gasPrice?: number }>} txs
 * @returns {Array<object>}
 */
export function orderByGasPrice(txs) {
  if (!Array.isArray(txs)) throw new TypeError('orderByGasPrice: txs must be an array');
  return txs
    .map((tx, i) => ({ tx, i, p: priceOf(tx, i) }))
    .sort((a, b) => (b.p - a.p) || (a.i - b.i))
    .map((e) => e.tx);
}

// ---------------------------------------------------------------------------
// Rollback helpers (in place, so references to chain.state stay valid)

function takePoint(chain) {
  return {
    balances: structuredClone(chain.state.balances),
    storage: structuredClone(chain.state.storage),
    trace: chain.trace.length,
    events: chain.events.length,
  };
}

function replaceContents(target, saved) {
  for (const key of Object.keys(target)) delete target[key];
  for (const key of Object.keys(saved)) {
    Object.defineProperty(target, key, { value: saved[key], writable: true, enumerable: true, configurable: true });
  }
}

function rollback(chain, point) {
  replaceContents(chain.state.balances, structuredClone(point.balances));
  replaceContents(chain.state.storage, structuredClone(point.storage));
  chain.trace.length = point.trace;
  chain.events.length = point.events;
}

// Net per-token balance change of `addr` between two balance trees.
function deltaFor(before, after, addr) {
  const a = Object.hasOwn(before, addr) ? before[addr] : {};
  const b = Object.hasOwn(after, addr) ? after[addr] : {};
  const out = {};
  for (const token of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
    const d = (Object.hasOwn(b, token) ? b[token] : 0) - (Object.hasOwn(a, token) ? a[token] : 0);
    if (d !== 0) out[token] = d;
  }
  return out;
}

function shape(delta, token) {
  if (token === undefined) return delta;
  return Object.hasOwn(delta, token) ? delta[token] : 0;
}

function checkTx(tx, i) {
  if (!isRecord(tx)) throw new TypeError(`bundle tx ${i} must be an object`);
  for (const k of ['from', 'to', 'method']) {
    if (typeof tx[k] !== 'string' || tx[k].length === 0) throw new TypeError(`bundle tx ${i}: ${k} must be a non-empty string`);
  }
  if (tx.args !== undefined && !Array.isArray(tx.args)) throw new TypeError(`bundle tx ${i}: args must be an array`);
}

function runTx(chain, tx) {
  const { from, to, method } = tx;
  return chain.execute({ from, to, method, args: tx.args === undefined ? [] : tx.args });
}

// Default invariant: no negative or non-integer balance anywhere.
const SANE_BALANCES = {
  name: 'balances-non-negative-integers',
  check: (view) => Object.values(view.state.balances).every((acct) =>
    Object.values(acct).every((n) => Number.isSafeInteger(n) && n >= 0)),
};

/**
 * Execute an ordered bundle against `chain`.
 * @param {object} chain a createChain() chain
 * @param {Array<{from:string,to:string,method:string,args?:unknown[]}>} bundleTxs
 * @param {{ attacker?: string, victim?: string, token?: string, atomic?: boolean,
 *   invariants?: Array<{name:string,check:(view:object)=>boolean}> }} [opts]
 *   attacker defaults to the sender of the first tx, victim to the sender of
 *   the second tx of a bundle of three or more (the sandwiched tx).
 * @returns {{ ok: boolean, bundleResults: Array, attackerProfit: object|number,
 *   victimSlippage: object|number|null, invariants: Array, attacker: string|null,
 *   victim: string|null, reverted: boolean, error?: string }}
 */
export function executeBundle(chain, bundleTxs, opts = {}) {
  if (!chain || typeof chain.execute !== 'function' || !chain.state) throw new TypeError('executeBundle: chain must be a createChain() chain');
  if (!Array.isArray(bundleTxs)) throw new TypeError('executeBundle: bundleTxs must be an array');
  if (!isRecord(opts)) throw new TypeError('executeBundle: opts must be an object');
  bundleTxs.forEach(checkTx);
  const atomic = opts.atomic !== false;
  const extra = opts.invariants === undefined ? [] : opts.invariants;
  if (!Array.isArray(extra)) throw new TypeError('executeBundle: opts.invariants must be an array');
  const invs = [SANE_BALANCES, ...extra];

  const attacker = typeof opts.attacker === 'string' ? opts.attacker : bundleTxs.length ? bundleTxs[0].from : null;
  const victim = typeof opts.victim === 'string' ? opts.victim : bundleTxs.length >= 3 ? bundleTxs[1].from : null;
  const victimTx = bundleTxs.find((t, i) => t.from === victim && (opts.victim !== undefined || i === 1));

  const start = takePoint(chain);

  // Baseline: what the victim would have received had their tx run first,
  // alone, on the pre-bundle state. Rolled back before the real run.
  let baseline = null;
  if (victim !== null && victimTx) {
    const b0 = structuredClone(chain.state.balances);
    const r = runTx(chain, victimTx);
    if (r.ok) baseline = deltaFor(b0, chain.state.balances, victim);
    rollback(chain, start);
  }

  const before = structuredClone(chain.state.balances);
  const bundleResults = [];
  let failed = -1;
  for (let i = 0; i < bundleTxs.length; i++) {
    const r = runTx(chain, bundleTxs[i]);
    bundleResults.push({ index: i, from: bundleTxs[i].from, to: bundleTxs[i].to, method: bundleTxs[i].method, ...r });
    if (!r.ok && failed < 0) {
      failed = i;
      if (atomic) break;
    }
  }

  const view = { chain, state: chain.state, before, snapshot: () => chain.snapshot() };
  const invariants = checkInvariants(view, invs);
  const invariantsOk = invariants.every((r) => r.ok);
  const ok = failed < 0 && invariantsOk;

  // Profit is measured on the executed state, before any rollback.
  const profit = attacker === null ? {} : deltaFor(before, chain.state.balances, attacker);
  let slippage = null;
  if (baseline !== null) {
    const actual = deltaFor(before, chain.state.balances, victim);
    slippage = {};
    for (const token of [...new Set([...Object.keys(baseline), ...Object.keys(actual)])].sort()) {
      const d = (Object.hasOwn(baseline, token) ? baseline[token] : 0) - (Object.hasOwn(actual, token) ? actual[token] : 0);
      if (d !== 0) slippage[token] = d; // positive: victim ended up worse off than without the bundle
    }
  }

  let reverted = false;
  if (!ok && atomic) {
    rollback(chain, start);
    reverted = true;
  }

  const out = {
    ok,
    bundleResults,
    attackerProfit: reverted ? shape({}, opts.token) : shape(profit, opts.token),
    victimSlippage: slippage === null ? null : reverted ? shape({}, opts.token) : shape(slippage, opts.token),
    invariants,
    attacker,
    victim,
    reverted,
  };
  if (failed >= 0) out.error = `bundle tx ${failed} failed: ${bundleResults[failed].error}`;
  else if (!invariantsOk) out.error = `invariant failed: ${invariants.find((r) => !r.ok).name}`;
  return out;
}

/**
 * Create a pending-transaction pool bound to `chain`.
 * @param {object} chain
 * @returns {{ submit: Function, pending: Function, ordered: Function,
 *   remove: Function, clear: Function, size: Function, mine: Function,
 *   bundle: Function }}
 */
export function createMempool(chain) {
  if (!chain || typeof chain.execute !== 'function') throw new TypeError('createMempool: chain must be a createChain() chain');
  let nextId = 0;
  let pool = [];

  const copy = (e) => ({ ...e.tx, id: e.id });

  return {
    /** Add a tx; returns its id. Submission order is the tie-break for equal gasPrice. */
    submit(tx) {
      checkTx(tx, pool.length);
      priceOf(tx, pool.length);
      const id = nextId++;
      pool.push({ id, tx: { ...tx, args: tx.args === undefined ? [] : [...tx.args], gasPrice: tx.gasPrice === undefined ? 0 : tx.gasPrice } });
      return id;
    },
    /** Pending txs in submission order. */
    pending() {
      return pool.map(copy);
    },
    /** Pending txs as a miner would pick them: highest gasPrice first. */
    ordered() {
      return orderByGasPrice(pool.map(copy));
    },
    remove(id) {
      const n = pool.length;
      pool = pool.filter((e) => e.id !== id);
      return pool.length < n;
    },
    clear() {
      pool = [];
    },
    size() {
      return pool.length;
    },
    /** Execute up to `limit` txs (default all) in gas-price order and drop them from the pool. */
    mine({ limit } = {}) {
      const order = orderByGasPrice(pool.map(copy));
      const take = limit === undefined ? order : order.slice(0, limit);
      const ids = new Set(take.map((t) => t.id));
      pool = pool.filter((e) => !ids.has(e.id));
      return take.map((t) => {
        const { id, gasPrice, ...tx } = t;
        return { id, gasPrice, ...runTx(chain, tx) };
      });
    },
    /** Execute a bundle on this pool's chain. */
    bundle(txs, opts) {
      return executeBundle(chain, txs, opts);
    },
  };
}
