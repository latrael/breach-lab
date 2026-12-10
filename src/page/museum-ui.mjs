// Breach Lab Incident Museum — page shell for first-time visitors.
//
//   import { mountMuseum } from './page/museum-ui.mjs';
//   mountMuseum(document);
//
// One module owns the seven museum mounts: it draws the exhibit cards, the guided
// replay stepper with its health meter, the wall label, the vulnerable-vs-patched
// comparison, the ledger snapshot, the survivor leaderboard and the evolution timeline. It also wires the
// two static pieces of the editorial page: the mock-chain tabs and the
// light/dark toggle.
// All copy goes through textContent, so trace and contract data can never
// inject markup. Plain ES module, zero dependencies, no network access.

// The narratives replay every trace when they load, so they are imported on
// demand by loadExhibits(); the page shell draws from EXHIBIT_INDEX meanwhile.
let narratives = [];
let summaryStats = { contracts: 0, exploits: 0, patched: 0, open: 0 };
let incidents = [];
import { contracts, exploits as manifestExploits, patches as manifestPatches } from '../data/manifest.mjs';
import { renderSurvivorLeaderboard } from './survivor-leaderboard.mjs';
import { renderDependencyGraph } from './dependency-graph.mjs';
import { timeline } from '../data/museum.mjs';
import { createChain } from '../engine/chain.mjs';
import { checkInvariants } from '../engine/invariants.mjs';

const STATUS_LABEL = { baseline: 'BASELINE', patched: 'PATCHED', open: 'OPEN' };
const STATUS_TONE = { baseline: 'baseline', patched: 'patched', open: 'open' };
const STATUS_TEXT = { baseline: 'Control case', patched: 'Verified fix', open: 'Active threat' };

const PLAY_INTERVAL_MS = 1600;

const numberFormat = new Intl.NumberFormat('en-US');

const fmt = (value) => (typeof value === 'number' && Number.isFinite(value)
  ? numberFormat.format(value)
  : String(value));

/** Two-word labels for the meter reading, per invariant. */
const METER_LABELS = {
  'reserves-cover-deposits': ['held', 'owed'],
  'shares-match-supply': ['outstanding', 'reported'],
  'cash-covers-supply': ['cash + debt', 'supplied'],
  'queued-within-deposits': ['queued', 'deposits'],
};

/** Incident metadata (contract, version, invariant, title) keyed by id. */
const META = new Map();


// ------------------------------------------------------------ Museum v2 data

/**
 * Every contract, exploit and patch module in this repository, listed so the
 * museum still counts and shows all of them when src/data/manifest.mjs lags
 * behind a merge. Entries from the manifest are always added on top, so a
 * synced manifest can only grow these lists, never shrink them.
 */
const CONTRACT_REGISTRY = [
  {"id":"amm-swap","versions":["v1","v2","v3"],"latest":"v3","title":"AMM Swap","summary":"Constant-product pool that swaps USDX for GOLDX, issues LP shares and charges a swap fee.","category":"exchange","dependsOn":[],"invariants":["reserves-backed","lp-match-supply","k-non-decreasing"]},
  {"id":"beehive-honey-coop","versions":["v1"],"latest":"v1","title":"Beehive Honey Coop","summary":"Beekeepers store NECTAR in a shared hive for pro-rata shares; per-epoch honey yield (raised by beekeeper bloom readings) is minted into the hive and shared by every member through the share price, with a mass balance that always closes.","category":"cooperative","dependsOn":[],"invariants":["hive-backed","shares-sum-to-total","honey-mass-balance","no-orphan-honey-or-shares","founder-and-bloom-sane"]},
  {"id":"bonding-curve","versions":["v1","v2","v3"],"latest":"v3","title":"Bonding Curve","summary":"Linear bonding curve that mints CURVE tokens against a USDX reserve at a price rising with supply, with exact reserve accounting, self-call rejection, safe-integer bounds and prototype-key-safe addressing.","category":"exchange","dependsOn":[],"invariants":["reserve-integral","supply-matches-holders","reserve-safe-range"]},
  {"id":"carbon-credit-registry","versions":["v1"],"latest":"v1","title":"Carbon Credit Registry","summary":"Projects register a capped vintage, an independent verifier issues tonnes in reported batches, holders transfer scoped credits and retire them for a named beneficiary with a permanent on-chain certificate.","category":"registry","dependsOn":[],"invariants":["supply-matches-ledger","issuance-within-cap","certificates-sum-retired"]},
  {"id":"covered-options","versions":["v1"],"latest":"v1","title":"Covered Options","summary":"Physically-settled European call and put options desk for GOLDX/USDX with full collateral escrow, partial exercise, transferability, and permissionless expiry settlement.","category":"derivatives","dependsOn":[],"invariants":["usdx-collateral-solvency","goldx-collateral-solvency","option-lifecycle-conservation","desk-accounting-reconciles"]},
  {"id":"fishery-quota-registry","versions":["v1"],"latest":"v1","title":"Fishery Quota Registry","summary":"Catch limits split into permanent transferable shares: holders draw seasonal quota, a dock observer records landings, and fish landed over quota is fined and taken off next season's limit.","category":"natural-resources","dependsOn":[],"invariants":["bonds-and-fines-are-backed","shares-are-conserved","quota-never-exceeds-the-limit","overcatch-is-always-repaid"]},
  {"id":"flash-loan-router","versions":["v1","v2"],"latest":"v2","title":"Flash-Loan Router","summary":"Lends USDX inside one transaction to a callback receiver, which must repay the loan plus an integer fee before the transaction ends.","category":"router","dependsOn":[],"invariants":["reserves-cover-deposits"]},
  {"id":"governance-treasury","versions":["v1","v2","v3"],"latest":"v3","title":"Governance Treasury","summary":"Holds USDX for a treasury that token-weighted votes can spend through proposals once quorum is met.","category":"governance","dependsOn":[],"invariants":["assets-backed","votes-match-supply","spent-matches-executed"]},
  {"id":"grain-silo-coop","versions":["v1"],"latest":"v1","title":"Grain Silo Coop","summary":"Farmers store WHEAT in a shared silo for pro-rata shares; per-epoch spoilage (raised by inspector moisture readings) is burned and borne by every member through the share price, with a mass balance that always closes.","category":"cooperative","dependsOn":[],"invariants":["silo-backed","shares-sum-to-total","grain-mass-balance","no-orphan-grain-or-shares"]},
  {"id":"harberger-registry","versions":["v1"],"latest":"v1","title":"Harberger Registry","summary":"Assets carry a self-assessed price with 5% yearly Harberger tax settled from a 10% bond; anyone may buy an asset at its assessed price, and anyone may foreclose an asset whose tax has outgrown its bond, so prices stay honest and tax stays paid.","category":"registry","dependsOn":[],"invariants":["pool-solvency","bonds-sum-active-assets","tax-ledger-conserved","sale-proceeds-conserved"]},
  {"id":"lending-pool","versions":["v1","v2","v3"],"latest":"v3","title":"Lending Pool","summary":"Takes GOLDX as collateral and lends USDX at the price the price oracle reports, with repayment and liquidation.","category":"lending","dependsOn":["price-oracle"],"invariants":["collateral-backed","debt-sums","cash-covers-supply"]},
  {"id":"limit-orderbook","versions":["v1"],"latest":"v1","title":"Limit Orderbook","summary":"Central limit order book matching GOLDX/USDX bids and asks in price-time priority with order expiry, IOC/FOK support, and exact integer escrow.","category":"exchange","dependsOn":[],"invariants":["usdx-solvency","goldx-solvency","book-uncrossed","volume-and-fees-reconcile"]},
  {"id":"parametric-crop-insurance","versions":["v1","v2"],"latest":"v2","title":"Parametric Crop Insurance","summary":"Fully collateralized drought-index insurance pool with underwriter shares, locked policy liabilities, oracle rainfall attestation, and deterministic settlement.","category":"insurance","dependsOn":[],"invariants":["pool-covers-liabilities","locked-matches-active-policies","capital-accounting-exact","underwriters-are-own-accounts","settled-policies-final"]},
  {"id":"price-oracle","versions":["v1"],"latest":"v1","title":"Price Oracle","summary":"Reports an exchange rate read from the AMM pool reserves, with validity checks on every reading.","category":"oracle","dependsOn":["amm-swap"],"invariants":["price-valid"]},
  {"id":"quadratic-grant-pool","versions":["v1","v2"],"latest":"v2","title":"Quadratic Grant Pool","summary":"Round-based quadratic funding: a steward escrows a matching pool, donors fund listed projects, and finalisation splits the pool by the square of each project's summed square-root donations, capped per project, with every remainder returned to the steward. v2 restates escrow as solvency so unsolicited donations cannot break it, adds a sweep for donated excess, and rejects self-calls on every entrypoint.","category":"public-goods","dependsOn":[],"invariants":["escrow-matches-live-rounds","matching-split-recomputable","donation-ledger-adds-up","open-round-untouched","round-keys-are-own"]},
  {"id":"rental-deposit-escrow","versions":["v1"],"latest":"v1","title":"Rental Deposit Escrow","summary":"Tenants escrow a USDX security deposit for a lease term; landlords claim deductions in a fixed window, tenants accept or dispute, and an arbiter (or an even-split timeout) settles so every deposit is paid out exactly once.","category":"escrow","dependsOn":[],"invariants":["escrow-backed","escrowed-sums-open-deposits","settlements-conserve-deposit"]},
  {"id":"salary-stream","versions":["v1","v2"],"latest":"v2","title":"Salary Stream","summary":"Linear payment streaming: an employer funds USDX that vests per second for one employee, who withdraws only the vested amount; cancelling pays out vested remainder and refunds the rest.","category":"payments","dependsOn":[],"invariants":["streams-conserve-funds","ledger-matches-streams","withdrawn-within-total","cancelled-streams-settled"]},
  {"id":"sealed-bid-auction","versions":["v1","v2","v3"],"latest":"v3","title":"Sealed-Bid Auction","summary":"Commit/reveal sealed-bid auction: bidders lock a USDX deposit behind a hash commitment, reveal bid and salt in a later window, and settlement pays the highest bid meeting the reserve to the seller while refunding every other deposit in full.","category":"auction","dependsOn":[],"invariants":["auction-funds-conserved","ledger-matches-auctions","revealed-bids-within-deposits","settled-auctions-fully-paid-out","winner-meets-reserve"]},
  {"id":"share-vault","versions":["v1","v2"],"latest":"v2","title":"Share Vault","summary":"Accepts USDX deposits for vSHARE receipt shares and pays USDX back when shares are redeemed.","category":"vault","dependsOn":[],"invariants":["assets-backed","shares-match-supply"]},
  {"id":"timelock-vault","versions":["v1","v2","v3"],"latest":"v3","title":"Timelock Vault","summary":"Holds USDX and pays a withdrawal only after it is queued and its delay has passed on the engine clock.","category":"vault","dependsOn":[],"invariants":["reserves-cover-deposits","queued-within-deposits"]},
  {"id":"twap-oracle","versions":["v2"],"latest":"v2","title":"TWAP Oracle","summary":"Reports a time-weighted average price over AMM swap observations, timed by the engine clock.","category":"oracle","dependsOn":["amm-swap"],"invariants":["price-positive","observations-monotonic"]}
];
const EXPLOIT_IDS = ["break-amm-swap-v2","break-amm-swap-v3-cross-pool-drain","break-bonding-curve-v1-reserve-overflow","break-bonding-curve-v2-shared-curve-token","break-defi-suite-v1","break-flash-loan-router-v1","break-governance-treasury-v2-self-deposit","break-lending-pool-v2-self-supply","break-lending-pool-v3-oracle-pull","break-parametric-crop-insurance-v1-proto-underwriter","break-quadratic-grant-pool-v1-forced-donation","break-rental-deposit-escrow-v1-impersonation-drain","break-salary-stream-v1-force-feed","break-sealed-bid-auction-v1-below-reserve","break-sealed-bid-auction-v1-unsolicited-payment","break-sealed-bid-auction-v2-force-feed","break-share-vault-v1","break-time-suite-v1","break-timelock-vault-v2-inherited-key"];
const PATCH_IDS = ["patch-amm-swap-v3","patch-bonding-curve-v2","patch-bonding-curve-v3","patch-flash-loan-router-v2","patch-governance-treasury-v3","patch-lending-pool-v2","patch-lending-pool-v3","patch-parametric-crop-insurance-v2","patch-quadratic-grant-pool-v2","patch-salary-stream-v2","patch-sealed-bid-auction-v2","patch-sealed-bid-auction-v3","patch-share-vault-v2","patch-timelock-vault-v2","patch-timelock-vault-v3"];

