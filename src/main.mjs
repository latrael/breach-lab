// Breach Lab Incident Museum entry point.
// Mounts the whole page from the bundled offline museum data:
//   #switcher    Exhibit hall         (the archived incidents)
//   #replay      Guided replay        (the selected incident's transactions)
//   #toggle      Vulnerable vs patched(the same script on both builds)
//   #postmortem  Wall label           (plain-English what/why/how fixed)
//   #dashboard   The vaults           (balances and safety invariants)
//   #timeline    Evolution timeline   (build, break, patch)
//   #sandbox     Try It Yourself      (one-click exploit replays and a custom runner)
//   window.breachLab                  agent API (src/page/agent-api.mjs) that drives the same views
//   Museum v2: workspace tabs (Overview | Exploits | Protocols | Live Chain | For Agents),
//   exploit carousel + walkthrough and protocol directory live in src/page/museum-ui.mjs.
//
// Boot order: the light modules load first, so window.breachLab (with the
// incident index) and the live-chain explorer are up at once; the museum
// views, which replay every trace, are imported and mounted right after.
// Plain ES module, zero external dependencies, no network access.

import { mountLiveChain } from './page/live-chain.mjs';
import * as museumUi from './page/museum-ui.mjs';
import { renderSandbox } from './page/sandbox.mjs';
import { createAgentApi, createMuseumHooks } from './page/agent-api.mjs';
import { runExploit, runPatch } from './harness/harness.mjs';

/** Mount element ids, in page order. */
export const MOUNT_IDS = Object.freeze([
  'switcher', 'replay', 'toggle', 'postmortem', 'dashboard', 'timeline',
]);

/**
 * Find every mount element.
 * @param {Document} [doc] document to search (defaults to the page)
 * @returns {Readonly<Record<string, HTMLElement>>} one element per MOUNT_IDS entry
 */
export function getMounts(doc = globalThis.document) {
  if (!doc || typeof doc.getElementById !== 'function') {
    throw new TypeError('getMounts needs a DOM document');
  }
  const mounts = {};
  const missing = [];
  for (const id of MOUNT_IDS) {
    const el = doc.getElementById(id);
    if (el) mounts[id] = el;
    else missing.push(`#${id}`);
  }
  if (missing.length > 0) {
    throw new Error(`Breach Lab: missing mount point(s) ${missing.join(', ')}`);
  }
  return Object.freeze(mounts);
}

let museumModule = null;
/** The museum views, once every trace has been replayed. */
async function loadMuseum() {
  if (!museumModule) {
    await museumUi.loadExhibits();
    museumModule = museumUi;
  }
  return museumModule;
}

/**
 * Draw the whole museum into the document's mounts.
 * @param {Document} [doc]
 * @returns {Promise<void>}
 */
export async function mountMuseum(doc = globalThis.document) {
  const ui = await loadMuseum();
  ui.mountMuseum(doc);
}

/**
 * The agent API before the museum views finish replaying: the incident index
 * is answered at once, actions that drive the page wait for the views.
 */
function provisionalItems() {
  const items = [{
    id: 'share-vault-v1-baseline', kind: 'baseline', status: 'baseline',
    title: 'Share Vault v1 baseline', tldr: 'The normal deposit and redeem flow, every invariant holding.',
    contract: 'share-vault', version: 'v1', invariant: null, patch: null, before: { steps: [] }, after: null,
  }];
  for (const [id, contract, version, invariant, patch] of museumUi.EXHIBIT_INDEX) {
    items.push({
      id, kind: 'exploit', status: patch ? 'patched' : 'open',
      title: `${contract} ${version}: ${invariant} broken`,
      tldr: `${id} breaks the ${invariant} invariant of ${contract} ${version}.`,
      contract, version, invariant, patch, before: { steps: [] }, after: null,
    });
  }
  return items;
}

function installApi(win, api) {
  if (!win) return;
  try {
    Object.defineProperty(win, 'breachLab', { value: api, configurable: true, enumerable: true, writable: false });
  } catch {
    win.breachLab = api;
  }
}

