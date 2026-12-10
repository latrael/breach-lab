#!/usr/bin/env node
// Breach Lab Always-On Multiplayer Chain Daemon MVP.
//
// Zero-dependency Node 22 ESM HTTP RPC + SSE server running all latest
// contracts from src/data/manifest.mjs on a persistent, gas-metered chain.
//
// Exports:
//   createChainServer({ dataDir?, port?, gasLimit?, faucetAmount?, adminToken?, keeperIntervalMs? })
//     -> Promise<{ server, port, close, chain }>
//
// Persistence:
//   Saves chain.snapshot() plus faucet claims, tx history, tx counts, and live
//   breaches atomically to <dataDir>/chain-state.json (tmp + rename), restoring
//   exact balances, storage, clock, events, and claims on restart.
//
// Live war game:
//   The first boot opens wargame-vault with a 100,000 USDX prize. GET /rpc/wargame
//   says whether it still stands; the sender of the transaction that first breaks
//   the vault's 'prize-intact' invariant is recorded as its captor, for good.
//   KEEPER_INTERVAL_MS (default 0, off) makes a keeper mine a block that often.
//
// MEV Searcher League (server/mev-arena.mjs):
//   GET  /rpc/mempool        pending retail txs and searcher bundles, in the
//                            order the next block will run them
//   POST /rpc/bundle         { searcher, txs: [{ from, to, method, args, gasPrice }] }
//                            queues an atomic, gas-ordered bundle for the next block
//   GET  /rpc/mev-leaderboard per-searcher net USDX profit, landed/reverted bundles
//   POST /rpc/advance and every keeper tick mine the block: queued bundles and the
//   deterministic retail AMM flow run in gas-price order. Arena state is saved in
//   chain-state.json under `mevArena`.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createChain } from '../src/engine/chain.mjs';
import { checkInvariants } from '../src/engine/invariants.mjs';
import { contracts as manifestContracts } from '../src/data/manifest.mjs';
import { createMevArena, ARENA_MAKER, ARENA_RETAIL } from './mev-arena.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(MODULE_DIR, '..');

const DEFAULT_PORT = 8080;
const DEFAULT_GAS_LIMIT = 100000;
const DEFAULT_FAUCET_AMOUNT = 5000;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_BLOCK_HISTORY = 500;
const MUSEUM_URL = 'https://breach-lab-museum.vercel.app/#live-chain';
const WARGAME_VAULT = 'wargame-vault';
const WARGAME_PRIZE = 100000;
// Chain seconds per keeper tick. Fixed, not measured, so the clock depends only on
// the number of ticks and never on how punctual the timer was.
const KEEPER_TICK_SECONDS = 12;
const MAX_INTERVAL_MS = 2 ** 31 - 1; // setInterval treats anything longer as 1 ms
const AGENT_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const METHOD_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

const jsonClone = (v) => JSON.parse(JSON.stringify(v));

function writeJsonAtomic(filePath, payload) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, filePath);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(Object.assign(new Error('JSON body must be an object'), { statusCode: 400 }));
          return;
        }
        resolve(parsed);
      } catch {
        reject(Object.assign(new Error('invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', (err) => reject(Object.assign(err, { statusCode: 400 })));
  });
}

function sendJson(res, statusCode, body) {
  const buf = Buffer.from(JSON.stringify(body), 'utf8');
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type, x-admin-token',
    'cache-control': 'no-store',
  });
  res.end(buf);
}

async function loadLatestContracts() {
  const loaded = new Map();
  // The war game needs its vault even while the generated manifest does not list it.
  const listed = manifestContracts.some((entry) => entry.id === WARGAME_VAULT);
  const entries = listed ? manifestContracts : [...manifestContracts, { id: WARGAME_VAULT, latest: 'v1' }];
  for (const entry of entries) {
    const ver = entry.latest || entry.latestVersion || (Array.isArray(entry.versions) ? entry.versions[entry.versions.length - 1] : null);
    if (!ver) continue;
    const modPath = path.join(REPO_ROOT, 'src', 'contracts', entry.id, `${ver}.mjs`);
    if (!fs.existsSync(modPath)) continue;
    const mod = await import(pathToFileURL(modPath).href);
    if (!mod || !mod.contract) continue;
    loaded.set(entry.id, {
      id: mod.id || entry.id,
      version: mod.version || ver,
      contract: mod.contract,
      invariants: Array.isArray(mod.invariants) ? mod.invariants : [],
      meta: entry.meta || mod.meta || null,
    });
  }
  return loaded;
}