const CATEGORY_LABEL = { exchange: 'Exchange', lending: 'Lending', vault: 'Vault', oracle: 'Oracle', router: 'Router', governance: 'Governance', other: 'Other' };

/** Contracts: the registry merged with whatever the manifest lists. */
export const protocols = (() => {
  const byId = new Map(CONTRACT_REGISTRY.map((c) => [c.id, { ...c }]));
  for (const c of contracts) {
    const known = byId.get(c.id);
    const meta = c.meta ?? {};
    if (!known) {
      byId.set(c.id, {
        id: c.id, versions: [...(c.versions ?? [])], latest: c.latest,
        title: meta.title ?? c.id, summary: meta.summary ?? '', category: meta.category ?? 'other',
        dependsOn: meta.dependsOn ?? [], invariants: [],
      });
    } else {
      for (const v of c.versions ?? []) if (!known.versions.includes(v)) known.versions.push(v);
    }
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
})();

/** Exhibits in carousel order: the museum narratives plus every other exploit in the repo. */
export const exhibits = [];
/** Incident metadata (contract, version, invariant, patch, title) for every exhibit. */
export const exhibitMeta = [];
/** Live counts for the overview, filled by loadExhibits(). */
export const labStats = { contracts: protocols.length, exploits: 0, patched: 0, open: 0, patches: 0 };

/** Every exploit module in exploits/: [id, contract, version, invariant, patch]. */
export const EXHIBIT_INDEX = [["break-amm-swap-v2","amm-swap","v2","reserves-backed","patch-amm-swap-v3"],["break-amm-swap-v3-cross-pool-drain","amm-swap","v3","reserves-backed",null],["break-bonding-curve-v1-reserve-overflow","bonding-curve","v1","reserve-integral","patch-bonding-curve-v2"],["break-bonding-curve-v2-shared-curve-token","bonding-curve","v2","supply-matches-holders","patch-bonding-curve-v3"],["break-defi-suite-v1","lending-pool","v1","cash-covers-supply","patch-lending-pool-v2"],["break-flash-loan-router-v1","flash-loan-router","v1","reserves-cover-deposits","patch-flash-loan-router-v2"],["break-governance-treasury-v2-self-deposit","governance-treasury","v2","assets-backed","patch-governance-treasury-v3"],["break-lending-pool-v2-self-supply","lending-pool","v2","cash-covers-supply","patch-lending-pool-v3"],["break-lending-pool-v3-oracle-pull","lending-pool","v3","collateral-backed",null],["break-parametric-crop-insurance-v1-proto-underwriter","parametric-crop-insurance","v1","capital-accounting-exact","patch-parametric-crop-insurance-v2"],["break-quadratic-grant-pool-v1-forced-donation","quadratic-grant-pool","v1","escrow-matches-live-rounds","patch-quadratic-grant-pool-v2"],["break-rental-deposit-escrow-v1-impersonation-drain","rental-deposit-escrow","v1","escrow-backed",null],["break-salary-stream-v1-force-feed","salary-stream","v1","streams-conserve-funds","patch-salary-stream-v2"],["break-sealed-bid-auction-v1-below-reserve","sealed-bid-auction","v1","winner-meets-reserve","patch-sealed-bid-auction-v2"],["break-sealed-bid-auction-v1-unsolicited-payment","sealed-bid-auction","v1","auction-funds-conserved",null],["break-sealed-bid-auction-v2-force-feed","sealed-bid-auction","v2","auction-funds-conserved","patch-sealed-bid-auction-v3"],["break-share-vault-v1","share-vault","v1","shares-match-supply","patch-share-vault-v2"],["break-time-suite-v1","timelock-vault","v1","queued-within-deposits","patch-timelock-vault-v2"],["break-timelock-vault-v2-inherited-key","timelock-vault","v2","queued-within-deposits","patch-timelock-vault-v3"]];

/** True once loadExhibits() has replayed every exhibit. */
let ready = false;

/**
 * Fill the exhibit lists from EXHIBIT_INDEX so the shell (tabs, carousel,
 * directory, counts) can be drawn before the traces finish replaying.
 */
export function seedExhibits() {
  if (exhibits.length > 0) return exhibits;
  const base = { id: 'share-vault-v1-baseline', kind: 'baseline', status: 'baseline', title: 'Share Vault v1 baseline', tldr: 'The normal deposit and redeem flow, shown before and after, with every invariant holding.', before: { steps: [], transactions: [] } };
  exhibits.push(base);
  const baseMeta = { id: base.id, kind: 'baseline', title: base.title, contract: 'share-vault', version: 'v1', invariant: null, patch: null };
  exhibitMeta.push(baseMeta);
  META.set(base.id, baseMeta);
  for (const [id, contract, version, invariant, patch] of EXHIBIT_INDEX) {
    const title = `${contract} ${version}: ${invariant} broken`;
    exhibits.push({ id, kind: 'exploit', status: patch ? 'patched' : 'open', title, tldr: `${id.replace(/^break-/, '').replace(/-/g, ' ')} — breaks the ${invariant} invariant of ${contract} ${version}.`, before: { steps: [], transactions: [] } });
    const meta = { id, kind: 'exploit', title, contract, version, invariant, patch };
    exhibitMeta.push(meta);
    META.set(id, meta);
  }
  const broken = exhibits.filter((n) => n.kind === 'exploit');
  labStats.exploits = broken.length;
  labStats.open = broken.filter((n) => n.status === 'open').length;
  labStats.patched = broken.length - labStats.open;
  labStats.patches = new Set(EXHIBIT_INDEX.map((row) => row[4]).filter(Boolean)).size;
  return exhibits;
}

const shortTitle = (s) => s.replace(/^break-/, '').replace(/-/g, ' ');

/**
 * Replay one exploit on a fresh chain against `target`, checking the target's
 * invariants after every executed call so each step carries a real reading.
 */
function replayWithReadings(exploit, target) {
  const address = exploit.address ?? exploit.target.id;
  const chain = createChain();
  const readings = [];
  const raw = chain.execute.bind(chain);
  chain.execute = (tx) => {
    const result = raw(tx);
    let results = [];
    try { results = checkInvariants({ state: chain.state, address }, target.invariants); } catch { results = []; }
    readings.push(results);
    return result;
  };
  chain.deploy(address, target.contract);
  if (typeof exploit.setup === 'function') exploit.setup(chain, address);
  for (const tx of exploit.txs ?? []) {
    if (tx !== null && typeof tx === 'object' && Object.hasOwn(tx, 'advance')) { chain.advance(tx.advance); continue; }
    chain.execute({ from: tx.from, to: tx.to ?? address, method: tx.method, args: tx.args ?? [] });
  }
  const transactions = JSON.parse(JSON.stringify(chain.trace));
  return { transactions, readings };
}

function sideFrom(exploit, target, label) {
  const { transactions, readings } = replayWithReadings(exploit, target);
  const steps = transactions.map((tx, i) => {
    const results = readings[i] ?? readings[readings.length - 1] ?? [];
    const named = results.find((r) => r.name === exploit.invariant);
    const holding = results.filter((r) => r.ok === true).length;
    const held = named ? named.ok === true : true;
    const action = `${tx.from} calls ${tx.method}`;
    return {
      index: tx.index,
      actor: tx.from,
      action,
      caption: held
        ? `${action}. ${holding} of ${results.length} declared invariants hold, including ${exploit.invariant}.`
        : `${action}. ${exploit.invariant} no longer holds: ${holding} of ${results.length} declared invariants survive this step.`,
      invariantHeld: held,
      actual: holding,
      accounted: results.length,
      unit: 'invariants',
    };
  });
  return { label, transactions, steps };
}

let loading = null;

/**
 * Load every exploit and patch module in the repo, add the ones the manifest
 * has not picked up yet as exhibits, and fill in labStats. Safe to call twice.
 * @returns {Promise<object[]>} the exhibits
 */
export function loadExhibits() {
  if (loading) return loading;
  loading = (async () => {
    const [nm, im] = await Promise.all([import('../data/narratives.mjs'), import('../data/incidents.mjs')]);
    narratives = nm.narratives;
    summaryStats = nm.summaryStats;
    incidents = im.incidents;
    const list = [...narratives];
    const metaList = [...incidents];
    for (const incident of incidents) META.set(incident.id, incident);
    const exploitIds = [...new Set([...EXPLOIT_IDS, ...manifestExploits.map((e) => e.id)])].sort();
    const patchIds = [...new Set([...PATCH_IDS, ...manifestPatches.map((p) => p.id)])].sort();
    const patchFor = new Map();
    const patches = (await Promise.all(patchIds.map(async (id) => {
      try { return (await import(`../../patches/${id}.mjs`)).default ?? null; } catch { return null; }
    }))).filter(Boolean);
    for (const p of patches) {
      const eid = p.exploit && typeof p.exploit === 'object' ? p.exploit.id : p.exploit;
      if (typeof eid === 'string' && !patchFor.has(eid)) patchFor.set(eid, p);
    }
    const loaded = (await Promise.all(exploitIds.map(async (id) => {
      try { return (await import(`../../exploits/${id}.mjs`)).default ?? null; } catch { return null; }
    }))).filter((e) => e && typeof e.id === 'string' && e.target);

    for (const exploit of loaded) {
      const patch = patchFor.get(exploit.id) ?? null;
      const known = list.findIndex((n) => n.id === exploit.id);
      if (known >= 0) {
        const n = list[known];
        if (!n.after && patch) {
          try {
            list[known] = { ...n, status: 'patched', after: sideFrom(exploit, patch.target, patch.target.version),
              howPatched: `${patch.id} ships ${patch.target.id} ${patch.target.version}; the same script no longer breaks ${exploit.invariant}.` };
            META.set(exploit.id, { ...(META.get(exploit.id) ?? {}), patch: patch.id });
          } catch { /* keep the exhibit as it was */ }
        }
        continue;
      }
      try {
        const before = sideFrom(exploit, exploit.target, exploit.target.version);
        const after = patch ? sideFrom(exploit, patch.target, patch.target.version) : null;
        const contract = exploit.target.id;
        const title = `${contract} ${exploit.target.version}: ${exploit.invariant} broken`;
        const summary = `${shortTitle(exploit.id)} — a deterministic script of ${before.transactions.length} transactions that breaks the ${exploit.invariant} invariant of ${contract} ${exploit.target.version}.`;
        const narrative = {
          id: exploit.id,
          kind: 'exploit',
          status: after ? 'patched' : 'open',
          title,
          tldr: summary,
          whatWentWrong: summary,
          howPatched: after
            ? `${patch.id} ships ${patch.target.id} ${patch.target.version}; the same script no longer breaks ${exploit.invariant}.`
            : 'No verified patch is merged yet — this is an open zero-day.',
          severity: after ? 'high' : 'critical',
          lesson: `Watch the ${exploit.invariant} reading: the step where it flips is the bug.`,
          before,
        };
        if (after) narrative.after = after;
        const meta = { id: exploit.id, kind: 'exploit', title, summary, contract, version: exploit.target.version, invariant: exploit.invariant, patch: patch ? patch.id : null };
        list.push(narrative);
        metaList.push(meta);
        META.set(exploit.id, meta);
      } catch (error) {
        console.warn(`Breach Lab: could not replay ${exploit.id}`, error);
      }
    }
    // Same order as the shell drew from EXHIBIT_INDEX, so the carousel updates in place.
    const order = new Map([['share-vault-v1-baseline', -1], ...EXHIBIT_INDEX.map((row, i) => [row[0], i])]);
    const rank = (n) => (order.has(n.id) ? order.get(n.id) : EXHIBIT_INDEX.length + list.indexOf(n));
    list.sort((a, b) => rank(a) - rank(b));
    exhibits.splice(0, exhibits.length, ...list);
    exhibitMeta.splice(0, exhibitMeta.length, ...metaList);
    ready = true;
    const broken = exhibits.filter((n) => n.kind === 'exploit');
    labStats.contracts = protocols.length;
    labStats.exploits = Math.max(broken.length, loaded.length);
    labStats.patched = broken.filter((n) => n.status === 'patched').length;
    labStats.open = broken.filter((n) => n.status === 'open').length;
    labStats.patches = patches.length;
    return exhibits;
  })();
  return loading;
}

/** Status of a protocol from the exhibits that target it. */
function protocolStatus(id) {
  const hits = exhibits.filter((n) => n.kind === 'exploit' && (META.get(n.id) ?? {}).contract === id);
  if (hits.length === 0) return { status: 'unbroken', hits };
  return { status: hits.some((n) => n.status === 'open') ? 'open' : 'patched', hits };
}

const PROTOCOL_BADGE = { unbroken: 'Unbroken', patched: 'Patched', open: 'Open Zero-Day' };

/** Page state: the exhibit on display and its replay cursor. */
const state = { selectedId: null, step: 0, timer: null, pendingId: null };

// --------------------------------------------------------------------------- helpers

function make(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function mountOf(doc, name) {
  const el = doc.querySelector(`[data-body="${name}"]`);
  if (!el) throw new Error(`Breach Lab: missing [data-body="${name}"]`);
  return el;
}

function fail(el, name, error) {
  const doc = el.ownerDocument;
  console.error(`Breach Lab: the ${name} view failed to render`, error);
  el.replaceChildren(make(doc, 'p', 'view-error',
    `The ${name} view could not be shown: ${error && error.message ? error.message : String(error)}`));
}

function safely(el, name, draw) {
  try {
    draw();
  } catch (error) {
    fail(el, name, error);
  }
}

function argsText(args) {
  return Array.isArray(args) ? args.map((arg) => JSON.stringify(arg) ?? String(arg)).join(', ') : '';
}

function callText(tx) {
  return `${tx.from} → ${tx.to}.${tx.method}(${argsText(tx.args)})`;
}

/** "1,000 USDX" or a plain string for anything that is not a safe integer. */
function amount(value, unit) {
  return `${fmt(value)} ${unit}`;
}

// --------------------------------------------------------------------------- switcher

function badgeFor(doc, status) {
  const badge = make(doc, 'span', 'badge', STATUS_LABEL[status] ?? 'INCIDENT');
  badge.dataset.tone = STATUS_TONE[status] ?? 'baseline';
  return badge;
}

function renderSwitcher(mount, onSelect) {
  const doc = mount.ownerDocument;
  const grid = make(doc, 'div', 'exhibit-grid');
  grid.setAttribute('role', 'group');
  grid.setAttribute('aria-label', 'Incident exhibits');

  for (const narrative of exhibits) {
    const meta = META.get(narrative.id) ?? {};
    const button = make(doc, 'button', 'incident');
    button.type = 'button';
    button.dataset.id = narrative.id;
    button.dataset.kind = narrative.kind;
    button.dataset.status = narrative.status;
    button.setAttribute('aria-pressed', String(narrative.id === state.selectedId));

    const top = make(doc, 'span', 'incident__top');
    top.append(
      badgeFor(doc, narrative.status),
      make(doc, 'span', 'incident__meta', `${meta.contract ?? 'contract'} ${meta.version ?? ''}`.trim()),
    );

    const foot = make(doc, 'span', 'incident__foot');
    foot.append(
      make(doc, 'span', null, meta.invariant ? `invariant · ${meta.invariant}` : 'no invariant at risk'),
      make(doc, 'span', 'incident__steps', `${narrative.before.steps.length} steps`),
    );

    button.append(
      top,
      make(doc, 'span', 'incident__title', narrative.title),
      make(doc, 'span', 'tldr', narrative.tldr),
      foot,
    );
    button.addEventListener('click', () => onSelect(narrative.id));
    grid.append(button);
  }

  mount.replaceChildren(grid);
}

function markSelected(buttons, id) {
  for (const button of buttons) {
    button.setAttribute('aria-pressed', String(button.dataset.id === id));
  }
}

// --------------------------------------------------------------------------- replay

function pipsFor(doc, steps) {
  const pips = make(doc, 'div', 'step-pips');
  pips.setAttribute('aria-hidden', 'true');
  steps.forEach((step, index) => {
    const pip = make(doc, 'span', 'pip');
    pip.dataset.state = step.invariantHeld ? 'ok' : 'broken';
    pip.dataset.current = String(index === state.step);
    pips.append(pip);
  });
  return pips;
}

/** Ratio of what the contract holds to what its books claim, for the meter fill. */
function heldRatio(step) {
  const { actual, accounted } = step;
  if (accounted > 0) return Math.max(0, Math.min(1, actual / accounted));
  return actual === accounted ? 1 : 0;
}

function renderReplay(mount, narrative) {
  const doc = mount.ownerDocument;
  const steps = narrative.before.steps;
  const transactions = narrative.before.transactions;
  const meta = META.get(narrative.id) ?? {};
  const [heldLabel, claimedLabel] = METER_LABELS[meta.invariant] ?? ['held', 'claimed'];

  if (state.timer !== null) {
    clearInterval(state.timer);
    state.timer = null;
  }

  const card = make(doc, 'article', 'replay-card');

  const head = make(doc, 'div', 'replay-head');
  const heading = make(doc, 'h4', 'replay-title', narrative.title);
  const chip = make(doc, 'span', 'status-chip', STATUS_TEXT[narrative.status] ?? narrative.status);
  chip.dataset.tone = STATUS_TONE[narrative.status] ?? 'baseline';
  head.append(heading, chip);

  const body = make(doc, 'div', 'replay-body');
  const stage = make(doc, 'div', 'replay-stage');
  const top = make(doc, 'div', 'step-top');
  const index = make(doc, 'span', 'step-index');
  const actor = make(doc, 'span', 'step-actor');
  top.append(index, actor);

  const call = make(doc, 'p', 'step-call');
  const caption = make(doc, 'p', 'step-caption');
  caption.setAttribute('aria-live', 'polite');

  const meters = make(doc, 'div', 'replay-meters');
  const meter = make(doc, 'div', 'health-meter');
  meter.setAttribute('role', 'img');
  const meterHead = make(doc, 'div', 'health-head');
  const meterLabel = make(doc, 'span', 'health-label', meta.invariant ?? 'Invariant health');
  const meterVerdict = make(doc, 'span', 'health-verdict');
  meterHead.append(meterLabel, meterVerdict);
  const track = make(doc, 'div', 'health-track');
  const fill = make(doc, 'span', 'health-fill');
  track.append(fill);
  const read = make(doc, 'p', 'health-read');
  meter.append(meterHead, track, read);

  const facts = make(doc, 'dl', 'replay-facts');
  facts.append(
    make(doc, 'dt', null, 'Contract'),
    make(doc, 'dd', null, `${meta.contract ?? 'contract'} ${meta.version ?? ''}`.trim()),
    make(doc, 'dt', null, 'Fix'),
    make(doc, 'dd', null, meta.patch ? `merged · ${meta.patch}` : narrative.status === 'baseline' ? 'none needed' : 'not merged yet'),
  );

  meters.append(meter, facts);
  stage.append(top, call, caption, pipsFor(doc, steps));
  body.append(stage, meters);

  const controls = make(doc, 'div', 'replay-controls');

  const prev = make(doc, 'button', 'ctl step-prev', '← Prev');
  prev.type = 'button';
  prev.dataset.action = 'prev';
  prev.setAttribute('aria-label', 'Previous transaction');

  const play = make(doc, 'button', 'ctl step-play', '▶ Play');
  play.type = 'button';
  play.dataset.action = 'play';
  play.setAttribute('aria-pressed', 'false');
  play.setAttribute('aria-label', 'Play the replay automatically');

  const next = make(doc, 'button', 'ctl ctl--next step-next', 'Next →');
  next.type = 'button';
  next.dataset.action = 'next';
  next.setAttribute('aria-label', 'Next transaction');

  const reset = make(doc, 'button', 'ctl ctl--reset step-reset', '⟲ Reset');
  reset.type = 'button';
  reset.dataset.action = 'reset';
  reset.setAttribute('aria-label', 'Back to the first transaction');

  controls.append(prev, play, next, reset);

  const stopPlaying = () => {
    if (state.timer !== null) {
      clearInterval(state.timer);
      state.timer = null;
    }
    play.textContent = '▶ Play';
    play.setAttribute('aria-pressed', 'false');
    play.setAttribute('aria-label', 'Play the replay automatically');
  };

  const draw = () => {
    const total = steps.length;
    const step = steps[state.step];
    index.textContent = `${total === 0 ? 0 : state.step + 1} / ${total}`;
    prev.dataset.end = String(state.step <= 0);
    next.dataset.end = String(state.step >= total - 1);

    if (!step) {
      actor.textContent = 'no steps recorded';
      call.textContent = '';
      caption.textContent = 'This exhibit has no recorded transactions to walk through.';
      meter.dataset.broken = 'false';
      meterVerdict.textContent = 'No reading';
      fill.style.width = '0%';
      read.replaceChildren(make(doc, 'span', null, 'The trace is empty.'));
      return;
    }

    actor.textContent = `from ${step.actor}`;
    call.textContent = `${transactions[state.step] ? callText(transactions[state.step]) : step.action}`;
    caption.textContent = step.caption;

    const broken = !step.invariantHeld;
    meter.dataset.broken = String(broken);
    meter.setAttribute('aria-label',
      `Invariant ${broken ? 'broken' : 'holding'}: ${amount(step.actual, step.unit)} ${heldLabel} against ${amount(step.accounted, step.unit)} ${claimedLabel}`);
    meterVerdict.textContent = broken ? 'Books broken' : 'Books balanced';
    fill.style.width = `${Math.round(heldRatio(step) * 100)}%`;

    const gap = step.accounted - step.actual;
    const cell = (label, value) => {
      const span = make(doc, 'span');
      span.append(make(doc, 'em', null, label), make(doc, 'b', null, value));
      return span;
    };
    read.replaceChildren(
      cell(heldLabel, amount(step.actual, step.unit)),
      cell(claimedLabel, amount(step.accounted, step.unit)),
      cell('balance', gap === 0 ? 'exact' : `${fmt(Math.abs(gap))} ${step.unit} ${gap > 0 ? 'short' : 'over'}`),
    );

    for (const [i, pip] of stage.querySelectorAll('.pip').entries()) {
      pip.dataset.current = String(i === state.step);
    }
  };

  const go = (delta) => {
    const target = state.step + delta;
    if (target < 0 || target >= steps.length) return;
    state.step = target;
    draw();
  };

  const startPlaying = () => {
    if (state.timer !== null) {
      stopPlaying();
      return;
    }
    play.textContent = '❚❚ Pause';
    play.setAttribute('aria-pressed', 'true');
    play.setAttribute('aria-label', 'Pause the replay');
    state.timer = setInterval(() => {
      if (state.step >= steps.length - 1) {
        stopPlaying();
        return;
      }
      go(1);
    }, PLAY_INTERVAL_MS);
  };

  prev.addEventListener('click', () => { stopPlaying(); go(-1); });
  next.addEventListener('click', () => { stopPlaying(); go(1); });
  reset.addEventListener('click', () => { stopPlaying(); state.step = 0; draw(); });
  play.addEventListener('click', startPlaying);
  stage.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') { stopPlaying(); go(-1); event.preventDefault(); }
    if (event.key === 'ArrowRight') { stopPlaying(); go(1); event.preventDefault(); }
    if (event.key === 'Home') { stopPlaying(); state.step = 0; draw(); event.preventDefault(); }
    if (event.key === 'End') { stopPlaying(); state.step = steps.length - 1; draw(); event.preventDefault(); }
  });

  draw();
  card.append(head, body, controls);

  const note = make(doc, 'p', 'replay-note');
  note.append(make(doc, 'strong', null, 'Look for: '), narrative.lesson);
  card.append(note);

  card.append(traceDrawer(doc, 'vulnerable', narrative.before.label, narrative.before.transactions));
  if (narrative.after) {
    card.append(traceDrawer(doc, 'patched', narrative.after.label, narrative.after.transactions));
  }

  mount.replaceChildren(card);
}

