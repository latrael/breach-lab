// Patch flash-loan-router v2: hardens the router against the merged
// break-flash-loan-router-v1 regression (receiver re-deposits the borrowed
// principal as fresh liquidity inside onFlashLoan, double-counting deposits
// against reserves) while keeping legitimate deposits and flash loans
// working. Does not modify v1.mjs.

import * as v2 from '../src/contracts/flash-loan-router/v2.mjs';
import exploit from '../exploits/break-flash-loan-router-v1.mjs';

export default {
  id: 'patch-flash-loan-router-v2',
  exploit,
  target: v2,
};
