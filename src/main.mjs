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
// Plain ES module, zero external dependencies, no network access.

import { mountMuseum } from './page/museum-ui.mjs';
import { mountLiveChain } from './page/live-chain.mjs';
import { narratives } from './data/narratives.mjs';
import { incidents } from './data/incidents.mjs';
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

export { mountMuseum };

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
  const hooks = createMuseumHooks(doc, { narratives, incidents });
  const body = doc.querySelector('[data-body="sandbox"]');
  let sandbox = null;
  const api = createAgentApi({
    ...hooks,
    onCustom: (result) => {
      if (sandbox) sandbox.show([{ heading: `${result.contract} ${result.version} (agent run)`, result }]);
    },
  });
  const win = doc.defaultView;
  if (win) {
    try {
      Object.defineProperty(win, 'breachLab', { value: api, configurable: true, enumerable: true, writable: false });
    } catch {
      win.breachLab = api;
    }
  }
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
  mountMuseum(globalThis.document);
  mountAgentTools(globalThis.document);
  try {
    mountLiveChain(globalThis.document);
  } catch {
    // Keep offline museum views intact if live explorer mount fails.
  }
}
