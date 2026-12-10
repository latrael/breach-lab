// Breach Lab Incident Museum: "Try It Yourself" sandbox (#sandbox).
//
// renderSandbox(el, { items, runCustom, replayExploit }) draws into el (the
// [data-body="sandbox"] body of the #sandbox section):
//   - one-click presets (button[data-preset].sandbox-preset): replay a museum
//     exploit against v1 and, when merged, its v2 patch; or a short normal flow;
//   - a custom runner: pick a contract and version, write the transactions as
//     JSON, press Run (button[data-action="run"].sandbox-run);
//   - .sandbox-output: plain-English invariant results, v1 next to v2;
//   - the transaction & invariant workbench (./workbench.mjs) below them:
//     multi-step fund/tx/advance sequences with per-step balance diffs, gas,
//     events, invariant lights and a #workbench/ permalink.
// The contract and version pickers come from src/data/manifest.mjs, so a
// contract synced into the repo shows up here with no edit to this file.
// The custom runner calls the same runCustom as window.breachLab, so the page
// and the agent API always show the same result.
// Every DOM write uses textContent or attributes. Plain ES module, no
// dependencies.

import { describeRun } from './agent-api.mjs';
import { contracts } from '../data/manifest.mjs';
import { renderWorkbench } from './workbench.mjs';

// Layout and colour live in src/page/styles.css so the sandbox matches the
// editorial page; this module only builds DOM.

/** Contract ids the custom runner offers, in manifest order. */
export const CONTRACT_CHOICES = Object.freeze(contracts.map((c) => c.id));

/** Contract id -> its versions in manifest order (oldest first), for the version picker. */
const VERSIONS = new Map(contracts.map((c) => [c.id, c.versions]));

/** Simple custom presets: ordinary flows anyone can edit. */
export const CUSTOM_PRESETS = Object.freeze([
  {
    id: 'router-deposits',
    label: 'Router: two deposits, one invalid',
    contract: 'flash-loan-router',
    txs: [
      { from: 'alice', method: 'deposit', args: [1000] },
      { from: 'bob', method: 'deposit', args: [0] },
    ],
  },
  {
    id: 'vault-deposit-redeem',
    label: 'Vault: deposit then redeem',
    contract: 'share-vault',
    txs: [
      { from: 'alice', method: 'deposit', args: [500] },
      { from: 'alice', method: 'redeem', args: [200] },
    ],
  },
]);

function make(doc, tag, cls, text, attrs) {
  const node = doc.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined && text !== null) node.textContent = String(text);
  if (attrs) for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) node.setAttribute(k, String(v));
  return node;
}

function resultCard(doc, heading, r) {
  const card = make(doc, 'section', 'sandbox-result', null, {
    'data-hold': r && r.ok === true ? String(r.allHold) : 'error',
    'data-contract': r?.contract ?? '',
    'data-version': r?.version ?? '',
  });
  card.append(make(doc, 'strong', 'sandbox-result-title', heading));
  card.append(make(doc, 'p', 'sandbox-hint', r && r.ok === true ? describeRun(r) : `Could not run: ${r?.error ?? 'unknown error'}`));
  if (r && r.ok === true) {
    const ul = make(doc, 'ul', 'sandbox-invariants');
    for (const inv of r.invariants) {
      ul.append(make(doc, 'li', 'sandbox-invariant', `${inv.ok ? 'holds' : 'BROKEN'}: ${inv.name}${inv.description ? ` (${inv.description})` : ''}`, { 'data-ok': String(inv.ok) }));
    }
    card.append(ul);
  }
  return card;
}

/**
 * Render the sandbox.
 * @param {HTMLElement} el the #sandbox mount
 * @param {{ items: object[],
 *           runCustom: (spec: object) => Promise<object>,
 *           replayExploit: (id: string) => Promise<{ before: object, after: object|null }>,
 *           workbench?: object }} deps  workbench: options for renderWorkbench (optional)
 * @returns {{ show(results: {heading: string, result: object}[]): void, runPreset(id: string): Promise<object[]>,
 *             workbench: object|null }}
 */
