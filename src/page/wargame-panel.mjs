// Breach Lab Season 2 — Live Capture-the-Vault War Game Panel (#live-chain).
// Plain browser+Node ESM, zero node:* imports, textContent-only DOM updates.
// Fetches the live War Game status from the chain daemon (GET /rpc/wargame)
// and renders a crisp editorial status card for active and captured states.

export const WARGAME_PATH = '/rpc/wargame';

/**
 * Fetch the live War Game status from a chain daemon.
 * @param {string} rpcUrl - daemon base URL, e.g. https://breach-lab-chain.fly.dev
 * @param {function} [fetchImpl] - fetch-compatible function (defaults to global fetch).
 * @returns {Promise<object|null>} the parsed /rpc/wargame payload, or null when unreachable.
 */
export async function fetchWargameStatus(rpcUrl, fetchImpl) {
  const runFetch = fetchImpl ?? globalThis.fetch;
  if (typeof runFetch !== 'function') return null;
  const base = String(rpcUrl || '').replace(/\/+$/, '');
  try {
    const res = await runFetch(`${base}${WARGAME_PATH}`, { headers: { accept: 'application/json' } });
    if (!res || !res.ok) return null;
    const data = await res.json();
    return data && typeof data === 'object' ? data : null;
  } catch {
    return null;
  }
}

/**
 * Map a raw /rpc/wargame payload into clean display fields.
 * @param {object} data - { vault, poolUSDX, status, capturedBy, captureBlock, keeperTicks }
 * @returns {{vault: string, poolUSDX: number, status: string, capturedBy: string|null, captureBlock: number|null, keeperTicks: number, badge: string, hint: string}}
 */
export function formatWargameViewModel(data) {
  const raw = data && typeof data === 'object' ? data : {};
  const status = raw.status === 'captured' ? 'captured' : 'active';
  const poolUSDX = Number.isFinite(Number(raw.poolUSDX)) ? Number(raw.poolUSDX) : 0;
  const keeperTicks = Number.isFinite(Number(raw.keeperTicks)) ? Number(raw.keeperTicks) : 0;
  return {
    vault: String(raw.vault ?? 'wargame-vault'),
    poolUSDX,
    status,
    capturedBy: raw.capturedBy == null ? null : String(raw.capturedBy),
    captureBlock: raw.captureBlock == null ? null : Number(raw.captureBlock),
    keeperTicks,
    badge: status === 'captured' ? 'Captured' : 'Active · 100,000 USDX at stake',
    hint:
      status === 'captured'
        ? 'The vault has been captured. Watch the next season for a fresh vault.'
        : 'First staked caller takes the whole pool — deposit, then capture.',
  };
}

const STYLE_ID = 'bl-wargame-panel-style';
const CSS = `
.wargame-panel { display: grid; gap: 0.5rem; }
.wargame-panel .wg-head { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: baseline; justify-content: space-between; }
.wargame-panel .wg-title { margin: 0; font-size: 1.05rem; }
.wargame-panel .wg-badge { border: 1px solid var(--border, #d9d9d6); border-radius: 999px; padding: 0.1rem 0.65rem; font-size: 0.85rem; }
.wargame-panel[data-status="active"] .wg-badge { color: #1a7f37; font-weight: 600; }
.wargame-panel[data-status="captured"] .wg-badge { color: #c62828; font-weight: 600; }
.wargame-panel .wg-pool { font-size: 1.6rem; font-weight: 700; font-variant-numeric: tabular-nums; }
.wargame-panel .wg-meta { display: flex; flex-wrap: wrap; gap: 0.5rem 1.25rem; font-size: 0.9rem; color: var(--muted, #5f6368); }
.wargame-panel .wg-hint { margin: 0; font-size: 0.9rem; color: var(--muted, #5f6368); }
.wargame-panel .wg-refresh { justify-self: start; }
@media (prefers-color-scheme: dark) {
  .wargame-panel[data-status="active"] .wg-badge { color: #4cc26a; }
  .wargame-panel[data-status="captured"] .wg-badge { color: #ff6b6b; }
}
`;

function injectStyle(doc) {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (doc.head ?? doc.documentElement).append(style);
}

/**
 * Render the War Game status card into a container.
 * @param {Element} container
 * @param {object} [opts] - { rpcUrl, fetchImpl, data, onRefresh }
 *   Pass `data` to render a known payload without fetching; otherwise the
 *   panel fetches GET {rpcUrl}/rpc/wargame on mount and on refresh.
 * @returns {Promise<object|null>} the rendered view model, or null when offline.
 */
export async function renderWargamePanel(container, opts = {}) {
  if (!container) return null;
  const doc = container.ownerDocument;
  injectStyle(doc);
  const rpcUrl = String(opts.rpcUrl || '');
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const data = opts.data ?? (await fetchWargameStatus(rpcUrl, fetchImpl));

  const add = (parent, tag, cls, text) => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    node.textContent = String(text ?? '');
    parent.appendChild(node);
    return node;
  };

  container.replaceChildren();
  const panel = doc.createElement('section');
  panel.className = 'wargame-panel';
  if (!data) {
    panel.dataset.status = 'active';
    add(panel, 'h3', 'wg-title', 'Capture-the-Vault War Game');
    add(panel, 'p', 'wg-hint', 'War Game status is unavailable — connect to a live chain daemon to see the vault.');
    container.append(panel);
    return null;
  }
  const vm = formatWargameViewModel(data);
  panel.dataset.status = vm.status;

  const head = doc.createElement('div');
  head.className = 'wg-head';
  add(head, 'h3', 'wg-title', 'Capture-the-Vault War Game');
  add(head, 'span', 'wg-badge', vm.badge);
  panel.append(head);
  add(panel, 'p', 'wg-pool', `${new Intl.NumberFormat('en-US').format(vm.poolUSDX)} USDX`);

  const meta = doc.createElement('div');
  meta.className = 'wg-meta';
  add(meta, 'span', '', `Vault: ${vm.vault}`);
  add(meta, 'span', '', `Keeper ticks: ${vm.keeperTicks}`);
  if (vm.status === 'captured') {
    add(meta, 'span', '', `Captured by: ${vm.capturedBy ?? 'unknown'}`);
    if (vm.captureBlock != null) add(meta, 'span', '', `Block #${vm.captureBlock}`);
  }
  panel.append(meta);
  add(panel, 'p', 'wg-hint', vm.hint);

  const refresh = doc.createElement('button');
  refresh.type = 'button';
  refresh.className = 'live-btn wg-refresh';
  refresh.textContent = 'Refresh War Game';
  refresh.addEventListener('click', async () => {
    const next = await renderWargamePanel(container, opts);
    if (typeof opts.onRefresh === 'function') opts.onRefresh(next);
  });
  panel.append(refresh);
  container.append(panel);
  return vm;
}
