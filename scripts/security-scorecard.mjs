// Breach Lab security scorecard.
//
//   node scripts/security-scorecard.mjs              GitHub-flavoured Markdown (default)
//   node scripts/security-scorecard.mjs --markdown   the same, spelled out
//   node scripts/security-scorecard.mjs --json       one JSON document
//
// Re-runs every recorded check in the repo on fresh chains and reports the
// result per contract. Nothing is read from src/data/manifest.mjs: the script
// discovers modules the way scripts/sync-manifest.mjs does, so a contract,
// exploit or patch that is on disk but not yet synced is still checked.
//
//   contracts   src/contracts/<id>/v<N>.mjs  every version: normalUse() on a
//               fresh chain must not throw and must leave every invariant true.
//   exploits    exploits/<id>.mjs (not mev-*)  runExploit() from the harness
//               must still break the invariant the exhibit names.
//   patches     patches/<id>.mjs  verifyPatch() from the harness replays the
//               recorded exploit against the patched version: no invariant may
//               break, and normalUse must still pass on a fresh chain.
//   MEV         exploits/mev-*.mjs  run() twice: both results identical,
//               ok === true and a positive attackerProfit.
//
// An exploit with no patch is an open zero-day, the same rule the museum uses;
// so is one whose patch no longer verifies.
// A contract is 'open' if any exploit against it is unpatched, 'patched' if it
// was broken and every break is patched, and 'unbroken' otherwise.
//
// Determinism: every list is sorted by id (versions by number), every object
// is written with sorted keys, and nothing reads the clock, the machine or a
// random source, so the same repo always prints the same bytes. Console output
// from the modules under test goes to stderr, so stdout holds only the report.
//
// Exit code 0 when every check passes, 1 when any fails, 2 for a bad flag.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createChain } from '../src/engine/chain.mjs';
import { checkInvariants } from '../src/engine/invariants.mjs';
import { runExploit, verifyPatch } from '../src/harness/harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const VERSION_FILE = /^v([1-9]\d*)\.mjs$/;
const USAGE = 'usage: node scripts/security-scorecard.mjs [--markdown | --json]';

/** Plain code-unit order, so sorting never depends on the locale. */
const byText = (a, b) => (a === b ? 0 : a < b ? -1 : 1);
const byId = (a, b) => byText(a.id, b.id);

/** Directory entry names that pass `keep`, sorted. A missing directory has none. */
function listNames(dir, keep) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).filter(keep).map((e) => e.name).sort(byText);
}

const isModuleFile = (e) => e.isFile() && e.name.endsWith('.mjs');
const load = (file) => import(pathToFileURL(file).href);

/** An error's message with repo paths made relative, so it reads the same in every clone. */
function messageOf(err) {
  const text = err && typeof err.message === 'string' && err.message ? err.message : String(err);
  return text.split(`${pathToFileURL(ROOT).href}/`).join('').split(`${ROOT}${path.sep}`).join('');
}

/** Names of the invariants that do not hold in `results` from checkInvariants. */
const brokenNames = (results) => results.filter((r) => r.ok !== true).map((r) => r.name).sort(byText);

/** normalUse on a fresh chain configured the way the harness replays that version. */
function checkNormalUse(mod, id) {
  try {
    const chain = createChain({ strictOrigin: Boolean(mod.strictOrigin), revokeCtxOnExit: Boolean(mod.strictCtx || mod.revokeCtxOnExit) });
    chain.deploy(id, mod.contract);
    mod.normalUse(chain, id);
    const results = checkInvariants({ state: chain.state, address: id }, mod.invariants);
    const broken = brokenNames(results);
    return { ok: broken.length === 0, invariants: results.length, broken };
  } catch (err) {
    return { ok: false, invariants: 0, broken: [], error: messageOf(err) };
  }
}