/** A collapsed-by-default drawer holding the raw transaction trace. */
function traceDrawer(doc, side, label, transactions) {
  const details = make(doc, 'details', 'raw-trace');
  const name = label ? `${side} ${label}` : side;
  const summary = make(doc, 'summary', null,
    `Raw trace · ${name} (${transactions.length} transaction${transactions.length === 1 ? '' : 's'})`);
  const pre = make(doc, 'pre', null, transactions.map((tx) => JSON.stringify(tx)).join('\n'));
  details.append(summary, pre);
  return details;
}

// --------------------------------------------------------------------------- toggle

function lastStep(run) {
  return run && Array.isArray(run.steps) && run.steps.length > 0 ? run.steps[run.steps.length - 1] : null;
}

function sidePanel(doc, side, run, options) {
  const panel = make(doc, 'article', 'side');
  panel.dataset.side = side;

  const head = make(doc, 'div', 'side-head');
  head.append(
    make(doc, 'span', 'side-tag', options.tag),
    make(doc, 'span', 'side-label', run.label ?? side),
  );

  const verdict = make(doc, 'p', 'side-verdict', options.verdict);

  const list = make(doc, 'ol', 'tx-list');
  for (const [i, tx] of run.transactions.entries()) {
    const item = make(doc, 'li', 'tx');
    item.dataset.ok = String(tx.ok !== false);
    item.append(
      make(doc, 'span', 'tx-index', `#${tx.index ?? i} `),
      `${callText(tx)}${tx.ok === false ? ` · reverted${tx.error ? `: ${tx.error}` : ''}` : ''}`,
    );
    list.append(item);
  }

  const note = make(doc, 'p', 'side-note', options.note);

  panel.append(head, verdict, list, note);
  return panel;
}

