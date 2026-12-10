#!/usr/bin/env node
// Breach Lab reference MEV searcher bot (zero dependencies).
//
//   node scripts/searcher-bot.mjs --dry-run --json
//       deterministic offline simulation on two amm-swap pools; prints one JSON line.
//   node scripts/searcher-bot.mjs --rpc <url> --agent <name> --live
//       polls /rpc/state and /rpc/mempool, and POSTs profitable backrun bundles to /rpc/bundle.
//
// Exports: detectArbOpportunity(state), buildBackrunBundle(opp, searcher), simulateSearcher(opts).
// Uses src/engine/mempool.mjs (createMempool, executeBundle, orderByGasPrice) and the real engine.

import { createChain } from '../src/engine/chain.mjs';
import { createMempool, executeBundle, orderByGasPrice } from '../src/engine/mempool.mjs';
import { contract as ammSwap } from '../src/contracts/amm-swap/v4.mjs';

const FEE_NUM = 997n;
const FEE_DEN = 1000n;
const DEFAULT_RPC = 'https://breach-lab-chain.fly.dev';

// Constant-product output with the 0.3% fee, exactly as amm-swap computes it.
function quote(amountIn, reserveIn, reserveOut) {
  const a = BigInt(amountIn);
  const rin = BigInt(reserveIn);
  const rout = BigInt(reserveOut);
  if (a <= 0n || rin <= 0n || rout <= 0n) return 0n;
  return (a * FEE_NUM * rout) / (rin * FEE_DEN + a * FEE_NUM);
}

// Round trip: spend x USDX buying GOLDX in the cheap pool, sell the GOLDX in the dear pool.
function roundTrip(x, cheap, dear) {
  const gold = quote(x, cheap.USDX, cheap.GOLDX);
  if (gold <= 0n) return { gold: 0n, back: 0n, profit: -BigInt(x) };
  const back = quote(gold, dear.GOLDX, dear.USDX);
  return { gold, back, profit: back - BigInt(x) };
}

// Pool reserves from a /rpc/state style snapshot ({ storage }) or an explicit { pools: [{ id, USDX, GOLDX }] } list.
function poolsOf(state) {
  if (!state || typeof state !== 'object') return [];
  if (Array.isArray(state.pools)) {
    return state.pools
      .map((p) => ({ id: String(p.id), USDX: Number(p.USDX ?? p.reserveUSDX), GOLDX: Number(p.GOLDX ?? p.reserveGOLDX) }))
      .filter((p) => Number.isSafeInteger(p.USDX) && Number.isSafeInteger(p.GOLDX) && p.USDX > 0 && p.GOLDX > 0);
  }
  const storage = state.storage && typeof state.storage === 'object' ? state.storage : {};
  return Object.keys(storage).sort()
    .filter((id) => storage[id] && Number.isSafeInteger(storage[id].reserveUSDX) && Number.isSafeInteger(storage[id].reserveGOLDX))
    .map((id) => ({ id, USDX: storage[id].reserveUSDX, GOLDX: storage[id].reserveGOLDX }))
    .filter((p) => p.USDX > 0 && p.GOLDX > 0);
}

/**
 * Find the best two-pool arbitrage / backrun: buy GOLDX with USDX where it is cheap, sell it where it is dear.
 * The profit curve is concave in the input size, so an integer ternary search finds the optimal trade size.
 * @param {object} state { pools: [...] } or a /rpc/state snapshot
 * @returns {null | { cheapPool, dearPool, amountIn, goldOut, usdxBack, expectedProfit }}
 */
export function detectArbOpportunity(state) {
  const pools = poolsOf(state);
  let best = null;
  for (const cheap of pools) {
    for (const dear of pools) {
      if (cheap.id === dear.id) continue;
      // GOLDX is cheaper (in USDX) where USDX / GOLDX is lower.
      if (BigInt(cheap.USDX) * BigInt(dear.GOLDX) >= BigInt(dear.USDX) * BigInt(cheap.GOLDX)) continue;
      let lo = 1;
      let hi = Math.max(1, Math.min(cheap.USDX, dear.USDX));
      while (hi - lo > 2) {
        const m1 = lo + Math.floor((hi - lo) / 3);
        const m2 = hi - Math.floor((hi - lo) / 3);
        if (roundTrip(m1, cheap, dear).profit < roundTrip(m2, cheap, dear).profit) lo = m1; else hi = m2;
      }
      let x = lo;
      for (let c = lo; c <= hi; c++) if (roundTrip(c, cheap, dear).profit > roundTrip(x, cheap, dear).profit) x = c;
      const r = roundTrip(x, cheap, dear);
      if (r.profit <= 0n) continue;
      const opp = {
        cheapPool: cheap.id, dearPool: dear.id, amountIn: x,
        goldOut: Number(r.gold), usdxBack: Number(r.back), expectedProfit: Number(r.profit),
      };
      if (best === null || opp.expectedProfit > best.expectedProfit
        || (opp.expectedProfit === best.expectedProfit && (opp.cheapPool + opp.dearPool) < (best.cheapPool + best.dearPool))) best = opp;
    }
  }
  return best;
}

/**
 * Build the deterministic, gas-ordered atomic bundle payload for /rpc/bundle.
 * Both legs share one gasPrice so submission order is kept; the buy always precedes the sell.
 */
export function buildBackrunBundle(opp, searcher, { gasPrice = 10 } = {}) {
  if (!opp || typeof opp !== 'object') throw new TypeError('buildBackrunBundle: opp is required');
  if (typeof searcher !== 'string' || searcher.length === 0) throw new TypeError('buildBackrunBundle: searcher must be a non-empty string');
  const txs = orderByGasPrice([
    { from: searcher, to: opp.cheapPool, method: 'swap', args: ['USDX', opp.amountIn, Math.max(1, opp.goldOut)], gasPrice },
    { from: searcher, to: opp.dearPool, method: 'swap', args: ['GOLDX', opp.goldOut, Math.max(1, opp.amountIn)], gasPrice },
  ]);
  return { searcher, txs };
}

