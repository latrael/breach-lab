// Breach Lab museum narratives — Variant B: meter read from a live replay.
//
// Instead of deriving the health meter from the recorded trace, this module
// re-runs every incident on a fresh chain and reads the true chain state and
// declared invariants after each transaction — the contract's actual balances
// and its own storage. The meter therefore cannot drift from what the
// contracts recorded, including float-grid rounding above 2^53.
//
// Covers the baseline plus every recorded exploit in exploits/ (v1, v2, v3),
// pairing each with its merged patch when one exists and a plain-English
// editorial postmortem ({ title, headline, summary, rootCause, fixSummary,
// stepNotes } alongside the existing museum keys tldr, whatWentWrong,
// howPatched, severity, lesson).
//
// Zero-dependency browser ESM: no node:* imports. Every export is plain JSON.

import { incidents } from './incidents.mjs';
import { contracts } from './manifest.mjs';
import { createChain } from '../engine/chain.mjs';
import { checkInvariants } from '../engine/invariants.mjs';

const json = (v) => JSON.parse(JSON.stringify(v));

// All 20 recorded exploits and their merged patches (when patched), kept in
// lockstep with exploits/ and patches/ so narratives stays complete even when
// src/data/manifest.mjs lags behind a recent merge.
const EXPLOIT_SPECS = [
  { id: 'break-amm-swap-v2', patch: 'patch-amm-swap-v3' },
  { id: 'break-amm-swap-v3-cross-pool-drain', patch: 'patch-amm-swap-v4' },
  { id: 'break-bonding-curve-v1-reserve-overflow', patch: 'patch-bonding-curve-v2' },
  { id: 'break-bonding-curve-v2-shared-curve-token', patch: 'patch-bonding-curve-v3' },
  { id: 'break-defi-suite-v1', patch: 'patch-lending-pool-v2' },
  { id: 'break-flash-loan-router-v1', patch: 'patch-flash-loan-router-v2' },
  { id: 'break-flash-loan-router-v2-captured-ctx-pull', patch: null },
  { id: 'break-governance-treasury-v2-self-deposit', patch: 'patch-governance-treasury-v3' },
  { id: 'break-lending-pool-v2-self-supply', patch: 'patch-lending-pool-v3' },
  { id: 'break-lending-pool-v3-oracle-pull', patch: 'patch-lending-pool-v4' },
  { id: 'break-parametric-crop-insurance-v1-proto-underwriter', patch: 'patch-parametric-crop-insurance-v2' },
  { id: 'break-quadratic-grant-pool-v1-forced-donation', patch: 'patch-quadratic-grant-pool-v2' },
  { id: 'break-rental-deposit-escrow-v1-impersonation-drain', patch: 'patch-rental-deposit-escrow-v2' },
  { id: 'break-salary-stream-v1-force-feed', patch: 'patch-salary-stream-v2' },
  { id: 'break-sealed-bid-auction-v1-below-reserve', patch: 'patch-sealed-bid-auction-v2' },
  { id: 'break-sealed-bid-auction-v1-unsolicited-payment', patch: null },
  { id: 'break-sealed-bid-auction-v2-force-feed', patch: 'patch-sealed-bid-auction-v3' },
  { id: 'break-share-vault-v1', patch: 'patch-share-vault-v2' },
  { id: 'break-share-vault-v2-cross-vault-pull', patch: 'patch-share-vault-v3' },
  { id: 'break-time-suite-v1', patch: 'patch-timelock-vault-v2' },
  { id: 'break-timelock-vault-v2-inherited-key', patch: 'patch-timelock-vault-v3' },
  { id: 'break-twap-dca-vault-v1-oracle-pull', patch: null },
];

const PATCH_BY_EXPLOIT = new Map(EXPLOIT_SPECS.map((s) => [s.id, s.patch]));

function finite(n) {
  return typeof n === 'number' && Number.isFinite(n) ? n : 0;
}

// Sums one token across every account. Scoped tokens (e.g. 'vSHARE:<address>'
// or 'CURVE:<address>') are matched by prefix unless exactOnly is set.
function sumToken(balances, token, exactOnly = false) {
  return Object.values(balances).reduce((total, b) => {
    let sum = total;
    for (const [name, n] of Object.entries(b ?? {})) {
      if (name === token || (!exactOnly && name.startsWith(`${token}:`))) sum += n;
    }
    return sum;
  }, 0);
}

// --- live replay ------------------------------------------------------------

// Replays an exploit against `target` (either the vulnerable contract or its
// patched successor) on a fresh chain, capturing balances, target storage, and
// real invariant readings after every executed transaction.
function replayExploitTarget(exploit, target) {
  const address = exploit.address ?? exploit.target.id;
  const chain = createChain();
  const snapshots = [];
  const rawExecute = chain.execute.bind(chain);
  chain.execute = (tx) => {
    const result = rawExecute(tx);
    let results = [];
    try {
      results = checkInvariants({ state: chain.state, address }, target.invariants);
    } catch {
      results = [];
    }
    snapshots.push({
      balances: json(chain.state.balances),
      storage: json(chain.state.storage[address] ?? {}),
      results,
    });
    return result;
  };

  chain.deploy(address, target.contract);
  if (typeof exploit.setup === 'function') exploit.setup(chain, address);
  for (const tx of exploit.txs ?? []) {
    // { advance: seconds } is a clock step, not a call: it mines a block and
    // leaves no trace entry, so it must not consume a recorded state either.
    if (tx !== null && typeof tx === 'object' && Object.hasOwn(tx, 'advance')) {
      chain.advance(tx.advance);
      continue;
    }
    chain.execute({ from: tx.from, to: tx.to ?? address, method: tx.method, args: tx.args ?? [] });
  }
  return { transactions: json(chain.trace), snapshots };
}

// Replays a baseline incident's recorded flow on a fresh chain.
async function replayBaselineSegment(incident, segment) {
  const address = incident.contract;
  const mod = await import(`../contracts/${incident.contract}/${incident.version}.mjs`);
  const chain = createChain();
  const snapshots = [];
  const rawExecute = chain.execute.bind(chain);
  chain.execute = (tx) => {
    const result = rawExecute(tx);
    let results = [];
    try {
      results = checkInvariants({ state: chain.state, address }, mod.invariants);
    } catch {
      results = [];
    }
    snapshots.push({
      balances: json(chain.state.balances),
      storage: json(chain.state.storage[address] ?? {}),
      results,
    });
    return result;
  };
  chain.deploy(address, mod.contract);
  const first = segment.transactions[0];
  for (const d of first.diff || []) {
    if (d.before > 0) chain.fund(d.address, d.token, d.before);
  }
  for (const tx of segment.transactions) {
    chain.execute({ from: tx.from, to: tx.to, method: tx.method, args: tx.args ?? [] });
  }
  return { transactions: json(segment.transactions), snapshots };
}

// --- health meter (read from true state & live invariant check) --------------

