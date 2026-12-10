// Patch twap-dca-vault v2: blocks break-twap-dca-vault-v1-oracle-pull.
//
// The exploit's oracle pulled 4000 parked shares out of the router while it
// answered a price request. v2 reverts any call after which parked shares are
// missing, whichever contract took them. The contract's header explains the
// cause, the fix, what was kept and one known limit.

import * as patched from '../src/contracts/twap-dca-vault/v2.mjs';
import exploit from '../exploits/break-twap-dca-vault-v1-oracle-pull.mjs';

export default { id: 'patch-twap-dca-vault-v2', exploit, patched, target: patched };
