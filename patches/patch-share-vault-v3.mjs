// Patch share-vault v3: closes the cross-vault pull drain proven by
// exploits/break-share-vault-v2-cross-vault-pull.mjs while preserving all v2
// BigInt pro-rata math, per-vault share namespacing, invariants, and normalUse.
// Does not modify v1.mjs, v2.mjs, or any exploit.
//
// Root cause in v2:
//   * Top-level transactions could spoof the target vault's address as `from`
//     when calling a second share-vault instance, pulling USDX out of the
//     target vault without updating its totalAssets.
//   * deposit() only rejected ctx.sender === ctx.self and did not reject other
//     deployed contracts as callers.
//
// v3 fixes both:
//   * Exports `strictOrigin = true` so top-level transactions originating from
//     any deployed contract address are rejected by the chain engine.
//   * Guards deposit() and redeem() with ctx.isContract(ctx.sender) so deployed
//     contracts cannot trigger cross-vault pulls.

import * as v3 from '../src/contracts/share-vault/v3.mjs';
import exploit from '../exploits/break-share-vault-v2-cross-vault-pull.mjs';

export { exploit, v3 as patched };
export default {
  id: 'patch-share-vault-v3',
  exploit,
  target: v3,
  patched: v3,
};