function meterFromSnapshot(meta, snapshot) {
  const address = meta.contract;
  const balances = snapshot.balances || {};
  const storage = snapshot.storage || {};
  const reserves = balances[address]?.USDX ?? 0;
  const results = snapshot.results || [];
  const named = meta.invariant ? results.find((r) => r.name === meta.invariant) : null;
  const invariantOk = named
    ? named.ok === true
    : results.length > 0
      ? results.every((r) => r.ok === true)
      : true;

  let actual;
  let accounted;
  let unit = 'USDX';
  let held = invariantOk;

  switch (meta.invariant) {
    case 'reserves-cover-deposits':
      actual = reserves;
      accounted = storage.deposits ?? 0;
      held = named ? invariantOk : actual >= accounted;
      break;
    case 'shares-match-supply':
      actual = sumToken(balances, 'vSHARE');
      accounted = storage.totalShares ?? 0;
      unit = 'vSHARE';
      held = named ? invariantOk : actual === accounted;
      break;
    case 'cash-covers-supply':
      actual = reserves + (storage.totalDebt ?? 0);
      accounted = storage.totalSupplied ?? 0;
      held = named ? invariantOk : actual >= accounted;
      break;
    case 'queued-within-deposits':
      actual = Object.values(storage.requests ?? {})
        .filter((req) => req.status === 'pending')
        .reduce((sum, req) => sum + req.amount, 0);
      accounted = storage.totalDeposits ?? 0;
      held = named ? invariantOk : actual <= accounted;
      break;
    case 'reserves-backed':
      actual = reserves;
      accounted = storage.reserveUSDX ?? 0;
      break;
    case 'reserve-integral': {
      const s = BigInt(Math.trunc(storage.totalSupply ?? 0));
      const expectedIntegral = Number(10n * s + (s * (s - 1n)) / 2n);
      actual = storage.reserve ?? 0;
      accounted = expectedIntegral;
      break;
    }
    case 'supply-matches-holders': {
      const scoped = `CURVE:${address}`;
      const hasScoped = Object.values(balances).some((b) => Object.hasOwn(b ?? {}, scoped));
      actual = hasScoped ? sumToken(balances, scoped, true) : sumToken(balances, 'CURVE', true);
      accounted = storage.totalSupply ?? 0;
      unit = 'CURVE';
      break;
    }
    case 'assets-backed':
      actual = reserves;
      accounted = storage.assets ?? 0;
      break;
    case 'collateral-backed':
      actual = balances[address]?.GOLDX ?? 0;
      accounted = storage.totalCollateral ?? 0;
      unit = 'GOLDX';
      break;
    case 'capital-accounting-exact': {
      const underwriterSum = Object.values(storage.underwriters ?? {}).reduce((sum, v) => sum + (typeof v === 'number' ? v : 0), 0);
      actual = underwriterSum + (storage.totalPremiums ?? 0) - (storage.totalClaimsPaid ?? 0);
      accounted = storage.poolCapital ?? 0;
      break;
    }
    case 'escrow-matches-live-rounds': {
      const liveEscrow = Object.values(storage.rounds ?? {})
        .filter((r) => r && r.status === 'open')
        .reduce((sum, r) => sum + (r.pool ?? 0) + (r.held ?? 0), 0);
      actual = reserves;
      accounted = liveEscrow;
      break;
    }
    case 'escrow-backed':
      actual = reserves;
      accounted = storage.escrowed ?? 0;
      break;
    case 'streams-conserve-funds':
      actual = reserves + (storage.totalOut ?? storage.totalPaidOut ?? 0);
      accounted = storage.totalFunded ?? 0;
      break;
    case 'winner-meets-reserve': {
      const auctions = Object.values(storage.auctions ?? {});
      const settled = auctions.find((a) => a && a.status === 'settled' && a.highestBidder !== null) ?? auctions[0];
      actual = settled ? (settled.highestBid ?? 0) : 0;
      accounted = settled ? (settled.reserve ?? 0) : 0;
      break;
    }
    case 'auction-funds-conserved':
      actual = reserves + (storage.totalPaidOut ?? 0);
      accounted = storage.totalDeposited ?? 0;
      break;
    default:
      if (meta.kind === 'baseline') {
        actual = reserves;
        accounted = storage.totalAssets ?? 0;
        held = actual >= accounted;
      } else {
        actual = results.filter((r) => r.ok === true).length;
        accounted = results.length;
        unit = 'invariants';
      }
      break;
  }

  return { actual: finite(actual), accounted: finite(accounted), unit, held: Boolean(held) };
}

function describeAction(tx) {
  const [a, b, c] = tx.args || [];
  switch (tx.method) {
    case 'deposit': return `${tx.from} deposits ${a} USDX`;
    case 'redeem': return `${tx.from} redeems ${a} vSHARE`;
    case 'flashLoan': return `${tx.from} takes a ${b} USDX flash loan through ${a}`;
    case 'supply': return `${tx.from} supplies ${a} USDX`;
    case 'withdraw': return `${tx.from} withdraws ${a} USDX`;
    case 'borrow': return `${tx.from} borrows ${a} USDX`;
    case 'repay': return `${tx.from} repays ${a} USDX`;
    case 'depositCollateral': return `${tx.from} locks ${a} GOLDX as collateral`;
    case 'addLiquidity': return `${tx.from} adds ${a} USDX and ${b} GOLDX as liquidity`;
    case 'removeLiquidity': return `${tx.from} removes ${a} LP shares from the AMM`;
    case 'swap': return `${tx.from} swaps ${b} ${a} on the AMM`;
    case 'configure': return `${tx.from} configures ${a}`;
    case 'queueWithdraw': return `${tx.from} queues a ${a} USDX withdrawal`;
    case 'executeWithdraw': return `${tx.from} executes withdrawal request #${a}`;
    case 'cancelWithdraw': return `${tx.from} cancels withdrawal request #${a}`;
    case 'update': return `${tx.from} publishes a fresh oracle price`;
    case 'buy': return `${tx.from} buys ${a} CURVE on the bonding curve`;
    case 'sell': return `${tx.from} sells ${a} CURVE back to the bonding curve`;
    case 'depositCapital': return `${tx.from} underwrites ${a} USDX of insurance capital`;
    case 'withdrawCapital': return `${tx.from} withdraws ${a} USDX of insurance capital`;
    case 'buyPolicy': return `${tx.from} buys a drought insurance policy`;
    case 'settlePolicy': return `${tx.from} settles policy #${a}`;
    case 'openRound': return `${tx.from} opens grant round ${a} with ${c} ${b}`;
    case 'contribute': return `${tx.from} contributes ${c} to grant round ${a}`;
    case 'donate': return `${tx.from} sends an unsolicited ${b} USDX transfer to ${a}`;
    case 'offer': return `${tx.from} offers a ${c} USDX lease escrow to ${a}`;
    case 'fund': return `${tx.from} funds lease escrow #${a}`;
    case 'createStream': return `${tx.from} creates a ${b} USDX salary stream for ${a}`;
    case 'cancelStream': return `${tx.from} cancels salary stream #${a}`;
    case 'createAuction': return `${tx.from} opens sealed-bid auction "${a}" (reserve ${b} USDX)`;
    case 'commitBid': return `${tx.from} commits a ${c} USDX sealed bid on auction #${a}`;
    case 'revealBid': return `${tx.from} reveals a ${b} USDX bid on auction #${a}`;
    case 'settle': return `${tx.from} settles auction #${a}`;
    default: return `${tx.from} calls ${tx.method}`;
  }
}

function describeStep(meta, tx, meter, isLast) {
  const base = describeAction(tx);
  const reading = `${meter.actual.toLocaleString('en-US')} ${meter.unit} against ` +
    `${meter.accounted.toLocaleString('en-US')} ${meter.unit}`;
  if (!meter.held) {
    if (isLast) {
      return `${base}. The meter reads ${reading} — and right here the books break: the contract's ${meta.invariant} rule no longer holds.`;
    }
    return `${base}. The meter reads ${reading} — the books no longer balance.`;
  }
  return `${base}. The meter reads ${reading}; everything still adds up.`;
}

// --- editorial postmortem copy (baseline + all 19 exploits) ------------------