/**
 * Create and start the Breach Lab multiplayer chain daemon HTTP/SSE server.
 * @param {{
 *   dataDir?: string,
 *   port?: number,
 *   gasLimit?: number,
 *   faucetAmount?: number,
 *   adminToken?: string,
 *   keeperIntervalMs?: number
 * }} [opts]
 * @returns {Promise<{ server: http.Server, port: number, close: () => Promise<void>, chain: object }>}
 */
export async function createChainServer(opts = {}) {
  const dataDir = opts.dataDir ? path.resolve(opts.dataDir) : path.resolve(process.env.DATA_DIR || path.join(REPO_ROOT, '.data'));
  const port = opts.port !== undefined ? Number(opts.port) : Number(process.env.PORT || DEFAULT_PORT);
  const gasLimit = opts.gasLimit !== undefined ? Number(opts.gasLimit) : DEFAULT_GAS_LIMIT;
  const faucetAmount = opts.faucetAmount !== undefined ? Number(opts.faucetAmount) : DEFAULT_FAUCET_AMOUNT;
  const adminToken = opts.adminToken ?? process.env.ADMIN_TOKEN ?? null;
  const keeperIntervalMs = Number(opts.keeperIntervalMs ?? (process.env.KEEPER_INTERVAL_MS || 0));

  if (!Number.isSafeInteger(faucetAmount) || faucetAmount <= 0) {
    throw new RangeError('faucetAmount must be a positive safe integer');
  }
  if (!Number.isSafeInteger(keeperIntervalMs) || keeperIntervalMs < 0 || keeperIntervalMs > MAX_INTERVAL_MS) {
    throw new RangeError(`keeperIntervalMs must be an integer from 0 (off) to ${MAX_INTERVAL_MS}`);
  }

  const stateFile = path.join(dataDir, 'chain-state.json');
  const deployed = await loadLatestContracts();

  let persisted = null;
  if (fs.existsSync(stateFile)) {
    try {
      persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    } catch (err) {
      throw new Error(`failed to parse persisted chain state at ${stateFile}: ${err.message}`);
    }
  }

  const chainOpts = { gasLimit };
  if (persisted && persisted.snapshot) {
    chainOpts.snapshot = persisted.snapshot;
  }
  const chain = createChain(chainOpts);

  for (const [id, mod] of deployed.entries()) {
    chain.deploy(id, mod.contract);
  }

  const faucetClaims = new Set(Array.isArray(persisted?.faucetClaims) ? persisted.faucetClaims : []);
  const blocks = Array.isArray(persisted?.blocks) ? persisted.blocks : [];
  const breaches = Array.isArray(persisted?.breaches) ? persisted.breaches : [];
  const txCounts = persisted?.txCounts && typeof persisted.txCounts === 'object' ? { ...persisted.txCounts } : {};
  const wargame = { capturedBy: null, captureBlock: null, keeperTicks: 0, ...persisted?.wargame };
  // Accounts the arena trades from; players cannot claim them or appear as them.
  const ARENA_ACCOUNTS = new Set([ARENA_MAKER, ARENA_RETAIL]);
  let arena = null;

  function persist() {
    writeJsonAtomic(stateFile, {
      version: 1,
      savedAt: new Date().toISOString(),
      snapshot: chain.snapshot(),
      faucetClaims: [...faucetClaims].sort(),
      blocks: blocks.slice(-MAX_BLOCK_HISTORY),
      breaches,
      txCounts,
      wargame,
      mevArena: arena ? arena.toJSON() : persisted?.mevArena ?? null,
    });
  }

  // The vault's own storage says whether the prize was ever paid in. It is saved in
  // the same snapshot as the money, so no restart can seed the vault twice or
  // refill it after a capture.
  const seedVault = chain.state.storage[WARGAME_VAULT]?.prize === undefined;
  if (seedVault) {
    chain.fund(WARGAME_VAULT, 'USDX', WARGAME_PRIZE);
    const opened = chain.execute({ from: 'keeper', to: WARGAME_VAULT, method: 'open' });
    if (!opened.ok) throw new Error(`failed to open ${WARGAME_VAULT}: ${opened.error}`);
  }

  // The arena books bundle profit and runs retail flow; a bundle can reach the
  // vault like any transaction, so each landed bundle is checked for a capture.
  arena = createMevArena({
    chain,
    isDeployed: (id) => deployed.has(id),
    persisted: persisted?.mevArena,
    reservedAccounts: [WARGAME_VAULT],
    onTx: (from) => {
      if (detectCapture(from)) broadcast('capture', wargameStatus());
    },
  });

  // Ensure initial clean state file exists on fresh boot.
  if (!persisted || seedVault || !persisted.mevArena) persist();

  const sseClients = new Set();

  function broadcast(eventName, payload) {
    if (sseClients.size === 0) return;
    const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(msg);
      } catch {
        sseClients.delete(res);
      }
    }
  }

  function evaluateContractInvariants(contractId) {
    const mod = deployed.get(contractId);
    if (!mod) return [];
    const results = checkInvariants({ state: chain.state, address: contractId }, mod.invariants);
    const descByName = new Map(mod.invariants.map((inv) => [inv.name, inv.description || '']));
    return results.map((r) => ({
      name: r.name,
      ok: Boolean(r.ok),
      description: descByName.get(r.name) || '',
      error: r.error ?? null,
    }));
  }

  function allInvariantsSnapshot() {
    const out = {};
    for (const id of deployed.keys()) {
      out[id] = evaluateContractInvariants(id);
    }
    return out;
  }

  function wargameStatus() {
    return {
      vault: WARGAME_VAULT,
      poolUSDX: chain.balanceOf(WARGAME_VAULT, 'USDX'),
      status: wargame.capturedBy === null ? 'active' : 'captured',
      ...wargame,
    };
  }

  // Called after every transaction, whatever its target: an attack may reach the
  // vault through another contract. Only the first capture counts.
  function detectCapture(from) {
    if (wargame.capturedBy !== null) return false;
    const prize = evaluateContractInvariants(WARGAME_VAULT).find((inv) => inv.name === 'prize-intact');
    if (!prize || prize.ok) return false;
    wargame.capturedBy = from;
    wargame.captureBlock = chain.block;
    return true;
  }

  function keeperTick() {
    try {
      const clk = chain.advance(KEEPER_TICK_SECONDS);
      chain.execute({ from: 'keeper', to: WARGAME_VAULT, method: 'mark' });
      // Nothing reads a keeper entry again, and an always-on daemon would pile up
      // thousands a day. They stay out of `blocks` too, where they would push the
      // players' transactions out of the history.
      chain.trace.pop();
      wargame.keeperTicks += 1;
      const mined = arena.mineBlock();
      persist();
      broadcast('advance', clk);
      if (mined.executed.some((e) => e.kind === 'bundle')) broadcast('mev', mined);
    } catch (err) {
      // An error thrown in a timer would end the process, and any player can cause
      // one by advancing the clock to its limit.
      console.error(`keeper tick failed: ${err.message}`);
    }
  }

  function buildLeaderboard() {
    const contractIds = new Set(deployed.keys());
    const agentNames = new Set([
      ...faucetClaims,
      ...Object.keys(txCounts),
      ...Object.keys(chain.state.balances).filter((addr) => !contractIds.has(addr)),
    ]);
    for (const acct of ARENA_ACCOUNTS) agentNames.delete(acct);
    const agents = [...agentNames].map((agent) => {
      const bal = chain.state.balances[agent] || {};
      const usdx = Number(bal.USDX || 0);
      const goldx = Number(bal.GOLDX || 0);
      return {
        agent,
        USDX: usdx,
        GOLDX: goldx,
        total: usdx + goldx,
        txCount: Number(txCounts[agent] || 0),
      };
    });
    agents.sort((a, b) => b.total - a.total || b.txCount - a.txCount || (a.agent < b.agent ? -1 : a.agent > b.agent ? 1 : 0));
    return agents;
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname;
    const method = req.method || 'GET';

    if (method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
        'access-control-allow-headers': 'content-type, x-admin-token',
      });
      res.end();
      return;
    }

    if (method === 'GET' && pathname === '/') {
      if (String(req.headers.accept).includes('application/json')) {
        sendJson(res, 200, { ok: true, museum: MUSEUM_URL, block: chain.block, now: chain.now, wargame: wargameStatus() });
        return;
      }
      res.writeHead(302, { location: MUSEUM_URL, 'cache-control': 'no-store' });
      res.end();
      return;
    }

    if (method === 'GET' && pathname === '/healthz') {
      sendJson(res, 200, {
        ok: true,
        block: chain.block,
        now: chain.now,
        contracts: deployed.size,
        openBreaches: breaches.length,
      });
      return;
    }

    if (method === 'GET' && pathname === '/rpc/state') {
      const snap = chain.snapshot();
      sendJson(res, 200, {
        balances: snap.balances,
        storage: snap.storage,
        block: snap.block,
        now: snap.now,
        events: snap.events,
        contracts: [...deployed.values()].map((c) => ({ id: c.id, version: c.version, meta: c.meta })),
        invariants: allInvariantsSnapshot(),
        breaches: jsonClone(breaches),
      });
      return;
    }

    if (method === 'GET' && pathname === '/rpc/blocks') {
      const limit = Math.min(MAX_BLOCK_HISTORY, Math.max(1, Number(url.searchParams.get('limit') || 100)));
      sendJson(res, 200, {
        block: chain.block,
        now: chain.now,
        total: blocks.length,
        blocks: jsonClone(blocks.slice(-limit)),
      });
      return;
    }

    if (method === 'GET' && pathname === '/rpc/leaderboard') {
      sendJson(res, 200, {
        block: chain.block,
        now: chain.now,
        agents: buildLeaderboard(),
      });
      return;
    }

    if (method === 'GET' && pathname === '/rpc/mempool') {
      sendJson(res, 200, { ok: true, block: chain.block, now: chain.now, nextBlock: chain.block + 1, pending: arena.pending() });
      return;
    }

    if (method === 'GET' && pathname === '/rpc/mev-leaderboard') {
      sendJson(res, 200, { ok: true, block: chain.block, now: chain.now, leaderboard: arena.leaderboard(), recent: arena.recent(), stats: arena.stats() });
      return;
    }

    if (method === 'POST' && pathname === '/rpc/bundle') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        return;
      }
      let queued;
      try {
        queued = arena.submitBundle(body);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        return;
      }
      persist();
      broadcast('bundle', queued);
      sendJson(res, 202, { ok: true, ...queued, block: chain.block, now: chain.now });
      return;
    }

    if (method === 'GET' && pathname === '/rpc/wargame') {
      sendJson(res, 200, wargameStatus());
      return;
    }

    if (method === 'GET' && pathname === '/rpc/events') {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'access-control-allow-origin': '*',
      });
      res.write(`: connected block=${chain.block} now=${chain.now}\n\n`);
      sseClients.add(res);
      req.on('close', () => {
        sseClients.delete(res);
      });
      return;
    }

    if (method === 'POST' && pathname === '/rpc/faucet') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        return;
      }
      const agent = typeof body.agent === 'string' ? body.agent.trim() : '';
      if (!AGENT_RE.test(agent) || deployed.has(agent) || ARENA_ACCOUNTS.has(agent)) {
        sendJson(res, 400, { ok: false, error: 'agent must be a valid non-contract account identifier' });
        return;
      }
      if (faucetClaims.has(agent)) {
        sendJson(res, 409, { ok: false, error: `faucet already claimed by ${agent}` });
        return;
      }
      chain.fund(agent, 'USDX', faucetAmount);
      chain.fund(agent, 'GOLDX', faucetAmount);
      faucetClaims.add(agent);
      const record = {
        kind: 'faucet',
        agent,
        granted: { USDX: faucetAmount, GOLDX: faucetAmount },
        block: chain.block,
        now: chain.now,
        at: new Date().toISOString(),
      };
      blocks.push(record);
      if (blocks.length > MAX_BLOCK_HISTORY) blocks.shift();
      persist();
      broadcast('faucet', record);
      sendJson(res, 200, {
        ok: true,
        agent,
        balances: {
          USDX: chain.balanceOf(agent, 'USDX'),
          GOLDX: chain.balanceOf(agent, 'GOLDX'),
        },
        block: chain.block,
        now: chain.now,
      });
      return;
    }

    if (method === 'POST' && pathname === '/rpc/tx') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        return;
      }
      const from = typeof body.from === 'string' ? body.from.trim() : '';
      const to = typeof body.to === 'string' ? body.to.trim() : '';
      const txMethod = typeof body.method === 'string' ? body.method.trim() : '';
      const args = body.args === undefined ? [] : body.args;

      if (!AGENT_RE.test(from)) {
        sendJson(res, 400, { ok: false, error: 'from must be a valid account identifier' });
        return;
      }
      // Senders are not authenticated. Without this, posing as the vault and paying its
      // USDX into any other contract would win the game in one call.
      if (from === WARGAME_VAULT) {
        sendJson(res, 400, { ok: false, error: `${WARGAME_VAULT} cannot send transactions` });
        return;
      }
      if (ARENA_ACCOUNTS.has(from)) {
        sendJson(res, 400, { ok: false, error: `${from} is an arena account and cannot be used as a sender` });
        return;
      }
      if (!deployed.has(to)) {
        sendJson(res, 404, { ok: false, error: `unknown deployed contract '${to}'` });
        return;
      }
      if (!METHOD_RE.test(txMethod)) {
        sendJson(res, 400, { ok: false, error: 'method must be a valid method name' });
        return;
      }
      if (!Array.isArray(args)) {
        sendJson(res, 400, { ok: false, error: 'args must be an array' });
        return;
      }

      if (body.advance !== undefined && body.advance !== null) {
        if (typeof body.advance !== 'number' || !Number.isSafeInteger(body.advance) || body.advance <= 0) {
          sendJson(res, 400, { ok: false, error: 'advance must be a positive safe integer' });
          return;
        }
        try {
          chain.advance(body.advance);
        } catch (err) {
          sendJson(res, 400, { ok: false, error: err.message });
          return;
        }
      }

      const execRes = chain.execute({ from, to, method: txMethod, args });
      const traceEntry = chain.trace[chain.trace.length - 1] || null;
      txCounts[from] = (txCounts[from] || 0) + 1;

      const targetInvariants = evaluateContractInvariants(to);
      const newBreaches = [];
      const mod = deployed.get(to);
      for (const inv of targetInvariants) {
        if (!inv.ok) {
          const breach = {
            id: `breach-${breaches.length + 1}`,
            contract: to,
            version: mod.version,
            invariant: inv.name,
            description: inv.description,
            error: inv.error,
            block: chain.block,
            now: chain.now,
            at: new Date().toISOString(),
            tx: { from, to, method: txMethod, args: jsonClone(args) },
            trace: traceEntry ? [jsonClone(traceEntry)] : [],
          };
          breaches.push(breach);
          newBreaches.push(breach);
        }
      }

      const blockEntry = {
        kind: 'tx',
        index: blocks.length,
        block: chain.block,
        now: chain.now,
        from,
        to,
        method: txMethod,
        args: jsonClone(args),
        ok: execRes.ok,
        error: execRes.ok ? null : execRes.error,
        gasUsed: traceEntry?.gasUsed ?? 0,
        events: traceEntry?.events ?? [],
        breached: newBreaches.length > 0,
        at: new Date().toISOString(),
      };
      blocks.push(blockEntry);
      if (blocks.length > MAX_BLOCK_HISTORY) blocks.shift();

      const captured = detectCapture(from);
      persist();
      broadcast('tx', blockEntry);
      for (const b of newBreaches) broadcast('breach', b);
      if (captured) broadcast('capture', wargameStatus());

      sendJson(res, 200, {
        ok: execRes.ok,
        result: execRes.ok ? execRes.result : undefined,
        error: execRes.ok ? undefined : execRes.error,
        block: chain.block,
        now: chain.now,
        gasUsed: traceEntry?.gasUsed ?? 0,
        events: traceEntry?.events ?? [],
        trace: traceEntry ? jsonClone(traceEntry) : null,
        invariants: targetInvariants,
        newBreaches,
      });
      return;
    }

    if (method === 'POST' && pathname === '/rpc/advance') {
      if (adminToken && req.headers['x-admin-token'] !== adminToken) {
        sendJson(res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, err.statusCode || 400, { ok: false, error: err.message });
        return;
      }
      try {
        const clk = chain.advance(body.seconds);
        const mined = arena.mineBlock();
        persist();
        broadcast('advance', clk);
        if (mined.executed.some((e) => e.kind === 'bundle')) broadcast('mev', mined);
        sendJson(res, 200, { ok: true, ...clk, mev: mined.executed, wargame: wargameStatus() });
      } catch (err) {
        sendJson(res, 400, { ok: false, error: err.message });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: `not found: ${method} ${pathname}` });
  });

  const heartbeat = setInterval(() => {
    for (const res of sseClients) {
      try {
        res.write(`: ping ${Date.now()}\n\n`);
      } catch {
        sseClients.delete(res);
      }
    }
  }, 25000);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const keeper = keeperIntervalMs > 0 ? setInterval(keeperTick, keeperIntervalMs) : null;

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;

  const close = async () => {
    clearInterval(heartbeat);
    clearInterval(keeper);
    for (const res of sseClients) {
      try {
        res.end();
      } catch {}
    }
    sseClients.clear();
    const closed = new Promise((resolve) => server.close(() => resolve()));
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await closed;
  };

  return { server, port: actualPort, close, chain };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  const srv = await createChainServer();
  process.stdout.write(`Breach Lab chain daemon listening on :${srv.port}\n`);
  const shutdown = async () => {
    await srv.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
