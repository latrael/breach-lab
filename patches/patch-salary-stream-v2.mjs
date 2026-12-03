// Patch salary-stream v2: closes the force-feed break proven by
// exploits/break-salary-stream-v1-force-feed.mjs. An unsolicited USDX
// transfer can no longer falsify conservation: v2 checks solvency against
// the stream ledger (held + paidOut >= funded) plus an exact ledger
// invariant, and hardens every method against self-calls and inherited
// Object.prototype keys. normalUse() and all v1 invariants are preserved.

import * as v2 from '../src/contracts/salary-stream/v2.mjs';
import exploit from '../exploits/break-salary-stream-v1-force-feed.mjs';

export default {
  id: 'patch-salary-stream-v2',
  exploit,
  target: v2,
  patched: v2,
};