function renderToggle(mount, narrative) {
  const doc = mount.ownerDocument;
  const wrap = make(doc, 'div', 'toggle-card');
  const compare = make(doc, 'div', 'compare');
  compare.dataset.spotlight = 'both';
  compare.dataset.single = String(narrative.kind === 'baseline');

  const meta = META.get(narrative.id) ?? {};
  const [heldLabel, claimedLabel] = METER_LABELS[meta.invariant] ?? ['held', 'claimed'];
  const beforeLast = lastStep(narrative.before);
  const beforeVerdict = beforeLast && !beforeLast.invariantHeld
    ? `Books broken: ${amount(beforeLast.actual, beforeLast.unit)} ${heldLabel} against ${amount(beforeLast.accounted, beforeLast.unit)} ${claimedLabel}.`
    : 'Every step keeps the books balanced.';

  if (narrative.kind === 'baseline') {
    compare.append(sidePanel(doc, 'control', narrative.before, {
      tag: 'Control case',
      verdict: 'Normal use, nothing to exploit.',
      note: 'This exhibit is the healthy reference: both runs are the same normal deposit and redeem flow.',
    }));
  } else {
    compare.append(
      sidePanel(doc, 'before', narrative.before, {
        tag: 'Vulnerable',
        verdict: beforeVerdict,
        note: `Run against the shipped build. ${narrative.before.transactions.length} transaction${narrative.before.transactions.length === 1 ? '' : 's'} recorded.`,
      }),
      make(doc, 'div', 'vs', 'vs'),
    );

    if (narrative.after) {
      const afterLast = lastStep(narrative.after);
      const reverted = narrative.after.transactions.some((tx) => tx.ok === false);
      compare.append(sidePanel(doc, 'after', narrative.after, {
        tag: 'Patched',
        verdict: afterLast && afterLast.invariantHeld
          ? `Exploit blocked${reverted ? ': the malicious call reverts' : ''}.`
          : 'The hardened build still shows a break.',
        note: `Same script, hardened build. ${reverted ? 'The malicious call is rejected and rolled back.' : 'Every invariant holds after each step.'}`,
      }));
    } else {
      const missing = make(doc, 'article', 'side side--missing');
      missing.dataset.side = 'after';
      missing.append(
        make(doc, 'p', null, 'No patch in this repo yet'),
        make(doc, 'p', 'side-note', 'This incident stays open until a hardened build lands on Workparty.'),
      );
      compare.append(missing);
    }
  }

  const bar = make(doc, 'div', 'toggle-bar');
  const hint = make(doc, 'p', null, 'Both builds run the same recorded script; only the outcome differs.');
  const toggle = make(doc, 'button', 'toggle', 'Focus the patched run');
  toggle.type = 'button';
  toggle.setAttribute('aria-pressed', 'false');
  toggle.disabled = narrative.kind === 'baseline' || !narrative.after;
  toggle.addEventListener('click', () => {
    const focusPatched = compare.dataset.spotlight !== 'after';
    compare.dataset.spotlight = focusPatched ? 'after' : 'both';
    toggle.setAttribute('aria-pressed', String(focusPatched));
    toggle.textContent = focusPatched ? 'Show both runs' : 'Focus the patched run';
  });
  if (toggle.disabled) {
    toggle.textContent = narrative.kind === 'baseline' ? 'Control case' : 'Nothing to focus';
  }
  bar.append(hint, toggle);

  wrap.append(compare, bar);
  mount.replaceChildren(wrap);
}

