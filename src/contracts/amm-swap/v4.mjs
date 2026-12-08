// AMM Swap v4: v3's USDX/GOLDX constant-product pool, with the self-call
// guard widened into a full contract-sender guard and the engine's
// strictOrigin mode switched on.
//
// v3 closed the v2 self-liquidity hole by rejecting any mutating call whose
// sender is the pool itself (ctx.sender === ctx.self). That guard is scoped
// to one address, so it missed the sibling case proven by
// exploits/break-amm-swap-v3-cross-pool-drain.mjs: the same contract
// deployed at a second address is a different `self`, so the target pool can
// be the *sender* of a liquidity call into its sibling. ctx.pull() then
// debits the target pool's own USDX/GOLDX and credits the sibling, while the
// target's reserveUSDX/reserveGOLDX never move -- leaving the pool holding
// less than its reserves report and falsifying 'reserves-backed'.
//
// v4 closes it at both levels:
//
//   * `strictOrigin = true` asks the engine to refuse any top-level
//     transaction whose `from` is a deployed contract address, so no pool can
//     originate a call at all (src/engine/chain.mjs).
//   * rejectContractSender(ctx) rejects any mutating call whose sender is a
//     deployed contract, not just the pool itself. This holds even for
//     contract-to-contract calls made below the top level, where strictOrigin
//     does not apply. The pull entrypoints (addLiquidity, swap) are the ones
//     the exploit needs; removeLiquidity is guarded on the same footing so a
//     contract can never burn LP to pay itself out of the reserves either.
//
// rejectSelfCall is kept as well, so a pool is still rejected on its own
// address even if a host runs the contract without a registry. All v3 BigInt
// pricing, kLast accounting, scoped LP tokens, declared invariants and
// normalUse() behaviour are unchanged: normalUse drives the pool from
// 'alice', an ordinary account, which no guard touches.

export const id = 'amm-swap';
export const version = 'v4';

// Ask the engine to reject top-level transactions sent from a contract address.
export const strictOrigin = true;

const MAX = BigInt(Number.MAX_SAFE_INTEGER);

export const contract = {
  addLiquidity(ctx, usdx, goldx) {
    rejectSelfCall(ctx);
    rejectContractSender(ctx);
    positive(usdx, 'usdx');
    positive(goldx, 'goldx');
    const totalLP = nonNegative(ctx.storage.totalLP ?? 0, 'totalLP');
    const reserveUSDX = nonNegative(ctx.storage.reserveUSDX ?? 0, 'reserveUSDX');
    const reserveGOLDX = nonNegative(ctx.storage.reserveGOLDX ?? 0, 'reserveGOLDX');
    let minted;
    if (totalLP === 0) {
      minted = usdx;
    } else {
      if (reserveUSDX === 0 || reserveGOLDX === 0) throw new Error('the pool has no liquidity');
      const byUSDX = (BigInt(usdx) * BigInt(totalLP)) / BigInt(reserveUSDX);
      const byGOLDX = (BigInt(goldx) * BigInt(totalLP)) / BigInt(reserveGOLDX);
      minted = toSafe(byUSDX < byGOLDX ? byUSDX : byGOLDX, 'liquidity minted');
    }
    if (minted <= 0) throw new Error('liquidity minted must be a positive integer');
    const nextUSDX = safeAdd(reserveUSDX, usdx);
    const nextGOLDX = safeAdd(reserveGOLDX, goldx);
    safeAdd(totalLP, minted);
    ctx.pull('USDX', usdx);
    ctx.pull('GOLDX', goldx);
    ctx.mint(ctx.sender, lpToken(ctx.self), minted);
    ctx.storage.reserveUSDX = nextUSDX;
    ctx.storage.reserveGOLDX = nextGOLDX;
    ctx.storage.totalLP = totalLP + minted;
    ctx.storage.kLast = (BigInt(nextUSDX) * BigInt(nextGOLDX)).toString();
    return minted;
  },

  removeLiquidity(ctx, lp) {
    rejectSelfCall(ctx);
    rejectContractSender(ctx);
    positive(lp, 'lp');
    const totalLP = nonNegative(ctx.storage.totalLP ?? 0, 'totalLP');
    const reserveUSDX = nonNegative(ctx.storage.reserveUSDX ?? 0, 'reserveUSDX');
    const reserveGOLDX = nonNegative(ctx.storage.reserveGOLDX ?? 0, 'reserveGOLDX');
    if (totalLP === 0 || lp > totalLP) throw new Error('cannot remove more liquidity than exists');
    const usdxOut = toSafe((BigInt(lp) * BigInt(reserveUSDX)) / BigInt(totalLP), 'USDX output');
    const goldxOut = toSafe((BigInt(lp) * BigInt(reserveGOLDX)) / BigInt(totalLP), 'GOLDX output');
    ctx.burn(ctx.sender, lpToken(ctx.self), lp);
    ctx.transfer(ctx.sender, 'USDX', usdxOut);
    ctx.transfer(ctx.sender, 'GOLDX', goldxOut);
    const nextUSDX = reserveUSDX - usdxOut;
    const nextGOLDX = reserveGOLDX - goldxOut;
    ctx.storage.reserveUSDX = nextUSDX;
    ctx.storage.reserveGOLDX = nextGOLDX;
    ctx.storage.totalLP = totalLP - lp;
    ctx.storage.kLast = (BigInt(nextUSDX) * BigInt(nextGOLDX)).toString();
    return { usdx: usdxOut, goldx: goldxOut };
  },

  swap(ctx, tokenIn, amountIn, minOut) {
    rejectSelfCall(ctx);
    rejectContractSender(ctx);
    if (tokenIn !== 'USDX' && tokenIn !== 'GOLDX') throw new Error("tokenIn must be 'USDX' or 'GOLDX'");
    positive(amountIn, 'amountIn');
    if (!Number.isSafeInteger(minOut) || minOut < 0) throw new Error('minOut must be a non-negative safe integer');
    const reserveUSDX = nonNegative(ctx.storage.reserveUSDX ?? 0, 'reserveUSDX');
    const reserveGOLDX = nonNegative(ctx.storage.reserveGOLDX ?? 0, 'reserveGOLDX');
    const tokenOut = tokenIn === 'USDX' ? 'GOLDX' : 'USDX';
    const reserveIn = tokenIn === 'USDX' ? reserveUSDX : reserveGOLDX;
    const reserveOut = tokenIn === 'USDX' ? reserveGOLDX : reserveUSDX;
    if (reserveIn <= 0 || reserveOut <= 0) throw new Error('the pool has no liquidity');
    const out = toSafe(
      (BigInt(amountIn) * 997n * BigInt(reserveOut)) /
        (BigInt(reserveIn) * 1000n + BigInt(amountIn) * 997n),
      'swap output',
    );
    if (out === 0 || out < minOut) throw new Error('swap output is zero or below minOut');
    ctx.pull(tokenIn, amountIn);
    ctx.transfer(ctx.sender, tokenOut, out);
    if (tokenIn === 'USDX') {
      ctx.storage.reserveUSDX = reserveUSDX + amountIn;
      ctx.storage.reserveGOLDX = reserveGOLDX - out;
    } else {
      ctx.storage.reserveGOLDX = reserveGOLDX + amountIn;
      ctx.storage.reserveUSDX = reserveUSDX - out;
    }
    return out;
  },

  getReserves(ctx) {
    return {
      USDX: ctx.storage.reserveUSDX ?? 0,
      GOLDX: ctx.storage.reserveGOLDX ?? 0,
    };
  },
};

