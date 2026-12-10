// Patch flash-loan-router v3: hardens the router against the merged
// break-flash-loan-router-v2 captured-ctx pull (a receiver keeps the
// onFlashLoan ctx after repaying and later pulls the router's reserves
// through it) via strictCtx (ctx revoked when the callback frame exits) and
// strictOrigin, plus tightened receiver/callback accounting. Legitimate
// deposits and repaid flash loans keep working. Does not modify v1/v2.

import * as v3 from '../src/contracts/flash-loan-router/v3.mjs';
import exploit from '../exploits/break-flash-loan-router-v2-captured-ctx-pull.mjs';

export default {
  id: 'patch-flash-loan-router-v3',
  exploit,
  patched: v3,
  target: v3,
};