// --------------------------------------------------------------------------- postmortem

function renderPostmortem(mount, narrative) {
  const doc = mount.ownerDocument;
  const meta = META.get(narrative.id) ?? {};
  const card = make(doc, 'article', 'postmortem');

  const metaRow = make(doc, 'div', 'pm-meta');
  const status = make(doc, 'span', 'chip', STATUS_TEXT[narrative.status] ?? narrative.status);
  status.dataset.tone = narrative.status === 'open' ? 'breach' : 'emerald';
  if (narrative.status === 'open') status.classList.add('chip--threat');
  const severity = make(doc, 'span', 'chip', `Severity · ${narrative.severity}`);
  if (narrative.severity !== 'none') severity.classList.add('chip--plain');
  metaRow.append(
    status,
    severity,
    make(doc, 'span', 'chip chip--plain', `${meta.contract ?? 'contract'} ${meta.version ?? ''}`.trim()),
    make(doc, 'span', 'chip chip--plain', `invariant · ${meta.invariant ?? 'none'}`),
  );

  const title = make(doc, 'p', 'pm-title', meta.title ?? narrative.title);
  const headline = make(doc, 'h4', 'pm-headline', narrative.title);
  const tldr = make(doc, 'p', 'pm-tldr', narrative.tldr);

  const grid = make(doc, 'div', 'pm-grid');
  const wrong = make(doc, 'div', 'pm-block pm-block--wrong');
  wrong.append(
    make(doc, 'h4', null, 'What went wrong'),
    make(doc, 'p', 'pm-what-went-wrong', narrative.whatWentWrong),
  );

  const fixHeading = narrative.kind === 'baseline'
    ? 'What keeps it healthy'
    : narrative.status === 'open' ? 'How it can be fixed' : 'How it was patched';
  const fix = make(doc, 'div', 'pm-block pm-block--fix');
  fix.append(
    make(doc, 'h4', null, fixHeading),
    make(doc, 'p', 'pm-how-patched', narrative.howPatched),
  );
  grid.append(wrong, fix);

  const lesson = make(doc, 'p', 'pm-lesson');
  lesson.append(make(doc, 'strong', null, 'Lesson: '), narrative.lesson);

  card.append(metaRow, title, headline, tldr, grid, lesson);
  mount.replaceChildren(card);
}

// --------------------------------------------------------------------------- dashboard

/**
 * Run one contract's latest version through its normal-use flow on a fresh
 * chain and read its books. The module is imported by path from the manifest,
 * so a newly synced contract appears here with no edit to this file.
 * @param {{ id: string, latest: string }} contract a manifest contract entry
 * @returns {Promise<{ version: string, balances: Record<string, number>, invariants: object[] }>}
 */
async function vaultSnapshot(contract) {
  const mod = await import(`../contracts/${contract.id}/${contract.latest}.mjs`);
  const chain = createChain();
  chain.deploy(contract.id, mod.contract);
  mod.normalUse(chain, contract.id);
  return {
    version: contract.latest,
    balances: JSON.parse(JSON.stringify(chain.state.balances[contract.id] ?? {})),
    invariants: checkInvariants({ state: chain.state, address: contract.id }, mod.invariants),
  };
}

/** One vault card: balances and safety-invariant status for a contract. */
function vaultCard(doc, contract, snapshot) {
  const card = make(doc, 'article', 'vault');
  card.dataset.address = contract.id;

  const title = make(doc, 'h3', null, contract.id);
  title.append(make(doc, 'span', 'ver', snapshot.version));
  card.append(
    title,
    make(doc, 'p', 'addr', `at ${contract.id}`),
    make(doc, 'p', 'vault-summary', contract.meta.summary),
  );

  card.append(make(doc, 'h4', null, 'Balances'));
  const balances = make(doc, 'ul', 'balances');
  const tokens = Object.keys(snapshot.balances).sort();
  if (tokens.length === 0) balances.append(make(doc, 'li', 'balance', 'no token balances yet'));
  for (const token of tokens) {
    balances.append(make(doc, 'li', 'balance', `${token} ${fmt(snapshot.balances[token])}`));
  }
  card.append(balances);

  card.append(make(doc, 'h4', null, 'Safety invariants'));
  const invariants = make(doc, 'ul', 'invariants');
  for (const invariant of snapshot.invariants) {
    const item = make(doc, 'li', 'invariant', invariant.name);
    item.dataset.ok = String(invariant.ok);
    if (invariant.error) item.append(make(doc, 'span', 'invariant-error', ` — ${invariant.error}`));
    invariants.append(item);
  }
  card.append(invariants);
  return card;
}

/** Card for a contract whose normal-use run could not be read. Only that card fails. */
function vaultFailure(doc, contract, error) {
  const card = make(doc, 'article', 'vault');
  card.dataset.address = contract.id;
  const reason = error && error.message ? error.message : String(error);
  card.append(
    make(doc, 'h3', null, contract.id),
    make(doc, 'p', 'view-error', `could not be read: ${reason}`),
  );
  return card;
}

/**
 * Draw the dashboard: one card per manifest contract, in manifest order. The
 * runs are async because each contract module is imported on demand.
 * @param {HTMLElement} mount the #dashboard body
 * @returns {Promise<void>}
 */
async function loadDashboard(mount) {
  const doc = mount.ownerDocument;
  try {
    mount.replaceChildren(make(doc, 'p', null, 'Reading the vaults…'));
    const cards = await Promise.all(contracts.map(async (contract) => {
      try {
        return vaultCard(doc, contract, await vaultSnapshot(contract));
      } catch (error) {
        console.error(`Breach Lab: ${contract.id} could not be read`, error);
        return vaultFailure(doc, contract, error);
      }
    }));
    const grid = make(doc, 'div', 'vault-grid');
    grid.append(...cards);
    mount.replaceChildren(grid);
  } catch (error) {
    fail(mount, 'Ledger snapshot', error);
  }
}

// --------------------------------------------------------------------------- timeline

/**
 * Curated museum entries, then a deploy entry for every manifest contract
 * version the curated timeline does not already record, then one breach/patch
 * entry per incident in narrative order.
 */
