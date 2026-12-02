// Patch share-vault v2: hardens the vault against the merged
// break-share-vault-v1 regression while keeping legitimate deposits and
// redemptions working. Does not modify v1.mjs.
//
// The v1 exploit never leaves the happy path: it only calls deposit() and
// redeem(). It works because the vault does pro-rata math in JavaScript Numbers,
// whose value grid has a step of 2 above 2^53. Once totalShares is above
// MAX_SAFE_INTEGER, the running total drifts away from the exact sum of vSHARE
// balances, and the public 'shares-match-supply' invariant (a strict ===
// comparison) reports the difference.
//
// v2 closes every route to that state:
//   * Pro-rata shares are computed with BigInt, so floor(amount * S / A) is
//     exact and the totals cannot drift from the balances they came from.
//   * Any result that would land outside the safe integer range reverts instead
//     of silently rounding, so totalShares and totalAssets can never pass 2^53.
//   * Shares are namespaced per vault ('vSHARE:<address>'), so the supply
//     invariant only counts this vault's shares and shares cannot be redeemed
//     at another vault.
//   * A vault cannot deposit into itself, which would pull its own reserves
//     and mint shares nobody can redeem.
//
// The original exploit therefore aborts on the first transaction: the final
// fill deposit would mint shares that push totalShares past MAX_SAFE_INTEGER,
// and v2 reverts it, leaving both invariants true.

import * as v2 from '../src/contracts/share-vault/v2.mjs';
import exploit from '../exploits/break-share-vault-v1.mjs';

export default {
  id: 'patch-share-vault-v2',
  exploit,
  target: v2,
};
