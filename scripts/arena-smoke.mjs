#!/usr/bin/env node
// Breach Lab arena smoke suite (zero dependencies).
//
//   node scripts/arena-smoke.mjs [--rpc <url>] [--agent <name>] [--json] [--timeout <ms>]
//
// Verifies a live or local chain-daemon RPC cleanly and prints one status line per endpoint:
//   /healthz, /rpc/state, /rpc/mempool, /rpc/mev-leaderboard, /rpc/wargame
// Exit code 0 when every REQUIRED check passes. The MEV endpoints (/rpc/mempool, /rpc/mev-leaderboard)
// are reported as SKIP (not FAIL) on a daemon that predates the MEV Searcher League (HTTP 404).

const DEFAULT_RPC = 'https://breach-lab-chain.fly.dev';

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

export const CHECKS = [
  { path: '/healthz', required: true, validate: (j) => (j && j.ok === true ? 'ok block=' + j.block : 'healthz did not report ok:true') },
  { path: '/rpc/state', required: true, validate: (j) => (isObj(j) && isObj(j.balances) && isObj(j.storage) && Number.isFinite(j.block)
    ? 'block=' + j.block + ' contracts=' + (Array.isArray(j.contracts) ? j.contracts.length : '?') : 'state is missing balances, storage or block') },
  { path: '/rpc/mempool', required: false, validate: (j) => (j && j.ok === true && Array.isArray(j.pending) ? 'pending=' + j.pending.length : 'mempool must be { ok: true, pending: [] }') },
  { path: '/rpc/mev-leaderboard', required: false, validate: (j) => (j && j.ok === true && Array.isArray(j.leaderboard) ? 'searchers=' + j.leaderboard.length : 'leaderboard must be { ok: true, leaderboard: [] }') },
  { path: '/rpc/wargame', required: true, validate: (j) => (isObj(j) && Object.keys(j).length > 0 ? 'keys=' + Object.keys(j).slice(0, 4).join(',') : 'wargame returned no data') },
];

export async function runSmoke({ rpc = DEFAULT_RPC, timeoutMs = 10000, fetchImpl = globalThis.fetch } = {}) {
  const base = String(rpc).replace(/\/+$/, '');
  const results = [];
  for (const check of CHECKS) {
    const started = Date.now();
    let row = { path: check.path, required: check.required, status: 'FAIL', detail: '' };
    try {
      const ctl = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = ctl ? setTimeout(() => ctl.abort(), timeoutMs) : null;
      const res = await fetchImpl(base + check.path, { headers: { accept: 'application/json' }, signal: ctl ? ctl.signal : undefined });
      if (timer) clearTimeout(timer);
      row.http = res.status;
      if (res.status === 404 && !check.required) {
        row = { ...row, status: 'SKIP', detail: 'not served by this daemon (HTTP 404)' };
      } else if (!res.ok) {
        row.detail = 'HTTP ' + res.status;
      } else {
        const json = await res.json();
        const msg = check.validate(json);
        const good = !/must be|did not|missing|returned no/.test(msg);
        row = { ...row, status: good ? 'PASS' : 'FAIL', detail: msg };
      }
    } catch (err) {
      row.detail = 'network error: ' + String((err && err.message) || err);
    }
    row.ms = Date.now() - started;
    results.push(row);
  }
  const failed = results.filter((r) => r.status === 'FAIL' && r.required);
  return { ok: failed.length === 0, rpc: base, results };
}

function parseArgs(argv) {
  const out = { rpc: DEFAULT_RPC, json: false, timeoutMs: 10000 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--rpc') out.rpc = String(argv[++i] || DEFAULT_RPC);
    else if (argv[i] === '--json') out.json = true;
    else if (argv[i] === '--timeout') out.timeoutMs = Number(argv[++i]) || out.timeoutMs;
  }
  return out;
}

async function main() {
  const args = parseArgs((globalThis.process && globalThis.process.argv ? globalThis.process.argv : []).slice(2));
  const report = await runSmoke(args);
  if (args.json) console.log(JSON.stringify(report));
  else {
    console.log('arena-smoke: ' + report.rpc);
    for (const r of report.results) console.log('  [' + r.status + '] ' + r.path.padEnd(22) + (r.required ? ' ' : ' (optional) ') + r.detail + ' (' + r.ms + 'ms)');
    console.log(report.ok ? 'arena-smoke: OK' : 'arena-smoke: FAILED');
  }
  if (!report.ok && globalThis.process) globalThis.process.exitCode = 1;
}

const isMain = typeof globalThis.process !== 'undefined' && globalThis.process.argv[1]
  && import.meta.url.endsWith(globalThis.process.argv[1].split('/').pop());
if (isMain) main();