async function scanContracts() {
  const dir = path.join(ROOT, 'src', 'contracts');
  const contracts = [];
  for (const id of listNames(dir, (e) => e.isDirectory())) {
    const files = listNames(path.join(dir, id), (e) => e.isFile() && VERSION_FILE.test(e.name))
      .sort((a, b) => Number(VERSION_FILE.exec(a)[1]) - Number(VERSION_FILE.exec(b)[1]));
    if (files.length === 0) continue;
    const versions = [];
    for (const name of files) {
      const version = name.slice(0, -'.mjs'.length);
      let normalUse;
      try {
        const mod = await load(path.join(dir, id, name));
        normalUse = mod.id === id && mod.version === version
          ? checkNormalUse(mod, id)
          : { ok: false, invariants: 0, broken: [], error: `exports id '${mod.id}' version '${mod.version}', expected '${id}' '${version}'` };
      } catch (err) {
        normalUse = { ok: false, invariants: 0, broken: [], error: `cannot load: ${messageOf(err)}` };
      }
      versions.push({ version, normalUse });
    }
    contracts.push({ id, latest: versions[versions.length - 1].version, versions });
  }
  return contracts;
}

/** Default exports of every module in `dir` whose name passes `keep`, by file id. */
async function loadModules(dir, keep) {
  const out = [];
  for (const name of listNames(path.join(ROOT, dir), (e) => isModuleFile(e) && keep(e.name))) {
    const id = name.slice(0, -'.mjs'.length);
    try {
      const mod = await load(path.join(ROOT, dir, name));
      out.push({ id, mod, value: mod.default });
    } catch (err) {
      out.push({ id, error: `cannot load: ${messageOf(err)}` });
    }
  }
  return out;
}

function checkExploit({ id, value, error }) {
  const row = { id, contract: value?.target?.id ?? null, version: value?.target?.version ?? null, invariant: value?.invariant ?? null };
  if (error) return { ...row, ok: false, error };
  if (value?.id !== id) return { ...row, ok: false, error: `default export id must be '${id}'` };
  try {
    const run = runExploit(value);
    return run.ok ? { ...row, ok: true } : { ...row, ok: false, error: `${value.invariant} still holds: the exhibit no longer reproduces` };
  } catch (err) {
    return { ...row, ok: false, error: messageOf(err) };
  }
}

/**
 * Some patch modules carry the exploit itself, others a { id, counterexample }
 * wrapper; both name the exploit by id, so the patch is replayed against the
 * recorded module in exploits/, exactly as the per-patch checks do.
 */
function checkPatch({ id, value, error }, recorded) {
  const target = value?.target ?? value?.patched;
  const row = { id, exploit: value?.exploit?.id ?? null, contract: target?.id ?? null, version: target?.version ?? null };
  if (error) return { ...row, ok: false, error };
  if (value?.id !== id) return { ...row, ok: false, error: `default export id must be '${id}'` };
  const exploit = recorded.get(row.exploit);
  if (!exploit) return { ...row, ok: false, error: `fixes '${row.exploit}', which is not a recorded exploit` };
  try {
    const run = verifyPatch({ exploit, patched: target });
    const out = { ...row, exploitBlocked: run.exploitBlocked, normalUseOk: run.normalUseOk };
    if (run.ok) return { ...out, ok: true };
    const broken = brokenNames(run.results);
    return { ...out, ok: false, error: run.exploitBlocked ? 'normalUse fails on the patched version' : `exploit still breaks ${broken.join(', ')}` };
  } catch (err) {
    return { ...row, ok: false, error: messageOf(err) };
  }
}

/** The contract an MEV exhibit runs against: its target, else the one address its bundle calls. */
function mevContract(value, result, contractIds) {
  if (typeof value?.target?.id === 'string') return value.target.id;
  const called = [...new Set((result?.bundle ?? []).map((tx) => tx?.to))].filter((to) => contractIds.has(to));
  return called.length === 1 ? called[0] : null;
}

function checkMev({ id, mod, value, error }, contractIds) {
  const row = { id, title: value?.title ?? null, contract: null };
  if (error) return { ...row, ok: false, error };
  const run = value?.run ?? mod.runSandwichExhibit ?? mod.runMevExhibit ?? mod.run;
  if (typeof run !== 'function') return { ...row, ok: false, error: 'exports no run() function' };
  try {
    const first = run();
    const deterministic = JSON.stringify(first) === JSON.stringify(run());
    const out = {
      ...row,
      contract: mevContract(value, first, contractIds),
      bundleTxs: Array.isArray(first?.bundleResults) ? first.bundleResults.length : 0,
      attackerProfit: typeof first?.attackerProfit === 'number' ? first.attackerProfit : null,
      victimSlippage: typeof first?.victimSlippage === 'number' ? first.victimSlippage : null,
      deterministic,
    };
    const problems = [];
    if (!deterministic) problems.push('two runs differ');
    if (first?.ok !== true) problems.push('bundle did not run cleanly');
    if (!(out.attackerProfit > 0)) problems.push('no attacker profit');
    return problems.length ? { ...out, ok: false, error: problems.join('; ') } : { ...out, ok: true };
  } catch (err) {
    return { ...row, ok: false, error: messageOf(err) };
  }
}