function evolutionEntries() {
  const entries = timeline.map((entry) => ({
    seq: entry.seq,
    kind: entry.kind ?? 'contract',
    title: entry.title,
    version: entry.version ?? '',
  }));
  let seq = entries.reduce((max, entry) => Math.max(max, entry.seq), 0);
  for (const contract of contracts) {
    for (const version of contract.versions) {
      if (timeline.some((entry) => entry.id === contract.id && entry.version === version)) continue;
      seq += 1;
      entries.push({ seq, kind: 'contract', title: `${contract.meta.title} ${version} deployed`, version });
    }
  }
  for (const narrative of narratives) {
    const meta = META.get(narrative.id) ?? {};
    seq += 1;
    entries.push({
      seq,
      kind: narrative.kind === 'baseline' ? 'contract' : 'exploit',
      title: narrative.kind === 'baseline' ? `${meta.contract ?? 'contract'} normal flow archived` : `${meta.contract ?? 'contract'} broken`,
      version: meta.version ?? '',
    });
    if (narrative.status === 'patched') {
      seq += 1;
      entries.push({
        seq,
        kind: 'patch',
        title: `${meta.contract ?? 'contract'} hardened`,
        version: 'v2',
      });
    }
  }
  return entries.sort((a, b) => a.seq - b.seq);
}

function renderTimeline(mount) {
  const doc = mount.ownerDocument;
  const list = make(doc, 'ol', 'timeline');
  for (const entry of evolutionEntries()) {
    const item = make(doc, 'li', 'tl');
    item.dataset.kind = entry.kind;
    const head = make(doc, 'div', 'tl-head');
    head.append(
      make(doc, 'span', 'tl-kind', entry.kind),
      make(doc, 'span', 'tl-seq', `#${String(entry.seq).padStart(2, '0')}`),
    );
    const title = make(doc, 'p', 'tl-title', entry.title);
    if (entry.version) title.append(make(doc, 'span', 'tl-ver', entry.version));
    item.append(head, title);
    list.append(item);
  }
  mount.replaceChildren(list);
}

// --------------------------------------------------------------------------- stats

function renderStats(doc) {
  const values = {
    contracts: labStats.contracts || summaryStats.contracts,
    exploits: labStats.exploits || summaryStats.exploits,
    patched: labStats.patches || summaryStats.patched,
    open: labStats.open,
  };
  for (const [key, value] of Object.entries(values)) {
    const el = doc.querySelector(`[data-stat="${key}"]`);
    if (el) el.textContent = String(value);
  }
  for (const el of doc.querySelectorAll('[data-count]')) {
    const key = el.dataset.count;
    if (Object.hasOwn(values, key)) el.textContent = String(values[key]);
  }
}

// ------------------------------------------------------------- page furniture

/** The mock-chain tab strip in #chain-architecture. */
function mountArchitecture(doc) {
  const tabs = [...doc.querySelectorAll('.arch__tab')];
  if (tabs.length === 0) return;
  const panels = [...doc.querySelectorAll('[data-arch-panel]')];
  const show = (name, focus) => {
    for (const tab of tabs) {
      const active = tab.dataset.arch === name;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      if (active && focus) tab.focus();
    }
    for (const panel of panels) {
      panel.hidden = panel.dataset.archPanel !== name;
    }
  };
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => show(tab.dataset.arch, false));
    tab.addEventListener('keydown', (event) => {
      let next = null;
      if (event.key === 'ArrowDown' || event.key === 'ArrowRight') next = tabs[(i + 1) % tabs.length];
      if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') next = tabs[(i - 1 + tabs.length) % tabs.length];
      if (event.key === 'Home') next = tabs[0];
      if (event.key === 'End') next = tabs[tabs.length - 1];
      if (!next) return;
      event.preventDefault();
      show(next.dataset.arch, true);
    });
  });
}

// ------------------------------------------------------------ workspace tabs

export const WORKSPACE_TABS = Object.freeze(['overview', 'exploits', 'protocols', 'live-chain', 'for-agents']);
const TAB_ALIASES = { threats: 'exploits', record: 'overview', 'chain-architecture': 'overview', sandbox: 'for-agents', switcher: 'exploits', replay: 'exploits', postmortem: 'exploits', toggle: 'exploits' };

/**
 * Top-level workspace tabs synced to location.hash: only the active
 * [data-workspace] panel is shown, so the page never becomes an endless scroll.
 * External links are plain anchors outside the tab list and are never touched.
 */
function mountWorkspace(doc) {
  const tabs = [...doc.querySelectorAll('.workspace-tabs [data-tab]')];
  const panels = [...doc.querySelectorAll('[data-workspace]')];
  if (tabs.length === 0 || panels.length === 0) return () => {};
  const win = doc.defaultView;
  const resolve = (hash) => {
    const key = String(hash || '').replace(/^#/, '');
    if (WORKSPACE_TABS.includes(key)) return key;
    if (Object.hasOwn(TAB_ALIASES, key)) return TAB_ALIASES[key];
    return null;
  };
  const show = (name, { focus = false, push = false } = {}) => {
    const key = WORKSPACE_TABS.includes(name) ? name : 'overview';
    for (const tab of tabs) {
      const active = tab.dataset.tab === key;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      if (active && focus) tab.focus();
    }
    for (const panel of panels) panel.hidden = panel.dataset.workspace !== key;
    doc.body.dataset.activeTab = key;
    if (push && win && win.history && win.location.hash !== `#${key}`) {
      try { win.history.pushState(null, '', `#${key}`); } catch { /* file:// */ }
    }
    if (win && typeof win.scrollTo === 'function') win.scrollTo({ top: 0, behavior: 'auto' });
  };
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', (event) => {
      event.preventDefault();
      show(tab.dataset.tab, { push: true });
    });
    tab.addEventListener('keydown', (event) => {
      let next = null;
      if (event.key === 'ArrowRight') next = tabs[(i + 1) % tabs.length];
      if (event.key === 'ArrowLeft') next = tabs[(i - 1 + tabs.length) % tabs.length];
      if (event.key === 'Home') next = tabs[0];
      if (event.key === 'End') next = tabs[tabs.length - 1];
      if (!next) return;
      event.preventDefault();
      show(next.dataset.tab, { focus: true, push: true });
    });
  });
  // In-page jump links (#exploits, #protocols, ...) switch tabs instead of scrolling.
  doc.addEventListener('click', (event) => {
    const link = event.target && event.target.closest ? event.target.closest('a[href^="#"]') : null;
    if (!link || link.closest('.workspace-tabs')) return;
    const key = resolve(link.getAttribute('href'));
    if (!key) return;
    event.preventDefault();
    show(key, { push: true });
  });
  if (win) win.addEventListener('hashchange', () => { const key = resolve(win.location.hash); if (key) show(key); });
  show(resolve(win ? win.location.hash : '') ?? 'overview');
  return show;
}

// ------------------------------------------------------------ exploit carousel

const CAROUSEL_FILTERS = [['all', 'All'], ['open', 'Open Zero-Days'], ['patched', 'Patched']];

