// Patch: sealed-bid-auction v3 closes break-sealed-bid-auction-v2-force-feed.
//
// The recorded counterexample runs an honest auction (normalUse), then a
// donor helper that only calls ctx.transfer pushes 500 USDX to the auction.
// v2's 'auction-funds-conserved' was the exact equality
// held + totalPaidOut === totalDeposited, so the unsolicited transfer made it
// false even though no ledger entry changed and nobody could claim the USDX.
//
// v3 turns conservation into a solvency bound (held >= deposited - paidOut,
// paidOut <= deposited) and moves exact accounting into a new storage-only
// invariant, 'ledger-matches-auctions' (global totals equal the per-auction
// sums). Force-fed USDX is inert surplus: payouts are still sized only from
// bid deposits. Invariant reads use Object.hasOwn so inherited prototype keys
// never resolve; self-calls stay rejected on every mutating entrypoint.
// v1, v2 and every recorded counterexample are left untouched.
//
// Use with the harness:
//   verifyPatch({ exploit, patched })   // exploit blocked, invariants hold

import * as v2 from '../src/contracts/sealed-bid-auction/v2.mjs';
import * as v3 from '../src/contracts/sealed-bid-auction/v3.mjs';
import counterexample from '../exploits/break-sealed-bid-auction-v2-force-feed.mjs';

/** The fixed contract module (id 'sealed-bid-auction', version 'v3'). */
export const patched = v3;

/** The vulnerable module it replaces, kept for side-by-side comparison. */
export const replaced = v2;

/** The counterexample this patch closes. */
export const exploitId = counterexample.id;

export const exploit = { id: counterexample.id, counterexample, patched };

/** Harness-shaped record for runPatch(). */
export default { id: 'patch-sealed-bid-auction-v3', exploit, target: v3, patched: v3 };
