// Breach Lab Incident Museum: agent API (window.breachLab).
//
// A small, deterministic interface so browser agents can inspect and drive
// every museum view without scraping the DOM:
//
//   breachLab.version                      API version string
//   breachLab.listIncidents()              incident summaries, in switcher order
//   breachLab.selectIncident(id)           select a card; returns the view state
//   breachLab.step(index)                  move the replay to a step (0-based)
//   breachLab.setMode('before'|'after')    vulnerable or patched run
//   breachLab.getState()                   current view state
//   breachLab.runCustom({ contract, version, txs, fund? })
//                                          run your own transactions on a fresh
//                                          chain; resolves to the invariant results
//
// Every return value is plain JSON data (a JSON round trip leaves it
// unchanged) and reflects what the page shows: the same calls the buttons use
// drive the DOM, so the API and the page never disagree.
// Plain ES module, zero dependencies, no network access beyond loading the
// repo's own contract modules.

import { createChain } from '../engine/chain.mjs';
import { checkInvariants } from '../engine/invariants.mjs';

export const API_VERSION = 'breach-lab-museum/1.0';

const json = (v) => JSON.parse(JSON.stringify(v));

const NAME_RE = /^[a-z][a-z0-9-]{0,40}$/;
const VERSION_RE = /^v[0-9]{1,2}$/;
const ACTOR_RE = /^[A-Za-z0-9_.-]{1,40}$/;
const MAX_TXS = 64;
const DEFAULT_FUND = 1000000;
const TOKENS = ['USDX', 'GOLDX'];

/** Load src/contracts/<contract>/<version>.mjs, validating both names first. */
export async function loadContract(contract, version) {
  if (typeof contract !== 'string' || !NAME_RE.test(contract)) {
    throw new TypeError(`contract must be a lowercase contract id such as 'flash-loan-router', got ${JSON.stringify(contract)}`);
  }
  if (typeof version !== 'string' || !VERSION_RE.test(version)) {
    throw new TypeError(`version must look like 'v1' or 'v2', got ${JSON.stringify(version)}`);
  }
  let mod;
  try {
    mod = await import(`../contracts/${contract}/${version}.mjs`);
  } catch {
    throw new Error(`${contract} ${version} is not in this repo`);
  }
  if (!mod || !mod.contract || !Array.isArray(mod.invariants)) {
    throw new Error(`${contract} ${version} does not export contract and invariants`);
  }
  return mod;
}

function cleanTxs(txs, address) {
  if (!Array.isArray(txs) || txs.length === 0) throw new TypeError('txs must be a non-empty array');
  if (txs.length > MAX_TXS) throw new RangeError(`at most ${MAX_TXS} transactions per run`);
  return txs.map((tx, i) => {
    if (!tx || typeof tx !== 'object') throw new TypeError(`tx ${i} must be an object`);
    if (typeof tx.from !== 'string' || !ACTOR_RE.test(tx.from)) throw new TypeError(`tx ${i}: from must be a short account name`);
    if (typeof tx.method !== 'string' || !/^[A-Za-z][A-Za-z0-9]{0,40}$/.test(tx.method)) throw new TypeError(`tx ${i}: method must be a method name`);
    const args = tx.args === undefined ? [] : tx.args;
    if (!Array.isArray(args)) throw new TypeError(`tx ${i}: args must be an array`);
    let copy;
    try {
      copy = json(args);
    } catch {
      throw new TypeError(`tx ${i}: args must be JSON data`);
    }
    const to = tx.to === undefined ? address : tx.to;
    if (typeof to !== 'string' || !ACTOR_RE.test(to)) throw new TypeError(`tx ${i}: to must be a short address`);
    return { from: tx.from, to, method: tx.method, args: copy };
  });
}

function cleanFund(fund, txs) {
  const out = {};
  if (fund === undefined) {
    for (const tx of txs) {
      if (!Object.hasOwn(out, tx.from)) out[tx.from] = Object.fromEntries(TOKENS.map((t) => [t, DEFAULT_FUND]));
    }
    return out;
  }
  if (!fund || typeof fund !== 'object' || Array.isArray(fund)) throw new TypeError('fund must map account -> { token: amount }');
  for (const [acct, tokens] of Object.entries(fund)) {
    if (!ACTOR_RE.test(acct)) throw new TypeError(`fund: bad account name ${JSON.stringify(acct)}`);
    if (!tokens || typeof tokens !== 'object') throw new TypeError(`fund.${acct} must map token -> amount`);
    out[acct] = {};
    for (const [token, n] of Object.entries(tokens)) {
      if (!/^[A-Za-z]{1,12}$/.test(token)) throw new TypeError(`fund.${acct}: bad token ${JSON.stringify(token)}`);
      if (!Number.isSafeInteger(n) || n < 0) throw new TypeError(`fund.${acct}.${token} must be a non-negative safe integer`);
      out[acct][token] = n;
    }
  }
  return out;
}