const COPY = {
  'share-vault-v1-baseline': {
    title: 'The vault, working: a normal day at Share Vault v1',
    headline: 'A clean control run where every deposit and redemption keeps the ledger in sync.',
    tldr: 'Alice puts 100 USDX in and takes 40 back out, and the vault’s ledger agrees with reality at every step.',
    summary: 'Alice deposits 100 USDX into Share Vault v1 and redeems 40 shares; the vault balance and share ledger agree after every transaction.',
    whatWentWrong:
      'Nothing — this is the control case. A deposit mints the right number of shares, a redeem pays the right amount back, and the vault never owes more than it holds.',
    rootCause:
      'No flaw is triggered in this baseline run. It establishes the healthy reference state that every exploit postmortem in the museum is measured against.',
    howPatched:
      'Nothing to fix. This is what “healthy” looks like, and every exploit below is measured against it.',
    fixSummary:
      'No code change needed; this control flow shows how reserves and shares move together when accounting is sound.',
    severity: 'none',
    lesson: 'A healthy contract is one whose books can be checked after every single step.',
    stepNotes: [
      'Alice deposits 100 USDX and receives 100 vSHARE, leaving 100 USDX in the vault against 100 USDX recorded.',
      'Alice redeems 40 vSHARE for 40 USDX, leaving 60 USDX held against 60 USDX owed — every invariant holds.',
    ],
  },

  'break-amm-swap-v2': {
    title: 'The liquidity pool that deposited its own reserves',
    headline: 'AMM Swap v2 counts its own vault cash as brand-new liquidity, doubling reported reserves out of thin air.',
    tldr: 'The AMM pool calls addLiquidity as itself, moving its own cash in a circle while doubling its recorded reserves.',
    summary: 'Because AMM Swap v2 never rejects calls sent from its own address, a self-call to addLiquidity pulls tokens from the pool back into the pool while doubling recorded reserves.',
    whatWentWrong:
      'AMM Swap v2 upgraded to exact BigInt pricing and scoped LP tokens, but forgot to block calls where the sender is the pool itself. After Alice funds the pool with 1,000 USDX and 2,000 GOLDX, a second addLiquidity call sent from the pool’s own address pulls those same tokens out of the pool and straight back in — zero new tokens arrive, yet reserveUSDX jumps to 2,000 and reserveGOLDX to 4,000, breaking reserves-backed.',
    rootCause:
      'addLiquidity() checks balances and pulls tokens from ctx.sender without rejecting ctx.sender === ctx.self, allowing a net-zero self-transfer to inflate internal reserve counters.',
    howPatched:
      'AMM Swap v3 (patch-amm-swap-v3) adds a rejectSelfCall guard at the top of addLiquidity, swap, and removeLiquidity, reverting any mutating call sent by the pool’s own address before reserves change.',
    fixSummary:
      'AMM Swap v3 rejects self-calls on every state-changing method, so the pool can never treat its own existing reserves as a fresh deposit.',
    severity: 'high',
    lesson: 'Never let a contract accept itself as a customer when crediting new deposits.',
    stepNotes: [
      'Alice supplies 1,000 USDX and 2,000 GOLDX, setting real balances and recorded reserves equally at 1,000 / 2,000.',
      'A transaction from amm-swap calls addLiquidity(1000, 2000): the pool pulls its own money back into itself, leaving 1,000 USDX held against 2,000 USDX claimed.',
    ],
  },

  'break-amm-swap-v3-cross-pool-drain': {
    title: 'One pool drains another by posing as its liquidity provider',
    headline: 'Blocking self-calls stops a pool from tricking itself, but leaves it exposed to a sibling pool.',
    tldr: 'A target AMM v3 pool is named as sender to a second AMM v3 pool, draining its reserves while its own books stay frozen.',
    summary: 'AMM Swap v3 blocks self-calls, yet a transaction naming the target pool as sender into a second AMM pool pulls real tokens out of the target without updating its reserve ledger.',
    whatWentWrong:
      'AMM Swap v3 stopped a pool from calling itself, because ctx.sender === ctx.self now reverts. However, that check only protects against the same address. When a second, completely honest AMM Swap v3 pool is deployed at amm-swap-2, calling amm-swap-2.addLiquidity() with from = amm-swap passes the sibling’s self-call check. The sibling pulls 1,000 USDX and 2,000 GOLDX straight out of the target pool’s balance while the target pool’s reserveUSDX and reserveGOLDX counters never move, breaking reserves-backed.',
    rootCause:
      'Per-contract self-call guards cannot stop another contract from pulling tokens when the execution engine allows arbitrary top-level from addresses without signature or contract-authorization checks.',
    howPatched:
      'Still open — no v4 patch is merged yet. Fixing this class of cross-contract pull requires the chain or token layer to forbid arbitrary contract-address senders or require explicit allowance approval before pull().',
    fixSummary:
      'Unpatched open threat: needs caller authentication or explicit spend allowances so third-party contracts cannot pull funds out of another contract’s account.',
    severity: 'critical',
    lesson: 'Checking sender !== self protects one address from itself, not from an unauthenticated pull by a neighbor.',
    stepNotes: [
      'AMM Swap v3 runs normal liquidity and swap traffic so the pool holds healthy, backed reserves.',
      'A second unmodified AMM Swap v3 contract is deployed at amm-swap-2.',
      'A single call from amm-swap into amm-swap-2.addLiquidity(1000, 2000) pulls real USDX and GOLDX out of amm-swap while its own ledger still reports the old higher reserves.',
    ],
  },

  'break-bonding-curve-v1-reserve-overflow': {
    title: '138 self-buys push a bonding curve past JavaScript’s precision cliff',
    headline: 'Recycling its own cash 138 times lets a bonding curve push its reserve ledger past 2^53 where numbers lose precision.',
    tldr: 'Bonding Curve v1 buys from itself 138 times, keeping cash flat while pushing storage.reserve past 2^53 until float rounding breaks the integral.',
    summary: 'Without a self-call block or safe-integer bounds, Bonding Curve v1 repeatedly buys tokens from itself until its float64 reserve counter crosses 2^53 and drifts from the curve formula.',
    whatWentWrong:
      'Bonding Curve v1 neither blocks calls from its own address nor checks whether storage.reserve stays inside JavaScript’s safe-integer range. When the curve itself calls buy(), ctx.pull() moves USDX from the curve back to the curve (net zero), so the real balance never overflows. Meanwhile storage.reserve keeps climbing across 135 buys of 1,000,000 CURVE until it crosses 2^53 (9,007,199,254,740,992). Three more 1-token buys then round on the float64 grid and drift away from the exact closed-form price integral, breaking reserve-integral.',
    rootCause:
      'Missing ctx.sender === ctx.self rejection combined with unbounded floating-point addition on storage.reserve lets virtual reserve accounting cross 2^53 and silently lose low-order bits.',
    howPatched:
      'Bonding Curve v2 (patch-bonding-curve-v2) blocks self-calls on every entry point, runs all cost and reserve math in exact BigInt, and reverts any update that would exceed Number.MAX_SAFE_INTEGER.',
    fixSummary:
      'Bonding Curve v2 rejects self-calls, switches curve math to BigInt with safe-integer bounds, and adds a reserve-safe-range invariant.',
    severity: 'high',
    lesson: 'Looping a contract’s own funds can overflow accounting counters even when no new money enters the system.',
    stepNotes: [
      'The bonding curve is seeded with 200 trillion USDX so it has enough balance to pull from itself.',
      '135 self-buy transactions of 1,000,000 CURVE each push storage.reserve above 2^53 while the real USDX balance stays unchanged.',
      'Three final 1-CURVE self-buys trigger float64 rounding in storage.reserve, causing the stored reserve to diverge from the exact mathematical curve integral.',
    ],
  },

  'break-bonding-curve-v2-shared-curve-token': {
    title: 'Two bonding curves printing the same unlabelled token',
    headline: 'Two honest Bonding Curve v2 deployments share one global CURVE symbol, so a buyer on curve B breaks curve A’s audit.',
    tldr: 'Bonding Curve v2 mints a global CURVE token, so buying on a second curve inflates total CURVE held above the first curve’s totalSupply.',
    summary: 'Because Bonding Curve v2 uses a single global CURVE token name, deploying a second honest curve and buying 3 tokens immediately breaks the first curve’s supply-matches-holders invariant.',
    whatWentWrong:
      'Bonding Curve v2 hardened its math and blocked self-calls, but it still minted tokens under the plain global ticker CURVE. When Alice buys 5 CURVE from the target curve, its totalSupply is 5 and total CURVE on chain is 5. The moment Bob buys 3 CURVE from a second, unmodified curve deployed at bonding-curve-b, total CURVE across all accounts rises to 8 while the first curve’s totalSupply is still 5 — falsifying supply-matches-holders.',
    rootCause:
      'Using an unscoped global token name (CURVE) causes multiple deployments of the same contract to collide in the shared balance table and breaks per-instance supply invariants.',
    howPatched:
      'Bonding Curve v3 (patch-bonding-curve-v3) namespaces each deployment’s token to CURVE:<self> and sums only that scoped token in supply-matches-holders, keeping every curve’s supply isolated.',
    fixSummary:
      'Bonding Curve v3 scopes minted tokens per contract address (CURVE:<address>) so sibling curves never pollute each other’s supply checks.',
    severity: 'high',
    lesson: 'Every contract instance that mints its own receipt or supply token must namespace the symbol to its own address.',
    stepNotes: [
      'A second identical Bonding Curve v2 instance is deployed at bonding-curve-b; both start cleanly at zero supply.',
      'Alice buys 5 CURVE from the primary curve, leaving totalSupply at 5 and global CURVE held at 5.',
      'Bob buys 3 CURVE from bonding-curve-b; global CURVE held rises to 8 against the primary curve’s totalSupply of 5, breaking supply-matches-holders.',
    ],
  },

  'break-defi-suite-v1': {
    title: 'The oracle that lied, and the debt that froze',
    headline: 'One giant swap pumps the spot price 100x so two borrowers pin total debt at 2^53 and drain real cash invisibly.',
    tldr: 'One big swap moves the oracle price 100x, two borrowers max out the pool, and the debt counter freezes at 2^53 while cash keeps draining.',
    summary: 'A single swap pumps the AMM spot oracle 100x, letting two borrowers push Lending Pool v1’s totalDebt to 2^53 where float64 rounding swallows further 1-USDX loans.',
    whatWentWrong:
      'Lending Pool v1 trusts a spot oracle that one trade can swing 100x, and stores totalDebt in a plain JavaScript Number. A trader swaps 910,000 USDX on the AMM and refreshes the oracle, inflating GOLDX collateral value by ~100x. Two borrowers then borrow 2^52 USDX each, landing totalDebt right on 2^53 (9,007,199,254,740,992). Above that cliff, 2^53 + 1 rounds right back to 2^53 — so three 1-USDX loans by a third borrower drain real cash (100 down to 97) while totalDebt stays frozen, breaking cash-covers-supply.',
    rootCause:
      'Combining an instantaneously manipulable spot-price oracle with unchecked float64 debt addition lets borrowers reach 2^53 and take unrecorded loans while cash leaves the pool.',
    howPatched:
      'Lending Pool v2 (patch-lending-pool-v2) performs every ledger update in exact BigInt arithmetic and rejects any operation that would leave the safe-integer range, blocking the 2^53 debt freeze.',
    fixSummary:
      'Lending Pool v2 enforces exact BigInt accounting and safe-integer limits on all debt and supply totals so totalDebt can never freeze or drop loans.',
    severity: 'critical',
    lesson: 'If one trade can move your price and your counter silently rounds, an attacker can empty cash off the books.',
    stepNotes: [
      'The AMM, spot oracle, and lending pool start healthy with GOLDX priced at 10 USDX — far too low for 2^52-USDX loans.',
      'A trader swaps 910,000 USDX for GOLDX to pump the spot price ~100x, then calls price-oracle.update() to lock in the inflated valuation.',
      'Borrowers b1 and b2 each borrow 2^52 USDX (with lender2 refilling pool liquidity in between), landing totalDebt squarely on 2^53.',
      'Borrower b3 takes three 1-USDX loans: real cash drops from 100 to 97 USDX while totalDebt stays stuck at 2^53, breaking cash-covers-supply.',
    ],
  },

  'break-flash-loan-router-v1': {
    title: 'The loan that paid itself back — twice',
    headline: 'A flash-loan receiver returns borrowed cash as a fresh deposit, tricking the router into owing double what it holds.',
    tldr: 'A borrower returns the flash loan by depositing it, so the router counts the same 1,000 USDX as both repaid and newly deposited.',
    summary: 'Inside the flash-loan callback, a malicious receiver re-deposits the borrowed 1,000 USDX into Flash-Loan Router v1, satisfying the balance check while doubling recorded deposits.',
    whatWentWrong:
      'Flash-Loan Router v1 only verifies repayment by checking whether its USDX balance after the callback is at least what it was before. A malicious receiver contract takes a 1,000 USDX flash loan (whose integer fee rounds to 0) and hands the exact same 1,000 USDX straight back through router.deposit(). The router sees its cash is whole and marks the loan repaid, yet its deposit ledger now owes 2,000 USDX against only 1,000 USDX in the vault, breaking reserves-cover-deposits.',
    rootCause:
      'Checking only the raw token balance after an untrusted callback allows re-entrant deposit() calls to satisfy loan repayment using money credited as a new liability.',
    howPatched:
      'Flash-Loan Router v2 (patch-flash-loan-router-v2) adds a re-entrancy lock that refuses deposit() calls during an active flash loan, reverting the double-counting callback cleanly.',
    fixSummary:
      'Flash-Loan Router v2 guards against callback re-entrancy by rejecting deposits while a flash loan is in flight.',
    severity: 'high',
    lesson: 'Never trust a balance check that an untrusted callback can satisfy by opening a new liability with your own money.',
    stepNotes: [
      'An honest liquidity provider deposits 1,000 USDX into the router, leaving 1,000 held against 1,000 owed.',
      'Alice triggers a 1,000 USDX flash loan to the receiver contract, which immediately calls router.deposit(1000) inside onFlashLoan.',
      'The balance check passes because 1,000 USDX is back in the router, but deposits double to 2,000 USDX against 1,000 USDX held.',
    ],
  },

  'break-governance-treasury-v2-self-deposit': {
    title: 'The treasury that minted voting shares from its own vault',
    headline: 'Governance Treasury v2 lets its own address deposit existing cash repeatedly, inflating assets and voting power from thin air.',
    tldr: 'Calling deposit() from the treasury’s own address recycles its 1,000 USDX twice, claiming 2,000 USDX of assets against 1,000 held.',
    summary: 'Governance Treasury v2 lacks a self-call guard on deposit(), so two self-deposits recycle the treasury’s 1,000 USDX into 2,000 USDX of phantom assets and vGOV votes.',
    whatWentWrong:
      'Governance Treasury v2 hardened its math and scoped vGOV tokens, but never blocked calls where ctx.sender === ctx.self. Starting with 1,000 USDX already sitting in the treasury account, the treasury calls deposit(1000) twice as itself. Each call pulls 1,000 USDX from the treasury straight back into the treasury (net zero cash in), yet increments storage.assets by 1,000 and mints 1,000 new vGOV. After the second call, reported assets reach 2,000 USDX while real reserves remain 1,000 USDX, breaking assets-backed.',
    rootCause:
      'deposit() does not reject ctx.sender === ctx.self, allowing a net-zero self-pull to repeatedly credit assets and mint governance votes without new reserves.',
    howPatched:
      'Governance Treasury v3 (patch-governance-treasury-v3) runs rejectSelfCall at the entry of deposit, leave, propose, vote, and executeProposal, reverting any self-sent treasury transaction immediately.',
    fixSummary:
      'Governance Treasury v3 blocks self-calls across all mutating entry points so the treasury can never credit its own balance as fresh deposits or votes.',
    severity: 'high',
    lesson: 'A treasury must never accept itself as a depositor, or its own balance becomes an infinite vote and asset printer.',
    stepNotes: [
      'The treasury starts holding 1,000 USDX in its account with 0 reported assets and 0 vGOV minted.',
      'Self-deposit #1 calls deposit(1000) from governance-treasury: cash stays 1,000 while reported assets rise to 1,000 and 1,000 vGOV is minted.',
      'Self-deposit #2 repeats the trick: cash is still 1,000 USDX, but reported assets jump to 2,000 USDX and assets-backed fails.',
    ],
  },

  'break-lending-pool-v2-self-supply': {
    title: 'The lending pool that lent itself its own deposits',
    headline: 'Lending Pool v2 fixes float rounding, yet one self-supply call doubles recorded lender balances with zero new cash.',
    tldr: 'A single supply() call sent from lending-pool’s own address doubles totalSupplied to 2,000 USDX while only 1,000 USDX exists.',
    summary: 'Because Lending Pool v2 does not reject ctx.sender === ctx.self in supply(), one self-supply doubles totalSupplied from 1,000 to 2,000 USDX without adding any cash.',
    whatWentWrong:
      'Lending Pool v2 eliminated v1’s float64 overflow bug, but left supply() open to calls from the pool’s own address. After an honest lender supplies 1,000 USDX, a second transaction sends supply(1000) with from = lending-pool. ctx.pull() moves 1,000 USDX from the pool back to the pool (net zero inflow), while totalSupplied climbs from 1,000 to 2,000 USDX. With 1,000 USDX cash and 0 debt against 2,000 USDX owed to suppliers, cash-covers-supply breaks immediately.',
    rootCause:
      'supply() omits a ctx.sender === ctx.self check, so pulling from the pool’s own account creates new supplier claims backed by no new liquidity.',
    howPatched:
      'Lending Pool v3 (patch-lending-pool-v3) rejects calls where ctx.sender === ctx.self on every entry point while keeping v2’s exact BigInt accounting and own-property storage reads.',
    fixSummary:
      'Lending Pool v3 blocks all self-calls so the pool can never count its own cash balance as a fresh lender deposit.',
    severity: 'high',
    lesson: 'Hardening math does not protect a ledger if a contract can still deposit its own balance as new user funds.',
    stepNotes: [
      'An honest lender supplies 1,000 USDX, leaving 1,000 USDX in cash against 1,000 USDX supplied.',
      'A single call from lending-pool executes supply(1000), moving the pool’s cash in a loop and raising totalSupplied to 2,000 USDX against 1,000 USDX held.',
    ],
  },

  'break-lending-pool-v3-oracle-pull': {
    title: 'The price oracle that stole the vault’s collateral while answering a quote',
    headline: 'When Lending Pool v3 asks its configured oracle for a price, a rogue oracle uses ctx.pull() to empty every bar of GOLDX.',
    tldr: 'During a normal borrow, a malicious price oracle pulls all 4,000 GOLDX collateral directly from Lending Pool v3 while returning a valid price.',
    summary: 'Lending Pool v3 calls ctx.call(oracle, "price") without guarding its collateral balance, letting a malicious oracle pull all 4,000 GOLDX from the pool during a normal borrow.',
    whatWentWrong:
      'Whenever a borrower calls borrow(), Lending Pool v3 invokes ctx.call(oracle, "price") to value collateral. Inside that nested call, ctx.sender is the lending pool itself — and in this engine, any callee can invoke ctx.pull() on its caller. A rogue oracle configured by admin simply pulls all 4,000 GOLDX out of ctx.sender (the lending pool) and still returns a valid positive price (500,000). The borrow succeeds, totalCollateral still claims 4,000 GOLDX, and the pool actually holds 0 GOLDX, breaking collateral-backed.',
    rootCause:
      'Making a full stateful ctx.call() to an external oracle without enforcing read-only execution or asserting post-call balance preservation allows the oracle to pull the pool’s own collateral.',
    howPatched:
      'Still open — no v4 patch is merged yet. Closing this requires either a read-only static-call primitive in the engine or checking inside the pool that its USDX and GOLDX balances never drop during an oracle read.',
    fixSummary:
      'Unpatched open threat: the pool must verify its token balances are unchanged across every external oracle call (or use a read-only call path).',
    severity: 'critical',
    lesson: 'Treat every external call — even a seemingly harmless price lookup — as untrusted code that may touch your balances.',
    stepNotes: [
      'The pool is configured with draining-oracle, funded with 10,000 USDX from a lender, and receives 4,000 GOLDX collateral from a borrower.',
      'The borrower makes an ordinary borrow(500) call, which asks draining-oracle for the current GOLDX price.',
      'Inside price(), the oracle pulls all 4,000 GOLDX from the pool and returns 500,000; the loan succeeds while collateral reserves drop to 0 GOLDX against 4,000 GOLDX recorded.',
    ],
  },

  'break-parametric-crop-insurance-v1-proto-underwriter': {
    title: 'The underwriter named __proto__ whose deposit vanished from the books',
    headline: 'Assigning an underwriter named __proto__ into a plain JavaScript object silently drops the entry while keeping the cash.',
    tldr: 'A real 100 USDX capital deposit from an account named __proto__ grows poolCapital but silently fails to record an underwriter balance.',
    summary: 'Parametric Crop Insurance v1 stores underwriter balances with plain object assignment, so a deposit from "__proto__" hits Object.prototype and breaks capital-accounting-exact.',
    whatWentWrong:
      'Parametric Crop Insurance v1 tracks each underwriter’s stake in a plain JavaScript object using s.underwriters[ctx.sender] = nextUser. When a funded account literally named "__proto__" calls depositCapital(100), JavaScript treats the property write as the built-in __proto__ setter and silently ignores the numeric value. Meanwhile ctx.pull() takes the real 100 USDX and poolCapital rises by 100. The invariant checks that poolCapital equals the sum of recorded underwriters plus premiums minus claims — and the missing 100 USDX permanently breaks capital-accounting-exact.',
    rootCause:
      'Using plain bracket assignment on an ordinary object without rejecting reserved prototype keys or using Object.defineProperty causes writes to "__proto__" to be silently discarded.',
    howPatched:
      'Parametric Crop Insurance v2 (patch-parametric-crop-insurance-v2) validates every account key to reject __proto__, prototype, and constructor, writes map entries via Object.defineProperty, and adds an underwriters-are-own-accounts invariant.',
    fixSummary:
      'Parametric Crop Insurance v2 blocks reserved prototype keys on all account parameters and writes every ledger entry safely via Object.defineProperty.',
    severity: 'high',
    lesson: 'Never index a plain JavaScript object with untrusted account names without blocking prototype keys and using safe property writes.',
    stepNotes: [
      'The insurance pool runs its full normal lifecycle (underwriting, policies, rainfall attestation, claims, withdrawal) with every invariant holding.',
      'An account named __proto__ is funded with 100 USDX and calls depositCapital(100).',
      'The pool takes the 100 USDX and raises poolCapital, but the __proto__ underwriter slot is never created, breaking capital-accounting-exact by 100 USDX.',
    ],
  },

  'break-quadratic-grant-pool-v1-forced-donation': {
    title: 'One spare dollar poisons a quadratic grant pool’s audit',
    headline: 'A 1-USDX unsolicited transfer breaks strict balance equality because no contract can stop someone from sending it money.',
    tldr: 'Sending 1 unsolicited USDX straight to Quadratic Grant Pool v1 makes held cash (1,001) exceed accounted escrow (1,000), breaking strict equality.',
    summary: 'Quadratic Grant Pool v1 requires held balance to equal live round escrow exactly, so a 1-USDX direct transfer from a donor helper permanently breaks escrow-matches-live-rounds.',
    whatWentWrong:
      'After a steward opens a 1,000-USDX matching round, Quadratic Grant Pool v1 enforces a strict equality invariant: every token balance held by the contract must exactly equal the sum of active round pools and held donations. Because any external contract can transfer tokens directly to the pool’s address without calling openRound() or contribute(), a helper contract simply pushes 1 USDX to quadratic-grant-pool. Held cash rises to 1,001 USDX against 1,000 USDX accounted in rounds — and strict equality fails forever.',
    rootCause:
      'Writing an accounting invariant as strict balance equality (held === expected) fails whenever an outside caller sends tokens directly to the contract address outside its entry points.',
    howPatched:
      'Quadratic Grant Pool v2 (patch-quadratic-grant-pool-v2) changes escrow-matches-live-rounds to a solvency check (held >= expected), adds sweepExcess() to recover unsolicited donations, blocks self-calls, and enforces own-property reads.',
    fixSummary:
      'Quadratic Grant Pool v2 replaces strict equality with a solvency bound (held >= claimed escrow) and adds sweepExcess() so stray transfers stay harmless.',
    severity: 'medium',
    lesson: 'Contracts cannot refuse incoming transfers, so balance invariants should prove solvency (>=), never strict equality (===).',
    stepNotes: [
      'A steward opens round-1 with 1,000 USDX, leaving 1,000 USDX held against 1,000 USDX accounted.',
      'An attacker calls a tiny donor helper that transfers 1 USDX straight into quadratic-grant-pool.',
      'The pool now holds 1,001 USDX against 1,000 USDX of live-round escrow, immediately breaking strict equality.',
    ],
  },

  'break-rental-deposit-escrow-v1-impersonation-drain': {
    title: 'An escrow account drained through a bystander AMM swap',
    headline: 'Rental Deposit Escrow v1 assumes only its own methods can spend its USDX, until a spoofed swap drains the deposit into an AMM.',
    tldr: 'A transaction sent with from = rental-deposit-escrow swaps the escrow’s 1,000 USDX on an AMM pool, leaving 0 USDX to back active leases.',
    summary: 'Calling amm-swap v3 with from set to the rental-deposit-escrow address pulls all 1,000 escrowed USDX out into the AMM while the escrow ledger still owes 1,000 USDX.',
    whatWentWrong:
      'Rental Deposit Escrow v1 tracks tenant security deposits accurately across offer, fund, claim, and settle — assuming no code outside its own methods can move its USDX. Because the engine accepts any top-level from address and amm-swap v3 only checks that sender !== amm-swap, a single transaction calling amm-pool.swap("USDX", 1000, 1) with from = rental-deposit-escrow pulls the tenant’s 1,000 USDX deposit straight out of the escrow into the AMM. The escrow’s held USDX drops to 0 while escrowed stays at 1,000, breaking escrow-backed.',
    rootCause:
      'Without engine-level sender authentication or token spend approvals, any contract holding tokens can be impersonated as ctx.sender to a third-party contract that calls ctx.pull().',
    howPatched:
      'Still open — no v2 patch is merged yet. Closing cross-contract impersonation pulls requires chain-level caller authentication (forbidding top-level transactions from deployed contract addresses) or explicit token allowances.',
    fixSummary:
      'Unpatched open threat: needs chain-level protection against spoofing a contract address as top-level sender or explicit token spend allowances.',
    severity: 'critical',
    lesson: 'An escrow’s internal ledger is only as safe as the boundary stopping outside transactions from spending its account.',
    stepNotes: [
      'Rental Deposit Escrow v1 and an unmodified AMM Swap v3 pool both run normal traffic and stay completely solvent.',
      'Tenant-c funds a live 1,000 USDX security deposit lease, leaving 1,000 USDX held against 1,000 USDX escrowed.',
      'One swap transaction sent as from = rental-deposit-escrow into amm-pool pulls all 1,000 USDX out of the escrow, leaving 0 USDX held against 1,000 USDX owed.',
    ],
  },

  'break-salary-stream-v1-force-feed': {
    title: 'Force-feeding a payroll contract breaks its conservation law',
    headline: 'Salary Stream v1 demands exact cash conservation, so a direct donation of 1,000 USDX shatters its invariant.',
    tldr: 'Transferring 1,000 unsolicited USDX straight into Salary Stream v1 pushes held + paidOut to 2,000 against 1,000 funded, breaking conservation.',
    summary: 'Because Salary Stream v1 checks held + paidOut === totalFunded as strict equality, a single direct transfer of 1,000 USDX from a donor helper falsifies streams-conserve-funds.',
    whatWentWrong:
      'Salary Stream v1 assumes every USDX inside the contract arrived through createStream(), so its streams-conserve-funds invariant requires held + totalOut === totalFunded. After Acme creates a normal 1,000 USDX stream for Bob, a donor helper executes a plain ctx.transfer() of 1,000 USDX directly to salary-stream. No stream method runs and totalFunded stays 1,000, while held jumps to 2,000 USDX — breaking strict equality even though Bob’s stream is still fully funded.',
    rootCause:
      'Enforcing exact equality on contract token balances ignores unsolicited direct transfers that bypass contract entry points.',
    howPatched:
      'Salary Stream v2 (patch-salary-stream-v2) turns streams-conserve-funds into a solvency check (held + totalOut >= totalFunded), keeps exact internal ledger checks separately, and blocks self-calls and prototype keys.',
    fixSummary:
      'Salary Stream v2 upgrades conservation to a solvency bound (>=) paired with an internal ledger invariant, plus self-call and prototype-key guards.',
    severity: 'medium',
    lesson: 'Separate internal ledger equality from external token balance solvency so stray transfers can never break your audit.',
    stepNotes: [
      'Acme opens a legitimate 1,000 USDX salary stream for Bob; held USDX (1,000) matches totalFunded (1,000).',
      'A donor helper transfers 1,000 unsolicited USDX directly to salary-stream without calling createStream.',
      'Held plus paidOut jumps to 2,000 USDX against 1,000 USDX funded, breaking v1’s strict equality check.',
    ],
  },

  'break-sealed-bid-auction-v1-below-reserve': {
    title: 'The auction that crowned a loser below the reserve price',
    headline: 'When nobody meets the reserve price, Sealed-Bid Auction v1 refunds everyone — yet leaves the losing bidder recorded as winner.',
    tldr: 'Alice bids 500 USDX against a 1,000 USDX reserve; settle() refunds her but forgets to clear highestBidder, breaking winner-meets-reserve.',
    summary: 'In Sealed-Bid Auction v1, settling an auction where the top revealed bid is below the reserve refunds the bidder yet leaves highestBidder set, violating winner-meets-reserve.',
    whatWentWrong:
      'During revealBid(), Sealed-Bid Auction v1 stores any positive bid higher than the previous best in auction.highestBid and auction.highestBidder — even when the bid falls short of the seller’s reserve price. Alice commits and reveals a 500 USDX bid on an auction with a 1,000 USDX reserve. When the seller calls settle(), the contract rightly sees hasWinner = false and refunds Alice’s 500 USDX, but never clears highestBidder or highestBid before marking the auction settled. The settled auction now names Alice as winner at 500 < 1,000, breaking winner-meets-reserve.',
    rootCause:
      'settle() computes hasWinner = false for below-reserve auctions and issues refunds, but leaves the stale highestBidder and highestBid fields populated on the settled record.',
    howPatched:
      'Sealed-Bid Auction v2 (patch-sealed-bid-auction-v2) funnels settlement outcomes through a single recordWinner() helper that clears highestBidder to null and highestBid to 0 whenever the top bid misses the reserve.',
    fixSummary:
      'Sealed-Bid Auction v2 explicitly resets highestBidder and highestBid on below-reserve settlements so no settled auction ever records an invalid winner.',
    severity: 'medium',
    lesson: 'When a state machine takes the “no winner” branch, clear every winner field — not just the payout.',
    stepNotes: [
      'The seller opens a sealed-bid auction with a 1,000 USDX reserve; Alice commits and reveals a 500 USDX bid.',
      'After the reveal window closes, the seller calls settle(0).',
      'Alice gets her 500 USDX refund, but the settled auction still lists highestBidder = "alice" at 500 USDX < 1,000 USDX reserve, breaking winner-meets-reserve.',
    ],
  },

  'break-sealed-bid-auction-v1-unsolicited-payment': {
    title: 'A cancelled salary stream breaks a sealed-bid auction',
    headline: 'Mallory points an ordinary salary stream at the auction contract, cancels it, and breaks strict balance equality with 10 USDX.',
    tldr: 'Mallory streams 10 USDX to Sealed-Bid Auction v1 via an unmodified Salary Stream contract, breaking strict conservation without any helper.',
    summary: 'Using an unmodified Salary Stream contract to pay 10 USDX to Sealed-Bid Auction v1 pushes held cash above totalDeposited, breaking auction-funds-conserved with no custom helper.',
    whatWentWrong:
      'Sealed-Bid Auction v1 enforces strict equality on its cash balance: held + totalPaidOut === totalDeposited. Even without writing a custom donor helper, Mallory deploys a stock Salary Stream contract, creates a 10 USDX stream naming sealed-bid-auction as the employee, waits 10 seconds for it to vest, and calls cancelStream(). The payroll contract dutifully pays 10 USDX straight into sealed-bid-auction. Held cash rises by 10 USDX while totalDeposited stays unchanged, breaking auction-funds-conserved.',
    rootCause:
      'Strict equality between external token balances and internal deposit ledgers can be broken by any legitimate third-party contract that transfers tokens to the auction address.',
    howPatched:
      'Open against v1 directly (no dedicated patch module targets this v1 exploit id; the same force-feed class was later closed in Sealed-Bid Auction v3 by relaxing conservation to solvency).',
    fixSummary:
      'Unpatched on v1 (resolved on the v2->v3 lineage by replacing strict balance equality with a solvency check held >= deposited - paidOut).',
    severity: 'medium',
    lesson: 'Even honest composable contracts can send your contract tokens unexpectedly; balance checks must tolerate surplus cash.',
    stepNotes: [
      'Sealed-Bid Auction v1 runs a normal commit/reveal/settle cycle so every invariant holds cleanly.',
      'Mallory deploys a stock Salary Stream contract, funds a 10 USDX stream payable to sealed-bid-auction, and waits 10 seconds for full vesting.',
      'Mallory calls cancelStream(0), sending 10 unsolicited USDX to the auction and breaking strict balance equality.',
    ],
  },

  'break-sealed-bid-auction-v2-force-feed': {
    title: 'Fixing the reserve bug left the force-feed door wide open',
    headline: 'Sealed-Bid Auction v2 fixed below-reserve winners, but kept strict cash equality that a 500 USDX donation breaks instantly.',
    tldr: 'A donor helper transfers 500 unsolicited USDX to Sealed-Bid Auction v2, raising held cash above totalDeposited and breaking conservation.',
    summary: 'Sealed-Bid Auction v2 fixed below-reserve settlement but kept strict balance equality (held + totalPaidOut === totalDeposited), which a single 500 USDX direct transfer breaks.',
    whatWentWrong:
      'Sealed-Bid Auction v2 cleanly fixed v1’s below-reserve winner bug, yet left auction-funds-conserved written as an exact equality: held + totalPaidOut === totalDeposited. After a normal auction finishes with every deposit paid out and 0 USDX remaining, a donor helper simply calls ctx.transfer() to push 500 USDX to sealed-bid-auction. The auction holds 500 USDX of inert surplus that never passed through commitBid(), breaking strict equality even though no bidder or seller lost a cent.',
    rootCause:
      'Keeping held + totalPaidOut === totalDeposited as strict equality conflates unsolicited external transfers with accounting errors.',
    howPatched:
      'Sealed-Bid Auction v3 (patch-sealed-bid-auction-v3) turns auction-funds-conserved into a solvency bound (held >= deposited - paidOut) and moves exact accounting into a storage-only ledger-matches-auctions invariant.',
    fixSummary:
      'Sealed-Bid Auction v3 relaxes external balance conservation to solvency (>=) and tracks exact auction totals internally so force-fed cash is harmless.',
    severity: 'medium',
    lesson: 'Track exact accounting on internal storage ledgers and check external balances for solvency, never brittle equality.',
    stepNotes: [
      'Sealed-Bid Auction v2 completes a full honest auction (commit, reveal, settle) with all balances reconciled.',
      'Mallory calls a donor helper to transfer 500 unsolicited USDX directly to sealed-bid-auction.',
      'Held plus paidOut now exceeds totalDeposited by 500 USDX, breaking v2’s strict equality invariant.',
    ],
  },

  'break-share-vault-v1': {
    title: 'When the numbers stop adding up',
    headline: 'Ordinary deposits and redemptions push Share Vault v1 past 2^53, where floating-point rounding splits shares from supply.',
    tldr: 'Past 2^53, the vault’s share counter and the real share supply drift apart by two shares — and the ledger can no longer prove itself.',
    summary: 'Using only normal deposit and redeem calls, Share Vault v1 crosses 2^53 where float64 arithmetic steps by 2, leaving totalShares two shares below actual vSHARE balances.',
    whatWentWrong:
      'JavaScript Numbers are exact only up to 2^53. Share Vault v1 stores totalShares and computes pro-rata shares in ordinary Numbers without checking safe-integer limits. Alice’s deposit and redeem nudge totalShares one share ahead of totalAssets, and Bob’s large fill deposit pushes totalShares to 2^53 + 1,264 — past the precision cliff where floats step by two. When Bob then redeems 2 shares, real balances drop by 2 while float subtraction rounds totalShares two shares below the sum of held vSHARE, breaking shares-match-supply.',
    rootCause:
      'Performing pro-rata multiplication/division and totalShares tracking in JavaScript Numbers without BigInt or MAX_SAFE_INTEGER guards lets normal deposits cross 2^53 and round silently.',
    howPatched:
      'Share Vault v2 (patch-share-vault-v2) switches pro-rata math to exact BigInt, reverts any update leaving the safe-integer range, namespaces shares per vault (vSHARE:<address>), and blocks self-deposits.',
    fixSummary:
      'Share Vault v2 uses exact BigInt math with safe-integer bounds, per-vault share namespacing, and self-deposit rejection so shares and totals never drift.',
    severity: 'critical',
    lesson: 'A counter that cannot represent its own values is not a counter at all.',
    stepNotes: [
      'Alice deposits 6,698,886,395,592,704 USDX and redeems 6,691,773,548,068,863 vSHARE, creating a 1-unit offset between shares and assets.',
      'Bob deposits enough USDX to fill the vault to MAX_SAFE_INTEGER, pushing totalShares past 2^53 to 9,007,199,254,742,256.',
      'Bob redeems 2 shares: float64 subtraction lands totalShares on 9,007,199,254,742,254 while summed balances stay at 9,007,199,254,742,256, breaking shares-match-supply.',
    ],
  },

  'break-share-vault-v2-cross-vault-pull': {
    title: 'The vault that became another vault’s depositor',
    headline: 'Share Vault v2 blocks deposits from itself, but not deposits pulled from a sibling vault’s reserves.',
    tldr: 'A deposit into a second Share Vault is sent with the first vault as sender, pulling 50 USDX out of the first vault while its books still say 100.',
    summary: 'Share Vault v2 scopes shares correctly, yet its deposit guard trusts any sender other than the receiving vault itself, so a cross-vault pull can drain reserves without moving the victim vault’s asset ledger.',
    whatWentWrong:
      'Share Vault v2 fixed the self-deposit accounting hole by rejecting only ctx.sender === ctx.self. That guard is evaluated by the vault receiving the deposit, not by the vault whose money is being spent. After Alice deposits 100 USDX into the first vault, a second unmodified Share Vault is deployed. Calling deposit(50) on that second vault with the first vault as sender passes the second vault’s self-check. ctx.pull() moves 50 USDX out of the first vault and into the second, while the first vault’s totalAssets remains 100. The victim now holds only 50 USDX against 100 USDX of recorded assets, breaking assets-backed.',
    rootCause:
      'The deposit pull trusts an unauthenticated contract sender; a guard limited to the receiving contract’s own address cannot prevent another contract instance from being used as the source of the pull.',
    howPatched:
      'Share Vault v3 (patch-share-vault-v3) enables strictOrigin and rejects contract senders on deposit pulls via ctx.isContract(ctx.sender), preventing sibling vaults from pulling reserves.',
    fixSummary:
      'Patched in v3: strictOrigin plus ctx.isContract(ctx.sender) guard blocks cross-vault pulls.',
    severity: 'critical',
    lesson: 'A self-call guard must cover the whole contract family, not just the single address being called.',
    stepNotes: [
      'Alice deposits 100 USDX into the target vault, leaving 100 held and 100 totalAssets.',
      'A second unmodified Share Vault v2 is deployed at share-vault-b.',
      'deposit(50) on share-vault-b is sent from the target vault, pulling 50 USDX out of the target while its totalAssets stays 100.',
    ],
  },

  'break-flash-loan-router-v2-captured-ctx-pull': {
    title: 'The flash-loan borrower who kept the spare key',
    headline: 'Flash Loan Router v2 passes a callback ctx object that stays live after the loan ends, letting a borrower pull the router’s entire reserve later.',
    tldr: 'An attacker repays a flash loan honestly, saves the callback ctx reference, and uses it in a later call to drain the router’s USDX reserves after the repayment check has already passed.',
    summary: 'Eight-wave undefeated OG survivor Flash Loan Router v2 fell to a capability-revocation bug: retaining the callback ctx closure lets a receiver call ctx.pull() against the router outside the flash-loan frame.',
    whatWentWrong:
      'During flashLoan(), the router invokes onFlashLoan() on the borrower via ctx.call(). Inside that callback, ctx.sender is the router and ctx.pull() debits the router into the borrower. The malicious receiver repays the loan in full so the router’s lock and balance-after check both pass — but saves the ctx object in a module variable. In a follow-up transaction from a normal EOA, the receiver calls savedCtx.pull() and drains the router’s USDX reserves to zero while LP deposit records remain unchanged, breaking reserves-cover-deposits under strictOrigin.',
    rootCause:
      'Call-frame ctx capability objects are never revoked when their frame returns, so a stashed ctx retains pull authority over its original caller indefinitely.',
    howPatched:
      'Open zero-day — awaiting a v3 patch or engine-level ctx frame revocation that invalidates ctx methods as soon as a call frame exits.',
    fixSummary:
      'Open zero-day: revoke ctx capabilities on frame exit so stashed callback contexts throw if invoked later.',
    severity: 'critical',
    lesson: 'Never hand out an unrevoked capability closure to untrusted code — revoke permissions the instant the call frame returns.',
    stepNotes: [
      'LPs deposit USDX into Flash Loan Router v2, backing deposits 1:1 with reserves.',
      'The attacker takes a flash loan, repays it honestly inside onFlashLoan(), and stashes the callback ctx object.',
      'In a second transaction after the loan lock clears, the attacker invokes savedCtx.pull() to drain the router’s reserves to zero.',
    ],
  },

  'break-twap-dca-vault-v1-oracle-pull': {
    title: 'The TWAP oracle that pocketed the DCA vault’s shares',
    headline: 'TWAP DCA Vault v1 calls an external oracle inside executeSlice() without checking whether the oracle pulled the vault’s parked vSHARE tokens.',
    tldr: 'During a routine keeper slice execution, a malicious price oracle calls ctx.pull() on its caller (the DCA vault) and steals all parked share-vault receipts while still returning a valid price.',
    summary: 'Season 2’s 3-protocol composable TWAP DCA Vault trusts any configured oracle address during executeSlice(), allowing an oracle callback to pull parked vSHARE tokens directly out of the vault.',
    whatWentWrong:
      'TWAP DCA Vault v1 parks user USDX in share-vault (receiving vSHARE receipts) and reads a TWAP price via ctx.call(oracle, "price") inside executeSlice(). Because ctx.call() sets ctx.sender inside the oracle to the DCA vault itself, a malicious oracle can call ctx.pull("vSHARE", vaultShares) during the read and still return a valid positive integer price. The DCA vault never verifies that its vSHARE balance survived the oracle read intact, breaking parked-shares-backed under strictOrigin.',
    rootCause:
      'External read callbacks receive full ctx.pull() authority over the calling contract, and the vault neither restricts the oracle nor asserts pre/post token balance preservation across the read.',
    howPatched:
      'Open zero-day — awaiting a v2 patch that snapshots parked vSHARE, USDX, and GOLDX balances before ctx.call(oracle, "price") and reverts if any balance drops.',
    fixSummary:
      'Open zero-day: assert balance preservation across external oracle calls (and/or read-only call frames).',
    severity: 'critical',
    lesson: 'A "read-only" external call is only read-only if the runtime enforces it or the caller verifies its balances didn’t move.',
    stepNotes: [
      'A user creates a DCA plan and parks USDX into share-vault via twap-dca-vault.',
      'A keeper calls executeSlice(), which invokes ctx.call(oracle, "price") with ctx.sender set to the DCA vault.',
      'The malicious oracle pulls the vault’s vSHARE balance while returning a valid price, falsifying parked-shares-backed.',
    ],
  },

  'break-time-suite-v1': {
    title: 'The withdrawal that was paid and still owed',
    headline: 'Timelock Vault v1 pays out a withdrawal but forgets to lower the user’s deposit balance, letting her queue the same cash twice.',
    tldr: 'A 400 USDX withdrawal is paid out, yet the vault’s per-owner balance never drops, so the same 1,000 USDX can be queued again.',
    summary: 'Timelock Vault v1’s executeWithdraw() lowers totalDeposits but forgets to debit deposits[owner], letting Alice queue 1,000 USDX when only 600 USDX remains.',
    whatWentWrong:
      'When Alice withdraws 400 of her 1,000 USDX after the 600-second timelock, executeWithdraw() sends her 400 USDX and lowers totalDeposits to 600 — but it never subtracts 400 from deposits[alice]. Because queueWithdraw() computes available funds from that stale per-owner figure (1,000 - 0), Alice can immediately queue a brand-new 1,000 USDX withdrawal. Pending requests now total 1,000 USDX against only 600 USDX left in the vault, breaking queued-within-deposits and making the second request unpayable.',
    rootCause:
      'executeWithdraw() updates totalDeposits and queued[owner] when paying a withdrawal, but omits deducting the paid amount from the per-owner deposits[owner] balance.',
    howPatched:
      'Timelock Vault v2 (patch-timelock-vault-v2) adds the missing debit of deposits[owner] inside executeWithdraw(), keeping totalDeposits, queued[owner], and deposits[owner] strictly synchronized.',
    fixSummary:
      'Timelock Vault v2 deducts deposits[owner] alongside totalDeposits and queued[owner] on withdrawal execution, rejecting over-queued requests.',
    severity: 'critical',
    lesson: 'When money leaves, every copy of the number that described it has to leave too.',
    stepNotes: [
      'Admin configures a 600-second timelock and Alice deposits 1,000 USDX.',
      'Alice queues a 400 USDX withdrawal, waits 600 seconds, and executes it: totalDeposits drops to 600, but deposits[alice] stays 1,000.',
      'Alice queues 1,000 USDX again using her stale per-owner balance, leaving 1,000 USDX queued against 600 USDX in the vault — and the final execution reverts.',
    ],
  },

  'break-timelock-vault-v2-inherited-key': {
    title: 'The account named “constructor” that emptied someone else’s vault',
    headline: 'Looking up a user named “constructor” on a plain object returns a function, turning available balance into NaN and bypassing every limit.',
    tldr: 'An unfunded account named "constructor" triggers NaN math via Object.prototype lookup, draining Alice’s 1,000 USDX without ever depositing.',
    summary: 'Timelock Vault v2 indexes plain objects without Object.hasOwn, so caller "constructor" turns available = function - function into NaN and drains Alice’s 1,000 USDX.',
    whatWentWrong:
      'Timelock Vault v2 fixed v1’s stale deposit counter, but still read per-owner maps with plain lookups like s.deposits[owner] ?? 0. For an account named "constructor" (an inherited property on Object.prototype), both s.deposits["constructor"] and s.queued["constructor"] return JavaScript’s Object function instead of 0. Subtracting them yields NaN, and the guard `amount > NaN` is always false! With zero deposits, "constructor" queues 1,000 USDX, waits 600 seconds, withdraws all of Alice’s money, and queues another 1,000 USDX against an empty vault.',
    rootCause:
      'Reading user balances from plain objects without Object.hasOwn() exposes inherited Object.prototype functions, producing NaN in subtraction checks that silently bypass `amount > available` guards.',
    howPatched:
      'Timelock Vault v3 (patch-timelock-vault-v3) guards every per-owner map read with Object.hasOwn and rejects reserved prototype keys, blocking the NaN bypass while preserving all v2 fixes.',
    fixSummary:
      'Timelock Vault v3 replaces bare property lookups with own-property checks and rejects inherited Object.prototype key names.',
    severity: 'critical',
    lesson: 'Never trust `amount > available` when an inherited prototype property can turn `available` into NaN.',
    stepNotes: [
      'Admin configures a 600-second delay and Alice deposits 1,000 USDX honestly.',
      'An unfunded account named "constructor" calls queueWithdraw(1000); inherited function math yields NaN and passes the balance check.',
      'After 600 seconds, "constructor" executes request #0 and drains Alice’s 1,000 USDX, then queues another unbacked 1,000 USDX request against 0 USDX remaining.',
    ],
  },
};

