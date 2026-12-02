// Flash-Loan Router v2: same single-transaction flash-loan semantics as v1,
// hardened against the break-flash-loan-router-v1 regression.
//
// The v1 hole: the router only verified repayment by comparing its own USDX
// balance before and after the receiver callback. A receiver could hand the
// borrowed principal straight back as a *new deposit* from inside
// onFlashLoan: the balance check passed (the principal was home), but
// deposit() credited that same principal to storage.deposits a second time,
// so the router ended up owing twice the liquidity it actually held and
// 'reserves-cover-deposits' failed.
//
// v2 closes it with a reentrancy guard plus a self-deposit guard:
//  - deposit() refuses while a flash loan is in flight (storage.locked), so
//    borrowed funds can never be re-credited as fresh deposits mid-loan.
//  - deposit() refuses when the caller is the router itself: pull() would
//    move USDX from the router to the router (net zero) while deposits
//    grows, breaking the same invariant.
// Legitimate top-level deposits and repaid flash loans are unchanged.

export const id = 'flash-loan-router';
export const version = 'v2';

// Fee is 9 basis points, integer math: floor(amount * 9 / 10000).
export const FEE_BPS = 9;

export const contract = {
  deposit(ctx, amount) {
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new Error('deposit amount must be a positive integer');
    }
    if (ctx.storage.locked) {
      throw new Error('deposit blocked during flash loan');
    }
    if (ctx.sender === ctx.self) {
      throw new Error('router cannot deposit to itself');
    }
    ctx.pull('USDX', amount);
    ctx.storage.deposits = (ctx.storage.deposits ?? 0) + amount;
  },

  flashLoan(ctx, receiver, amount) {
    if (!Number.isInteger(amount) || amount <= 0) {
      throw new Error('flash loan amount must be a positive integer');
    }
    if (ctx.storage.locked) {
      throw new Error('flash loan already in progress');
    }
    const fee = Math.floor((amount * FEE_BPS) / 10000);
    const before = ctx.balanceOf(ctx.self, 'USDX');
    ctx.storage.locked = true;
    try {
      ctx.transfer(receiver, 'USDX', amount);
      ctx.call(receiver, 'onFlashLoan', amount, fee);
    } finally {
      ctx.storage.locked = false;
    }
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
