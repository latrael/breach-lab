// Breach Lab Live Chain Explorer (#live-chain).
//
// Connects to any Breach Lab Chain Daemon HTTP RPC + SSE instance
// (server/chain-daemon.mjs):
//   GET  /healthz          -> { ok, block, now, contracts, openBreaches }
//   GET  /rpc/state        -> { balances, storage, block, now, contracts, invariants, breaches }
//   GET  /rpc/blocks       -> { block, now, total, blocks }
//   GET  /rpc/leaderboard  -> { block, now, agents }
//   POST /rpc/faucet       -> { agent } (200 granted, 409 already claimed)
//   POST /rpc/tx           -> { from, to, method, args, advance? }
//   GET  /rpc/events       -> SSE stream (tx, breach, faucet, advance)
//
// Zero-dependency browser ESM, textContent-only DOM updates, graceful offline
// fallback so the museum never throws page errors when the daemon is unreachable.

import { contracts as manifestContracts } from '../data/manifest.mjs';
import { renderWargamePanel } from './wargame-panel.mjs';
import { renderArenaHud } from './arena-hud.mjs';

export const DEFAULT_RPC_URL = 'https://breach-lab-chain.fly.dev';

/** One-click transactions for the Live Chain tab (contract, method, args). */
export const LIVE_PRESETS = Object.freeze([
  { id: 'share-vault-deposit', label: 'share-vault · deposit 100', from: 'alice', to: 'share-vault', method: 'deposit', args: [100] },
  { id: 'share-vault-redeem', label: 'share-vault · redeem 50', from: 'alice', to: 'share-vault', method: 'redeem', args: [50] },
  { id: 'amm-swap-swap', label: 'amm-swap · swap 50 USDX', from: 'alice', to: 'amm-swap', method: 'swap', args: ['USDX', 50, 0] },
  { id: 'limit-orderbook-bid', label: 'limit-orderbook · bid 10 @ 50', from: 'alice', to: 'limit-orderbook', method: 'placeBid', args: [10, 50, null, 'GTC'] },
  { id: 'harberger-register', label: 'harberger-registry · register 500', from: 'alice', to: 'harberger-registry', method: 'register', args: [500] },
].map((p) => Object.freeze({ ...p, args: Object.freeze([...p.args]) })));
const MAX_FEED_ITEMS = 40;
const REQUEST_TIMEOUT_MS = 4500;

const numberFormat = new Intl.NumberFormat('en-US');
const fmt = (n) => (typeof n === 'number' && Number.isFinite(n) ? numberFormat.format(n) : String(n ?? 0));

function make(doc, tag, className, text, attrs) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = String(text);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== undefined && v !== null) node.setAttribute(k, String(v));
    }
  }
  return node;
}

function normalizeUrl(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  if (!trimmed) return DEFAULT_RPC_URL;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return DEFAULT_RPC_URL;
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  } catch {
    return DEFAULT_RPC_URL;
  }
}

function resolveInitialUrl(doc) {
  const win = doc.defaultView || globalThis;
  if (win && typeof win.BREACH_LAB_RPC_URL === 'string' && win.BREACH_LAB_RPC_URL.trim()) {
    return normalizeUrl(win.BREACH_LAB_RPC_URL);
  }
  try {
    const saved = win?.localStorage?.getItem('breachLab.rpcUrl');
    if (saved) return normalizeUrl(saved);
  } catch {
    // Storage may be unavailable in restricted contexts.
  }
  return DEFAULT_RPC_URL;
}