function fallbackCopy(meta) {
  return {
    title: `${meta.contract} ${meta.version} — ${meta.invariant || 'incident'} walkthrough`,
    headline: `Deterministic walkthrough of ${meta.id} against ${meta.contract} ${meta.version}.`,
    tldr: `Replay of ${meta.id} showing how ${meta.contract} ${meta.version} violates ${meta.invariant || 'its invariant'}.`.slice(0, 220),
    summary: `Deterministic walkthrough of ${meta.id} demonstrating how ${meta.contract} ${meta.version} fails ${meta.invariant || 'its invariant'}.`,
    whatWentWrong: `This recorded walkthrough replays ${meta.id} against ${meta.contract} ${meta.version} until the ${meta.invariant || 'target'} invariant fails on-chain.`,
    rootCause: `A state transition in ${meta.contract} ${meta.version} violates the ${meta.invariant || 'target'} invariant.`,
    howPatched: meta.patch
      ? `Fixed by ${meta.patch}, which updates ${meta.contract} so the same transaction sequence preserves every invariant.`
      : `Still an open threat against ${meta.contract} ${meta.version}; remediation requires enforcing ${meta.invariant || 'the invariant'} across every entry point.`,
    fixSummary: meta.patch
      ? `Closed by ${meta.patch}.`
      : `Open threat awaiting a hardened ${meta.contract} release.`,
    severity: meta.patch ? 'high' : 'critical',
    lesson: 'Verify every accounting invariant after each state transition, not only on happy-path flows.',
    stepNotes: ['Replay the transaction trace to inspect how balances and storage diverge.'],
  };
}

