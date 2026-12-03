// Patch timelock-vault v2: hardens the vault against the merged
// break-time-suite-v1 regression while keeping legitimate deposits,
// queues, executions and cancellations working. Does not modify v1.mjs.
//
// The v1 exploit only uses the legitimate path: deposit, queueWithdraw,
// executeWithdraw, then queueWithdraw again. It works because v1's
// executeWithdraw() pays a pending request and reduces totalDeposits and
// queued[owner], but never reduces deposits[owner] — the per-owner balance
// the payment came from. queueWithdraw() then sizes the next request from
// that stale balance (`available = deposits[owner] - queued[owner]`), so the
// owner can queue the full original deposit again after part of it was
// already paid out, breaking the public 'queued-within-deposits' invariant
// (pending requests 1,000 USDX > totalDeposits 600 USDX).
//
// v2 closes the hole with a single accounting line in executeWithdraw():
// deduct deposits[owner] alongside totalDeposits and queued[owner] when a
// withdrawal executes. The three counters then move together on every path,
// so the exploit's final queueWithdraw(1000) is rejected — only the 600
// USDX still owed remains available — and both invariants hold.
//
// Nothing else changes: configure, deposit (self-deposits and non-safe
// integers still rejected), queueWithdraw, cancelWithdraw, the invariants
// and normalUse are identical to v1, and storage stays plain JSON.

import * as v2 from '../src/contracts/timelock-vault/v2.mjs';
import exploit from '../exploits/break-time-suite-v1.mjs';

export default {
  id: 'patch-timelock-vault-v2',
  exploit,
  target: v2,
};
