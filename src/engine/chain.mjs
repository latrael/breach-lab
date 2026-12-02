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
// Plain ES module, no dependencies, deterministic; runs in Node and the browser.

import { createState, getBalance, credit, debit, cloneState } from './state.mjs';
import { createRegistry, deploy as registerContract, getContract } from './registry.mjs';
import { diffBalances } from './trace.mjs';

/**
 * Create a chain with empty state, an empty contract registry and a clock at
 * `{ now: 0, block: 0 }`.
 * @returns {{
 *   state: { balances: object, storage: object },
 *   trace: Array<{ index: number, now: number, block: number, from: string,
 *     to: string, method: string, args: unknown[], ok: boolean, error?: string,
 *     diff: Array, steps: Array }>,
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
export function createChain() {
  const state = createState();
  const registry = createRegistry();
  // One entry per execute() call, appended in call order; see execute().
  const trace = [];
  // Steps of the transaction currently executing, or null outside execute().
  let activeSteps = null;
  // Deterministic clock. Kept outside `state` on purpose: a reverted frame
  // restores balances and storage only, so time never goes backwards.
  let now = 0;
  let block = 0;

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
    try {
      const result = contract[method](makeCtx(sender, to, depth), ...args);
      step.diff = diffBalances(before, state.balances);
      return result;
    } catch (err) {
      restoreInto(state, saved);
      throw err;
    }
  }

  function makeCtx(sender, self, depth) {
    if (!Object.hasOwn(state.storage, self)) defineOwn(state.storage, self, {});
    return {
      sender,
      self,
      now,
      block,
      storage: state.storage[self],
      balanceOf: (addr, token) => getBalance(state, addr, token),
      transfer(to, token, n) {
        debit(state, self, token, n);
        credit(state, to, token, n);
      },
      pull(token, n) {
        debit(state, sender, token, n);
        credit(state, self, token, n);
      },
      mint(to, token, n) {
        credit(state, to, token, n);
      },
      burn(from, token, n) {
        debit(state, from, token, n);
      },
      call: (to, method, ...args) => invoke(self, to, method, args, depth + 1),
    };
  }

  return {
    state,
    trace,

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

    execute({ from, to, method, args = [] }) {
      const before = structuredClone(state.balances);
      // Clock values of this transaction; captured once because a single
      // transaction cannot advance the clock, and a revert must not change
      // what the entry recorded.
      const atNow = now;
      const atBlock = block;
      const steps = [];
      const prevSteps = activeSteps;
      activeSteps = steps;
      try {
        if (!Array.isArray(args)) throw new TypeError('args must be an array');
        const result = invoke(from, to, method, args, 0);
        trace.push({
          index: trace.length,
          now: atNow,
          block: atBlock,
          from,
          to,
          method,
          args: cloneJson(args),
          ok: true,
          diff: diffBalances(before, state.balances),
          steps,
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
          diff: [],
          steps: [],
        });
        return { ok: false, error: messageOf(err) };
      } finally {
        activeSteps = prevSteps;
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