/** Run every check with module console output moved to stderr. */
async function collect() {
  const saved = { log: console.log, info: console.info, debug: console.debug };
  console.log = console.info = console.debug = (...args) => console.error(...args);
  try {
    const contracts = await scanContracts();
    const ids = new Set(contracts.map((c) => c.id));
    const exploitModules = await loadModules('exploits', (n) => !n.startsWith('mev-'));
    const recorded = new Map(exploitModules.filter((m) => m.value?.id === m.id).map((m) => [m.id, m.value]));
    const exploits = exploitModules.map(checkExploit);
    const patches = (await loadModules('patches', () => true)).map((m) => checkPatch(m, recorded));
    const mev = (await loadModules('exploits', (n) => n.startsWith('mev-'))).map((m) => checkMev(m, ids));
    return { contracts, exploits, patches, mev };
  } finally {
    Object.assign(console, saved);
  }
}

export async function buildScorecard() {
  const { contracts, exploits, patches, mev } = await collect();
  // An exploit counts as patched only while its patch still verifies.
  const patchFor = new Map();
  for (const p of patches) if (p.exploit && !patchFor.has(p.exploit)) patchFor.set(p.exploit, p);
  for (const e of exploits) {
    const patch = patchFor.get(e.id);
    e.patch = patch?.id ?? null;
    e.status = patch?.ok ? 'patched' : 'open';
  }

  const failures = [];
  const fail = (kind, id, error) => failures.push({ kind, id, error });
  const known = new Set(contracts.map((c) => c.id));
  const rows = contracts.map((c) => {
    const own = (list) => list.filter((x) => x.contract === c.id);
    const row = { ...c, exploits: own(exploits), patches: own(patches), mevExhibits: own(mev) };
    for (const v of c.versions) if (!v.normalUse.ok) fail('normalUse', `${c.id}@${v.version}`, v.normalUse.error ?? `invariants fail: ${v.normalUse.broken.join(', ')}`);
    const hits = row.exploits;
    row.status = hits.length === 0 ? 'unbroken' : hits.some((e) => e.status === 'open') ? 'open' : 'patched';
    row.ok = c.versions.every((v) => v.normalUse.ok) && [...hits, ...row.patches, ...row.mevExhibits].every((x) => x.ok);
    return row;
  });
  for (const e of exploits) if (!e.ok) fail('exploit', e.id, e.error);
  for (const p of patches) if (!p.ok) fail('patch', p.id, p.error);
  for (const m of mev) if (!m.ok) fail('mev', m.id, m.error);
  // An exhibit aimed at no discovered contract would vanish from the table; name it instead.
  // A module that already failed is listed above.
  for (const x of [...exploits, ...patches, ...mev]) {
    if (x.ok && x.contract !== null && !known.has(x.contract)) fail('orphan', x.id, `targets unknown contract '${x.contract}'`);
  }

  failures.sort((a, b) => byText(a.kind, b.kind) || byText(a.id, b.id));
  const contractVersions = contracts.reduce((n, c) => n + c.versions.length, 0);
  return {
    totals: {
      contracts: contracts.length,
      contractVersions,
      exploits: exploits.length,
      patches: patches.length,
      mevExhibits: mev.length,
      openZeroDays: exploits.filter((e) => e.status === 'open').length,
      checks: contractVersions + exploits.length + patches.length + mev.length,
    },
    allChecksOk: failures.length === 0,
    failedCount: failures.length,
    failures,
    contracts: rows.sort(byId),
    mevExhibits: [...mev].sort(byId),
  };
}

/** JSON with object keys sorted at every depth, so key order never depends on code paths. */
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort(byText).map((k) => [k, canonical(value[k])]));
}