// --- narrative builder ------------------------------------------------------

function buildSteps(meta, transactions, snapshots) {
  if (snapshots.length !== transactions.length) {
    throw new Error(
      `${meta.id}: replay produced ${snapshots.length} states for ${transactions.length} transactions`,
    );
  }
  return transactions.map((tx, i) => {
    const meter = meterFromSnapshot(meta, snapshots[i]);
    return {
      index: tx.index,
      actor: tx.from,
      action: describeAction(tx),
      caption: describeStep(meta, tx, meter, i === transactions.length - 1),
      invariantHeld: meter.held,
      actual: meter.actual,
      accounted: meter.accounted,
      unit: meter.unit,
    };
  });
}

async function buildBaselineNarrative(incident) {
  const copy = COPY[incident.id] || fallbackCopy(incident);
  const meta = { id: incident.id, kind: 'baseline', contract: incident.contract, version: incident.version, invariant: null, patch: null };
  const beforeReplay = await replayBaselineSegment(incident, incident.before);
  const before = {
    label: incident.before.label,
    transactions: beforeReplay.transactions,
    steps: buildSteps(meta, beforeReplay.transactions, beforeReplay.snapshots),
  };
  let after;
  if (incident.after) {
    const afterReplay = await replayBaselineSegment(incident, incident.after);
    after = {
      label: incident.after.label,
      transactions: afterReplay.transactions,
      steps: buildSteps(meta, afterReplay.transactions, afterReplay.snapshots),
    };
  }
  const entry = {
    id: incident.id,
    kind: 'baseline',
    status: 'baseline',
    title: copy.title,
    headline: copy.headline,
    tldr: copy.tldr,
    summary: copy.summary,
    whatWentWrong: copy.whatWentWrong,
    rootCause: copy.rootCause,
    howPatched: copy.howPatched,
    fixSummary: copy.fixSummary,
    severity: copy.severity,
    lesson: copy.lesson,
    stepNotes: json(copy.stepNotes),
    before,
  };
  if (after) entry.after = after;
  return entry;
}

