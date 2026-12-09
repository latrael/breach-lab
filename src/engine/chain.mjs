// Breach Lab chain: runs contract calls against the state and registry.
//
// Every call frame (the top-level transaction and each ctx.call) saves a copy
// of the whole state before it runs. If the frame throws, the copy is written
// back, so a failed frame leaves no balance or storage change behind. A
// contract that catches a failed inner call therefore keeps the state from
// before that call, while a failed transaction reverts completely.
//
// The chain also carries a deterministic clock: `now` (seconds since chain
// genesis, starting at 0) and `block` (height, starting at 0). Both live
// outside the contract state, so reverting a frame never rewinds the clock.
// Contracts read the clock through ctx.now / ctx.block, and every trace entry
// records the clock values of the transaction that produced it.
//
// Gas, call depth, events and snapshots (all optional, off by default only in
// the sense that the defaults are generous: zero-arg createChain() behaves as
// before for every existing contract):
//   - gas: each top-level execute() has a budget of opts.gasLimit (default
//     100000). Every call frame, value move (transfer, pull, mint, burn) and
//     ctx.emit deducts a fixed, documented amount (GAS below). Running past the
//     budget throws 'out of gas', which reverts the transaction like any other
//     throw. Every trace entry records gasUsed.
//   - depth: frames deeper than opts.maxDepth (default 32; the top-level frame
//     is depth 0) throw 'max call depth exceeded'.
//   - events: ctx.emit(name, data) records { index, block, now, address, name,
//     data } on the transaction's trace entry and on chain.events. Events of a
//     frame that throws are dropped with it, so a failed transaction leaves no
//     events anywhere.
//   - snapshots: chain.snapshot() is a plain-JSON copy of { balances, storage,
//     now, block, events }; createChain({ snapshot }) starts from exactly that.
//
// Plain ES module, no dependencies, deterministic; runs in Node and the browser.

import { createState, getBalance, credit, debit, cloneState } from './state.mjs';
import { createRegistry, deploy as registerContract, getContract } from './registry.mjs';
import { diffBalances } from './trace.mjs';

/** Gas each operation costs. Integers, fixed, so a run is fully deterministic. */
export const GAS = Object.freeze({
  call: 10, // every call frame, the top-level one included
  transfer: 5,
  pull: 5,
  mint: 5,
  burn: 5,
  emit: 3, // plus emitPer64Bytes for every started 64 bytes of JSON data
  emitPer64Bytes: 1,
});

export const DEFAULT_GAS_LIMIT = 100000;
export const DEFAULT_MAX_DEPTH = 32;

/**
 * Create a chain with empty state, an empty contract registry and a clock at
 * `{ now: 0, block: 0 }`, or, with `opts.snapshot`, from a chain.snapshot().
 * @param {{ gasLimit?: number, maxDepth?: number, snapshot?: object }} [opts]
 * @returns {{
 *   state: { balances: object, storage: object },
 *   trace: Array<{ index: number, now: number, block: number, from: string,
 *     to: string, method: string, args: unknown[], ok: boolean, error?: string,
 *     gasUsed: number, diff: Array, steps: Array, events: Array }>,
 *   events: Array<{ index: number, block: number, now: number, address: string,
 *     name: string, data: unknown }>,
 *   gasLimit: number,
 *   maxDepth: number,
 *   snapshot: () => { balances: object, storage: object, now: number,
 *     block: number, events: Array },
 *   now: number,
 *   block: number,
 *   advance: (seconds: number) => { now: number, block: number },
 *   fund: (addr: string, token: string, n: number) => void,
 *   deploy: (address: string, contract: object) => void,
 *   balanceOf: (addr: string, token: string) => number,
 *   execute: (tx: { from: string, to: string, method: string, args?: unknown[] }) =>
 *     { ok: true, result: unknown } | { ok: false, error: string }
 * }}
 */
