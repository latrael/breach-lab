// Patch lending-pool v4: blocks break-lending-pool-v3-oracle-pull.mjs.
//
// v3's limit() called ctx.call(oracle, 'price') with the pool as ctx.sender,
// and any contract could be configured as the oracle. A malicious oracle
// pulled all pool GOLDX during a normal borrow() and returned a valid price,
// so totalCollateral stayed 4000 while the pool held 0 (collateral-backed).
// v4 snapshots the pool's GOLDX and USDX balances before the oracle call and
// reverts if either decreased, and opts in to strictOrigin. All v3 guards,
// invariants and normalUse() are unchanged.

import exploit from '../exploits/break-lending-pool-v3-oracle-pull.mjs';
import * as patched from '../src/contracts/lending-pool/v4.mjs';

export { exploit, patched };
export default { id: 'patch-lending-pool-v4', exploit, patched, target: patched };
