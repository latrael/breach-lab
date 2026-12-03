// Patch: parametric-crop-insurance v2 closes
// break-parametric-crop-insurance-v1-proto-underwriter.
//
// The recorded counterexample funds an account literally named '__proto__' and
// calls depositCapital(500) from it. v1 writes the underwriter balance with a
// plain assignment, so that write hits the prototype setter instead of creating
// an own property: the deposit disappears from the underwriter ledger while
// poolCapital and the pulled USDX both grow. 'capital-accounting-exact'
// (poolCapital === sum(underwriters) + premiums - claims) is then false forever,
// and the pool reports capital no underwriter owns and no one can withdraw.
//
// v2 closes it at the source rather than patching the symptom:
//   1. account() validates every address that can become a ledger key - the
//      depositing/withdrawing underwriter, the buying farmer, and the oracle -
//      rejecting the contract itself and the inherited keys '__proto__',
//      'prototype' and 'constructor'.
//   2. every ledger write goes through put(), i.e. Object.defineProperty, so a
//      key can only ever become an own data property and nothing can reach
//      Object.prototype or the map's prototype.
//   3. 'underwriters-are-own-accounts' makes the property explicit and
//      permanent: no reserved key may appear in the ledger, every entry must be
//      an own property holding a non-negative safe integer.
// The other four invariants, the 100% collateralisation rule, the oracle
// attestation flow and normalUse() are unchanged; v1 is left untouched.

import * as v1 from '../src/contracts/parametric-crop-insurance/v1.mjs';
import * as v2 from '../src/contracts/parametric-crop-insurance/v2.mjs';
import counterexample from '../exploits/break-parametric-crop-insurance-v1-proto-underwriter.mjs';

/** The fixed contract module (id 'parametric-crop-insurance', version 'v2'). */
export const patched = v2;

/** The vulnerable module it replaces, kept for side-by-side comparison. */
export const replaced = v1;

/** The counterexample this patch closes. */
export const exploitId = counterexample.id;

export const exploit = { id: counterexample.id, counterexample, patched };

/** Harness-shaped record for runPatch(). */
export default { id: 'patch-parametric-crop-insurance-v2', exploit, target: v2, patched: v2 };