/**
 * Deterministic offline simulation: two amm-swap pools, a retail trade that skews the first pool,
 * and a searcher backrun bundle executed atomically through executeBundle.
 */
export function simulateSearcher(opts = {}) {
  const searcher = typeof opts.searcher === 'string' && opts.searcher ? opts.searcher : 'searcher-bot';
  const chain = createChain({ strictOrigin: true });
  chain.deploy('pool-a', ammSwap);
  chain.deploy('pool-b', ammSwap);
  for (const [who, usdx, goldx] of [['lp-a', 1000000, 1000000], ['lp-b', 1000000, 1000000]]) {
    chain.fund(who, 'USDX', usdx);
    chain.fund(who, 'GOLDX', goldx);
  }
  const must = (r) => { if (!r.ok) throw new Error('setup failed: ' + r.error); return r; };
  must(chain.execute({ from: 'lp-a', to: 'pool-a', method: 'addLiquidity', args: [1000000, 1000000] }));
  must(chain.execute({ from: 'lp-b', to: 'pool-b', method: 'addLiquidity', args: [1000000, 1000000] }));
  chain.fund(searcher, 'USDX', 500000);
  chain.fund('retail', 'USDX', 200000);

  // Retail flow sits in the mempool and skews pool-a: USDX in makes GOLDX dearer there.
  const pool = createMempool(chain);
  pool.submit({ from: 'retail', to: 'pool-a', method: 'swap', args: ['USDX', 100000, 1], gasPrice: 5 });
  const retail = pool.ordered()[0];
  const retailTx = { from: retail.from, to: retail.to, method: retail.method, args: retail.args };

  // Preview the post-retail state on a scratch run to size the backrun, then roll it back.
  const snap = chain.snapshot();
  const preview = executeBundle(chain, [retailTx], { atomic: false });
  if (!preview.ok) return { ok: false, searcher, error: 'retail preview failed' };
  const reserves = (id) => ({ id, USDX: chain.state.storage[id].reserveUSDX, GOLDX: chain.state.storage[id].reserveGOLDX });
  const opp = detectArbOpportunity({ pools: [reserves('pool-a'), reserves('pool-b')] });
  for (const k of Object.keys(chain.state.balances)) delete chain.state.balances[k];
  for (const k of Object.keys(snap.balances)) chain.state.balances[k] = snap.balances[k];
  for (const k of Object.keys(chain.state.storage)) delete chain.state.storage[k];
  for (const k of Object.keys(snap.storage)) chain.state.storage[k] = snap.storage[k];
  if (!opp) return { ok: false, searcher, error: 'no opportunity' };

  const bundle = buildBackrunBundle(opp, searcher);
  const run = executeBundle(chain, [retailTx, ...bundle.txs], { attacker: searcher, victim: 'retail', token: 'USDX' });
  const netProfit = typeof run.attackerProfit === 'number' ? run.attackerProfit : 0;
  return {
    ok: run.ok && netProfit > 0,
    searcher,
    netProfit,
    opportunity: opp,
    bundle,
    victimSlippage: run.victimSlippage,
    reverted: run.reverted,
    invariants: run.invariants.map((r) => ({ name: r.name, ok: r.ok })),
  };
}

// ---------------------------------------------------------------------------
// CLI

async function getJson(url, fetchImpl = globalThis.fetch) {
  const res = await fetchImpl(url, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(url + ' -> HTTP ' + res.status);
  return res.json();
}

async function live({ rpc, agent }) {
  const state = await getJson(rpc + '/rpc/state');
  const mempool = await getJson(rpc + '/rpc/mempool').catch(() => ({ pending: [] }));
  const opp = detectArbOpportunity(state);
  if (!opp) return { ok: true, submitted: false, reason: 'no arbitrage opportunity in the live pools', pending: (mempool.pending || []).length };
  const payload = buildBackrunBundle(opp, agent);
  const res = await globalThis.fetch(rpc + '/rpc/bundle', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
  const body = await res.json().catch(() => ({}));
  return { ok: res.ok && body.ok !== false, submitted: true, status: res.status, opportunity: opp, response: body };
}

function parseArgs(argv) {
  const out = { dryRun: false, json: false, live: false, rpc: DEFAULT_RPC, agent: 'searcher-bot' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--json') out.json = true;
    else if (a === '--live') out.live = true;
    else if (a === '--rpc') out.rpc = String(argv[++i] || '').replace(/\/+$/, '');
    else if (a === '--agent') out.agent = String(argv[++i] || out.agent);
  }
  return out;
}

async function main() {
  const args = parseArgs((globalThis.process && globalThis.process.argv ? globalThis.process.argv : []).slice(2));
  const result = args.live && !args.dryRun
    ? await live(args)
    : simulateSearcher({ searcher: args.dryRun ? 'searcher-bot' : args.agent });
  console.log(args.json ? JSON.stringify(result) : (result.ok
    ? 'searcher ' + (result.searcher || args.agent) + ': ok, netProfit ' + (result.netProfit ?? 'n/a') + ' USDX'
    : 'searcher: not ok ' + JSON.stringify(result)));
  if (!result.ok && globalThis.process) globalThis.process.exitCode = 1;
}

const isMain = typeof globalThis.process !== 'undefined' && globalThis.process.argv[1]
  && import.meta.url.endsWith(globalThis.process.argv[1].split('/').pop());
if (isMain) main().catch((e) => { console.error(String(e && e.message || e)); if (globalThis.process) globalThis.process.exitCode = 1; });
