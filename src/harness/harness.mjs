// Exploit and patch harness.
//
// runExploit(exploit) replays an attack script against a fresh chain and says
// whether it broke the invariant it claims to break. runPatch(patch) replays the
// same script against a patched contract and also checks that the patch keeps
// normal use working. Both are deterministic: every run starts from an empty
// chain, so the same input always gives the same JSON result.
//
// Plain ES module, no dependencies; runs in Node and the browser.

import { createChain } from '../engine/chain.mjs';
import { checkInvariants } from '../engine/invariants.mjs';

/** Address the target is deployed at: exploit.address, else target.id. */
function addressOf(exploit) {
  return exploit.address ?? exploit.target.id;
}

/** True for a clock step such as { advance: 3600 } inside exploit.txs. */
function isAdvanceStep(tx) {
  return tx !== null && typeof tx === 'object' && Object.hasOwn(tx, 'advance');
}

/**
 * Deploy `target` on a fresh chain at `address`, run the exploit's setup and
 * transactions, then check the target's invariants.
 *
 * A transaction entry of the form { advance: seconds } is a clock step rather
 * than a call: it moves the chain's deterministic clock forward and mines one
 * block, so time-dependent exploits replay identically every run.
 */
function replay(exploit, target, address) {
  const chain = createChain({ strictOrigin: Boolean(target?.strictOrigin), revokeCtxOnExit: Boolean(target?.strictCtx || target?.revokeCtxOnExit) });
  chain.deploy(address, target.contract);
  if (typeof exploit.setup === 'function') exploit.setup(chain, address);
  for (const tx of exploit.txs ?? []) {
    if (isAdvanceStep(tx)) {
      chain.advance(tx.advance);
      continue;
    }
    chain.execute({ from: tx.from, to: tx.to ?? address, method: tx.method, args: tx.args ?? [] });
  }
  const results = checkInvariants({ state: chain.state, address }, target.invariants);
  return { chain, results };
}

/**
 * @param {{ id: string, target: object, invariant: string, setup?: Function,
 *           txs: ({ from: string, method: string, args?: unknown[], to?: string }
 *                 | { advance: number })[],
 *           address?: string }} exploit
 * @returns {{ ok: boolean, invariant: string, results: object[], transactions: object[] }}
 *   ok is true if and only if the named invariant is reported and fails.
 */
export function runExploit(exploit) {
  const address = addressOf(exploit);
  const { chain, results } = replay(exploit, exploit.target, address);
  const named = results.find((r) => r.name === exploit.invariant);
  return {
    ok: named !== undefined && named.ok === false,
    invariant: exploit.invariant,
    results,
    transactions: chain.trace,
  };
}

/**
 * @param {{ id: string, exploit: object, target: object }} patch
 * @returns {{ ok: boolean, results: object[], transactions: object[] }}
 *   ok is true only if every invariant holds after the exploit run against the
 *   patched target, and normalUse on a second fresh chain neither throws nor
 *   leaves a broken invariant.
 */
export function runPatch(patch) {
  const { exploit, target } = patch;
  const address = addressOf(exploit);
  const { chain, results } = replay(exploit, target, address);
  const blocked = results.every((r) => r.ok === true);

  let normalOk = false;
  try {
    const fresh = createChain();
    fresh.deploy(address, target.contract);
    target.normalUse(fresh, address);
    normalOk = checkInvariants({ state: fresh.state, address }, target.invariants).every((r) => r.ok === true);
  } catch {
    normalOk = false;
  }

  return { ok: blocked && normalOk, results, transactions: chain.trace };
}

/**
 * Compatibility wrapper matching the v3 patch check contract:
 * replays `exploit` against `patched` (or `target`) and verifies normalUse().
 */
export function verifyPatch({ exploit, patched, target }) {
  const resolved = patched ?? target;
  const address = addressOf(exploit);
  const { chain, results } = replay(exploit, resolved, address);
  const exploitBlocked = results.every((r) => r.ok === true);

  let normalUseOk = false;
  try {
    const fresh = createChain();
    fresh.deploy(address, resolved.contract);
    resolved.normalUse(fresh, address);
    normalUseOk = checkInvariants({ state: fresh.state, address }, resolved.invariants).every((r) => r.ok === true);
  } catch {
    normalUseOk = false;
  }

  return {
    ok: exploitBlocked && normalUseOk,
    exploitBlocked,
    normalUseOk,
    results,
    transactions: chain.trace,
  };
}
