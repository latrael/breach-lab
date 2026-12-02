// Governance Treasury v2: v1's token-weighted USDX treasury with exact
// safe-integer accounting and vGOV voting shares scoped to each treasury.

export const id = 'governance-treasury';
export const version = 'v2';

const MAX = BigInt(Number.MAX_SAFE_INTEGER);

export const contract = {
  deposit(ctx, amount) {
    positive(amount, 'deposit');
    const totalVotes = nonNegative(ctx.storage.totalVotes ?? 0, 'totalVotes');
    const assets = nonNegative(ctx.storage.assets ?? 0, 'assets');
    let minted;
    if (totalVotes === 0) {
      minted = amount;
    } else {
      if (assets <= 0) throw new Error('deposit cannot price vGOV without treasury assets');
      minted = toSafe((BigInt(amount) * BigInt(totalVotes)) / BigInt(assets), 'vGOV minted');
    }
    if (minted <= 0) throw new Error('deposit would mint 0 vGOV');
    safeAdd(assets, amount);
    safeAdd(totalVotes, minted);
    ctx.pull('USDX', amount);
    ctx.mint(ctx.sender, voteToken(ctx.self), minted);
    ctx.storage.assets = assets + amount;
    ctx.storage.totalVotes = totalVotes + minted;
    return minted;
  },

  leave(ctx, amount) {
    positive(amount, 'leave');
    const totalVotes = nonNegative(ctx.storage.totalVotes ?? 0, 'totalVotes');
    if (totalVotes === 0) throw new Error('leave: no vGOV in circulation');
    const assets = nonNegative(ctx.storage.assets ?? 0, 'assets');
    const token = voteToken(ctx.self);
    if (ctx.balanceOf(ctx.sender, token) < amount) throw new Error('leave amount exceeds vGOV balance');
    const payout = toSafe((BigInt(amount) * BigInt(assets)) / BigInt(totalVotes), 'leave payout');
    if (payout > assets) throw new Error('leave payout exceeds treasury assets');
    ctx.burn(ctx.sender, token, amount);
    if (payout > 0) ctx.transfer(ctx.sender, 'USDX', payout);
    ctx.storage.assets = assets - payout;
    ctx.storage.totalVotes = totalVotes - amount;
    return payout;
  },

  propose(ctx, recipient, amount) {
    if (typeof recipient !== 'string' || recipient.trim() === '') throw new Error('propose recipient must be a non-empty string');
    positive(amount, 'propose');
    const proposals = ctx.storage.proposals ?? [];
    proposals.push({ recipient, amount, votes: 0, executed: false, voters: [] });
    ctx.storage.proposals = proposals;
    return proposals.length - 1;
  },

  vote(ctx, proposalId) {
    const proposal = findProposal(ctx, proposalId);
    if (proposal.executed) throw new Error(`proposal ${proposalId} is already executed`);
    if (!Array.isArray(proposal.voters)) proposal.voters = [];
    if (proposal.voters.includes(ctx.sender)) throw new Error('sender already voted on this proposal');
    const weight = ctx.balanceOf(ctx.sender, voteToken(ctx.self));
    if (!Number.isSafeInteger(weight) || weight <= 0) throw new Error('sender has no vGOV to vote with');
    proposal.votes = safeAdd(proposal.votes ?? 0, weight);
    proposal.voters.push(ctx.sender);
    return proposal.votes;
  },

  executeProposal(ctx, proposalId) {
    const proposal = findProposal(ctx, proposalId);
    if (proposal.executed) throw new Error(`proposal ${proposalId} is already executed`);
    const totalVotes = nonNegative(ctx.storage.totalVotes ?? 0, 'totalVotes');
    if (!(BigInt(proposal.votes ?? 0) * 2n > BigInt(totalVotes))) {
      throw new Error(`proposal ${proposalId} has no strict majority`);
    }
    const assets = nonNegative(ctx.storage.assets ?? 0, 'assets');
    const amount = nonNegative(proposal.amount, 'proposal amount');
    if (amount > assets) throw new Error(`proposal ${proposalId} exceeds treasury assets`);
    const nextSpent = safeAdd(ctx.storage.totalSpent ?? 0, amount);
    ctx.transfer(proposal.recipient, 'USDX', amount);
    ctx.storage.assets = assets - amount;
    ctx.storage.totalSpent = nextSpent;
    proposal.executed = true;
    return amount;
  },
};

export const invariants = [
  {
    name: 'assets-backed',
    description: 'The treasury holds at least as much USDX as the assets it reports to its vGOV holders.',
    check({ state, address }) {
      const held = own(own(state.balances, address), 'USDX') ?? 0;
      const assets = own(own(state.storage, address), 'assets') ?? 0;
      return BigInt(held) >= BigInt(assets);
    },
  },
  {
    name: 'votes-match-supply',
    description: 'Scoped vGOV balances across every account equal the treasury totalVotes supply.',
    check({ state, address }) {
      const token = voteToken(address);
      const supply = Object.values(state.balances)
        .reduce((sum, balances) => sum + BigInt(balances?.[token] ?? 0), 0n);
      const totalVotes = own(own(state.storage, address), 'totalVotes') ?? 0;
      return supply === BigInt(totalVotes);
    },
  },
  {
    name: 'spent-matches-executed',
    description: 'The totalSpent counter equals the sum of the amounts of all executed proposals.',
    check({ state, address }) {
      const proposals = own(own(state.storage, address), 'proposals') ?? [];
      const spent = proposals
        .filter((proposal) => proposal?.executed === true)
        .reduce((sum, proposal) => sum + BigInt(proposal.amount ?? 0), 0n);
      const totalSpent = own(own(state.storage, address), 'totalSpent') ?? 0;
      return spent === BigInt(totalSpent);
    },
  },
];

export function normalUse(chain, address) {
  chain.fund('alice', 'USDX', 1000);
  chain.fund('bob', 'USDX', 500);
  run(chain, address, 'alice', 'deposit', 600);
  run(chain, address, 'bob', 'deposit', 400);
  const proposalId = run(chain, address, 'alice', 'propose', 'carol', 300);
  run(chain, address, 'alice', 'vote', proposalId);
  run(chain, address, 'bob', 'vote', proposalId);
  run(chain, address, 'bob', 'executeProposal', proposalId);
  run(chain, address, 'alice', 'leave', 200);
}

function findProposal(ctx, proposalId) {
  if (!Number.isInteger(proposalId) || proposalId < 0) throw new Error('proposal id must be a non-negative integer');
  const proposals = ctx.storage.proposals ?? [];
  const proposal = proposals[proposalId];
  if (!proposal) throw new Error(`unknown proposal ${proposalId}`);
  return proposal;
}

function run(chain, to, from, method, ...args) {
  const r = chain.execute({ from, to, method, args });
  if (!r.ok) throw new Error(`normalUse ${method} failed: ${r.error}`);
  return r.result;
}

function positive(n, label) {
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${label} amount must be a positive safe integer`);
}

function nonNegative(n, label) {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`${label} must be a non-negative safe integer`);
  return n;
}

function safeAdd(a, b) {
  const next = BigInt(a) + BigInt(b);
  if (next < 0n || next > MAX) throw new Error('amount exceeds safe integer range');
  return Number(next);
}

function toSafe(n, label) {
  if (n < 0n || n > MAX) throw new Error(`${label} exceeds safe integer range`);
  return Number(n);
}

function voteToken(address) {
  return `vGOV:${address}`;
}

const own = (obj, key) => (obj != null && Object.hasOwn(obj, key) ? obj[key] : undefined);