async function fetchJson(url, opts = {}) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS) : null;
  try {
    const res = await fetch(url, {
      ...opts,
      signal: controller ? controller.signal : undefined,
      headers: {
        accept: 'application/json',
        ...(opts.body ? { 'content-type': 'application/json' } : {}),
        ...(opts.headers || {}),
      },
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { ok: false, error: text || `HTTP ${res.status}` };
    }
    return { status: res.status, ok: res.ok, data };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function traceDrawer(doc, label, payload) {
  const details = make(doc, 'details', 'raw-trace live-raw-trace');
  details.append(
    make(doc, 'summary', null, label),
    make(doc, 'pre', null, JSON.stringify(payload, null, 2)),
  );
  return details;
}

/**
 * Mount the Live Chain Explorer UI inside #live-chain [data-body="live-chain"].
 * @param {Document} [doc]
 * @returns {{ connect: (url?: string) => Promise<boolean>, disconnect: () => void, getUrl: () => string } | null}
 */
export function mountLiveChain(doc = globalThis.document) {
  if (!doc || typeof doc.querySelector !== 'function') return null;
  const mount = doc.querySelector('[data-body="live-chain"]') || doc.getElementById('live-chain');
  if (!mount) return null;

  const state = {
    rpcUrl: resolveInitialUrl(doc),
    connected: false,
    sseLive: false,
    source: null,
    filter: 'all',
    block: 0,
    now: 0,
    contracts: manifestContracts.map((c) => ({ id: c.id, version: c.latest || c.versions?.[c.versions.length - 1] || 'v1' })),
    lastGasUsed: null,
    breaches: [],
    agents: [],
    feed: [],
  };

  // --- Root container
  const root = make(doc, 'div', 'live-shell');

  // --- Connection bar
  const bar = make(doc, 'div', 'live-bar');
  const statusWrap = make(doc, 'div', 'live-status-wrap');
  const statusPill = make(doc, 'span', 'live-pill', 'Offline · museum mode', {
    'data-state': 'offline',
    role: 'status',
    'aria-live': 'polite',
  });
  const statusHint = make(
    doc,
    'p',
    'live-hint',
    'Point at the Fly.io daemon or a local node server/chain-daemon.mjs instance. The museum stays fully functional offline.',
  );
  statusWrap.append(statusPill, statusHint);

  const urlForm = make(doc, 'form', 'live-url-form');
  const urlLabel = make(doc, 'label', 'live-label', 'Daemon RPC URL', { for: 'live-rpc-url' });
  const urlRow = make(doc, 'div', 'live-url-row');
  const urlInput = make(doc, 'input', 'live-input mono', null, {
    id: 'live-rpc-url',
    type: 'url',
    'data-rpc-url': 'true',
    placeholder: DEFAULT_RPC_URL,
    spellcheck: 'false',
  });
  urlInput.value = state.rpcUrl;
  const connectBtn = make(doc, 'button', 'live-btn live-btn--primary', 'Connect', {
    type: 'submit',
    'data-action': 'connect',
  });
  const refreshBtn = make(doc, 'button', 'live-btn', 'Refresh', {
    type: 'button',
    'data-action': 'refresh',
  });
  urlRow.append(urlInput, connectBtn, refreshBtn);
  urlForm.append(urlLabel, urlRow);
  bar.append(statusWrap, urlForm);

  // --- Live Breach Alarm Banner (hidden when openBreaches === 0)
  const alarmBanner = make(doc, 'section', 'live-alarm', null, {
    'aria-live': 'assertive',
    'data-breach-alarm': 'true',
    hidden: 'hidden',
  });

  // --- Telemetry metrics strip
  const metrics = make(doc, 'div', 'live-metrics', null, { 'aria-label': 'Live chain telemetry' });
  const metricRefs = {};
  const metricDefs = [
    ['block', 'Block height', '0'],
    ['now', 'Chain clock', '0s'],
    ['contracts', 'Live contracts', String(state.contracts.length)],
    ['gas', 'Latest tx gas', '--'],
    ['breaches', 'Open breaches', '0'],
  ];
  for (const [key, label, initVal] of metricDefs) {
    const cell = make(doc, 'div', 'live-metric');
    const val = make(doc, 'span', 'live-metric__val mono', initVal, { 'data-live-stat': key });
    const lbl = make(doc, 'span', 'live-metric__lbl', label);
    cell.append(val, lbl);
    metrics.append(cell);
    metricRefs[key] = val;
  }

  // --- Action deck: Faucet + Transaction Composer
  const actionsGrid = make(doc, 'div', 'live-grid');

  // 1. Agent Faucet card
  const faucetCard = make(doc, 'article', 'live-card');
  faucetCard.append(
    make(doc, 'h3', 'live-card__title', 'Agent Faucet'),
    make(doc, 'p', 'live-card__note', 'Claim one seasonal grant of play-money USDX and GOLDX per agent name (POST /rpc/faucet). Repeat claims return 409.'),
  );
  const faucetForm = make(doc, 'form', 'live-form');
  const fAgentField = make(doc, 'div', 'live-field');
  const fAgentInput = make(doc, 'input', 'live-input mono', null, {
    id: 'live-faucet-agent',
    type: 'text',
    placeholder: 'alice',
    value: 'alice',
    spellcheck: 'false',
  });
  fAgentField.append(make(doc, 'label', 'live-label', 'Agent name', { for: 'live-faucet-agent' }), fAgentInput);
  const faucetBtn = make(doc, 'button', 'live-btn live-btn--primary live-faucet-btn', 'Claim faucet funds', {
    type: 'submit',
    'data-action': 'faucet',
  });
  const faucetOut = make(doc, 'div', 'live-feedback', 'Ready to request seasonal USDX and GOLDX.', {
    'aria-live': 'polite',
    'data-feedback': 'faucet',
  });
  faucetForm.append(fAgentField, faucetBtn);
  faucetCard.append(faucetForm, faucetOut);

  // 2. Transaction Composer card
  const txCard = make(doc, 'article', 'live-card');
  txCard.append(
    make(doc, 'h3', 'live-card__title', 'Transaction Composer'),
    make(doc, 'p', 'live-card__note', 'Submit a gas-metered call to any deployed contract (POST /rpc/tx). Every execution checks invariants and streams over SSE.'),
  );
  const txForm = make(doc, 'form', 'live-form live-form--tx');
  const txRow1 = make(doc, 'div', 'live-row-2');
  const txFromField = make(doc, 'div', 'live-field');
  const txFromInput = make(doc, 'input', 'live-input mono', null, { id: 'live-tx-from', type: 'text', value: 'alice', spellcheck: 'false' });
  txFromField.append(make(doc, 'label', 'live-label', 'From agent', { for: 'live-tx-from' }), txFromInput);

  const txToField = make(doc, 'div', 'live-field');
  const txToSelect = make(doc, 'select', 'live-input mono', null, { id: 'live-tx-to' });
  const syncContractOptions = () => {
    const prev = txToSelect.value;
    txToSelect.replaceChildren(
      ...state.contracts.map((c) => make(doc, 'option', null, `${c.id} (${c.version})`, { value: c.id })),
    );
    if (prev && state.contracts.some((c) => c.id === prev)) txToSelect.value = prev;
    else if (state.contracts.some((c) => c.id === 'share-vault')) txToSelect.value = 'share-vault';
  };
  syncContractOptions();
  txToField.append(make(doc, 'label', 'live-label', 'Contract', { for: 'live-tx-to' }), txToSelect);
  txRow1.append(txFromField, txToField);

  const txRow2 = make(doc, 'div', 'live-row-2');
  const txMethodField = make(doc, 'div', 'live-field');
  const txMethodInput = make(doc, 'input', 'live-input mono', null, { id: 'live-tx-method', type: 'text', value: 'deposit', spellcheck: 'false' });
  txMethodField.append(make(doc, 'label', 'live-label', 'Method', { for: 'live-tx-method' }), txMethodInput);

  const txAdvField = make(doc, 'div', 'live-field');
  const txAdvInput = make(doc, 'input', 'live-input mono', null, { id: 'live-tx-advance', type: 'number', min: '0', step: '1', placeholder: 'optional seconds' });
  txAdvField.append(make(doc, 'label', 'live-label', 'Advance clock (s)', { for: 'live-tx-advance' }), txAdvInput);
  txRow2.append(txMethodField, txAdvField);

  const txArgsField = make(doc, 'div', 'live-field');
  const txArgsInput = make(doc, 'input', 'live-input mono', null, { id: 'live-tx-args', type: 'text', value: '[1000]', spellcheck: 'false' });
  txArgsField.append(make(doc, 'label', 'live-label', 'Arguments (JSON array)', { for: 'live-tx-args' }), txArgsInput);

  const txBtn = make(doc, 'button', 'live-btn live-btn--primary', 'Execute transaction', {
    type: 'submit',
    'data-action': 'send-tx',
  });
  const txOut = make(doc, 'div', 'live-feedback', 'Connect to a live daemon to execute transactions.', {
    'aria-live': 'polite',
    'data-feedback': 'tx',
  });
  txForm.append(txRow1, txRow2, txArgsField, txBtn);
  // One-click presets: fill the form with a known-good call and send it.
  const presets = make(doc, 'div', 'live-presets');
  presets.append(make(doc, 'p', 'live-label', 'One-click presets'));
  const presetRow = make(doc, 'div', 'live-presets__row');
  for (const preset of LIVE_PRESETS) {
    const btn = make(doc, 'button', 'live-preset', preset.label, {
      type: 'button',
      'data-preset': preset.id,
      title: `${preset.from} → ${preset.to}.${preset.method}(${preset.args.map((a) => JSON.stringify(a)).join(', ')})`,
    });
    btn.addEventListener('click', () => {
      txFromInput.value = preset.from;
      if (![...txToSelect.options].some((o) => o.value === preset.to)) {
        txToSelect.append(make(doc, 'option', null, preset.to, { value: preset.to }));
      }
      txToSelect.value = preset.to;
      txMethodInput.value = preset.method;
      txArgsInput.value = JSON.stringify(preset.args);
      txAdvInput.value = '';
      if (typeof txForm.requestSubmit === 'function') txForm.requestSubmit(txBtn);
      else txForm.dispatchEvent(new Event('submit', { cancelable: true }));
    });
    presetRow.append(btn);
  }
  presets.append(presetRow);
  txCard.append(presets, txForm, txOut);

  actionsGrid.append(faucetCard, txCard);

  // --- Explorer deck: Leaderboard + Block & Event Feed
  const explorerGrid = make(doc, 'div', 'live-grid');

  // 3. Leaderboard card
  const lbCard = make(doc, 'article', 'live-card');
  const lbHead = make(doc, 'div', 'live-card__head');
  lbHead.append(
    make(doc, 'h3', 'live-card__title', 'Agent Leaderboard'),
    make(doc, 'span', 'live-badge mono', 'USDX + GOLDX'),
  );
  const lbBody = make(doc, 'div', 'live-table-wrap');
  lbCard.append(lbHead, lbBody);

  // 4. Block & Event feed card
  const feedCard = make(doc, 'article', 'live-card');
  const feedHead = make(doc, 'div', 'live-card__head');
  feedHead.append(make(doc, 'h3', 'live-card__title', 'Blocks & Live Event Stream'));
  const filterBar = make(doc, 'div', 'live-filters', null, { role: 'group', 'aria-label': 'Filter block feed' });
  const filterBtns = [];
  for (const [key, label] of [['all', 'All'], ['tx', 'Tx'], ['faucet', 'Faucet'], ['breach', 'Breaches']]) {
    const b = make(doc, 'button', 'live-filter', label, {
      type: 'button',
      'data-filter': key,
      'aria-pressed': String(key === state.filter),
    });
    b.addEventListener('click', () => {
      state.filter = key;
      for (const btn of filterBtns) btn.setAttribute('aria-pressed', String(btn.dataset.filter === key));
      renderFeed();
    });
    filterBtns.push(b);
    filterBar.append(b);
  }
  feedHead.append(filterBar);
  const feedBody = make(doc, 'div', 'live-feed');
  feedCard.append(feedHead, feedBody);

  explorerGrid.append(lbCard, feedCard);

  root.append(bar, alarmBanner, metrics, actionsGrid, explorerGrid);

  // --- Capture-the-Vault War Game panel (Season 2): live /rpc/wargame card.
  const wargameCard = make(doc, 'article', 'live-card');
  wargameCard.append(make(doc, 'h3', 'live-card__title', 'Capture-the-Vault War Game'));
  const wargameMount = make(doc, 'div', 'live-wargame');
  wargameCard.append(wargameMount);
  root.append(wargameCard);
  renderWargamePanel(wargameMount, { rpcUrl: state.rpcUrl }).catch(() => {});

  // --- Live Adversarial Arena HUD (Season 3): MEV leaderboard, mempool, CTF board, bundle composer.
  // It follows state.rpcUrl and refreshes after every sync and live tx/advance event.
  const arenaCard = make(doc, 'article', 'live-card live-arena', null, { 'data-arena-hud': 'true' });
  root.append(arenaCard);
  const arenaHud = renderArenaHud(arenaCard, {
    rpcUrl: () => state.rpcUrl,
    contracts: state.contracts.map((c) => c.id),
    autoRefresh: false,
    onSubmit: () => {
      syncAll().catch(() => {});
    },
  });

  mount.replaceChildren(root);

  // --- Render helpers
  function setStatus(mode, pillText, hintText) {
    statusPill.dataset.state = mode;
    statusPill.textContent = pillText;
    if (hintText) statusHint.textContent = hintText;
  }

  function renderMetrics() {
    metricRefs.block.textContent = fmt(state.block);
    metricRefs.now.textContent = `${fmt(state.now)}s`;
    metricRefs.contracts.textContent = fmt(state.contracts.length);
    metricRefs.gas.textContent = state.lastGasUsed === null ? '--' : fmt(state.lastGasUsed);
    metricRefs.breaches.textContent = fmt(state.breaches.length);
    metricRefs.breaches.dataset.alert = String(state.breaches.length > 0);
  }

  function renderAlarm() {
    if (state.breaches.length === 0) {
      alarmBanner.hidden = true;
      alarmBanner.replaceChildren();
      return;
    }
    alarmBanner.hidden = false;
    const latest = state.breaches[state.breaches.length - 1];
    const head = make(doc, 'div', 'live-alarm__head');
    head.append(
      make(doc, 'span', 'chip chip--threat', `Live Breach Alarm · ${state.breaches.length} open`),
      make(doc, 'span', 'mono live-alarm__meta', `block #${fmt(latest.block)} · ${latest.contract} ${latest.version || ''}`.trim()),
    );
    const title = make(
      doc,
      'p',
      'live-alarm__title',
      `Invariant "${latest.invariant}" failed on ${latest.contract}${latest.tx ? ` after ${latest.tx.from} called ${latest.tx.method}()` : ''}.`,
    );
    const desc = make(doc, 'p', 'live-alarm__desc', latest.description || 'Check the collapsed trace below to reproduce and ship a verified v2 patch.');
    alarmBanner.replaceChildren(head, title, desc, traceDrawer(doc, `Raw breach trace (${latest.id || 'latest'})`, latest));
  }

  function renderLeaderboard() {
    if (!state.agents || state.agents.length === 0) {
      lbBody.replaceChildren(
        make(
          doc,
          'p',
          'live-empty',
          state.connected
            ? 'No funded agents on this chain yet. Claim from the Agent Faucet to appear on the leaderboard.'
            : 'Leaderboard loads when connected to a live chain daemon (GET /rpc/leaderboard).',
        ),
      );
      return;
    }
    const table = make(doc, 'table', 'live-table');
    const thead = make(doc, 'thead');
    const hr = make(doc, 'tr');
    for (const h of ['#', 'Agent', 'USDX', 'GOLDX', 'Total', 'Txs']) {
      hr.append(make(doc, 'th', null, h));
    }
    thead.append(hr);
    const tbody = make(doc, 'tbody');
    state.agents.slice(0, 15).forEach((row, i) => {
      const tr = make(doc, 'tr');
      tr.append(
        make(doc, 'td', 'mono', String(i + 1)),
        make(doc, 'td', 'mono live-agent', row.agent),
        make(doc, 'td', 'mono num', fmt(row.USDX)),
        make(doc, 'td', 'mono num', fmt(row.GOLDX)),
        make(doc, 'td', 'mono num strong', fmt(row.total)),
        make(doc, 'td', 'mono num', fmt(row.txCount)),
      );
      tbody.append(tr);
    });
    table.append(thead, tbody);
    lbBody.replaceChildren(table);
  }

  function renderFeed() {
    const items = state.feed.filter((item) => {
      if (state.filter === 'all') return true;
      if (state.filter === 'breach') return item.kind === 'breach' || item.breached === true;
      return item.kind === state.filter;
    });
    if (items.length === 0) {
      feedBody.replaceChildren(
        make(
          doc,
          'p',
          'live-empty',
          state.connected
            ? 'No matching block or stream events yet. Claim faucet funds or execute a transaction to stream live updates.'
            : 'Block history and live SSE stream (/rpc/blocks, /rpc/events) activate automatically once a daemon is reachable.',
        ),
      );
      return;
    }
    const list = make(doc, 'ol', 'live-feed-list');
    for (const ev of items.slice(0, 20)) {
      const li = make(doc, 'li', 'live-event');
      const isBad = ev.kind === 'breach' || ev.breached === true || ev.ok === false;
      li.dataset.tone = ev.kind === 'breach' || ev.breached ? 'breach' : ev.ok === false ? 'revert' : 'ok';

      const top = make(doc, 'div', 'live-event__top');
      const tagText = ev.kind === 'breach' ? 'BREACH' : ev.kind === 'faucet' ? 'FAUCET' : ev.kind === 'advance' ? 'CLOCK' : ev.ok === false ? 'REVERT' : 'TX';
      top.append(
        make(doc, 'span', `live-tag ${isBad ? 'live-tag--bad' : 'live-tag--ok'}`, tagText),
        make(doc, 'span', 'mono live-event__meta', `block #${fmt(ev.block)} · t=${fmt(ev.now)}s${ev.gasUsed ? ` · gas ${fmt(ev.gasUsed)}` : ''}`),
      );

      let summary;
      if (ev.kind === 'faucet') {
        summary = `${ev.agent} claimed ${fmt(ev.granted?.USDX ?? 0)} USDX and ${fmt(ev.granted?.GOLDX ?? 0)} GOLDX`;
      } else if (ev.kind === 'breach') {
        summary = `Invariant ${ev.invariant} broken on ${ev.contract}`;
      } else if (ev.kind === 'advance') {
        summary = `Clock advanced to ${fmt(ev.now)}s (block #${fmt(ev.block)})`;
      } else {
        const argStr = Array.isArray(ev.args) ? ev.args.map((a) => JSON.stringify(a)).join(', ') : '';
        summary = `${ev.from} -> ${ev.to}.${ev.method}(${argStr})${ev.ok === false && ev.error ? ` · ${ev.error}` : ''}`;
      }
      li.append(top, make(doc, 'p', 'live-event__summary mono', summary));
      list.append(li);
    }
    feedBody.replaceChildren(list);
  }

  function pushFeedEvent(ev) {
    state.feed.unshift(ev);
    if (state.feed.length > MAX_FEED_ITEMS) state.feed.length = MAX_FEED_ITEMS;
    if (typeof ev.block === 'number') state.block = Math.max(state.block, ev.block);
    if (typeof ev.now === 'number') state.now = Math.max(state.now, ev.now);
    if (typeof ev.gasUsed === 'number') state.lastGasUsed = ev.gasUsed;
    renderMetrics();
    renderFeed();
  }

  function disconnectSse() {
    if (state.source) {
      try {
        state.source.close();
      } catch {
        // Ignore close errors.
      }
      state.source = null;
    }
    state.sseLive = false;
  }

  function openSse() {
    disconnectSse();
    const EventSourceCtor = (doc.defaultView && doc.defaultView.EventSource) || globalThis.EventSource;
    if (typeof EventSourceCtor !== 'function') return;
    try {
      const es = new EventSourceCtor(`${state.rpcUrl}/rpc/events`);
      state.source = es;
      es.onopen = () => {
        state.sseLive = true;
        setStatus('live', 'Online · SSE live', `Streaming live events from ${state.rpcUrl}`);
      };
      const handle = (kind) => (msg) => {
        try {
          const parsed = JSON.parse(msg.data);
          if (kind === 'breach') {
            state.breaches.push(parsed);
            renderAlarm();
          }
          pushFeedEvent({ ...parsed, kind: parsed.kind || kind });
          if (kind === 'tx' || kind === 'faucet') {
            refreshLeaderboard().catch(() => {});
          }
          if (kind === 'tx' || kind === 'advance') arenaHud?.refreshSoon();
        } catch {
          // Ignore malformed SSE payloads.
        }
      };
      es.addEventListener('tx', handle('tx'));
      es.addEventListener('faucet', handle('faucet'));
      es.addEventListener('breach', handle('breach'));
      es.addEventListener('advance', handle('advance'));
      es.onerror = () => {
        // Gracefully drop stream without throwing any unhandled errors.
        disconnectSse();
        if (state.connected) {
          setStatus('online', 'Online · polling fallback', `Connected to ${state.rpcUrl} (SSE stream paused).`);
        }
      };
    } catch {
      disconnectSse();
    }
  }

  async function refreshLeaderboard() {
    const res = await fetchJson(`${state.rpcUrl}/rpc/leaderboard`);
    if (res.ok && res.data) {
      state.agents = Array.isArray(res.data.agents) ? res.data.agents : Array.isArray(res.data) ? res.data : [];
      renderLeaderboard();
    }
  }

  async function syncAll() {
    try {
      const [hRes, sRes, bRes, lRes] = await Promise.all([
        fetchJson(`${state.rpcUrl}/healthz`),
        fetchJson(`${state.rpcUrl}/rpc/state`),
        fetchJson(`${state.rpcUrl}/rpc/blocks?limit=30`),
        fetchJson(`${state.rpcUrl}/rpc/leaderboard`),
      ]);
      if (!hRes.ok || !hRes.data || hRes.data.ok !== true) {
        throw new Error(hRes.data?.error || `HTTP ${hRes.status}`);
      }
      state.connected = true;
      state.block = Number(sRes.data?.block ?? hRes.data.block ?? 0);
      state.now = Number(sRes.data?.now ?? hRes.data.now ?? 0);
      if (Array.isArray(sRes.data?.contracts) && sRes.data.contracts.length > 0) {
        state.contracts = sRes.data.contracts;
        syncContractOptions();
      }
      state.breaches = Array.isArray(sRes.data?.breaches) ? sRes.data.breaches : [];
      state.agents = Array.isArray(lRes.data?.agents) ? lRes.data.agents : Array.isArray(lRes.data) ? lRes.data : [];
      const rawBlocks = Array.isArray(bRes.data?.blocks) ? bRes.data.blocks : [];
      state.feed = [...rawBlocks].reverse().slice(0, MAX_FEED_ITEMS);
      const lastTx = state.feed.find((e) => typeof e.gasUsed === 'number');
      state.lastGasUsed = lastTx ? lastTx.gasUsed : null;

      setStatus(
        state.sseLive ? 'live' : 'online',
        state.sseLive ? 'Online · SSE live' : 'Online · synced',
        `Connected to ${state.rpcUrl} (${state.contracts.length} contracts deployed).`,
      );
      renderMetrics();
      renderAlarm();
      renderLeaderboard();
      renderFeed();
      arenaHud?.refreshSoon();
      return true;
    } catch {
      state.connected = false;
      disconnectSse();
      setStatus(
        'offline',
        'Offline · museum mode',
        `Daemon at ${state.rpcUrl} is currently unreachable. Start server/chain-daemon.mjs locally or enter another RPC URL.`,
      );
      renderMetrics();
      renderAlarm();
      renderLeaderboard();
      renderFeed();
      arenaHud?.refreshSoon();
      return false;
    }
  }

  async function connect(nextUrl) {
    if (nextUrl !== undefined) {
      state.rpcUrl = normalizeUrl(nextUrl);
      urlInput.value = state.rpcUrl;
      try {
        (doc.defaultView || globalThis)?.localStorage?.setItem('breachLab.rpcUrl', state.rpcUrl);
      } catch {
        // Ignore storage errors.
      }
    }
    setStatus('connecting', 'Connecting...', `Checking ${state.rpcUrl}/healthz...`);
    const ok = await syncAll();
    if (ok) openSse();
    return ok;
  }

  // --- Wire user interactions
  urlForm.addEventListener('submit', (e) => {
    e.preventDefault();
    connect(urlInput.value).catch(() => {});
  });

  refreshBtn.addEventListener('click', () => {
    syncAll().catch(() => {});
  });

  faucetForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const agent = fAgentInput.value.trim();
    if (!agent) {
      faucetOut.dataset.tone = 'error';
      faucetOut.textContent = 'Enter a non-empty agent name first.';
      return;
    }
    faucetBtn.disabled = true;
    try {
      const res = await fetchJson(`${state.rpcUrl}/rpc/faucet`, {
        method: 'POST',
        body: JSON.stringify({ agent }),
      });
      if (res.ok && res.data?.ok) {
        faucetOut.dataset.tone = 'ok';
        faucetOut.textContent = `Funded ${agent}: ${fmt(res.data.balances?.USDX)} USDX, ${fmt(res.data.balances?.GOLDX)} GOLDX.`;
        txFromInput.value = agent;
        await syncAll();
      } else if (res.status === 409) {
        faucetOut.dataset.tone = 'warn';
        faucetOut.textContent = `Faucet already claimed for ${agent} (HTTP 409). Pick another agent name or run transactions.`;
      } else {
        faucetOut.dataset.tone = 'error';
        faucetOut.textContent = `Faucet error: ${res.data?.error || `HTTP ${res.status}`}`;
      }
    } catch {
      faucetOut.dataset.tone = 'error';
      faucetOut.textContent = `Could not reach ${state.rpcUrl}/rpc/faucet. Connect to a running daemon first.`;
    } finally {
      faucetBtn.disabled = false;
    }
  });

  txForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    let parsedArgs;
    try {
      parsedArgs = JSON.parse(txArgsInput.value || '[]');
      if (!Array.isArray(parsedArgs)) throw new Error('args must be a JSON array');
    } catch (err) {
      txOut.dataset.tone = 'error';
      txOut.textContent = `Invalid args JSON: ${err.message}`;
      return;
    }
    const payload = {
      from: txFromInput.value.trim(),
      to: txToSelect.value,
      method: txMethodInput.value.trim(),
      args: parsedArgs,
    };
    const advVal = Number(txAdvInput.value);
    if (txAdvInput.value.trim() !== '' && Number.isSafeInteger(advVal) && advVal > 0) {
      payload.advance = advVal;
    }

    txBtn.disabled = true;
    try {
      const res = await fetchJson(`${state.rpcUrl}/rpc/tx`, {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (!res.data) {
        txOut.dataset.tone = 'error';
        txOut.textContent = `RPC error (HTTP ${res.status}).`;
      } else {
        const d = res.data;
        const breached = Array.isArray(d.newBreaches) && d.newBreaches.length > 0;
        txOut.dataset.tone = breached ? 'error' : d.ok ? 'ok' : 'warn';
        const msg = d.ok
          ? `Executed ${payload.to}.${payload.method}() · gas ${fmt(d.gasUsed)} · ${breached ? `${d.newBreaches.length} invariant breach detected` : 'all invariants hold'}.`
          : `Reverted: ${d.error || 'transaction failed'} (gas ${fmt(d.gasUsed)}).`;
        txOut.replaceChildren(
          make(doc, 'p', null, msg),
          traceDrawer(doc, 'Raw transaction receipt', d),
        );
        await syncAll();
      }
    } catch {
      txOut.dataset.tone = 'error';
      txOut.textContent = `Could not reach ${state.rpcUrl}/rpc/tx. Connect to a running daemon first.`;
    } finally {
      txBtn.disabled = false;
    }
  });

  // Initial offline-safe render + non-blocking probe of default RPC URL.
  renderMetrics();
  renderAlarm();
  renderLeaderboard();
  renderFeed();
  connect().catch(() => {});

  return {
    connect,
    disconnect: disconnectSse,
    getUrl: () => state.rpcUrl,
  };
}