/** Shape a harness run like a runCustom result (plain JSON). */
function harnessResult(target, address, run) {
  const describe = (name) => (target.invariants.find((x) => x.name === name) || {}).description ?? null;
  const transactions = run.transactions.map((t) => ({
    index: t.index, from: t.from, to: t.to, method: t.method, args: t.args, ok: t.ok, error: t.ok ? null : t.error ?? null,
  }));
  return JSON.parse(JSON.stringify({
    ok: true,
    contract: target.id,
    version: target.version,
    address,
    transactions,
    reverted: transactions.filter((t) => !t.ok).length,
    invariants: run.results.map((r) => ({ name: r.name, ok: r.ok, description: describe(r.name), error: r.error ?? null })),
    allHold: run.results.every((r) => r.ok === true),
  }));
}

/**
 * Replay one museum exploit against its v1 target and, when a v2 patch for it
 * is in the repo (the incident's own patch, else patch-<contract>-v2 if that
 * patch wraps this very exploit), against the patched target too.
 * @param {{ id: string, contract?: string|null, patch?: string|null }} item
 * @returns {Promise<{ before: object, after: object|null }>}
 */
export async function replayExploit(item) {
  if (!item || typeof item.id !== 'string' || !/^break-[a-z0-9-]+$/.test(item.id)) {
    throw new TypeError('replayExploit needs an exploit incident');
  }
  const exploit = (await import(`../exploits/${item.id}.mjs`)).default;
  const address = exploit.address ?? exploit.target.id;
  const before = harnessResult(exploit.target, address, runExploit(exploit));
  const candidates = [...new Set([item.patch, item.contract ? `patch-${item.contract}-v2` : null].filter(Boolean))];
  for (const name of candidates) {
    try {
      const patch = (await import(`../patches/${name}.mjs`)).default;
      if (!patch || !patch.exploit || (patch.exploit !== exploit && patch.exploit.id !== exploit.id)) continue;
      return { before, after: harnessResult(patch.target, address, runPatch(patch)) };
    } catch {
      // not merged yet: try the next candidate
    }
  }
  return { before, after: null };
}

/**
 * Install window.breachLab and draw the #sandbox over the mounted museum.
 * @param {Document} [doc]
 * @returns {object} the agent API
 */
export function mountAgentTools(doc = globalThis.document) {
  if (!doc) throw new TypeError('mountAgentTools needs a document');
  if (!museumModule) throw new Error('mountAgentTools: call mountMuseum first');
  const hooks = createMuseumHooks(doc, { narratives: museumModule.exhibits, incidents: museumModule.exhibitMeta });
  const body = doc.querySelector('[data-body="sandbox"]');
  let sandbox = null;
  const api = createAgentApi({
    ...hooks,
    onCustom: (result) => {
      if (sandbox) sandbox.show([{ heading: `${result.contract} ${result.version} (agent run)`, result }]);
    },
  });
  installApi(doc.defaultView, api);
  if (body) {
    try {
      const items = hooks.items();
      sandbox = renderSandbox(body, {
        items,
        runCustom: (spec) => api.runCustom(spec),
        replayExploit: (id) => replayExploit(items.find((it) => it.id === id)),
      });
    } catch (err) {
      console.error('Breach Lab: the sandbox failed to render', err);
      const alert = doc.createElement('p');
      alert.className = 'view-error';
      alert.setAttribute('role', 'alert');
      alert.textContent = `The sandbox could not be shown: ${err && err.message ? err.message : String(err)}`;
      body.replaceChildren(alert);
    }
  }
  return api;
}

export { mountLiveChain };

if (globalThis.document) {
  const doc = globalThis.document;
  const pending = () => { throw new Error('Breach Lab is still replaying the exhibits; try again in a moment'); };
  installApi(doc.defaultView, Object.freeze({
    ...createAgentApi({ items: provisionalItems, selected: () => null, select: pending, story: () => null, compare: () => null }),
    selectIncident: pending,
    loading: true,
  }));
  try {
    museumUi.mountShell(doc);
  } catch (err) {
    console.error('Breach Lab: the page shell failed to draw', err);
  }
  try {
    mountLiveChain(doc);
  } catch {
    // Keep offline museum views intact if live explorer mount fails.
  }
  try {
    await mountMuseum(doc);
    mountAgentTools(doc);
  } catch (err) {
    console.error('Breach Lab: the museum failed to load', err);
  }
}
