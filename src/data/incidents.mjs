// Breach Lab museum incident data, built deterministically from the starter
// contracts and whichever counterexample / patch modules exist in the repo.
//
// The first entry is the share-vault v1 baseline, taken straight from the
// museum comparisons. After it, one entry per exploit module found under
// exploits/, replayed with runExploit; when the matching patch module exists
// (exploits and patches are paired in PATCHES below) the entry also carries the
// patched run via runPatch. Missing modules are simply skipped, so the list
// always reflects the repo as it stands.
//
// All four merged exploits and all three merged patches are listed, so the
// museum shows three verified fixes and one active open threat.
//
// Every export is plain JSON data: a JSON round trip leaves it unchanged.

import { comparisons } from './museum.mjs';
import { runExploit, runPatch } from '../harness/harness.mjs';

const json = (v) => JSON.parse(JSON.stringify(v));

// Counterexample modules the museum knows about, in display order. Only the
// ones that exist in the repo produce an entry; the rest are skipped.
const EXPLOITS = [
  {
    id: 'break-flash-loan-router-v1',
    title: 'Flash-loan router v1 re-entrancy: borrowed funds deposited twice',
    summary:
      'A receiver hands the borrowed principal straight back to the router as a new deposit inside the flash-loan callback, so the balance check passes while deposits reach twice the reserves and reserves-cover-deposits fails.',
  },
  {
    id: 'break-share-vault-v1',
    title: 'Share vault v1 float drift: totalShares leaves the balance sum',
    summary:
      'Above 2^53 the vault totalShares float grid steps by 2, so after a large deposit and a 2-share redeem the exact vSHARE balance sum no longer equals totalShares and shares-match-supply fails.',
  },
  {
    id: 'break-defi-suite-v1',
    title: 'DeFi suite v1: a pumped oracle and a debt counter frozen at 2^53',
    summary:
      'One large swap moves the AMM spot price 100x, two borrowers borrow 2^52 USDX each against the inflated price, and totalDebt lands exactly on 2^53 where further debt rounds away while real cash keeps leaving the pool.',
  },
  {
    id: 'break-time-suite-v1',
    title: 'Timelock vault v1: a paid withdrawal stays queued in the books',
    summary:
      'executeWithdraw pays a request and lowers totalDeposits but never lowers the per-owner deposit balance, so the owner can queue the already-paid amount again and pending requests end up larger than the deposits backing them.',
  },
];

// Exploit id -> merged patch module, when a patch exists in the repo.
const PATCHES = {
  'break-flash-loan-router-v1': 'patch-flash-loan-router-v2',
  'break-share-vault-v1': 'patch-share-vault-v2',
  'break-defi-suite-v1': 'patch-lending-pool-v2',
};

const baseline = comparisons[0];

const incidents = [
  {
    id: 'share-vault-v1-baseline',
    kind: 'baseline',
    title: baseline.title,
    summary:
      'Share Vault v1 baseline: the normal deposit and redeem flow, shown before and after, with every invariant holding.',
    contract: 'share-vault',
    version: 'v1',
    invariant: null,
    before: json(baseline.before),
    after: json(baseline.after),
  },
];

for (const spec of EXPLOITS) {
  let exploit;
  try {
    exploit = (await import(`../../exploits/${spec.id}.mjs`)).default;
  } catch {
    continue;
  }
  const run = runExploit(exploit);
  const entry = {
    id: spec.id,
    kind: 'exploit',
    title: spec.title,
    summary: spec.summary,
    contract: exploit.target.id,
    version: exploit.target.version,
    invariant: exploit.invariant,
    before: { label: exploit.target.version, transactions: json(run.transactions) },
    after: null,
  };
  const patchId = PATCHES[spec.id];
  if (patchId) {
    try {
      const patch = (await import(`../../patches/${patchId}.mjs`)).default;
      const patched = runPatch(patch);
      entry.patch = patchId;
      entry.after = { label: patch.target.version, transactions: json(patched.transactions) };
    } catch {
      // No patch module in the repo: the exploit stays unpatched.
    }
  }
  incidents.push(entry);
}

export { incidents };
