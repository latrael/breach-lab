// Flash-Loan Router v3: same single-transaction flash-loan semantics as v2,
// hardened against the break-flash-loan-router-v2 captured-ctx pull.
//
// The v2 hole: the router's lock and repayment check only covered the
// callback frame. A receiver could retain the callback ctx object after
// repaying in full; that captured ctx still carried sender=router and
// self=receiver, so a later pull through it debited the router and credited
// the receiver after the loan had ended, draining reserves while deposits
// still recorded the LP funds ('reserves-cover-deposits' failed).
//
// v3 closes it on two layers:
//  - export const strictCtx = true: the engine revokes every call-frame ctx
//    when its frame exits (revokeCtxOnExit), so a ctx captured inside
//    onFlashLoan is dead by the time the loan returns — any later pull,
//    transfer, or call through it throws.
//  - export const strictOrigin = true: top-level transactions must originate
//    from an externally owned account, not from another contract.
//  - Tightened receiver/callback accounting: the router records the exact
//    amount owed (principal + fee) before the callback, rejects a loan to
//    itself, and after the callback requires the router balance to cover the
//    pre-loan balance plus the fee with the loan marked settled exactly once.
//
// v2's guards are preserved unchanged: deposit() refuses while a flash loan
// is in flight (storage.locked) and refuses when the caller is the router
// itself. Legitimate top-level deposits and repaid flash loans are unchanged.

export const id = 'flash-loan-router';
export const version = 'v3';

export const strictOrigin = true;
export const strictCtx = true;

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
    if (receiver === ctx.self) {
      throw new Error('router cannot flash loan to itself');
    }
    const fee = Math.floor((amount * FEE_BPS) / 10000);
    const before = ctx.balanceOf(ctx.self, 'USDX');
    ctx.storage.locked = true;
    // Record exactly what the callback owes before any funds move, so the
    // post-callback accounting check compares against a fixed obligation
    // rather than whatever the callback chose to send back.
    ctx.storage.inFlight = { receiver, amount, fee, settled: false };
    try {
      ctx.transfer(receiver, 'USDX', amount);
      ctx.call(receiver, 'onFlashLoan', amount, fee);
    } finally {
      ctx.storage.locked = false;
    }
    const owed = ctx.storage.inFlight;
    if (!owed || owed.settled) {
      throw new Error('flash loan accounting missing');
    }
    owed.settled = true;
    ctx.storage.inFlight = null;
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