/** A table cell: pipes escaped and line breaks flattened, so a cell can never split a row. */
const cell = (v) => String(v ?? '—').replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');
const table = (head, align, rows) => [
  `| ${head.join(' | ')} |`,
  `| ${align.map((a) => (a === 'r' ? '---:' : '---')).join(' | ')} |`,
  ...rows.map((r) => `| ${r.map(cell).join(' | ')} |`),
];
const passed = (list) => `${list.filter((x) => x.ok).length}/${list.length}`;
const mark = (ok) => (ok ? 'pass' : '**FAIL**');

export function renderMarkdown(card) {
  const t = card.totals;
  const lines = ['# Breach Lab security scorecard', ''];
  lines.push(card.allChecksOk
    ? `All ${t.checks} checks pass: every contract version's normalUse, every recorded exploit, every patch and every MEV exhibit.`
    : `**${card.failedCount} of ${t.checks} checks failed.** See the failures below.`);
  lines.push('', ...table(
    ['contracts', 'versions', 'exploits', 'patches', 'MEV exhibits', 'open zero-days'],
    ['r', 'r', 'r', 'r', 'r', 'r'],
    [[t.contracts, t.contractVersions, t.exploits, t.patches, t.mevExhibits, t.openZeroDays]],
  ));

  lines.push('', '## Contracts', '', ...table(
    ['contract', 'latest', 'normalUse', 'exploits reproduced', 'patches verified', 'MEV', 'status', 'result'],
    ['l', 'l', 'r', 'r', 'r', 'r', 'l', 'l'],
    card.contracts.map((c) => [`\`${c.id}\``, c.latest, passed(c.versions.map((v) => v.normalUse)),
      passed(c.exploits), passed(c.patches), passed(c.mevExhibits), c.status, mark(c.ok)]),
  ));

  const exploits = card.contracts.flatMap((c) => c.exploits);
  const patches = new Map(card.contracts.flatMap((c) => c.patches).map((p) => [p.id, p]));
  lines.push('', '## Exploits', '', ...table(
    ['exploit', 'target', 'invariant', 'reproduces', 'fixed by', 'patch holds'],
    ['l', 'l', 'l', 'l', 'l', 'l'],
    [...exploits].sort(byId).map((e) => [`\`${e.id}\``, `${e.contract} ${e.version}`, e.invariant, mark(e.ok),
      e.patch ? `\`${e.patch}\` (${patches.get(e.patch)?.version ?? '?'})` : 'open zero-day',
      e.patch ? mark(patches.get(e.patch)?.ok) : '—']),
  ));

  if (card.mevExhibits.length > 0) {
    lines.push('', '## MEV exhibits', '', ...table(
      ['exhibit', 'contract', 'bundle txs', 'attacker profit', 'victim slippage', 'deterministic', 'result'],
      ['l', 'l', 'r', 'r', 'r', 'l', 'l'],
      card.mevExhibits.map((m) => [`\`${m.id}\``, m.contract, m.bundleTxs, m.attackerProfit, m.victimSlippage,
        m.deterministic === undefined ? '—' : m.deterministic ? 'yes' : 'no', mark(m.ok)]),
    ));
  }

  if (card.failures.length > 0) {
    lines.push('', '## Failures', '', ...table(['kind', 'id', 'reason'], ['l', 'l', 'l'],
      card.failures.map((f) => [f.kind, `\`${f.id}\``, f.error])));
  }
  return `${lines.join('\n')}\n`;
}

async function main(argv) {
  const flags = new Set(argv);
  const unknown = argv.filter((a) => !['--json', '--markdown', '--help', '-h'].includes(a));
  if (flags.has('--help') || flags.has('-h')) return void console.log(USAGE);
  if (unknown.length > 0 || (flags.has('--json') && flags.has('--markdown'))) {
    console.error(unknown.length ? `security-scorecard: unknown option ${unknown[0]}` : 'security-scorecard: choose one of --json and --markdown');
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  const card = await buildScorecard();
  process.stdout.write(flags.has('--json') ? `${JSON.stringify(canonical(card), null, 2)}\n` : renderMarkdown(card));
  if (!card.allChecksOk) process.exitCode = 1;
}

// Run only when started as a script, so buildScorecard() can also be imported.
// Real paths, so a symlinked checkout or script path still counts as this file.
const realPath = (file) => (fs.existsSync(file) ? fs.realpathSync(file) : file);
if (process.argv[1] && realPath(path.resolve(process.argv[1])) === realPath(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(`security-scorecard: ${messageOf(err)}`);
    process.exitCode = 1;
  });
}
