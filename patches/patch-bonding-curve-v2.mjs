// Patch bonding-curve v2: blocks break-bonding-curve-v1-reserve-overflow.mjs.
//
// v1's buy() pulled USDX from ctx.sender without checking that the sender is
// not the curve itself. A call from the curve address moves USDX from the
// curve to the curve (net zero) while storage.reserve and totalSupply still
// grow, so 135 self-buys of 1,000,000 pushed the reserve past 2^53, where
// float64 addition drifts from the closed-form integral and
// 'reserve-integral' fails. v2 rejects every entry point whose caller is the
// curve address, computes every cost, payout, reserve and supply update in
// BigInt and rejects any result that would leave the safe-integer range, and
// rejects sender names that collide with inherited Object.prototype keys.
// It adds a 'reserve-safe-range' invariant and keeps v1's exact reserve
// accounting, so normalUse still passes with all invariants true. Prior
// versions and the recorded counterexample are untouched.

import exploit from '../exploits/break-bonding-curve-v1-reserve-overflow.mjs';
import * as patched from '../src/contracts/bonding-curve/v2.mjs';

export { exploit, patched };
export default { id: 'patch-bonding-curve-v2', exploit, patched, target: patched };
