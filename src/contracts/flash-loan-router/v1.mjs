// Flash-Loan Router v1: lends USDX within a single transaction to a callback
// receiver contract and verifies repayment plus an integer fee before the
// transaction finishes. Deterministic, plain ESM, no dependencies.
//
// The router holds liquidity from deposits and lends it out for exactly one
// call frame: the receiver must return the principal plus fee inside its
// onFlashLoan callback, otherwise the whole transaction reverts.

export const id = 'flash-loan-router';
export const version = 'v1';

// Fee is 9 basis points, integer math: floor(amount * 9 / 10000).
export const FEE_BPS = 9;

export const contract = {
  deposit(ctx, amount) {
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new Error('deposit amount must be a positive integer');
    }
    ctx.pull('USDX', amount);
    ctx.storage.deposits = (ctx.storage.deposits ?? 0) + amount;
  },

  flashLoan(ctx, receiver, amount) {
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new Error('flash loan amount must be a positive integer');
    }
    const fee = Math.floor((amount * FEE_BPS) / 10000);
    const before = ctx.balanceOf(ctx.self, 'USDX');
    ctx.transfer(receiver, 'USDX', amount);
    ctx.call(receiver, 'onFlashLoan', amount, fee);
    if (ctx.balanceOf(ctx.self, 'USDX') < before + fee) {
      throw new Error('flash loan not repaid with fee');
    }
    return fee;
  },
};

export const invariants = [
  {
    name: 'reserves-cover-deposits',
    description:
      'The router always holds at least as much USDX as the total deposits it owes to liquidity providers.',
    check({ state, address }) {
      const reserves = state.balances[address]?.USDX ?? 0;
      const deposits = state.storage[address]?.deposits ?? 0;
      return reserves >= deposits;
    },
  },
];

// Runs one legitimate flow on a chain where the router is already deployed:
// deposits liquidity, then takes a repaid flash loan through chain.execute
// with a receiver deployed for this run. Throws if any call fails.
export function normalUse(chain, address) {
  chain.fund('lp', 'USDX', 100000);
  chain.fund('receiver', 'USDX', 1000);
  chain.deploy('receiver', {
    onFlashLoan(ctx, amount, fee) {
      ctx.transfer(ctx.sender, 'USDX', amount + fee);
    },
  });
  const dep = chain.execute({ from: 'lp', to: address, method: 'deposit', args: [100000] });
  if (!dep.ok) throw new Error(`normalUse deposit failed: ${dep.error}`);
  const loan = chain.execute({
    from: 'alice',
    to: address,
    method: 'flashLoan',
    args: ['receiver', 50000],
  });
  if (!loan.ok) throw new Error(`normalUse flash loan failed: ${loan.error}`);
  if (loan.result !== 45) throw new Error(`normalUse unexpected fee: ${loan.result}`);
}