export function renderSandbox(el, deps) {
  if (!el || typeof el.replaceChildren !== 'function') throw new TypeError('renderSandbox needs an element');
  const doc = el.ownerDocument;
  const items = Array.isArray(deps?.items) ? deps.items : [];

  const root = make(doc, 'div', 'sandbox');

  const presets = make(doc, 'div', 'sandbox-presets', null, { role: 'group', 'aria-label': 'Sandbox presets' });
  const output = make(doc, 'div', 'sandbox-output', null, { 'aria-live': 'polite', 'data-columns': '1' });
  output.append(make(doc, 'p', 'sandbox-hint', 'Pick a preset or press Run to see results here.'));

  const show = (results) => {
    output.setAttribute('data-columns', String(Math.min(2, results.length || 1)));
    output.replaceChildren(...results.map(({ heading, result }) => resultCard(doc, heading, result)));
  };

  const presetDefs = [];
  for (const it of items) {
    if (it.kind !== 'exploit') continue;
    presetDefs.push({ id: `replay-${it.id}`, label: `Replay: ${it.storyTitle ?? it.title}`, kind: 'exploit', incident: it.id });
  }
  for (const p of CUSTOM_PRESETS) presetDefs.push({ ...p, kind: 'custom' });

  const buttons = [];
  const press = (id) => buttons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.preset === id)));

  // Custom runner form
  const form = make(doc, 'div', 'sandbox-form');
  const fContract = make(doc, 'div', 'sandbox-field');
  const contractSel = make(doc, 'select', 'sandbox-contract', null, { id: 'sandbox-contract' });
  for (const c of CONTRACT_CHOICES) contractSel.append(make(doc, 'option', null, c, { value: c }));
  fContract.append(make(doc, 'label', null, 'Contract', { for: 'sandbox-contract' }), contractSel);
  const fVersion = make(doc, 'div', 'sandbox-field');
  const versionSel = make(doc, 'select', 'sandbox-version', null, { id: 'sandbox-version' });
  fVersion.append(make(doc, 'label', null, 'Version', { for: 'sandbox-version' }), versionSel);
  const fTxs = make(doc, 'div', 'sandbox-field sandbox-field-wide');
  const txArea = make(doc, 'textarea', 'sandbox-txs', null, { id: 'sandbox-txs', spellcheck: 'false', 'aria-describedby': 'sandbox-txs-hint' });
  txArea.value = JSON.stringify(CUSTOM_PRESETS[0].txs, null, 2);
  fTxs.append(
    make(doc, 'label', null, 'Transactions (JSON array of { from, method, args })', { for: 'sandbox-txs' }),
    txArea,
    make(doc, 'p', 'sandbox-hint', 'Each sender starts with 1,000,000 USDX and 1,000,000 GOLDX of play money. Run also runs the newest other version of that contract, when there is one, so you can compare.', { id: 'sandbox-txs-hint' }),
  );
  const runBtn = make(doc, 'button', 'sandbox-run', 'Run', { type: 'button', 'data-action': 'run' });
  form.append(fContract, fVersion, fTxs, runBtn);

  /** Fill the version picker with one contract's versions; the first (oldest) is selected. */
  const fillVersions = (contract) => {
    const versions = VERSIONS.get(contract) ?? [];
    versionSel.replaceChildren(...versions.map((v) => make(doc, 'option', null, v, { value: v })));
  };
  contractSel.addEventListener('change', () => fillVersions(contractSel.value));
  contractSel.value = CUSTOM_PRESETS[0].contract;
  fillVersions(contractSel.value);

  const runForm = async () => {
    press(null);
    let txs;
    try {
      txs = JSON.parse(txArea.value);
    } catch (err) {
      show([{ heading: 'Invalid JSON', result: { ok: false, error: err && err.message ? err.message : String(err) } }]);
      return [];
    }
    const contract = contractSel.value;
    const version = versionSel.value;
    // Compare with the newest other version of this contract, if it has one.
    const others = (VERSIONS.get(contract) ?? []).filter((v) => v !== version);
    const results = [];
    for (const v of [version, ...others.slice(-1)]) {
      try {
        results.push({ heading: `${contract} ${v}`, result: await deps.runCustom({ contract, version: v, txs }) });
      } catch (err) {
        if (v === version) results.push({ heading: `${contract} ${v}`, result: { ok: false, error: err && err.message ? err.message : String(err) } });
      }
    }
    show(results);
    return results;
  };
  runBtn.addEventListener('click', () => { runForm(); });

  const runPreset = async (id) => {
    const p = presetDefs.find((x) => x.id === id);
    if (!p) throw new RangeError(`unknown preset ${JSON.stringify(id)}`);
    press(id);
    if (p.kind === 'custom') {
      contractSel.value = p.contract;
      fillVersions(p.contract);
      txArea.value = JSON.stringify(p.txs, null, 2);
      return runForm().then((r) => { press(id); return r; });
    }
    try {
      const { before, after } = await deps.replayExploit(p.incident);
      const results = [{ heading: `Vulnerable ${before.version}`, result: before }];
      if (after) results.push({ heading: `Patched ${after.version}`, result: after });
      else results.push({ heading: 'Patched: not yet', result: { ok: false, error: 'no v2 patch module for this exploit is in the repo yet' } });
      show(results);
      return results;
    } catch (err) {
      const results = [{ heading: p.label, result: { ok: false, error: err && err.message ? err.message : String(err) } }];
      show(results);
      return results;
    }
  };

  for (const p of presetDefs) {
    const b = make(doc, 'button', 'sandbox-preset', p.label, { type: 'button', 'data-preset': p.id, 'aria-pressed': 'false' });
    b.addEventListener('click', () => { runPreset(p.id); });
    buttons.push(b);
    presets.append(b);
  }

  // Transaction & invariant workbench. Its own host and wb-* classes, so the
  // preset/run/output selectors above keep matching only the sandbox's own
  // controls, and a workbench failure never takes the sandbox down with it.
  const workbenchHost = make(doc, 'div', 'sandbox-workbench', null, { 'data-mount': 'workbench' });
  root.append(make(doc, 'h3', 'sandbox-subtitle', 'One-click presets'), presets, make(doc, 'h3', 'sandbox-subtitle', 'Your own transactions'), form, make(doc, 'h3', 'sandbox-subtitle', 'Results'), output, make(doc, 'h3', 'sandbox-subtitle', 'Transaction & invariant workbench'), workbenchHost);
  el.replaceChildren(root);
  const workbench = mountWorkbench(doc, el, workbenchHost, deps?.workbench);
  return { show, runPreset, workbench };
}

/**
 * Mount the workbench in host. A '#workbench/' permalink opens the workspace
 * tab that holds the sandbox and scrolls the workbench into view.
 * @returns {object|null} the renderWorkbench controller, or null if it failed
 */
function mountWorkbench(doc, el, host, opts) {
  let workbench = null;
  try {
    workbench = renderWorkbench(host, opts && typeof opts === 'object' ? opts : {});
  } catch (err) {
    host.replaceChildren(make(doc, 'p', 'sandbox-hint', `The workbench could not be shown: ${err && err.message ? err.message : String(err)}`, { role: 'alert' }));
    return null;
  }
  if (workbench.fromHash) {
    const panel = typeof el.closest === 'function' ? el.closest('[data-workspace]') : null;
    const name = panel ? panel.getAttribute('data-workspace') : null;
    const tab = name ? [...doc.querySelectorAll('[data-tab]')].find((t) => t.getAttribute('data-tab') === name) : null;
    if (tab && panel.hidden) tab.click();
    if (typeof host.scrollIntoView === 'function') host.scrollIntoView({ block: 'start' });
  }
  return workbench;
}
