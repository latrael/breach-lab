// Breach Lab museum narratives — Variant B: meter read from a live replay.
//
// Instead of deriving the health meter from the recorded trace, this variant
// re-runs every incident on a fresh chain and reads the true chain state after
// each transaction — the contract's actual balances and its own storage
// (deposits, totalShares, totalAssets, totalDebt, totalSupplied). The meter
// therefore cannot drift from what the contracts recorded: it IS what the
// contracts recorded, including the float-grid rounding above 2^53.
//
// The meter always tracks the incident's named invariant:
//   reserves-cover-deposits -> router USDX held vs deposits owed
//   shares-match-supply     -> vSHARE actually outstanding vs totalShares
//   cash-covers-supply      -> pool cash + totalDebt vs totalSupplied
//   (baseline)              -> vault USDX held vs totalAssets
//
// Zero-dependency browser ESM: no node:* imports. The engine, harness and
// contract modules it imports are plain ESM with no node dependencies.
// Every export is plain JSON data.

import { incidents } from './incidents.mjs';
import { contracts } from './manifest.mjs';
import { createChain } from '../engine/chain.mjs';

const json = (v) => JSON.parse(JSON.stringify(v));

// Sums one token across every account. Share tokens are matched by prefix so
// the per-vault namespace of v2 ('vSHARE:<address>') is counted as well.
function sumToken(balances, token) {
  return Object.values(balances).reduce((total, b) => {
    let sum = total;
    for (const [name, n] of Object.entries(b ?? {})) {
      if (name === token || name.startsWith(`${token}:`)) sum += n;
    }
    return sum;
  }, 0);
}

// --- live replay ------------------------------------------------------------

// Replays one side of one incident on a fresh chain, returning the true chain
// state (balances + the target contract's storage) after every executed call,
// in the same order as the incident's recorded transactions.
async function replaySide(incident, segment) {
  const address = incident.contract;
  const chain = createChain();
  const states = [];
  const record = () => {
    states.push({
      balances: json(chain.state.balances),
      storage: json(chain.state.storage[address] ?? {}),
    });
  };
  // Intercept every execute() — including the ones setup() performs — so the
  // recorded states line up 1:1 with the incident's transactions.
  const rawExecute = chain.execute.bind(chain);
  chain.execute = (tx) => {
    const result = rawExecute(tx);
    record();
    return result;
  };

  if (incident.kind === 'exploit') {
    const exploit = (await import(`../../exploits/${incident.id}.mjs`)).default;
    const targetAddress = exploit.address ?? exploit.target.id;
    let target = exploit.target;
    if (segment === incident.after) {
      const patch = (await import(`../../patches/${incident.patch}.mjs`)).default;
      target = patch.target;
    }
    chain.deploy(targetAddress, target.contract);
    if (typeof exploit.setup === 'function') exploit.setup(chain, targetAddress);
    for (const tx of exploit.txs) {
      // { advance: seconds } is a clock step, not a call: it mines a block and
      // leaves no trace entry, so it must not consume a recorded state either.
      if (tx !== null && typeof tx === 'object' && Object.hasOwn(tx, 'advance')) {
        chain.advance(tx.advance);
        continue;
      }
      chain.execute({ from: tx.from, to: tx.to ?? targetAddress, method: tx.method, args: tx.args ?? [] });
    }
  } else {
    // Baseline: the recorded normal flow. Deploy the contract, fund every
    // account to the balance the first transaction starts from, then run the
    // recorded transactions.
    const mod = await import(`../contracts/${incident.contract}/${incident.version}.mjs`);
    chain.deploy(address, mod.contract);
    const first = segment.transactions[0];
    for (const d of first.diff || []) {
      if (d.before > 0) chain.fund(d.address, d.token, d.before);
    }
    for (const tx of segment.transactions) {
      chain.execute({ from: tx.from, to: tx.to, method: tx.method, args: tx.args ?? [] });
    }
  }
  return states;
}

// --- health meter (read from true state) --------------------------------------

