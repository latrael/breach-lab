// Patch: rental-deposit-escrow v2 closes break-rental-deposit-escrow-v1-impersonation-drain.
// The contract's header explains the cause and the fix; v1 is untouched.

import * as patched from '../src/contracts/rental-deposit-escrow/v2.mjs';
import exploit from '../exploits/break-rental-deposit-escrow-v1-impersonation-drain.mjs';

export default { id: 'patch-rental-deposit-escrow-v2', exploit, patched, target: patched };