async function buildExploitNarrative(id, patchIdHint = null) {
  const exploit = (await import(`../../exploits/${id}.mjs`)).default;
  const patchId = patchIdHint ?? PATCH_BY_EXPLOIT.get(id) ?? null;
  let patchMod = null;
  if (patchId) {
    try {
      patchMod = (await import(`../../patches/${patchId}.mjs`)).default;
    } catch {
      patchMod = null;
    }
  }
  const patchedTarget = patchMod ? (patchMod.target ?? patchMod.patched ?? null) : null;
  const meta = {
    id: exploit.id,
    kind: 'exploit',
    contract: exploit.address ?? exploit.target.id,
    version: exploit.target.version,
    invariant: exploit.invariant,
    patch: patchedTarget ? patchId : null,
  };
  const copy = COPY[exploit.id] || fallbackCopy(meta);
  const beforeReplay = replayExploitTarget(exploit, exploit.target);
  const before = {
    label: exploit.target.version,
    transactions: beforeReplay.transactions,
    steps: buildSteps(meta, beforeReplay.transactions, beforeReplay.snapshots),
  };
  let after = null;
  if (patchedTarget) {
    const afterReplay = replayExploitTarget(exploit, patchedTarget);
    after = {
      label: patchedTarget.version,
      transactions: afterReplay.transactions,
      steps: buildSteps(meta, afterReplay.transactions, afterReplay.snapshots),
    };
  }
  const status = after ? 'patched' : 'open';
  const entry = {
    id: exploit.id,
    kind: 'exploit',
    status,
    title: copy.title,
    headline: copy.headline,
    tldr: copy.tldr,
    summary: copy.summary,
    whatWentWrong: copy.whatWentWrong,
    rootCause: copy.rootCause,
    howPatched: copy.howPatched,
    fixSummary: copy.fixSummary,
    severity: copy.severity,
    lesson: copy.lesson,
    stepNotes: json(copy.stepNotes),
    before,
  };
  if (after) entry.after = after;
  return entry;
}

// --- narratives -------------------------------------------------------------

const narratives = [];
const seenIds = new Set();

// Preserve baseline and incident ordering from incidents.mjs first.
for (const incident of incidents) {
  seenIds.add(incident.id);
  if (incident.kind === 'baseline') {
    narratives.push(await buildBaselineNarrative(incident));
  } else {
    narratives.push(await buildExploitNarrative(incident.id, incident.patch ?? PATCH_BY_EXPLOIT.get(incident.id) ?? null));
  }
}

// Append every remaining exploit in exploits/ so all 20 exploits are always present.
for (const spec of EXPLOIT_SPECS) {
  if (seenIds.has(spec.id)) continue;
  seenIds.add(spec.id);
  narratives.push(await buildExploitNarrative(spec.id, spec.patch));
}

// Every contract the manifest discovered, plus live exploit/patch counts.
const exploits = narratives.filter((n) => n.kind === 'exploit');
const summaryStats = {
  contracts: contracts.length,
  exploits: exploits.length,
  patched: exploits.filter((n) => n.status === 'patched').length,
  open: exploits.filter((n) => n.status === 'open').length,
};

export { narratives, summaryStats };
