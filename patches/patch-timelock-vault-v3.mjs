// Patch timelock-vault v3: closes the inherited Object.prototype key lookup
// exploit proven by exploits/break-timelock-vault-v2-inherited-key.mjs while
// keeping all v2 security fixes, invariants, and normalUse() intact.

import * as v3 from '../src/contracts/timelock-vault/v3.mjs';
import exploit from '../exploits/break-timelock-vault-v2-inherited-key.mjs';

export default {
  id: 'patch-timelock-vault-v3',
  exploit,
  target: v3,
  patched: v3,
};