export function createChain(opts = {}) {
  if (!isRecord(opts)) throw new TypeError('createChain options must be an object');
  const gasLimit = positiveSafeInt(opts.gasLimit, DEFAULT_GAS_LIMIT, 'gasLimit');
  const maxDepth = positiveSafeInt(opts.maxDepth, DEFAULT_MAX_DEPTH, 'maxDepth');
  const strictOrigin = Boolean(opts.strictOrigin);
  const revokeCtxOnExit = Boolean(opts.revokeCtxOnExit);
  const state = createState();
  const registry = createRegistry();
  // One entry per execute() call, appended in call order; see execute().
  const trace = [];
  // Every committed event, in emit order. Only successful transactions add here.
  const events = [];
  // Steps of the transaction currently executing, or null outside execute().
  let activeSteps = null;
  // Events emitted by the running transaction, not yet committed.
  let pendingEvents = null;
  // Gas meter of the running transaction.
  let gasUsed = 0;
  // Deterministic clock. Kept outside `state` on purpose: a reverted frame
  // restores balances and storage only, so time never goes backwards.
  let now = 0;
  let block = 0;

  if (opts.snapshot !== undefined) {
    const snap = readSnapshot(opts.snapshot);
    restoreInto(state, { balances: snap.balances, storage: snap.storage });
    now = snap.now;
    block = snap.block;
    for (const ev of snap.events) events.push(ev);
  }

  // Charges `n` gas to the running transaction; outside execute() it is free.
  function charge(n) {
    if (pendingEvents === null) return;
    gasUsed += n;
    if (gasUsed > gasLimit) throw new Error(`out of gas: used ${gasUsed} of limit ${gasLimit}`);
  }

  // Moves the clock forward by `seconds` and mines one block.
  function advance(seconds) {
    if (typeof seconds !== 'number' || !Number.isSafeInteger(seconds) || seconds <= 0) {
      throw new RangeError(`advance requires a positive safe integer number of seconds, got ${String(seconds)}`);
    }
    const next = now + seconds;
    if (!Number.isSafeInteger(next)) {
      throw new RangeError(`advance(${seconds}) overflows the clock past ${Number.MAX_SAFE_INTEGER}`);
    }
    now = next;
    block += 1;
    return { now, block };
  }

  // Runs one call frame. Throws whatever the contract throws, after restoring
  // the state saved at the start of this frame.
  function invoke(sender, to, method, args, depth) {
    if (depth >= maxDepth) throw new Error(`max call depth exceeded: depth ${depth} >= ${maxDepth}`);
    charge(GAS.call);
    const contract = getContract(registry, to);
    const fn = contract[method];
    // Reject missing methods and inherited Object.prototype members such as
    // 'toString' or 'constructor'.
    if (typeof fn !== 'function' || fn === Object.prototype[method]) {
      throw new TypeError(`no method '${method}' on contract '${to}'`);
    }
    // Record the step at call start so steps stay in call order; its diff is
    // filled in when the frame completes. A frame that throws leaves the
    // state restored, so its diff stays [].
    const step = {
      depth,
      now,
      block,
      from: sender,
      to,
      method,
      args: cloneJson(args),
      diff: [],
    };
    if (activeSteps) activeSteps.push(step);
    const before = structuredClone(state.balances);
    const saved = cloneState(state);
    const eventMark = pendingEvents ? pendingEvents.length : 0;
    let frameActive = true;
    try {
      const result = contract[method](makeCtx(sender, to, depth, () => frameActive), ...args);
      step.diff = diffBalances(before, state.balances);
      return result;
    } catch (err) {
      restoreInto(state, saved);
      // Events of this frame (and of the frames it called) go with it.
      if (pendingEvents) pendingEvents.length = eventMark;
      throw err;
    } finally {
      frameActive = false;
    }
  }

  function makeCtx(sender, self, depth, isFrameActive = () => true) {
    if (!Object.hasOwn(state.storage, self)) defineOwn(state.storage, self, {});
    const assertActive = () => {
      if (revokeCtxOnExit && !isFrameActive()) {
        throw new Error(`ctx for '${self}' has been revoked after its call frame exited`);
      }
    };
    return {
      sender,
      self,
      now,
      block,
      storage: state.storage[self],
      balanceOf: (addr, token) => getBalance(state, addr, token),
      isContract: (addr) => registry.contracts.has(addr),
      transfer(to, token, n) {
        assertActive();
        charge(GAS.transfer);
        debit(state, self, token, n);
        credit(state, to, token, n);
      },
      pull(token, n) {
        assertActive();
        charge(GAS.pull);
        debit(state, sender, token, n);
        credit(state, self, token, n);
      },
      mint(to, token, n) {
        assertActive();
        charge(GAS.mint);
        credit(state, to, token, n);
      },
      burn(from, token, n) {
        assertActive();
        charge(GAS.burn);
        debit(state, from, token, n);
      },
      emit(name, data = null) {
        assertActive();
        if (typeof name !== 'string' || name.length === 0) {
          throw new TypeError('emit requires a non-empty string event name');
        }
        if (!isJsonSafe(data)) throw new TypeError(`emit '${name}': data must be JSON-safe`);
        const json = JSON.stringify(data);
        charge(GAS.emit + GAS.emitPer64Bytes * Math.ceil(json.length / 64));
        if (pendingEvents === null) throw new Error('emit is only available inside a transaction');
        pendingEvents.push({ address: self, name, data: JSON.parse(json) });
      },
      gasLeft: () => (pendingEvents === null ? gasLimit : gasLimit - gasUsed),
      call: (to, method, ...args) => { assertActive(); return invoke(self, to, method, args, depth + 1); },
    };
  }

  return {
    state,
    trace,
    events,
    gasLimit,
    maxDepth,
    strictOrigin,
    revokeCtxOnExit,
    isContract(addr) {
      return registry.contracts.has(addr);
    },

    // Clock read-outs. Accessors so callers always see the live value.
    get now() {
      return now;
    },

    get block() {
      return block;
    },

    advance,

    fund(addr, token, n) {
      credit(state, addr, token, n);
    },

    deploy(address, contract) {
      registerContract(registry, address, contract);
    },

    balanceOf(addr, token) {
      return getBalance(state, addr, token);
    },

    // Plain-JSON copy of balances, storage, clock and committed events.
    snapshot() {
      return JSON.parse(JSON.stringify({ balances: state.balances, storage: state.storage, now, block, events }));
    },

    execute({ from, to, method, args = [] }) {
      const before = structuredClone(state.balances);
      // Clock values of this transaction; captured once because a single
      // transaction cannot advance the clock, and a revert must not change
      // what the entry recorded.
      const atNow = now;
      const atBlock = block;
      const steps = [];
      const prevSteps = activeSteps;
      const prevEvents = pendingEvents;
      const prevGas = gasUsed;
      activeSteps = steps;
      pendingEvents = [];
      gasUsed = 0;
      try {
        if (!Array.isArray(args)) throw new TypeError('args must be an array');
        if (strictOrigin && registry.contracts.has(from)) {
          throw new Error(`contract address '${from}' cannot originate a top-level transaction`);
        }
        const result = invoke(from, to, method, args, 0);
        const txEvents = pendingEvents.map((ev) => {
          const committed = { index: events.length, block: atBlock, now: atNow, ...ev };
          events.push(committed);
          return cloneJson(committed);
        });
        trace.push({
          index: trace.length,
          now: atNow,
          block: atBlock,
          from,
          to,
          method,
          args: cloneJson(args),
          ok: true,
          gasUsed,
          diff: diffBalances(before, state.balances),
          steps,
          events: txEvents,
        });
        return { ok: true, result };
      } catch (err) {
        trace.push({
          index: trace.length,
          now: atNow,
          block: atBlock,
          from,
          to,
          method,
          args: cloneJson(args),
          ok: false,
          error: messageOf(err),
          gasUsed: Math.min(gasUsed, gasLimit),
          diff: [],
          steps: [],
          events: [],
        });
        return { ok: false, error: messageOf(err) };
      } finally {
        activeSteps = prevSteps;
        pendingEvents = prevEvents;
        gasUsed = prevGas;
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Internal helpers

function messageOf(err) {
  if (err && typeof err.message === 'string' && err.message.length > 0) return err.message;
  return String(err);
}

// Deep-copies a JSON-safe value so later mutation of the caller's args cannot
// rewrite the recorded trace. Falls back to the value itself when it is not
// JSON-safe.
function cloneJson(value) {
  try {
    const copy = JSON.parse(JSON.stringify(value));
    return copy === undefined ? value : copy;
  } catch {
    return value;
  }
}

function positiveSafeInt(value, fallback, name) {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`${name} must be a positive safe integer, got ${String(value)}`);
  }
  return value;
}

// True for values that survive JSON unchanged: null, booleans, finite numbers,
// strings, arrays and plain objects of those (no cycles).
function isJsonSafe(value, seen = new Set()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  const proto = Object.getPrototypeOf(value);
  let ok;
  if (Array.isArray(value)) ok = value.every((v) => isJsonSafe(v, seen));
  else if (proto === Object.prototype || proto === null) ok = Object.values(value).every((v) => isJsonSafe(v, seen));
  else ok = false;
  seen.delete(value);
  return ok;
}

function nonNegativeSafeInt(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
}

// Validates a chain.snapshot() value and returns a private deep copy of it.
function readSnapshot(snap) {
  if (!isRecord(snap) || !isJsonSafe(snap)) throw new TypeError('snapshot must be a plain JSON object from chain.snapshot()');
  const copy = JSON.parse(JSON.stringify(snap));
  if (!isRecord(copy.balances) || !isRecord(copy.storage)) throw new TypeError('snapshot needs balances and storage objects');
  if (!nonNegativeSafeInt(copy.now) || !nonNegativeSafeInt(copy.block)) throw new TypeError('snapshot needs non-negative safe integer now and block');
  if (!Array.isArray(copy.events)) throw new TypeError('snapshot needs an events array');
  copy.events.forEach((ev, i) => {
    if (!isRecord(ev) || ev.index !== i || typeof ev.name !== 'string' || ev.name.length === 0) {
      throw new TypeError(`snapshot event ${i} is malformed`);
    }
  });
  return copy;
}

function defineOwn(obj, key, value) {
  Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true });
}

function isRecord(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Writes `saved` back into `target` in place. Objects are restored recursively
// so that a reference held by a frame that is still running stays valid, and
// keys are re-added in saved order so the JSON of the state is unchanged.
// Arrays are replaced rather than merged, because index-wise merging can leave
// holes or a wrong length.
function restoreInto(target, saved) {
  const current = new Map();
  for (const key of Object.keys(target)) {
    current.set(key, target[key]);
    delete target[key];
  }
  for (const key of Object.keys(saved)) {
    const value = saved[key];
    const old = current.get(key);
    if (isRecord(value) && isRecord(old)) {
      restoreInto(old, value);
      defineOwn(target, key, old);
    } else {
      defineOwn(target, key, value);
    }
  }
}
