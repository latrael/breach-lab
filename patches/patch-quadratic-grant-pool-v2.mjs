// Patch quadratic-grant-pool v2: closes the forced-donation hole proven by
// exploits/break-quadratic-grant-pool-v1-forced-donation.mjs while keeping
// every v1 rule and normalUse() working. Does not modify v1.mjs or any exploit.
//
// The v1 exploit needs only one ordinary transfer: a donor helper sends
// 1 USDX straight to the quadratic-grant-pool address, raising its balance
// without touching any round's pool or held, which falsifies the exact-
// equality 'escrow-matches-live-rounds' invariant (held 1001 !== claimed
// 1000). The contract cannot observe or reject a plain transfer, so v2
// restates escrow as solvency (held + swept >= claimed escrow for every
// token live rounds claim) — a donation can only add funds, never remove
// funds the contract owes — and adds sweepExcess() so donated excess is
// recoverable instead of locked forever. Every mutating entrypoint rejects
// ctx.sender === ctx.self, and stored-key reads use Object.hasOwn with a
// new 'round-keys-are-own' invariant, so inherited Object.prototype keys can
// never be read or written as ledger entries.
//
// The exploit therefore leaves every invariant true: after the donation
// the contract holds 1001 against 1000 claimed escrow, and normalUse()
// still passes on a fresh chain.

import * as v2 from '../src/contracts/quadratic-grant-pool/v2.mjs';
import exploit from '../exploits/break-quadratic-grant-pool-v1-forced-donation.mjs';

export default {
  id: 'patch-quadratic-grant-pool-v2',
  exploit,
  target: v2,
  patched: v2,
};
