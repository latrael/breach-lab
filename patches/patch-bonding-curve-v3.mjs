// Patch bonding-curve v3: blocks break-bonding-curve-v2-shared-curve-token.mjs.
//
// v2 minted and burned its curve token under the fixed global name 'CURVE', so
// every bonding-curve deployment shared one supply and a buy on a second curve
// broke 'supply-matches-holders' on the first. v3 scopes the token to the
// curve address (CURVE:<self>) and sums only that token in the invariant. It
// keeps v2's self-call rejection (ctx.sender === ctx.self), BigInt safe-range
// accounting, own-property reads and Object.prototype key rejection, and all
// v2 invariants, so normalUse still passes. Prior versions and recorded
// counterexamples are untouched.

import exploit from '../exploits/break-bonding-curve-v2-shared-curve-token.mjs';
import * as patched from '../src/contracts/bonding-curve/v3.mjs';

export { exploit, patched };
export default { id: 'patch-bonding-curve-v3', exploit, patched, target: patched };