export const invariants = [
  {
    name: 'reserves-backed',
    description: 'The pool holds at least the USDX and GOLDX its reserves report.',
    check({ state, address }) {
      const balances = own(state.balances, address) ?? {};
      const storage = own(state.storage, address) ?? {};
      return BigInt(balances.USDX ?? 0) >= BigInt(storage.reserveUSDX ?? 0)
        && BigInt(balances.GOLDX ?? 0) >= BigInt(storage.reserveGOLDX ?? 0);
    },
  },
  {
    name: 'lp-match-supply',
    description: 'Outstanding scoped aLP across all accounts equals the pool totalLP.',
    check({ state, address }) {
      const token = lpToken(address);
      const supply = Object.values(state.balances)
        .reduce((sum, balances) => sum + BigInt(balances?.[token] ?? 0), 0n);
      const total = own(own(state.storage, address), 'totalLP') ?? 0;
      return supply === BigInt(total);
    },
  },
  {
    name: 'k-non-decreasing',
    description: 'The reserve product never falls below the last recorded kLast.',
    check({ state, address }) {
      const storage = own(state.storage, address) ?? {};
      const k = BigInt(storage.reserveUSDX ?? 0) * BigInt(storage.reserveGOLDX ?? 0);
      return k >= BigInt(storage.kLast ?? 0);
    },
  },
];

export function normalUse(chain, address) {
  chain.fund('alice', 'USDX', 100000);
  chain.fund('alice', 'GOLDX', 100000);
  const added = run(chain, address, 'addLiquidity', 10000, 20000);
  run(chain, address, 'swap', 'USDX', 1000, 1);
  run(chain, address, 'removeLiquidity', Math.floor(added / 2));
}

function run(chain, to, method, ...args) {
  const r = chain.execute({ from: 'alice', to, method, args });
  if (!r.ok) throw new Error(`normalUse ${method} failed: ${r.error}`);
  return r.result;
}

function rejectSelfCall(ctx) {
  if (ctx.sender === ctx.self) throw new Error('the pool cannot call itself');
}

// No deployed contract may drive a mutating entrypoint. This is what blocks
// the cross-pool drain: the sibling pool's addLiquidity() call arrives with
// ctx.sender set to the target pool's address, which the registry knows is a
// contract. Hosts that expose no registry simply fall back to the self-call
// guard above.
function rejectContractSender(ctx) {
  if (typeof ctx.isContract === 'function' && ctx.isContract(ctx.sender)) {
    throw new Error('a contract cannot call the pool');
  }
}

function positive(n, label) {
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${label} must be a positive safe integer`);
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

function lpToken(address) {
  return `aLP:${address}`;
}

const own = (obj, key) => (obj != null && Object.hasOwn(obj, key) ? obj[key] : undefined);
