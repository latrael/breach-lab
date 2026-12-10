// Patch harberger-registry v2: closes the force-feed break proven by
// exploits/break-harberger-registry-v1-force-feed.mjs.
//
// What the exploit did: after an honest normalUse() (two assets, a re-price,
// a buy-out, a foreclosure and a full tax withdrawal) the registry held
// exactly its 3200 USDX of bonds. A donor helper then sent it 250 USDX with
// a plain ctx.transfer. The registry cannot refuse such a transfer, because
// the engine runs no recipient code, so it held 3450 against 3200 owed and
// v1's exact-equality 'pool-solvency' failed with no asset, bond or tax
// entry touched.
//
// What v2 changes: 'pool-solvency' keeps its name and checks cover instead
// of equality (held >= active bonds + unwithdrawn tax, neither negative), so
// an unsolicited transfer of any size can no longer break it, while any loss
// of owed USDX still does. The three ledger invariants, which read only
// numbers the registry writes, keep their exact equalities. A new
// steward-only sweepSurplus(token) moves the balance above what is owed out
// to the steward, so force-fed funds are recoverable and never mixed into
// bonds or tax. strictOrigin and strictCtx are exported.
//
// What is kept: every v1 method, rule, error message and event, the storage
// layout, all four v1 invariants by name, and normalUse(). v1.mjs and the
// exploit are untouched, and the exploit still breaks v1.

import * as v2 from '../src/contracts/harberger-registry/v2.mjs';
import exploit from '../exploits/break-harberger-registry-v1-force-feed.mjs';

export default {
  id: 'patch-harberger-registry-v2',
  exploit,
  target: v2,
  patched: v2,
};
