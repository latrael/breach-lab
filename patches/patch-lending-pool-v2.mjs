// Patch lending-pool v2: hardens the pool against the merged
// break-defi-suite-v1 regression (a pumped spot oracle lets two borrowers
// push totalDebt onto 2^53, where v1's float64 accumulation rounds further
// additions away, freezing totalDebt while real debt and cash keep moving).
// v2 makes every ledger update exact and rejects any update that would leave
// the safe-integer range. Does not modify v1.mjs.

import * as v2 from '../src/contracts/lending-pool/v2.mjs';
import exploit from '../exploits/break-defi-suite-v1.mjs';

export default {
  id: 'patch-lending-pool-v2',
  exploit,
  target: v2,
};
