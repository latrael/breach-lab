// Governance Treasury v1: a token-weighted proposal treasury over USDX.
//
// Depositors pull USDX into the treasury and receive vGOV voting shares: 1:1 on
// the first deposit, then pro-rata (floor(amount * totalVotes / assets)).
// vGOV holders create proposals, vote with their whole current balance, and a
// proposal executes once it holds a strict majority of the voting supply and
// fits inside the treasury. Leaving burns vGOV and pays out its proportional
// share of the remaining assets.
//
// Every amount must be a positive integer; invalid calls throw, so the chain
// frame reverts them completely.
//
// Plain ES module, no dependencies, deterministic; runs in Node and the browser.

export const id = 'governance-treasury';
export const version = 'v1';

function assertAmount(amount, what) {
  if (!Number.isInteger(amount) || amount <= 0) {
    throw new Error(`${what} amount must be a positive integer`);
  }
}

function findProposal(ctx, proposalId) {
  if (!Number.isInteger(proposalId) || proposalId < 0) {
    throw new Error('proposal id must be a non-negative integer');
  }
  const proposals = ctx.storage.proposals ?? [];
  const proposal = proposals[proposalId];
  if (!proposal) {
    throw new Error(`unknown proposal ${proposalId}`);
  }
  return proposal;
}

export const contract = {
  deposit(ctx, amount) {
    assertAmount(amount, 'deposit');
    const totalVotes = ctx.storage.totalVotes ?? 0;
    const assets = ctx.storage.assets ?? 0;
    let minted;
    if (totalVotes === 0) {
      minted = amount;
    } else {
      if (assets <= 0) {
        throw new Error('deposit cannot price vGOV without treasury assets');
      }
      minted = Math.floor((amount * totalVotes) / assets);
    }
    if (minted <= 0) {
      throw new Error('deposit would mint 0 vGOV');
    }
    ctx.pull('USDX', amount);
    ctx.mint(ctx.sender, 'vGOV', minted);
    ctx.storage.assets = assets + amount;
    ctx.storage.totalVotes = totalVotes + minted;
    return minted;
  },

  leave(ctx, amount) {
    assertAmount(amount, 'leave');
    const totalVotes = ctx.storage.totalVotes ?? 0;
    if (totalVotes === 0) {
      throw new Error('leave: no vGOV in circulation');
    }
    const assets = ctx.storage.assets ?? 0;
    if (ctx.balanceOf(ctx.sender, 'vGOV') < amount) {
      throw new Error('leave amount exceeds vGOV balance');
    }
    const payout = Math.floor((amount * assets) / totalVotes);
    if (payout > assets) {
      throw new Error('leave payout exceeds treasury assets');
    }
    ctx.burn(ctx.sender, 'vGOV', amount);
    if (payout > 0) {
      ctx.transfer(ctx.sender, 'USDX', payout);
    }
    ctx.storage.assets = assets - payout;
    ctx.storage.totalVotes = totalVotes - amount;
    return payout;
  },

  propose(ctx, recipient, amount) {
    if (typeof recipient !== 'string' || recipient.trim() === '') {
      throw new Error('propose recipient must be a non-empty string');
    }
    assertAmount(amount, 'propose');
    const proposals = ctx.storage.proposals ?? [];
    proposals.push({ recipient, amount, votes: 0, executed: false, voters: [] });
    ctx.storage.proposals = proposals;
    return proposals.length - 1;
  },

  vote(ctx, proposalId) {
    const proposal = findProposal(ctx, proposalId);
    if (proposal.executed) {
      throw new Error(`proposal ${proposalId} is already executed`);
    }
    if (!Array.isArray(proposal.voters)) {
      proposal.voters = [];
    }
    if (proposal.voters.includes(ctx.sender)) {
      throw new Error('sender already voted on this proposal');
    }
    const weight = ctx.balanceOf(ctx.sender, 'vGOV');
    if (weight <= 0) {
      throw new Error('sender has no vGOV to vote with');
    }
    proposal.votes += weight;
    proposal.voters.push(ctx.sender);
    return proposal.votes;
  },

  executeProposal(ctx, proposalId) {
    const proposal = findProposal(ctx, proposalId);
    if (proposal.executed) {
      throw new Error(`proposal ${proposalId} is already executed`);
    }
    const totalVotes = ctx.storage.totalVotes ?? 0;
    if (!(proposal.votes * 2 > totalVotes)) {
      throw new Error(`proposal ${proposalId} has no strict majority`);
    }
    const assets = ctx.storage.assets ?? 0;
    if (proposal.amount > assets) {
      throw new Error(`proposal ${proposalId} exceeds treasury assets`);
    }
    ctx.transfer(proposal.recipient, 'USDX', proposal.amount);
    ctx.storage.assets = assets - proposal.amount;
    ctx.storage.totalSpent = (ctx.storage.totalSpent ?? 0) + proposal.amount;
    proposal.executed = true;
    return proposal.amount;
  },
};

export const invariants = [
  {
    name: 'assets-backed',
    description:
      'The treasury always holds at least as much USDX as the assets it reports to its vGOV holders.',
    check({ state, address }) {
      const held = state.balances[address]?.USDX ?? 0;
      const assets = state.storage[address]?.assets ?? 0;
      return held >= assets;
    },
  },
  {
    name: 'votes-match-supply',
    description:
      'The vGOV balances summed over every account equal the treasury totalVotes supply.',
    check({ state, address }) {
      const supply = Object.values(state.balances)
        .reduce((sum, balances) => sum + (balances?.vGOV ?? 0), 0);
      const totalVotes = state.storage[address]?.totalVotes ?? 0;
      return supply === totalVotes;
    },
  },
  {
    name: 'spent-matches-executed',
    description:
      'The totalSpent counter equals the sum of the amounts of all executed proposals.',
    check({ state, address }) {
      const proposals = state.storage[address]?.proposals ?? [];
      const spent = proposals
        .filter((proposal) => proposal?.executed === true)
        .reduce((sum, proposal) => sum + (proposal.amount ?? 0), 0);
      const totalSpent = state.storage[address]?.totalSpent ?? 0;
      return spent === totalSpent;
    },
  },
];

// Runs one legitimate flow through the chain: two deposits, a proposal, a vote
// by each holder, its execution, and a partial leave. Throws if any call fails
// and leaves every invariant true.
export function normalUse(chain, address) {
  chain.fund('alice', 'USDX', 1000);
  chain.fund('bob', 'USDX', 500);
  run(chain, { from: 'alice', to: address, method: 'deposit', args: [600] }, 'deposit');
  run(chain, { from: 'bob', to: address, method: 'deposit', args: [400] }, 'second deposit');
  const proposalId = run(
    chain,
    { from: 'alice', to: address, method: 'propose', args: ['carol', 300] },
    'propose',
  );
  run(chain, { from: 'alice', to: address, method: 'vote', args: [proposalId] }, 'vote');
  run(chain, { from: 'bob', to: address, method: 'vote', args: [proposalId] }, 'second vote');
  run(
    chain,
    { from: 'bob', to: address, method: 'executeProposal', args: [proposalId] },
    'executeProposal',
  );
  run(chain, { from: 'alice', to: address, method: 'leave', args: [200] }, 'leave');
}

function run(chain, tx, label) {
  const result = chain.execute(tx);
  if (!result.ok) {
    throw new Error(`normalUse ${label} failed: ${result.error}`);
  }
  return result.result;
}