/**
 * Run transactions against one contract version on a fresh chain.
 * The contract is deployed at its own id; every sender is funded with
 * 1,000,000 USDX and 1,000,000 GOLDX of play money unless `fund` is given.
 * @returns {Promise<object>} { ok, contract, version, address, transactions, invariants, allHold, reverted }
 *   ok is true when the run executed (even if transactions reverted or an
 *   invariant failed); bad input rejects with a TypeError or RangeError.
 */
export async function runScenario({ contract, version, txs, fund } = {}) {
  const mod = await loadContract(contract, version);
  const address = mod.id ?? contract;
  const list = cleanTxs(txs, address);
  const funds = cleanFund(fund, list);
  const chain = createChain();
  chain.deploy(address, mod.contract);
  for (const [acct, tokens] of Object.entries(funds)) {
    for (const [token, n] of Object.entries(tokens)) chain.fund(acct, token, n);
  }
  for (const tx of list) chain.execute(tx);
  const results = checkInvariants({ state: chain.state, address }, mod.invariants);
  const describe = (name) => (mod.invariants.find((x) => x.name === name) || {}).description ?? null;
  const transactions = chain.trace.map((t) => ({
    index: t.index,
    from: t.from,
    to: t.to,
    method: t.method,
    args: t.args,
    ok: t.ok,
    error: t.ok ? null : t.error ?? null,
  }));
  return json({
    ok: true,
    contract,
    version,
    address,
    transactions,
    reverted: transactions.filter((t) => !t.ok).length,
    invariants: results.map((r) => ({ name: r.name, ok: r.ok, description: describe(r.name), error: r.error ?? null })),
    allHold: results.every((r) => r.ok === true),
  });
}

/** One plain-English line for a runScenario result. */
export function describeRun(r) {
  if (!r || r.ok !== true) return `Run failed: ${r && r.error ? r.error : 'unknown error'}`;
  const n = r.transactions.length;
  const broken = r.invariants.filter((i) => !i.ok).map((i) => i.name);
  const head = `${r.contract} ${r.version}: ${n} transaction${n === 1 ? '' : 's'} ran${r.reverted ? `, ${r.reverted} reverted` : ''}.`;
  return broken.length === 0
    ? `${head} Every invariant holds (${r.invariants.map((i) => i.name).join(', ')}).`
    : `${head} Broken: ${broken.join(', ')}.`;
}

/**
 * Build the agent API over the museum's live controllers.
 * @param {{ items: () => object[], select: (id: string) => boolean,
 *           story: () => object|null, compare: () => object|null,
 *           selected: () => string|null, onCustom?: (result: object) => void }} hooks
 */
export function createAgentApi(hooks) {
  const items = () => (typeof hooks.items === 'function' ? hooks.items() : []);
  const state = () => {
    const story = hooks.story ? hooks.story() : null;
    const s = story && typeof story.getState === 'function' ? story.getState() : null;
    const id = hooks.selected ? hooks.selected() : null;
    const item = items().find((it) => it.id === id) ?? null;
    return json({
      version: API_VERSION,
      selectedId: id,
      status: item ? item.status : null,
      title: item ? item.title : null,
      mode: s ? s.mode : 'before',
      hasPatchedRun: !!(item && item.after),
      step: s ? s.step : 0,
      totalSteps: s ? s.steps : 0,
      invariant: item ? item.invariant ?? null : null,
      invariantHeld: s ? s.invariantHeld : null,
      caption: s ? s.caption : null,
      actual: s ? s.actual : null,
      accounted: s ? s.accounted : null,
      unit: s ? s.unit : null,
      playing: s ? s.playing : false,
    });
  };

  const api = {
    version: API_VERSION,
    listIncidents() {
      return json(items().map((it) => ({
        id: it.id,
        kind: it.kind,
        status: it.status,
        title: it.title,
        storyTitle: it.storyTitle ?? it.title,
        tldr: it.tldr,
        contract: it.contract,
        version: it.version,
        invariant: it.invariant ?? null,
        patch: it.patch ?? null,
        beforeSteps: it.before?.steps?.length ?? 0,
        afterSteps: it.after ? it.after.steps.length : null,
      })));
    },
    selectIncident(id) {
      if (!items().some((it) => it.id === id)) throw new RangeError(`unknown incident ${JSON.stringify(id)}`);
      hooks.select(id);
      return state();
    },
    step(index) {
      const story = hooks.story ? hooks.story() : null;
      if (!story) throw new Error('no incident is selected');
      if (!Number.isInteger(index)) throw new TypeError('step index must be an integer');
      story.step(index);
      return state();
    },
    setMode(mode) {
      if (mode !== 'before' && mode !== 'after') throw new RangeError(`mode must be 'before' or 'after', got ${JSON.stringify(mode)}`);
      const story = hooks.story ? hooks.story() : null;
      if (!story) throw new Error('no incident is selected');
      story.setMode(mode);
      const compare = hooks.compare ? hooks.compare() : null;
      if (compare && typeof compare.show === 'function') compare.show(story.getState().mode);
      return state();
    },
    getState() {
      return state();
    },
    async runCustom(spec) {
      const result = await runScenario(spec ?? {});
      if (typeof hooks.onCustom === 'function') hooks.onCustom(result);
      return result;
    },
  };
  return Object.freeze(api);
}

