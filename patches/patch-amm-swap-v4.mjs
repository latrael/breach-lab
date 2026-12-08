// Patch amm-swap v4: closes the cross-pool drain proven by
// exploits/break-amm-swap-v3-cross-pool-drain.mjs while keeping every v3
// hardening intact. Does not modify v1.mjs, v2.mjs, v3.mjs or any exploit.
//
// The v3 exploit needs two things: a second live instance of the pool at its
// own address, and one addLiquidity() call sent FROM the target pool INTO
// that sibling. v3's guard only asked whether the sender was the callee's own
// address, so the sibling accepted the call: ctx.pull() moved 1000 USDX and
// 2000 GOLDX out of the target pool into the sibling, while the target's
// reserveUSDX/reserveGOLDX stayed exactly where they were. The pool was then
// holding less than its reserves reported, falsifying 'reserves-backed'.
//
// v4 blocks it twice over:
//   * strictOrigin = true makes the engine refuse the exploit's transaction
//     outright, because its `from` is the deployed 'amm-swap' address.
//   * rejectContractSender(ctx) rejects any mutating call whose sender is a
//     deployed contract, which also covers contract-to-contract calls below
//     the top level, where strictOrigin does not reach.
//
// Normal use is untouched: normalUse() drives the pool from 'alice', an
// ordinary account, so addLiquidity, swap and removeLiquidity all still work
// and every declared invariant holds.

import * as v4 from '../src/contracts/amm-swap/v4.mjs';
import exploit from '../exploits/break-amm-swap-v3-cross-pool-drain.mjs';

export default {
  id: 'patch-amm-swap-v4',
  exploit,
  target: v4,
  patched: v4,
};