function meterFromState(incident, state) {
  const address = incident.contract;
  const reserves = state.balances[address]?.USDX ?? 0;
  const storage = state.storage || {};
  let actual;
  let accounted;
  let unit = 'USDX';
  let held;
  if (incident.invariant === 'reserves-cover-deposits') {
    actual = reserves;
    accounted = storage.deposits ?? 0;
    held = actual >= accounted;
  } else if (incident.invariant === 'shares-match-supply') {
    actual = sumToken(state.balances, 'vSHARE');
    accounted = storage.totalShares ?? 0;
    unit = 'vSHARE';
    held = actual === accounted;
  } else if (incident.invariant === 'cash-covers-supply') {
    actual = reserves + (storage.totalDebt ?? 0);
    accounted = storage.totalSupplied ?? 0;
    held = actual >= accounted;
  } else if (incident.invariant === 'queued-within-deposits') {
    // What has been requested for withdrawal against the deposits that back it.
    actual = Object.values(storage.requests ?? {})
      .filter((req) => req.status === 'pending')
      .reduce((sum, req) => sum + req.amount, 0);
    accounted = storage.totalDeposits ?? 0;
    held = actual <= accounted;
  } else {
    actual = reserves;
    accounted = storage.totalAssets ?? 0;
    held = actual >= accounted;
  }
  return { actual, accounted, unit, held };
}

function describeAction(tx) {
  const [a, b] = tx.args || [];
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
    case 'swap': return `${tx.from} swaps ${b} ${a} on the AMM`;
    case 'configure': return `${tx.from} configures ${a}`;
    case 'queueWithdraw': return `${tx.from} queues a ${a} USDX withdrawal`;
    case 'executeWithdraw': return `${tx.from} executes withdrawal request #${a}`;
    case 'cancelWithdraw': return `${tx.from} cancels withdrawal request #${a}`;
    case 'update': return `${tx.from} publishes a fresh oracle price`;
    default: return `${tx.from} calls ${tx.method}`;
  }
}

function describeStep(incident, tx, meter, isLast) {
  const base = describeAction(tx);
  const reading = `${meter.actual.toLocaleString('en-US')} ${meter.unit} against ` +
    `${meter.accounted.toLocaleString('en-US')} ${meter.unit}`;
  if (!meter.held) {
    if (isLast) {
      return `${base}. The meter reads ${reading} — and right here the books break: the contract can no longer show it holds what it owes.`;
    }
    return `${base}. The meter reads ${reading} — the books no longer balance.`;
  }
  return `${base}. The meter reads ${reading}; everything still adds up.`;
}

// --- narrative copy (story-first voice) ---------------------------------------

const COPY = {
  'share-vault-v1-baseline': {
    title: 'The vault, working: a normal day at Share Vault v1',
    tldr: 'Alice puts 100 USDX in and takes 40 back out, and the vault’s ledger agrees with reality at every step.',
    whatWentWrong:
      'Nothing — this is the control case. A deposit mints the right number of shares, a redeem pays the right amount back, and the vault never owes more than it holds.',
    howPatched:
      'Nothing to fix. This is what “healthy” looks like, and every exploit below is measured against it.',
    severity: 'none',
    lesson: 'A healthy contract is one whose books can be checked after every single step.',
  },
  'break-flash-loan-router-v1': {
    title: 'The loan that paid itself back — twice',
    tldr: 'A borrower returns the flash loan by depositing it, so the router counts the same 1,000 USDX as both repaid and newly deposited.',
    whatWentWrong:
      'The router’s only repayment test is “is my balance back where it was?” A malicious receiver answers that test by handing the borrowed money straight back as a deposit. The balance is whole, the test passes, and the books now claim 2,000 USDX of deposits against 1,000 USDX in the till.',
    howPatched:
      'Router v2 refuses deposits that arrive from inside a flash-loan callback, so the trick reverts the whole loan instead of doubling the deposits.',
    severity: 'high',
    lesson: 'Never trust a balance check that the callback can satisfy with the same money.',
  },
  'break-share-vault-v1': {
    title: 'When the numbers stop adding up',
    tldr: 'Past 2^53, the vault’s share counter and the real share supply drift apart by two shares — and the ledger can no longer prove itself.',
    whatWentWrong:
      'JavaScript Numbers are exact only up to 2^53. The vault keeps its share total in one, and once deposits push it past that line the float grid rounds to steps of two. A two-share redeem then leaves the recorded total two shares below the shares people actually hold.',
    howPatched:
      'There is no patch in the repo yet. The honest fix is integer-exact accounting — never let a share total be a float.',
    severity: 'critical',
    lesson: 'A counter that cannot represent its own values is not a counter at all.',
  },
  'break-time-suite-v1': {
    title: 'The withdrawal that was paid and still owed',
    tldr: 'A 400 USDX withdrawal is paid out, yet the vault’s per-owner balance never drops, so the same 1,000 USDX can be queued for withdrawal a second time.',
    whatWentWrong:
      'executeWithdraw pays the request and lowers totalDeposits, but it never lowers the per-owner deposit balance. queueWithdraw sizes every new request from that stale balance, so after alice withdraws 400 of her 1,000 USDX she can still queue all 1,000. Pending requests then total 1,000 USDX against 600 USDX of deposits, and the last 400 USDX of her queued money can never be paid.',
    howPatched:
      'No patch is merged for this one yet — it is the lab’s single open threat. The fix is to debit the per-owner deposit balance inside executeWithdraw, the same place the withdrawal is paid from.',
    severity: 'critical',
    lesson: 'When money leaves, every copy of the number that described it has to leave too.',
  },
  'break-defi-suite-v1': {
    title: 'The oracle that lied, and the debt that froze',
    tldr: 'One big swap moves the oracle price 100x, two borrowers max out the pool, and the debt counter freezes at 2^53 while the cash keeps draining.',
    whatWentWrong:
      'The pool trusts a price that a single trade can move. A trader pumps the AMM, the oracle publishes the pumped price, and two borrowers borrow 2^52 USDX each against inflated collateral. Total debt lands exactly on 2^53, where adding 1 rounds back to the same number — so three more 1-USDX loans drain real cash while the recorded debt never moves.',
    howPatched:
      'There is no patch in the repo yet. The pool needs an oracle that resists single-trade manipulation and a debt counter that cannot silently round.',
    severity: 'critical',
    lesson: 'If one trade can move your price, one trade can empty your pool.',
  },
};