// ------------------------------------------------------------ museum page hooks

/** Parse the replay's "k / n" step index; null when the replay is not drawn. */
function readStepIndex(doc) {
  const el = doc.querySelector('#replay .step-index');
  const m = el ? /^(\d+)\s*\/\s*(\d+)$/.exec(el.textContent.trim()) : null;
  return m ? { step: Math.max(0, Number(m[1]) - 1), steps: Number(m[2]) } : null;
}

/**
 * Hooks for createAgentApi over the museum page (src/page/museum-ui.mjs).
 * Every action goes through the page's own buttons (exhibit cards, replay
 * Reset/Next, the patched-run toggle) and every reading comes back from the
 * DOM, so the API can never disagree with what a visitor sees. Step data
 * (invariant health, caption, held vs claimed) comes from the same
 * narratives the page draws.
 * @param {Document} doc
 * @param {{ narratives: object[], incidents: object[] }} data
 */
export function createMuseumHooks(doc, { narratives, incidents }) {
  if (!doc || typeof doc.querySelector !== 'function') throw new TypeError('createMuseumHooks needs a document');
  const meta = new Map((incidents ?? []).map((i) => [i.id, i]));
  const items = json((narratives ?? []).map((n) => {
    const m = meta.get(n.id) ?? {};
    return {
      ...n,
      storyTitle: n.title,
      title: m.title ?? n.title,
      contract: m.contract ?? null,
      version: m.version ?? null,
      invariant: m.invariant ?? null,
      patch: m.patch ?? null,
    };
  }));
  const byId = (id) => items.find((it) => it.id === id) ?? null;
  const selected = () => {
    const b = doc.querySelector('#switcher button.incident[aria-pressed="true"]');
    return b ? b.dataset.id ?? null : null;
  };
  const compareEl = () => doc.querySelector('#toggle .compare');
  const toggleBtn = () => doc.querySelector('#toggle button.toggle');
  const click = (sel) => {
    const el = doc.querySelector(sel);
    if (!el) throw new Error(`the page has no ${sel}`);
    el.click();
  };

  const story = {
    getState() {
      const item = byId(selected());
      const at = readStepIndex(doc) ?? { step: 0, steps: 0 };
      const mode = compareEl()?.dataset.spotlight === 'after' ? 'after' : 'before';
      const s = item && item.before && item.before.steps[at.step] ? item.before.steps[at.step] : null;
      const play = doc.querySelector('#replay .step-play');
      return {
        mode,
        step: at.step,
        steps: at.steps,
        invariantHeld: s ? s.invariantHeld : null,
        caption: s ? s.caption : null,
        actual: s ? s.actual : null,
        accounted: s ? s.accounted : null,
        unit: s ? s.unit : null,
        playing: play ? play.getAttribute('aria-pressed') === 'true' : false,
      };
    },
    step(index) {
      const total = readStepIndex(doc)?.steps ?? 0;
      if (index < 0 || index >= total) throw new RangeError(`step must be 0..${Math.max(0, total - 1)}, got ${index}`);
      click('#replay button.step-reset');
      for (let i = 0; i < index; i += 1) click('#replay button.step-next');
    },
    setMode(mode) {
      const btn = toggleBtn();
      const current = compareEl()?.dataset.spotlight === 'after' ? 'after' : 'before';
      if (mode === current) return;
      if (!btn || btn.disabled) throw new Error('this exhibit has no patched run to show');
      btn.click();
    },
  };

  return {
    items: () => items,
    selected,
    select: (id) => {
      const b = [...doc.querySelectorAll('#switcher button.incident')].find((x) => x.dataset.id === id);
      if (!b) return false;
      b.click();
      return true;
    },
    story: () => (selected() ? story : null),
    compare: () => null,
  };
}
