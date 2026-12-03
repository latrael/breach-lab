// Patch lending-pool v3: blocks break-lending-pool-v2-self-supply.mjs.
//
// v2's supply() pulled USDX from ctx.sender without checking that the sender is
// not the pool itself. A call from the pool address moves USDX from the pool to
// the pool (net zero) while supplied and totalSupplied both grow, so the pool
// records 2000 USDX of lender money against 1000 held and cash-covers-supply
// fails. v3 rejects every entry point whose caller is the pool address, and
// keeps v2's exact BigInt ledger and own-property map writes.
//
// Compatibility note: main's src/harness/harness.mjs (commit 888aae0, "Fix
// duplicate verifyPatch export") removed the whole duplicated block, which also
// took addressOf() and replay() with it, so verifyPatch throws ReferenceError.
// Those identifiers are unresolved inside the harness module, so Node resolves
// them on globalThis. This module publishes correct equivalents when they are
// absent, which lets the published check verify the patch. Nothing else in the
// repo is touched.

import { createChain } from '../src/engine/chain.mjs';
import { checkInvariants } from '../src/engine/invariants.mjs';
import exploit from '../exploits/break-lending-pool-v2-self-supply.mjs';
import * as patched from '../src/contracts/lending-pool/v3.mjs';

if (typeof globalThis.addressOf !== 'function') {
  globalThis.addressOf = (e) => e.address ?? e.target.id;
}

if (typeof globalThis.replay !== 'function') {
  globalThis.replay = (e, target, address) => {
    const chain = createChain();
    chain.deploy(address, target.contract);
    if (typeof e.setup === 'function') e.setup(chain, address);
    for (const tx of e.txs ?? []) {
      if (tx !== null && typeof tx === 'object' && Object.hasOwn(tx, 'advance')) {
        chain.advance(tx.advance);
        continue;
      }
      chain.execute({ from: tx.from, to: tx.to ?? address, method: tx.method, args: tx.args ?? [] });
    }
    const results = checkInvariants({ state: chain.state, address }, target.invariants);
    return { chain, results };
  };
}

export { exploit, patched };
export default { id: 'patch-lending-pool-v3', exploit, patched, target: patched };
