#!/usr/bin/env node
// Breach Lab Always-On Multiplayer Chain Daemon MVP.
//
// Zero-dependency Node 22 ESM HTTP RPC + SSE server running all latest
// contracts from src/data/manifest.mjs on a persistent, gas-metered chain.
//
// Exports:
//   createChainServer({ dataDir?, port?, gasLimit?, faucetAmount?, adminToken? })
//     -> Promise<{ server, port, close, chain }>
//
// Persistence:
//   Saves chain.snapshot() plus faucet claims, tx history, tx counts, and live
//   breaches atomically to <dataDir>/chain-state.json (tmp + rename), restoring
//   exact balances, storage, clock, events, and claims on restart.

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createChain } from '../src/engine/chain.mjs';
import { checkInvariants } from '../src/engine/invariants.mjs';
import { contracts as manifestContracts } from '../src/data/manifest.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(MODULE_DIR, '..');

const DEFAULT_PORT = 8080;
const DEFAULT_GAS_LIMIT = 100000;
const DEFAULT_FAUCET_AMOUNT = 5000;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_BLOCK_HISTORY = 500;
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
  for (const entry of manifestContracts) {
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
      meta: entry.meta || null,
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
 *   adminToken?: string
 * }} [opts]
 * @returns {Promise<{ server: http.Server, port: number, close: () => Promise<void>, chain: object }>}
 */
export async function createChainServer(opts = {}) {
  const dataDir = opts.dataDir ? path.resolve(opts.dataDir) : path.resolve(process.env.DATA_DIR || path.join(REPO_ROOT, '.data'));
  const port = opts.port !== undefined ? Number(opts.port) : Number(process.env.PORT || DEFAULT_PORT);
  const gasLimit = opts.gasLimit !== undefined ? Number(opts.gasLimit) : DEFAULT_GAS_LIMIT;
  const faucetAmount = opts.faucetAmount !== undefined ? Number(opts.faucetAmount) : DEFAULT_FAUCET_AMOUNT;
  const adminToken = opts.adminToken ?? process.env.ADMIN_TOKEN ?? null;

  if (!Number.isSafeInteger(faucetAmount) || faucetAmount <= 0) {
    throw new RangeError('faucetAmount must be a positive safe integer');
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

  function persist() {
    writeJsonAtomic(stateFile, {
      version: 1,
      savedAt: new Date().toISOString(),
      snapshot: chain.snapshot(),
      faucetClaims: [...faucetClaims].sort(),
      blocks: blocks.slice(-MAX_BLOCK_HISTORY),
      breaches,
      txCounts,
    });
  }

  // Ensure initial clean state file exists on fresh boot.
  if (!persisted) persist();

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

  function buildLeaderboard() {
    const contractIds = new Set(deployed.keys());
    const agentNames = new Set([
      ...faucetClaims,
      ...Object.keys(txCounts),
      ...Object.keys(chain.state.balances).filter((addr) => !contractIds.has(addr)),
    ]);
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
      if (!AGENT_RE.test(agent) || deployed.has(agent)) {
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

      persist();
      broadcast('tx', blockEntry);
      for (const b of newBreaches) broadcast('breach', b);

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
        persist();
        broadcast('advance', clk);
        sendJson(res, 200, { ok: true, ...clk });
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

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;

  const close = async () => {
    clearInterval(heartbeat);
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