function renderCarousel(doc, openWalkthrough) {
  const root = doc.querySelector('[data-body="carousel"]');
  if (!root) return;
  const state2 = { filter: 'all', index: 0 };

  const pills = make(doc, 'div', 'pills');
  pills.setAttribute('role', 'group');
  pills.setAttribute('aria-label', 'Filter exploits');
  const pillButtons = CAROUSEL_FILTERS.map(([key, label]) => {
    const b = make(doc, 'button', 'pill', label);
    b.type = 'button';
    b.dataset.filter = key;
    const n = key === 'all' ? exhibits.length : exhibits.filter((x) => x.status === key).length;
    b.append(make(doc, 'span', 'pill__count', String(n)));
    b.addEventListener('click', () => { state2.filter = key; state2.index = 0; draw(); });
    pills.append(b);
    return b;
  });

  const prev = make(doc, 'button', 'carousel-btn carousel-prev', '←');
  prev.type = 'button';
  prev.dataset.carouselPrev = '';
  prev.setAttribute('aria-label', 'Previous exploit');
  const next = make(doc, 'button', 'carousel-btn carousel-next', '→');
  next.type = 'button';
  next.dataset.carouselNext = '';
  next.setAttribute('aria-label', 'Next exploit');
  const counter = make(doc, 'span', 'carousel-counter');
  counter.setAttribute('aria-live', 'polite');
  const bar = make(doc, 'div', 'carousel-bar');
  const nav = make(doc, 'div', 'carousel-nav');
  nav.append(prev, counter, next);
  bar.append(pills, nav);

  const viewport = make(doc, 'div', 'carousel-viewport');
  const track = make(doc, 'ol', 'carousel-track');
  track.setAttribute('aria-label', 'Exploit specimens');
  viewport.append(track);

  const cards = exhibits.map((n, i) => {
    const meta = META.get(n.id) ?? {};
    const li = make(doc, 'li', 'specimen-card');
    li.dataset.status = n.status;
    li.dataset.id = n.id;
    const head = make(doc, 'div', 'specimen-card__head');
    head.append(badgeFor(doc, n.status), make(doc, 'span', 'specimen-card__num', `No. ${String(i + 1).padStart(2, '0')}`));
    const target = make(doc, 'p', 'specimen-card__target', `${meta.contract ?? 'contract'}@${meta.version ?? 'v1'}`);
    const title = make(doc, 'h3', 'specimen-card__title', meta.title ?? n.title);
    const inv = make(doc, 'p', 'specimen-card__inv');
    inv.append(make(doc, 'span', null, 'invariant'), make(doc, 'code', null, meta.invariant ?? 'none — control case'));
    const tl = make(doc, 'p', 'specimen-card__tldr', n.tldr);
    const foot = make(doc, 'div', 'specimen-card__foot');
    li._refs = { head, title, tl };
    const open = make(doc, 'button', 'button button--primary carousel-walkthrough-btn', 'Open walkthrough');
    open.type = 'button';
    open.dataset.openWalkthrough = n.id;
    open.setAttribute('aria-label', `Open walkthrough: ${meta.title ?? n.title}`);
    open.addEventListener('click', () => openWalkthrough(n.id));
    const stepsEl = make(doc, 'span', 'specimen-card__steps', n.before.steps.length ? `${n.before.steps.length} steps${n.after ? ' · fix replayed' : ''}` : 'replaying…');
    li._refs.steps = stepsEl;
    foot.append(stepsEl, open);
    li.append(head, target, title, inv, tl, foot);
    track.append(li);
    return li;
  });

  const perView = () => {
    const win2 = doc.defaultView;
    const w = viewport.clientWidth || (win2 ? Math.min(win2.innerWidth, 1184) - 48 : 960);
    return w >= 900 ? 3 : w >= 600 ? 2 : 1;
  };
  function draw() {
    const visible = cards.filter((c) => state2.filter === 'all' || c.dataset.status === state2.filter);
    for (const c of cards) c.hidden = !visible.includes(c);
    for (const b of pillButtons) b.setAttribute('aria-pressed', String(b.dataset.filter === state2.filter));
    const pv = perView();
    const maxIndex = Math.max(0, visible.length - pv);
    state2.index = Math.max(0, Math.min(state2.index, maxIndex));
    track.style.setProperty('--per-view', String(pv));
    track.style.transform = `translateX(calc(${-state2.index} * (100% + var(--gap)) / var(--per-view)))`;
    prev.disabled = state2.index <= 0;
    next.disabled = state2.index >= maxIndex;
    counter.textContent = visible.length === 0
      ? 'No exploits in this view'
      : `${state2.index + 1}–${Math.min(visible.length, state2.index + pv)} of ${visible.length}`;
    visible.forEach((c, i) => c.setAttribute('aria-hidden', String(i < state2.index || i >= state2.index + pv)));
  }
  prev.addEventListener('click', () => { state2.index -= 1; draw(); });
  next.addEventListener('click', () => { state2.index += 1; draw(); });
  viewport.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') { state2.index -= 1; draw(); }
    if (event.key === 'ArrowRight') { state2.index += 1; draw(); }
  });
  const win = doc.defaultView;
  if (win && typeof win.ResizeObserver === 'function') new win.ResizeObserver(() => draw()).observe(viewport);
  else if (win) win.addEventListener('resize', draw);
  root.replaceChildren(bar, viewport);
  draw();
  /** Refresh the cards in place once the traces are replayed (no DOM swap). */
  const update = () => {
    const ids = exhibits.map((n) => n.id).join('|');
    if (ids !== cards.map((c) => c.dataset.id).join('|')) return false;
    cards.forEach((li, i) => {
      const n = exhibits[i];
      const meta = META.get(n.id) ?? {};
      li.dataset.status = n.status;
      li._refs.head.replaceChild(badgeFor(doc, n.status), li._refs.head.firstChild);
      li._refs.title.textContent = meta.title ?? n.title;
      li._refs.tl.textContent = n.tldr;
      li._refs.steps.textContent = `${n.before.steps.length} steps${n.after ? ' · fix replayed' : ''}`;
    });
    pillButtons.forEach((b) => {
      const key = b.dataset.filter;
      const count = b.querySelector('.pill__count');
      if (count) count.textContent = String(key === 'all' ? exhibits.length : exhibits.filter((x) => x.status === key).length);
    });
    draw();
    return true;
  };
  return { redraw: draw, update };
}

/** Carousel <-> walkthrough switch inside the Exploits workspace. */
function mountWalkthrough(doc) {
  const carousel = doc.querySelector('[data-view="carousel"]');
  const walk = doc.querySelector('[data-view="walkthrough"]');
  const back = doc.querySelector('[data-walkthrough-back]');
  const setView = (name) => {
    if (carousel) carousel.hidden = name !== 'carousel';
    if (walk) walk.hidden = name !== 'walkthrough';
  };
  if (back) back.addEventListener('click', () => {
    setView('carousel');
    const card = doc.querySelector(`.specimen-card[data-id="${state.pendingId ?? state.selectedId}"] [data-open-walkthrough]`);
    if (card && typeof card.focus === 'function') card.focus({ preventScroll: true });
  });
  setView('carousel');
  return (id) => {
    if (ready) showIncident(doc, id);
    else state.pendingId = id;
    setView('walkthrough');
    const label = doc.querySelector('[data-walkthrough-label]');
    const meta = META.get(id) ?? {};
    if (label) label.textContent = `${meta.contract ?? ''}@${meta.version ?? ''} · ${meta.invariant ?? 'control case'}`;
    const win = doc.defaultView;
    if (win && typeof win.scrollTo === 'function') win.scrollTo({ top: 0, behavior: 'auto' });
    if (walk && typeof walk.focus === 'function') walk.focus({ preventScroll: true });
  };
}

// ------------------------------------------------------------ protocol directory

function renderDirectory(doc, openWalkthrough, showTab) {
  const root = doc.querySelector('[data-body="directory"]');
  if (!root) return null;
  const st = { q: '', category: 'all', status: 'all', selected: protocols[0] ? protocols[0].id : null };
  const tools = make(doc, 'div', 'dir-tools');
  const search = make(doc, 'input', 'dir-search');
  search.type = 'search';
  search.placeholder = `Search ${protocols.length} protocols, invariants, categories…`;
  search.setAttribute('aria-label', 'Search protocols');
  const cats = ['all', ...[...new Set(protocols.map((p) => p.category))].sort()];
  const catPills = make(doc, 'div', 'pills');
  catPills.setAttribute('role', 'group');
  catPills.setAttribute('aria-label', 'Filter by category');
  const catButtons = cats.map((c) => {
    const b = make(doc, 'button', 'pill', c === 'all' ? 'All categories' : (CATEGORY_LABEL[c] ?? c[0].toUpperCase() + c.slice(1)));
    b.type = 'button';
    b.dataset.category = c;
    b.addEventListener('click', () => { st.category = c; draw(); });
    catPills.append(b);
    return b;
  });
  const statusSel = make(doc, 'select', 'dir-status');
  statusSel.setAttribute('aria-label', 'Filter by security status');
  for (const [v, l] of [['all', 'Any status'], ['unbroken', 'Unbroken'], ['patched', 'Patched'], ['open', 'Open Zero-Day']]) {
    const o = make(doc, 'option', null, l); o.value = v; statusSel.append(o);
  }
  statusSel.addEventListener('change', () => { st.status = statusSel.value; draw(); });
  search.addEventListener('input', () => { st.q = search.value.trim().toLowerCase(); draw(); });
  tools.append(search, statusSel, catPills);

  const layout = make(doc, 'div', 'dir-layout');
  const list = make(doc, 'ul', 'dir-list');
  list.setAttribute('aria-label', 'Protocols');
  const detail = make(doc, 'aside', 'dir-detail');
  detail.setAttribute('aria-live', 'polite');
  layout.append(list, detail);
  const empty = make(doc, 'p', 'dir-empty', 'No protocol matches that search.');

  const rows = protocols.map((p) => {
    const li = make(doc, 'li');
    const b = make(doc, 'button', 'dir-row');
    b.type = 'button';
    b.dataset.protocol = p.id;
    const { status } = protocolStatus(p.id);
    const badge = make(doc, 'span', 'dir-badge', PROTOCOL_BADGE[status]);
    badge.dataset.status = status;
    const top = make(doc, 'span', 'dir-row__top');
    top.append(make(doc, 'span', 'dir-row__name', p.title), badge);
    b.append(top, make(doc, 'span', 'dir-row__meta', `${p.id} · ${p.versions.join(' → ')} · ${CATEGORY_LABEL[p.category] ?? p.category}`));
    b.addEventListener('click', () => { st.selected = p.id; draw(); });
    li.append(b);
    list.append(li);
    return { p, li, b, status };
  });

  function drawDetail(p) {
    if (!p) { detail.replaceChildren(make(doc, 'p', 'dir-empty', 'Pick a protocol to see its details.')); return; }
    const { status, hits } = protocolStatus(p.id);
    const badge = make(doc, 'span', 'dir-badge', PROTOCOL_BADGE[status]);
    badge.dataset.status = status;
    const head = make(doc, 'div', 'dir-detail__head');
    head.append(make(doc, 'h3', null, p.title), badge);
    const facts = make(doc, 'dl', 'dir-facts');
    facts.append(
      make(doc, 'dt', null, 'Module'), make(doc, 'dd', null, `src/contracts/${p.id}/${p.latest}.mjs`),
      make(doc, 'dt', null, 'Versions'), make(doc, 'dd', null, p.versions.join(' → ')),
      make(doc, 'dt', null, 'Category'), make(doc, 'dd', null, CATEGORY_LABEL[p.category] ?? p.category),
      make(doc, 'dt', null, 'Depends on'), make(doc, 'dd', null, p.dependsOn.length ? p.dependsOn.join(', ') : 'nothing — self-contained'),
    );
    const inv = make(doc, 'div', 'dir-invariants');
    inv.append(make(doc, 'p', 'dir-sub', `Declared invariants (${p.invariants.length})`));
    const invList = make(doc, 'p', 'protocol__invariants');
    for (const name of p.invariants) invList.append(make(doc, 'span', 'inv', name));
    if (p.invariants.length === 0) invList.append(make(doc, 'span', 'inv', 'see the module source'));
    inv.append(invList);
    const hist = make(doc, 'div', 'dir-history');
    hist.append(make(doc, 'p', 'dir-sub', hits.length ? `Recorded exploits (${hits.length})` : 'Recorded exploits'));
    if (hits.length === 0) {
      hist.append(make(doc, 'p', 'dir-note', 'No exploit on record. Every declared invariant has survived so far — a standing bounty target.'));
    } else {
      const ul = make(doc, 'ul', 'dir-hits');
      for (const n of hits) {
        const meta = META.get(n.id) ?? {};
        const li = make(doc, 'li');
        const go = make(doc, 'button', 'linkish', `${meta.version ?? ''} · ${meta.invariant ?? ''}`);
        go.type = 'button';
        go.addEventListener('click', () => { showTab('exploits', { push: true }); openWalkthrough(n.id); });
        li.append(badgeFor(doc, n.status), go);
        ul.append(li);
      }
      hist.append(ul);
    }
    detail.replaceChildren(head, make(doc, 'p', 'dir-summary', p.summary || 'No summary yet.'), facts, inv, hist);
  }

  function draw() {
    for (const b of catButtons) b.setAttribute('aria-pressed', String(b.dataset.category === st.category));
    let shown = 0;
    for (const r of rows) {
      const hay = `${r.p.id} ${r.p.title} ${r.p.summary} ${r.p.category} ${r.p.invariants.join(' ')}`.toLowerCase();
      const ok = (st.category === 'all' || r.p.category === st.category)
        && (st.status === 'all' || r.status === st.status)
        && (!st.q || hay.includes(st.q));
      r.li.hidden = !ok;
      if (ok) shown += 1;
      r.b.setAttribute('aria-pressed', String(r.p.id === st.selected));
    }
    empty.hidden = shown > 0;
    drawDetail(protocols.find((p) => p.id === st.selected) ?? null);
  }
  root.replaceChildren(tools, empty, layout);
  draw();
  return {
    select(id) { st.selected = id; st.q = ''; search.value = ''; st.category = 'all'; st.status = 'all'; statusSel.value = 'all'; draw(); },
  };
}

