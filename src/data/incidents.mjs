// Breach Lab museum incident data, built deterministically from the starter
// contracts and whichever counterexample / patch modules exist in the repo.
//
// The first entry is the share-vault v1 baseline, taken straight from the
// museum comparisons. After it, one entry per exploit listed in
// src/data/manifest.mjs, replayed with runExploit. When a patch in the manifest
// fixes that exploit, the entry also carries the patched run via runPatch.
// The manifest is written by scripts/sync-manifest.mjs, so a new exploit or
// patch module becomes an incident after a sync, with no edit to this file.
//
// Every export is plain JSON data: a JSON round trip leaves it unchanged.

import { comparisons } from './museum.mjs';
import { runExploit, runPatch } from '../harness/harness.mjs';
import { exploits, patches } from './manifest.mjs';

const json = (v) => JSON.parse(JSON.stringify(v));

// Hand-written museum copy for the exploits the museum already shows. This is
// prose, not discovery: an exploit without an entry here still becomes an
// incident, titled and summarised from its manifest fields by fallbackText.
const EXPLOIT_COPY = {
  'break-flash-loan-router-v1': {
    title: 'Flash-loan router v1 re-entrancy: borrowed funds deposited twice',
    summary:
      'A receiver hands the borrowed principal straight back to the router as a new deposit inside the flash-loan callback, so the balance check passes while deposits reach twice the reserves and reserves-cover-deposits fails.',
  },
  'break-share-vault-v1': {
    title: 'Share vault v1 float drift: totalShares leaves the balance sum',
    summary:
      'Above 2^53 the vault totalShares float grid steps by 2, so after a large deposit and a 2-share redeem the exact vSHARE balance sum no longer equals totalShares and shares-match-supply fails.',
  },
  'break-defi-suite-v1': {
    title: 'DeFi suite v1: a pumped oracle and a debt counter frozen at 2^53',
    summary:
      'One large swap moves the AMM spot price 100x, two borrowers borrow 2^52 USDX each against the inflated price, and totalDebt lands exactly on 2^53 where further debt rounds away while real cash keeps leaving the pool.',
  },
  'break-time-suite-v1': {
    title: 'Timelock vault v1: a paid withdrawal stays queued in the books',
    summary:
      'executeWithdraw pays a request and lowers totalDeposits but never lowers the per-owner deposit balance, so the owner can queue the already-paid amount again and pending requests end up larger than the deposits backing them.',
  },
};

/**
 * Title and summary for an exploit with no hand-written copy. Both come from
 * the manifest entry, so the museum never shows an empty card.
 * @param {{ id: string, contract: string, version: string, invariant: string }} spec
 * @returns {{ title: string, summary: string }}
 */
function fallbackText(spec) {
  return {
    title: `${spec.contract} ${spec.version} broken by ${spec.id}`,
    summary: `${spec.id} runs a deterministic script against ${spec.contract} ${spec.version} and tries to break its ${spec.invariant} invariant.`,
  };
}

/** Exploit id -> the one patch that fixes it (sync-manifest allows at most one). */
const PATCH_FOR = new Map(patches.map((patch) => [patch.exploit, patch.id]));

/**
 * Load an exploit module named by the manifest. A failure here means the
 * manifest is stale, so it stops loudly instead of silently dropping the incident.
 * @param {{ id: string }} spec a manifest exploit entry
 * @returns {Promise<object>} the exploit's default export
 */
async function loadExploit(spec) {
  try {
    return (await import(`../../exploits/${spec.id}.mjs`)).default;
  } catch (error) {
    const reason = error && error.message ? error.message : String(error);
    throw new Error(`incidents: exploits/${spec.id}.mjs cannot be loaded (${reason}); run node scripts/sync-manifest.mjs`);
  }
}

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

for (const spec of exploits) {
  const copy = Object.hasOwn(EXPLOIT_COPY, spec.id) ? EXPLOIT_COPY[spec.id] : fallbackText(spec);
  const exploit = await loadExploit(spec);
  const run = runExploit(exploit);
  const entry = {
    id: spec.id,
    kind: 'exploit',
    title: copy.title,
    summary: copy.summary,
    contract: exploit.target.id,
    version: exploit.target.version,
    invariant: exploit.invariant,
    before: { label: exploit.target.version, transactions: json(run.transactions) },
    after: null,
  };
  const patchId = PATCH_FOR.get(spec.id);
  if (patchId) {
    try {
      const patch = (await import(`../../patches/${patchId}.mjs`)).default;
      const patched = runPatch(patch);
      entry.patch = patchId;
      entry.after = { label: patch.target.version, transactions: json(patched.transactions) };
    } catch {
      // The patch module failed to load or run: the exploit stays unpatched.
    }
  }
  incidents.push(entry);
}

export { incidents };
