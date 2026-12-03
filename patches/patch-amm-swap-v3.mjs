// Patch amm-swap v3: closes the pool self-liquidity hole proven by
// exploits/break-amm-swap-v2.mjs while keeping every v2 hardening intact.
// Does not modify v1.mjs, v2.mjs, or any exploit.
//
// The v2 exploit needs only two calls: a legitimate addLiquidity() from
// alice, then addLiquidity() sent FROM the pool address itself. Because v2
// never checked ctx.sender === ctx.self, ctx.pull() debited and credited
// the pool's own account for zero net token inflow while reserveUSDX and
// reserveGOLDX doubled, immediately falsifying 'reserves-backed'.
//
// v3 rejects any mutating call whose sender is the pool itself, before any
// state or balance changes:
//   * addLiquidity, swap, and removeLiquidity all call rejectSelfCall(ctx)
//     first, so the pool can never add its own reserves, swap against
//     itself, or burn its own LP to pay itself its own reserves.
//   * getReserves stays read-only and unguarded: it moves no tokens.
//   * All v2 BigInt pricing, kLast accounting, scoped LP tokens, declared
//     invariants, and normalUse() are unchanged.
//
// The exploit therefore aborts on its second transaction: the self-call
// reverts, the reserves stay exactly what alice funded, and every
// invariant holds.

import * as v3 from '../src/contracts/amm-swap/v3.mjs';
import exploit from '../exploits/break-amm-swap-v2.mjs';

export default {
  id: 'patch-amm-swap-v3',
  exploit,
  target: v3,
  patched: v3,
};
