// Patch wargame-vault v2: closes the callback-redeposit / negative-delta
// counterexample proven by exploits/break-wargame-vault-v1-amm-callback-redeposit.mjs.
// Root causes fixed: (1) reentrancy lock across deposit, depositGold, withdraw,
// (2) balance-preservation across the external amm-swap call, (3) non-positive
// credited deltas are rejected before share issuance. strictOrigin and strictCtx
// are enabled; all v1 invariants and normalUse() are preserved.

import * as v2 from '../src/contracts/wargame-vault/v2.mjs';
import exploit from '../exploits/break-wargame-vault-v1-amm-callback-redeposit.mjs';

export default {
  id: 'patch-wargame-vault-v2',
  exploit,
  target: v2,
  patched: v2,
};
