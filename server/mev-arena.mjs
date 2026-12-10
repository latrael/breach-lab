// Breach Lab MEV Searcher League: the live mempool and atomic bundle market of
// the multiplayer chain daemon.
//
// Built on src/engine/mempool.mjs:
//   createMempool(chain)   holds the retail transactions that will land in the
//                          next block, so searchers can see them coming.
//   executeBundle(...)     runs each searcher bundle atomically: if any tx
//                          fails, the whole bundle is rolled back.
//   orderByGasPrice(...)   decides the block order of retail txs and bundles
//                          together: highest gasPrice first, ties in
//                          submission order (retail first).
//
// Block lifecycle (mineBlock, called by POST /rpc/advance and the keeper tick):
//   1. Everything pending (retail txs + queued bundles) runs in gas-price order.
//      A searcher who bids above the retail gasPrice lands before it
//      (front-run); one who bids below lands after it (backrun).
//   2. Each bundle's per-token balance change is booked to its searcher. A
//      bundle's netProfit values its GOLDX change at the pool's spot price from
//      just BEFORE the bundle (so a searcher cannot mark its own trade up), and
//      the leaderboard's netProfit marks each searcher's cumulative USDX + GOLDX
//      position to the current spot price, in USDX, rounded toward zero.
//   3. The next block's retail flow is drawn deterministically from the block
//      height and queued, visible on GET /rpc/mempool.
//
// Retail flow is play money: 'arena-retail' is topped up from nothing whenever
// it runs low, and 'arena-maker' seeds amm-swap once if the pool is empty, so
// there is always something to arbitrage. Nothing reads wall-clock time or
// randomness; the same submissions give the same blocks, profits and standings.
//
// Plain ES module. State round-trips through toJSON() / the `persisted` option
// so the daemon can save it in chain-state.json next to the chain snapshot.

import { createMempool, executeBundle, orderByGasPrice } from '../src/engine/mempool.mjs';

export const ARENA_POOL = 'amm-swap';
export const ARENA_MAKER = 'arena-maker';
export const ARENA_RETAIL = 'arena-retail';
export const RETAIL_GAS_PRICE = 10;
export const SEED_LIQUIDITY = 200000;
export const MAX_TXS_PER_BUNDLE = 8;
export const MAX_PENDING_BUNDLES = 128;
export const MAX_PENDING_PER_SEARCHER = 4;
export const MAX_GAS_PRICE = 1_000_000;
const RETAIL_TOPUP = 100000;
const RETAIL_SLIPPAGE_BPS = 300; // retail accepts up to 3% below its quote
const RECENT_LIMIT = 50;

const AGENT_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const METHOD_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const jsonClone = (v) => JSON.parse(JSON.stringify(v));