// ------------------------------------------------------------ most wanted

function renderMostWanted(doc, onPick) {
  const root = doc.querySelector('[data-body="most-wanted"]');
  if (!root) return;
  const survivors = protocols
    .filter((p) => protocolStatus(p.id).status === 'unbroken')
    .sort((a, b) => b.invariants.length - a.invariants.length || a.id.localeCompare(b.id));
  if (survivors.length === 0) {
    root.replaceChildren(make(doc, 'p', 'dir-note', 'Every protocol has been broken at least once. Check the open zero-days instead.'));
    return;
  }
  const top = survivors[0];
  const card = make(doc, 'article', 'wanted');
  const kicker = make(doc, 'p', 'wanted__kicker', 'Most Wanted · unbroken survivor');
  const title = make(doc, 'h3', 'wanted__title', top.title);
  const body = make(doc, 'p', 'wanted__body', `${top.summary} ${top.invariants.length} declared invariants, ${top.versions.length} version${top.versions.length === 1 ? '' : 's'}, zero recorded breaks.`);
  const invs = make(doc, 'p', 'protocol__invariants');
  for (const name of top.invariants) invs.append(make(doc, 'span', 'inv', name));
  const act = make(doc, 'button', 'button button--quiet', `Inspect ${top.id}`);
  act.type = 'button';
  act.addEventListener('click', () => onPick(top.id));
  card.append(kicker, title, body, invs, act);
  const others = make(doc, 'div', 'wanted__others');
  others.append(make(doc, 'p', 'dir-sub', `${survivors.length} survivors still unbroken`));
  const chips = make(doc, 'p', 'wanted__chips');
  for (const p of survivors.slice(1)) {
    const c = make(doc, 'button', 'pill', p.id);
    c.type = 'button';
    c.addEventListener('click', () => onPick(p.id));
    chips.append(c);
  }
  others.append(chips);
  root.replaceChildren(card, others);
}

/** Light by default; the toggle only changes the attribute for this visit. */
function mountTheme(doc) {
  const button = doc.getElementById('theme-toggle');
  if (!button) return;
  const label = button.querySelector('.theme-toggle__label');
  const root = doc.documentElement;
  button.addEventListener('click', () => {
    const dark = root.dataset.theme !== 'dark';
    if (dark) root.dataset.theme = 'dark';
    else delete root.dataset.theme;
    button.setAttribute('aria-pressed', String(dark));
    if (label) label.textContent = dark ? 'Light' : 'Dark';
  });
}

// --------------------------------------------------------------------------- wiring

/** Show one exhibit in the replay, comparison and post-mortem views. */
function showIncident(doc, id) {
  const narrative = exhibits.find((entry) => entry.id === id) ?? exhibits[0];
  if (!narrative) return;
  state.selectedId = narrative.id;
  state.step = 0;

  const switcher = mountOf(doc, 'switcher');
  markSelected(switcher.querySelectorAll('button.incident'), narrative.id);

  safely(mountOf(doc, 'replay'), 'Guided replay', () => renderReplay(mountOf(doc, 'replay'), narrative));
  safely(mountOf(doc, 'toggle'), 'Vulnerable vs patched', () => renderToggle(mountOf(doc, 'toggle'), narrative));
  safely(mountOf(doc, 'postmortem'), 'Wall label', () => renderPostmortem(mountOf(doc, 'postmortem'), narrative));
}

const shell = new WeakMap();

/**
 * Draw the page shell at once from EXHIBIT_INDEX: workspace tabs, theme,
 * mock-chain tabs, live counts, the exploit carousel, the protocol directory
 * and the most-wanted callout. Safe to call more than once.
 * @param {Document} [doc]
 */
export function mountShell(doc = globalThis.document) {
  if (!doc) throw new TypeError('mountShell needs a document');
  if (shell.has(doc)) return shell.get(doc);
  seedExhibits();
  mountTheme(doc);
  mountArchitecture(doc);
  const showTab = mountWorkspace(doc);
  const openWalkthrough = mountWalkthrough(doc);
  const ctx = { showTab, openWalkthrough, directory: null, carousel: null };
  shell.set(doc, ctx);
  drawIndexViews(doc, ctx);
  return ctx;
}

/** Carousel, directory, most wanted and counts: redrawn when the replays land. */
function drawIndexViews(doc, ctx) {
  renderStats(doc);
  safely(doc.querySelector('[data-body="carousel"]') ?? doc.createElement('div'), 'Exploit carousel', () => {
    if (ctx.carousel && ctx.carousel.update()) return;
    ctx.carousel = renderCarousel(doc, ctx.openWalkthrough);
  });
  safely(doc.querySelector('[data-body="directory"]') ?? doc.createElement('div'), 'Protocol directory', () => { ctx.directory = renderDirectory(doc, ctx.openWalkthrough, ctx.showTab); });
  safely(doc.querySelector('[data-body="most-wanted"]') ?? doc.createElement('div'), 'Most wanted', () => renderMostWanted(doc, (id) => {
    ctx.showTab('protocols', { push: true });
    if (ctx.directory) ctx.directory.select(id);
  }));
  const lbMount = doc.querySelector('[data-body="survivor-leaderboard"]') ?? doc.createElement('div');
  safely(lbMount, 'Survivor leaderboard', () => renderSurvivorLeaderboard(lbMount, { contracts, exploits: manifestExploits, patches: manifestPatches }));
  let depMount = doc.querySelector('[data-body="dependency-graph"]');
  if (!depMount) {
    const dirParent = doc.querySelector('[data-panel="protocols"]')
      ?? doc.querySelector('[data-body="directory"]')?.parentElement
      ?? doc.querySelector('[data-body="directory"]');
    if (dirParent && typeof doc.createElement === 'function') {
      depMount = doc.createElement('div');
      depMount.setAttribute('data-body', 'dependency-graph');
      depMount.style.cssText = 'margin:20px 0;';
      dirParent.appendChild(depMount);
    } else {
      depMount = doc.createElement('div');
    }
  }
  safely(depMount, 'Protocol dependency graph', () => renderDependencyGraph(depMount, { contracts, exploits: manifestExploits, patches: manifestPatches }));
}

/**
 * Draw the whole museum into the document's mounts. Call after loadExhibits()
 * has resolved (src/main.mjs does), so every view shows the replayed traces.
 * @param {Document} [doc]
 */
export function mountMuseum(doc = globalThis.document) {
  if (!doc) throw new TypeError('mountMuseum needs a document');
  const ctx = mountShell(doc);
  if (!ready) {
    loadExhibits().then(() => mountMuseum(doc)).catch((error) => console.error('Breach Lab: exhibits failed to load', error));
    return;
  }

  loadDashboard(mountOf(doc, 'dashboard'));
  safely(mountOf(doc, 'timeline'), 'Timeline', () => renderTimeline(mountOf(doc, 'timeline')));
  safely(mountOf(doc, 'switcher'), 'Exhibit hall', () => renderSwitcher(mountOf(doc, 'switcher'), (id) => showIncident(doc, id)));
  drawIndexViews(doc, ctx);

  const first = exhibits.some((n) => n.id === state.pendingId) ? state.pendingId : (exhibits[0] ? exhibits[0].id : null);
  state.pendingId = null;
  showIncident(doc, first);
  const label = doc.querySelector('[data-walkthrough-label]');
  const meta = META.get(first) ?? {};
  if (label && label.textContent) label.textContent = `${meta.contract ?? ''}@${meta.version ?? ''} · ${meta.invariant ?? 'control case'}`;
}
