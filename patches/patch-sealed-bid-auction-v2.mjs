// Patch: sealed-bid-auction v2 closes break-sealed-bid-auction-v1-below-reserve.
//
// The recorded counterexample is an ordinary auction with a reserve of 1000 and
// one revealed bid of 500. v1 records that below-reserve bid as the highest bid
// and its bidder as highestBidder; settle() then refunds everyone (no winner)
// but leaves highestBidder set, so the settled record violates
// 'winner-meets-reserve' forever after.
//
// v2 makes settlement the only writer of the outcome: it decides `wonBy` from
// (highestBidder !== null && highestBid >= reserve), pays the seller only when
// there is a winner, refunds everyone else in full, and then writes
// highestBidder = wonBy and highestBid = wonBy ? bid : 0 through a single
// recordWinner() helper. A below-reserve auction now settles with no winner.
// Escrow accounting, the four invariants and normalUse() are unchanged, and
// self-calls and prototype keys stay rejected as in v1.
//
// Use with the harness:
//   verifyPatch({ exploit, patched })   // exploit blocked, invariants hold

import * as v1 from '../src/contracts/sealed-bid-auction/v1.mjs';
import * as v2 from '../src/contracts/sealed-bid-auction/v2.mjs';
import counterexample from '../exploits/break-sealed-bid-auction-v1-below-reserve.mjs';

/** The fixed contract module (id 'sealed-bid-auction', version 'v2'). */
export const patched = v2;

/** The vulnerable module it replaces, kept for side-by-side comparison. */
export const replaced = v1;

/** The counterexample this patch closes. */
export const exploitId = counterexample.id;

export const exploit = { id: counterexample.id, counterexample, patched };

/** Harness-shaped record for runPatch(). */
export default { id: 'patch-sealed-bid-auction-v2', exploit, target: v2, patched: v2 };