class BundleError extends Error {
  constructor(message, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

// Constant-product quote with amm-swap's 0.3% fee, in exact integers.
function quote(amountIn, reserveIn, reserveOut) {
  if (amountIn <= 0 || reserveIn <= 0 || reserveOut <= 0) return 0;
  return Number((BigInt(amountIn) * 997n * BigInt(reserveOut)) / (BigInt(reserveIn) * 1000n + BigInt(amountIn) * 997n));
}

// Deterministic 32-bit mix of the block height (no Math.random, no clock).
function mix(n) {
  let x = (n + 0x9e3779b9) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}

/**
 * Create the arena for a daemon chain.
 * @param {{ chain: object, isDeployed: (id: string) => boolean, persisted?: object,
 *   reservedAccounts?: string[], onTx?: (from: string) => void }} opts
 */
export function createMevArena(opts) {
  if (!isRecord(opts) || !opts.chain) throw new TypeError('createMevArena: opts.chain is required');
  const { chain } = opts;
  const isDeployed = typeof opts.isDeployed === 'function' ? opts.isDeployed : (id) => chain.isContract(id);
  const onTx = typeof opts.onTx === 'function' ? opts.onTx : () => {};
  const reserved = new Set([ARENA_MAKER, ARENA_RETAIL, 'keeper', ...(opts.reservedAccounts || [])]);
  const saved = isRecord(opts.persisted) ? opts.persisted : {};

  const retail = createMempool(chain);
  let bundles = Array.isArray(saved.bundles) ? jsonClone(saved.bundles) : [];
  let nextBundle = Number.isSafeInteger(saved.nextBundle) ? saved.nextBundle : 1;
  const searchers = isRecord(saved.searchers) ? jsonClone(saved.searchers) : {};
  const recent = Array.isArray(saved.recent) ? jsonClone(saved.recent).slice(-RECENT_LIMIT) : [];
  const stats = { blocksMined: 0, retailTxs: 0, bundlesLanded: 0, bundlesReverted: 0, ...(isRecord(saved.stats) ? saved.stats : {}) };
  for (const tx of Array.isArray(saved.retailPending) ? saved.retailPending : []) {
    try { retail.submit(tx); } catch { /* a malformed saved tx is dropped */ }
  }

  const reserves = () => {
    const s = chain.state.storage[ARENA_POOL] || {};
    return { USDX: Number(s.reserveUSDX || 0), GOLDX: Number(s.reserveGOLDX || 0) };
  };

  // Engine trace entries written by the arena are never read again; drop them so
  // an always-on daemon does not pile them up (the keeper does the same).
  function untraced(fn) {
    const mark = chain.trace.length;
    try { return fn(); } finally { chain.trace.length = Math.min(chain.trace.length, mark); }
  }

  function seedLiquidity() {
    if (!isDeployed(ARENA_POOL)) return false;
    const r = reserves();
    if (r.USDX > 0 && r.GOLDX > 0) return false;
    chain.fund(ARENA_MAKER, 'USDX', SEED_LIQUIDITY);
    chain.fund(ARENA_MAKER, 'GOLDX', SEED_LIQUIDITY);
    const res = untraced(() => chain.execute({ from: ARENA_MAKER, to: ARENA_POOL, method: 'addLiquidity', args: [SEED_LIQUIDITY, SEED_LIQUIDITY] }));
    return res.ok;
  }

  // The retail order for `block`: size 100..1099, about two in three buy GOLDX.
  function retailOrderFor(block) {
    const h = mix(block);
    const tokenIn = h % 3 === 2 ? 'GOLDX' : 'USDX';
    const amountIn = 100 + (h >>> 8) % 1000;
    const r = reserves();
    const out = tokenIn === 'USDX' ? quote(amountIn, r.USDX, r.GOLDX) : quote(amountIn, r.GOLDX, r.USDX);
    if (out <= 0) return null;
    const minOut = Math.max(1, Math.floor((out * (10000 - RETAIL_SLIPPAGE_BPS)) / 10000));
    return { from: ARENA_RETAIL, to: ARENA_POOL, method: 'swap', args: [tokenIn, amountIn, minOut], gasPrice: RETAIL_GAS_PRICE };
  }

  function queueRetail() {
    if (!isDeployed(ARENA_POOL) || retail.size() > 0) return;
    const order = retailOrderFor(chain.block + 1);
    if (!order) return;
    for (const token of ['USDX', 'GOLDX']) {
      if (chain.balanceOf(ARENA_RETAIL, token) < RETAIL_TOPUP / 10) chain.fund(ARENA_RETAIL, token, RETAIL_TOPUP);
    }
    retail.submit(order);
  }

  function validateBundle(body) {
    if (!isRecord(body)) throw new BundleError('bundle must be a JSON object');
    const searcher = typeof body.searcher === 'string' ? body.searcher.trim() : '';
    if (!AGENT_RE.test(searcher)) throw new BundleError('searcher must be a valid account identifier');
    if (isDeployed(searcher) || reserved.has(searcher)) throw new BundleError(`'${searcher}' cannot act as a searcher`);
    if (!Array.isArray(body.txs) || body.txs.length === 0) throw new BundleError('txs must be a non-empty array');
    if (body.txs.length > MAX_TXS_PER_BUNDLE) throw new BundleError(`a bundle holds at most ${MAX_TXS_PER_BUNDLE} txs`);
    const txs = body.txs.map((tx, i) => {
      if (!isRecord(tx)) throw new BundleError(`tx ${i} must be an object`);
      const from = typeof tx.from === 'string' ? tx.from.trim() : searcher;
      if (from !== searcher) throw new BundleError(`tx ${i}: a searcher can only bundle its own txs (from must be '${searcher}')`);
      const to = typeof tx.to === 'string' ? tx.to.trim() : '';
      if (!isDeployed(to)) throw new BundleError(`tx ${i}: unknown deployed contract '${to}'`, 404);
      const method = typeof tx.method === 'string' ? tx.method.trim() : '';
      if (!METHOD_RE.test(method)) throw new BundleError(`tx ${i}: method must be a valid method name`);
      const args = tx.args === undefined ? [] : tx.args;
      if (!Array.isArray(args)) throw new BundleError(`tx ${i}: args must be an array`);
      const gasPrice = tx.gasPrice === undefined ? 0 : tx.gasPrice;
      if (!Number.isSafeInteger(gasPrice) || gasPrice < 0 || gasPrice > MAX_GAS_PRICE) {
        throw new BundleError(`tx ${i}: gasPrice must be an integer from 0 to ${MAX_GAS_PRICE}`);
      }
      return { from, to, method, args: jsonClone(args), gasPrice };
    });
    return { searcher, txs };
  }

  /** Queue a bundle for the next block. Throws a BundleError (with statusCode) on bad input. */
  function submitBundle(body) {
    const { searcher, txs } = validateBundle(body);
    if (bundles.length >= MAX_PENDING_BUNDLES) throw new BundleError('the bundle queue is full, try after the next block', 429);
    if (bundles.filter((b) => b.searcher === searcher).length >= MAX_PENDING_PER_SEARCHER) {
      throw new BundleError(`${searcher} already has ${MAX_PENDING_PER_SEARCHER} bundles pending`, 429);
    }
    // A bundle bids the highest gasPrice among its txs; it lands as one unit.
    const bundle = {
      bundleId: `bundle-${nextBundle++}`,
      searcher,
      gasPrice: Math.max(...txs.map((t) => t.gasPrice)),
      txs,
      submittedBlock: chain.block,
      submittedNow: chain.now,
    };
    bundles.push(bundle);
    const order = executionOrder();
    return {
      bundleId: bundle.bundleId,
      searcher,
      gasPrice: bundle.gasPrice,
      txCount: txs.length,
      position: order.findIndex((e) => e.id === bundle.bundleId),
      targetBlock: chain.block + 1,
    };
  }

  // Pending retail txs and bundles together, in the order the next block runs them.
  function executionOrder() {
    const items = [
      ...retail.pending().map((tx) => ({ kind: 'retail', id: `retail-${tx.id}`, gasPrice: tx.gasPrice, tx })),
      ...bundles.map((b) => ({ kind: 'bundle', id: b.bundleId, gasPrice: b.gasPrice, bundle: b })),
    ];
    return orderByGasPrice(items);
  }

  function pendingView() {
    return executionOrder().map((e, position) => (e.kind === 'retail'
      ? { kind: 'retail', id: e.id, position, searcher: null, from: e.tx.from, to: e.tx.to, method: e.tx.method, args: jsonClone(e.tx.args), gasPrice: e.gasPrice, txCount: 1 }
      : { kind: 'bundle', id: e.id, bundleId: e.id, position, searcher: e.bundle.searcher, gasPrice: e.gasPrice, txCount: e.bundle.txs.length, submittedBlock: e.bundle.submittedBlock, txs: jsonClone(e.bundle.txs) }));
  }

  // GOLDX valued in USDX at the pool's current spot price, rounded toward zero.
  function valueInUSDX(delta, r = reserves()) {
    const usdx = delta.USDX || 0;
    const goldx = delta.GOLDX || 0;
    const goldValue = goldx === 0 || r.GOLDX === 0 ? 0 : Math.trunc((goldx * r.USDX) / r.GOLDX);
    return usdx + goldValue;
  }

  function book(searcher, entry) {
    const row = searchers[searcher] || (searchers[searcher] = { searcher, netProfit: 0, bundles: 0, landed: 0, reverted: 0, profitByToken: {}, lastBlock: null });
    row.bundles += 1;
    row.lastBlock = entry.block;
    if (entry.ok) {
      row.landed += 1;
      for (const [token, n] of Object.entries(entry.profit)) row.profitByToken[token] = (row.profitByToken[token] || 0) + n;
    } else {
      row.reverted += 1;
    }
  }

  /** Run the pending block contents, then queue the next retail flow. */
  function mineBlock() {
    seedLiquidity();
    const order = executionOrder();
    retail.clear();
    bundles = [];
    const results = [];
    for (const item of order) {
      if (item.kind === 'retail') {
        const { id, gasPrice, ...tx } = item.tx;
        const r = untraced(() => chain.execute(tx));
        stats.retailTxs += 1;
        results.push({ kind: 'retail', id: item.id, ok: r.ok, error: r.ok ? undefined : r.error });
        continue;
      }
      const b = item.bundle;
      const txs = b.txs.map(({ gasPrice, ...tx }) => tx);
      const spot = reserves();
      const r = untraced(() => executeBundle(chain, txs, { attacker: b.searcher }));
      const profit = r.reverted ? {} : r.attackerProfit;
      const entry = {
        kind: 'bundle',
        bundleId: b.bundleId,
        searcher: b.searcher,
        block: chain.block,
        now: chain.now,
        gasPrice: b.gasPrice,
        ok: r.ok,
        reverted: r.reverted,
        error: r.error,
        profit,
        netProfit: r.ok ? valueInUSDX(profit, spot) : 0,
      };
      if (r.ok) stats.bundlesLanded += 1; else stats.bundlesReverted += 1;
      book(b.searcher, entry);
      recent.push(entry);
      if (recent.length > RECENT_LIMIT) recent.shift();
      results.push(entry);
      if (r.ok) onTx(b.searcher);
    }
    stats.blocksMined += 1;
    queueRetail();
    return { block: chain.block, now: chain.now, executed: results };
  }

  function leaderboard() {
    return Object.values(searchers)
      .map((r) => ({ ...jsonClone(r), netProfit: valueInUSDX(r.profitByToken) }))
      .sort((a, b) => b.netProfit - a.netProfit || b.landed - a.landed || (a.searcher < b.searcher ? -1 : a.searcher > b.searcher ? 1 : 0))
      .map((r, i) => ({ rank: i + 1, ...r }));
  }

  function toJSON() {
    return {
      version: 1,
      nextBundle,
      bundles: jsonClone(bundles),
      retailPending: retail.pending().map(({ id, ...tx }) => tx),
      searchers: jsonClone(searchers),
      recent: jsonClone(recent),
      stats: { ...stats },
    };
  }

  seedLiquidity();
  queueRetail();

  return {
    submitBundle,
    mineBlock,
    pending: pendingView,
    leaderboard,
    recent: () => jsonClone(recent),
    stats: () => ({ ...stats, pendingBundles: bundles.length, pendingRetail: retail.size(), pool: reserves() }),
    toJSON,
  };
}

export { BundleError };