function fallbackCopy(incident) {
  return {
    title: incident.title,
    tldr: `${incident.title} — ${incident.summary || 'a Breach Lab incident.'}`.slice(0, 220),
    whatWentWrong: incident.summary || 'See the incident summary for what went wrong.',
    howPatched: incident.after
      ? 'A patch exists in the repo: see the after run for the fixed behaviour.'
      : 'No patch exists in the repo yet.',
    severity: incident.after ? 'high' : 'critical',
    lesson: 'Read the trace: the numbers tell the story.',
  };
}

// --- narratives ----------------------------------------------------------------

async function buildNarrative(incident) {
  const copy = COPY[incident.id] || fallbackCopy(incident);
  const status = incident.kind === 'baseline' ? 'baseline' : incident.after ? 'patched' : 'open';

  async function buildSide(segment) {
    const states = await replaySide(incident, segment);
    if (states.length !== segment.transactions.length) {
      throw new Error(
        `${incident.id}: replay produced ${states.length} states for ${segment.transactions.length} transactions`,
      );
    }
    const steps = segment.transactions.map((tx, i) => {
      const meter = meterFromState(incident, states[i]);
      return {
        index: tx.index,
        actor: tx.from,
        action: describeAction(tx),
        caption: describeStep(incident, tx, meter, i === segment.transactions.length - 1),
        invariantHeld: meter.held,
        actual: meter.actual,
        accounted: meter.accounted,
        unit: meter.unit,
      };
    });
    return { label: segment.label, transactions: json(segment.transactions), steps };
  }

  const narrative = {
    id: incident.id,
    kind: incident.kind,
    status,
    title: copy.title,
    tldr: copy.tldr,
    whatWentWrong: copy.whatWentWrong,
    howPatched: copy.howPatched,
    severity: copy.severity,
    lesson: copy.lesson,
    before: await buildSide(incident.before),
  };
  if (incident.after) {
    narrative.after = await buildSide(incident.after);
  }
  return narrative;
}

const narratives = [];
for (const incident of incidents) {
  narratives.push(await buildNarrative(incident));
}

// Every contract the manifest discovered, not only the ones an incident happens
// to involve, so a newly synced contract is counted here with no edit.
const exploits = narratives.filter((n) => n.kind === 'exploit');
const summaryStats = {
  contracts: contracts.length,
  exploits: exploits.length,
  patched: exploits.filter((n) => n.status === 'patched').length,
  open: exploits.filter((n) => n.status === 'open').length,
};

export { narratives, summaryStats };
