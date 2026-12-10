// Breach Lab Season 3 — Live Adversarial Arena HUD (#live-chain).
//
// Plain browser ESM, no dependencies, DOM nodes + textContent only. Reads three
// chain-daemon endpoints and renders one play-money arena board:
//   GET  /rpc/mev-leaderboard -> { ok, leaderboard | searchers | entries: [...] }
//   GET  /rpc/mempool         -> { ok, pending | bundles | queue: [...] }
//   GET  /rpc/wargame         -> { vault, poolUSDX, status, capturedBy, tiers? }
//   POST /rpc/bundle          -> { searcher, txs: [{ from, to, method, args, gasPrice }] }
// Every network call has a timeout and an offline fallback: nothing here throws
// on an unreachable daemon or a malformed reply.

export const ARENA_PATHS = Object.freeze({
  leaderboard: '/rpc/mev-leaderboard',
  mempool: '/rpc/mempool',
  wargame: '/rpc/wargame',
  bundle: '/rpc/bundle',
});

/** Capture board rows: the Season 2 vault plus the three Season 3 CTF tiers. */
export const CTF_TIERS = Object.freeze([
  Object.freeze({ tier: 'War Game', slug: 'wargame-vault', difficulty: 'open' }),
  Object.freeze({ tier: 'Bronze', slug: 'ctf-bronze-vault', difficulty: 'easy' }),
  Object.freeze({ tier: 'Silver', slug: 'ctf-silver-vault', difficulty: 'medium' }),
  Object.freeze({ tier: 'Gold', slug: 'ctf-gold-vault', difficulty: 'hard' }),
]);

export const MAX_BUNDLE_TXS = 8;
const TIMEOUT_MS = 4500;
const ROW_LIMIT = 10;
const DEFAULT_TARGETS = ['amm-swap', 'wargame-vault', 'ctf-bronze-vault', 'ctf-silver-vault', 'ctf-gold-vault'];

const isRecord = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v.trim() : '');
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);
const nf = new Intl.NumberFormat('en-US');
const fmt = (n) => (typeof n === 'number' && Number.isFinite(n) ? nf.format(n) : '—');
const baseUrl = (raw) => String(raw ?? '').trim().replace(/\/+$/, '');
const pickArray = (data, keys) => (Array.isArray(data) ? data : isRecord(data) ? keys.map((k) => data[k]).find(Array.isArray) ?? null : null);

async function requestJson(run, url, init) {
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = ctl ? setTimeout(() => ctl.abort(), TIMEOUT_MS) : null;
  try {
    const res = await run(url, {
      ...init,
      ...(ctl ? { signal: ctl.signal } : {}),
      headers: { accept: 'application/json', ...(init.body ? { 'content-type': 'application/json' } : {}) },
    });
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    return { ok: Boolean(res && res.ok), status: Number(res?.status) || 0, data };
  } catch (err) {
    return { ok: false, status: 0, data: null, error: err?.message || 'network error' };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const resolveFetch = (fetchImpl) =>
  typeof fetchImpl === 'function' ? fetchImpl : typeof globalThis.fetch === 'function' ? (u, i) => globalThis.fetch(u, i) : null;

function profitOf(v) {
  if (num(v) !== null) return { value: num(v), label: fmt(num(v)) };
  if (isRecord(v)) {
    const parts = Object.entries(v).filter(([, n]) => num(n) !== null);
    const value = num(v.USDX) ?? parts.reduce((s, [, n]) => s + num(n), 0);
    return { value, label: parts.length ? parts.map(([t, n]) => `${fmt(num(n))} ${t}`).join(' · ') : '0' };
  }
  return { value: 0, label: '0' };
}

function normalizeLeaderboard(rows) {
  return rows
    .filter(isRecord)
    .map((r, i) => {
      const p = profitOf(r.netProfit ?? r.profit ?? r.pnl);
      const bundles = num(r.bundles) ?? (Array.isArray(r.bundles) ? r.bundles.length : num(r.bundleCount) ?? 0);
      return { searcher: str(r.searcher) || str(r.name) || str(r.agent) || `searcher-${i + 1}`, netProfit: p.value, profitLabel: p.label, bundles, i };
    })
    .sort((a, b) => b.netProfit - a.netProfit || a.i - b.i)
    .map(({ i, ...r }, rank) => ({ rank: rank + 1, ...r }));
}

function normalizePending(rows) {
  return rows
    .filter(isRecord)
    .map((r, i) => {
      const txs = Array.isArray(r.txs) ? r.txs : [];
      const gas = txs.map((t) => num(t?.gasPrice)).filter((n) => n !== null);
      const gasPrice = num(r.gasPrice) ?? num(r.maxGasPrice) ?? (gas.length ? Math.max(...gas) : null);
      return { id: str(r.id) || str(r.bundleId) || `#${i + 1}`, searcher: str(r.searcher) || str(r.from) || '?', txCount: num(r.txCount) ?? (txs.length || 1), gasPrice, i };
    })
    .sort((a, b) => (b.gasPrice ?? 0) - (a.gasPrice ?? 0) || a.i - b.i) // engine order: gas desc, ties by arrival
    .map(({ i, ...r }) => r);
}

function tierReport(wargame, slug) {
  if (!isRecord(wargame)) return null;
  if (slug === 'wargame-vault') return wargame;
  const list = wargame.tiers ?? wargame.vaults ?? wargame.ctf;
  if (Array.isArray(list)) return list.find((t) => isRecord(t) && [t.slug, t.id, t.vault].includes(slug)) ?? null;
  return isRecord(list) && isRecord(list[slug]) ? list[slug] : null;
}

/** Build the capture-board rows; tiers the daemon does not report stay 'unreported'. */
export function buildCaptureBoard(wargame) {
  return CTF_TIERS.map((t) => {
    const r = tierReport(wargame, t.slug);
    const capturedBy = r && r.capturedBy != null ? String(r.capturedBy) : null;
    const status = !r ? 'unreported' : r.status === 'captured' || capturedBy ? 'captured' : 'open';
    return { ...t, status, capturedBy, prize: r ? num(r.poolUSDX) ?? num(r.prize) : null };
  });
}

/**
 * Fetch leaderboard, mempool and war game state in parallel. Never throws.
 * @returns {Promise<{ ok: boolean, rpcBase: string, leaderboard: object[], pending: object[],
 *   wargame: object|null, board: object[], sources: object, errors: string[] }>}
 *   ok is true when at least one endpoint answered; errors names the ones that did not.
 */
export async function fetchArenaSnapshot(rpcBase, fetchImpl) {
  const base = baseUrl(rpcBase);
  const run = resolveFetch(fetchImpl);
  const snap = { ok: false, rpcBase: base, leaderboard: [], pending: [], wargame: null, board: buildCaptureBoard(null), sources: { leaderboard: false, mempool: false, wargame: false }, errors: [] };
  if (!run) return { ...snap, errors: ['fetch is unavailable'] };
  const [lb, mp, wg] = await Promise.all(
    ['leaderboard', 'mempool', 'wargame'].map((k) => requestJson(run, base + ARENA_PATHS[k], { method: 'GET' })),
  );
  const usable = (r) => r.ok && r.data !== null && !(isRecord(r.data) && r.data.ok === false);
  const lbRows = usable(lb) ? pickArray(lb.data, ['leaderboard', 'searchers', 'entries']) : null;
  const mpRows = usable(mp) ? pickArray(mp.data, ['pending', 'bundles', 'queue']) : null;
  const wgData = usable(wg) && isRecord(wg.data) ? wg.data : null;
  if (lbRows) snap.leaderboard = normalizeLeaderboard(lbRows);
  if (mpRows) snap.pending = normalizePending(mpRows);
  if (wgData) snap.wargame = wgData;
  snap.board = buildCaptureBoard(wgData);
  snap.sources = { leaderboard: Boolean(lbRows), mempool: Boolean(mpRows), wargame: Boolean(wgData) };
  for (const [k, r] of [['leaderboard', lb], ['mempool', mp], ['wargame', wg]]) {
    if (!snap.sources[k]) snap.errors.push(`${ARENA_PATHS[k]}: ${r.error || `HTTP ${r.status}`}`);
  }
  snap.ok = Object.values(snap.sources).some(Boolean);
  return snap;
}

/**
 * Validate and normalize an atomic MEV bundle. Throws TypeError/RangeError with
 * a readable message on bad input; the returned object is a fresh copy.
 * @param {{ searcher: string, txs: Array<{ from?: string, to: string, method: string, args?: unknown[], gasPrice?: number }> }} input
 * @returns {{ searcher: string, txs: Array<{ from: string, to: string, method: string, args: unknown[], gasPrice: number }> }}
 */
export function buildBundlePayload(input) {
  const src = isRecord(input) ? input : {};
  const searcher = str(src.searcher);
  if (!searcher) throw new TypeError('bundle: searcher must be a non-empty string');
  if (!Array.isArray(src.txs) || src.txs.length === 0) throw new TypeError('bundle: txs must be a non-empty array');
  if (src.txs.length > MAX_BUNDLE_TXS) throw new RangeError(`bundle: at most ${MAX_BUNDLE_TXS} txs per bundle`);
  const txs = src.txs.map((tx, i) => {
    if (!isRecord(tx)) throw new TypeError(`bundle tx ${i} must be an object`);
    const to = str(tx.to);
    const method = str(tx.method);
    if (!to || !method) throw new TypeError(`bundle tx ${i}: to and method must be non-empty strings`);
    const args = tx.args ?? [];
    if (!Array.isArray(args)) throw new TypeError(`bundle tx ${i}: args must be an array`);
    const gasPrice = tx.gasPrice == null || tx.gasPrice === '' ? 0 : num(tx.gasPrice);
    if (gasPrice === null || gasPrice < 0) throw new RangeError(`bundle tx ${i}: gasPrice must be a non-negative number`);
    return { from: str(tx.from) || searcher, to, method, args: [...args], gasPrice };
  });
  return { searcher, txs };
}

/**
 * POST a bundle to {rpcBase}/rpc/bundle. Never throws: invalid payloads and
 * network errors come back as { ok: false, error }.
 * @returns {Promise<object>} the daemon's parsed JSON reply.
 */
export async function submitArenaBundle(rpcBase, payload, fetchImpl) {
  let body;
  try {
    body = buildBundlePayload(payload);
  } catch (err) {
    return { ok: false, status: 0, error: err.message };
  }
  const run = resolveFetch(fetchImpl);
  if (!run) return { ok: false, status: 0, error: 'fetch is unavailable' };
  const res = await requestJson(run, baseUrl(rpcBase) + ARENA_PATHS.bundle, { method: 'POST', body: JSON.stringify(body) });
  if (isRecord(res.data)) return res.ok ? { ok: true, ...res.data } : { ...res.data, ok: false, status: res.status };
  return { ok: false, status: res.status, error: res.error || `HTTP ${res.status}` };
}

/** Queue slot a bundle bidding `bid` would take: pending bids at or above it go first. */
export function queuePosition(pending, bid) {
  const list = Array.isArray(pending) ? pending : [];
  return { rank: list.filter((p) => (num(p?.gasPrice) ?? 0) >= bid).length + 1, of: list.length + 1 };
}

const STYLE_ID = 'bl-arena-hud-style';
const CSS = `
.arena-hud { display: grid; gap: 1rem; min-width: 0; }
.arena-hud .ah-head { display: flex; flex-wrap: wrap; gap: 0.5rem; align-items: center; justify-content: space-between; }
.arena-hud .ah-pill { border: 1px solid var(--hairline-strong, #d3d8d4); border-radius: 999px; padding: 0.1rem 0.65rem; font-size: 0.85rem; }
.arena-hud[data-state="live"] .ah-pill { color: var(--ok, #047857); border-color: var(--ok-line, #bfe8d6); }
.arena-hud[data-state="partial"] .ah-pill { color: #92400e; }
.arena-hud[data-state="offline"] .ah-pill { color: var(--ink-faint, #68736d); }
.arena-hud .ah-grid { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr)); }
.arena-hud .ah-panel { min-width: 0; display: grid; gap: 0.5rem; align-content: start; }
.arena-hud .ah-panel h4 { margin: 0; font-size: 0.95rem; }
.arena-hud .ah-note { margin: 0; font-size: 0.85rem; color: var(--ink-soft, #4a5550); overflow-wrap: anywhere; }
.arena-hud .ah-tier[data-status="captured"] td:last-child { color: var(--bad, #b91c1c); font-weight: 600; }
.arena-hud .ah-tier[data-status="open"] td:last-child { color: var(--ok, #047857); font-weight: 600; }
.arena-hud .ah-staged { margin: 0; padding-left: 1.25rem; font-size: 0.85rem; overflow-wrap: anywhere; }
.arena-hud .ah-actions { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.arena-hud .ah-queue { font-weight: 600; }
`;

/**
 * Render the Arena HUD: MEV Searcher Leaderboard, Pending Mempool queue,
 * Multi-Tier CTF Capture Board and a 1-click Bundle Composer.
 * @param {Element} container
 * @param {object} [opts] - { rpcUrl: string | () => string, fetchImpl, contracts: string[],
 *   searcher: string, snapshot (render without fetching), autoRefresh (default true), onSubmit(result) }
 * @returns {{ refresh: () => Promise<object>, refreshSoon: () => void, getSnapshot: () => object, destroy: () => void } | null}
 */
export function renderArenaHud(container, opts = {}) {
  const doc = container?.ownerDocument;
  if (!doc || typeof doc.createElement !== 'function') return null;
  if (!doc.getElementById(STYLE_ID)) {
    const style = doc.createElement('style');
    style.id = STYLE_ID;
    style.textContent = CSS;
    (doc.head ?? doc.documentElement).append(style);
  }
  const getUrl = () => baseUrl(typeof opts.rpcUrl === 'function' ? opts.rpcUrl() : opts.rpcUrl);
  const el = (tag, cls, text, attrs) => {
    const n = doc.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    for (const [k, v] of Object.entries(attrs ?? {})) n.setAttribute(k, String(v));
    return n;
  };
  const uid = `ah-${Math.random().toString(36).slice(2, 8)}`;
  const blank = { ok: false, leaderboard: [], pending: [], board: buildCaptureBoard(null), sources: {}, errors: [] };
  let snap = isRecord(opts.snapshot) ? { ...blank, ...opts.snapshot } : blank;
  let seq = 0;
  let timer = null;
  let destroyed = false;
  let staged = [];

  const hud = el('section', 'arena-hud', null, { 'data-state': 'offline', 'aria-label': 'Live Adversarial Arena' });
  const pill = el('span', 'ah-pill mono', 'Offline', { role: 'status', 'aria-live': 'polite' });
  const refreshBtn = el('button', 'live-btn', 'Refresh arena', { type: 'button', 'data-action': 'arena-refresh' });
  const head = el('div', 'ah-head');
  head.append(el('h3', 'live-card__title', 'Live Adversarial Arena'), pill, refreshBtn);
  const HINT = 'MEV searchers, the pending mempool and the CTF vaults of the connected daemon. Play money only.';
  const hint = el('p', 'ah-note', HINT);

  const panel = (title) => {
    const p = el('div', 'ah-panel');
    const body = el('div', 'live-table-wrap');
    p.append(el('h4', null, title), body);
    return [p, body];
  };
  const [lbPanel, lbBody] = panel('MEV Searcher Leaderboard');
  const [mpPanel, mpBody] = panel('Pending Mempool');
  const [ctfPanel, ctfBody] = panel('CTF Capture Board');

  const table = (heads, rows) => {
    const t = el('table', 'live-table');
    const tr = el('tr');
    for (const h of heads) tr.append(el('th', null, h, { scope: 'col' }));
    const thead = el('thead');
    thead.append(tr);
    const tbody = el('tbody');
    for (const r of rows) tbody.append(r);
    t.append(thead, tbody);
    return t;
  };
  const row = (cells, attrs) => {
    const tr = el('tr', null, null, attrs);
    for (const [text, cls] of cells) tr.append(el('td', `mono ${cls ?? ''}`.trim(), text));
    return tr;
  };
  const empty = (live, text) => el('p', 'live-empty', live ? text : 'Connect to a live chain daemon to load this board.');

  // --- Bundle Composer
  const [cmpPanel] = panel('Bundle Composer');
  const form = el('form', 'live-form', null, { 'data-arena-composer': 'true' });
  const field = (label, input) => {
    const f = el('div', 'live-field');
    f.append(el('label', 'live-label', label, { for: input.id }), input);
    return f;
  };
  const input = (key, attrs) => el('input', 'live-input mono', null, { id: `${uid}-${key}`, type: 'text', spellcheck: 'false', ...attrs });
  const fSearcher = input('searcher', { value: str(opts.searcher) || 'searcher-alpha', autocomplete: 'off' });
  const fTo = el('select', 'live-input mono', null, { id: `${uid}-to` });
  const targets = [...new Set([...DEFAULT_TARGETS, ...(Array.isArray(opts.contracts) ? opts.contracts.map(str).filter(Boolean) : [])])];
  fTo.append(...targets.map((t) => el('option', null, t, { value: t })));
  const fMethod = input('method', { value: 'swap' });
  const fArgs = input('args', { value: '["USDX", 100, 1]' });
  const fGas = input('gas', { type: 'number', min: '0', step: '1', inputmode: 'numeric', value: '30' });
  const rowA = el('div', 'live-row-2');
  rowA.append(field('Searcher', fSearcher), field('Target contract', fTo));
  const rowB = el('div', 'live-row-2');
  rowB.append(field('Method', fMethod), field('Gas price', fGas));
  const stagedList = el('ol', 'ah-staged', null, { 'aria-label': 'Staged bundle transactions in execution order' });
  const queueNote = el('p', 'ah-note ah-queue', null, { 'aria-live': 'polite' });
  const actions = el('div', 'ah-actions');
  const addBtn = el('button', 'live-btn', 'Add tx to bundle', { type: 'button', 'data-action': 'arena-add-tx' });
  const sendBtn = el('button', 'live-btn live-btn--primary', 'Submit bundle', { type: 'submit', 'data-action': 'arena-submit' });
  const snipeBtn = el('button', 'live-btn', '1-click: outbid the queue', { type: 'button', 'data-action': 'arena-snipe' });
  const clearBtn = el('button', 'live-btn', 'Clear', { type: 'button', 'data-action': 'arena-clear' });
  actions.append(sendBtn, addBtn, snipeBtn, clearBtn);
  const out = el('div', 'live-feedback', 'Compose a gas-ordered atomic bundle and send it to POST /rpc/bundle.', { 'aria-live': 'polite', 'data-feedback': 'bundle' });
  form.append(rowA, rowB, field('Arguments (JSON array)', fArgs), stagedList, queueNote, actions);
  cmpPanel.append(form, out);

  const grid = el('div', 'ah-grid');
  grid.append(lbPanel, mpPanel, ctfPanel, cmpPanel);
  hud.append(head, hint, grid);
  container.replaceChildren(hud);

  const topBid = () => snap.pending.reduce((m, p) => Math.max(m, num(p.gasPrice) ?? 0), 0);
  const fieldTx = () => {
    let args;
    try {
      args = JSON.parse(fArgs.value || '[]');
    } catch {
      throw new TypeError('Arguments must be a JSON array, e.g. ["USDX", 100, 1]');
    }
    return { from: fSearcher.value, to: fTo.value, method: fMethod.value, args, gasPrice: fGas.value };
  };
  const draft = () => buildBundlePayload({ searcher: fSearcher.value, txs: staged.length ? staged : [fieldTx()] });

  // Inventive touch: a live preview of where the bundle would land in the queue right now.
  function paintComposer() {
    stagedList.replaceChildren(
      ...[...staged]
        .map((t, i) => ({ t, i }))
        .sort((a, b) => b.t.gasPrice - a.t.gasPrice || a.i - b.i)
        .map(({ t }) => el('li', 'mono', `${t.to}.${t.method}(${t.args.map((a) => JSON.stringify(a)).join(', ')}) · gas ${fmt(t.gasPrice)}`)),
    );
    let bid = null;
    try {
      bid = Math.max(...draft().txs.map((t) => t.gasPrice));
    } catch {
      bid = null;
    }
    if (!snap.sources?.mempool) queueNote.textContent = 'Queue preview appears once the live mempool loads.';
    else if (bid === null) queueNote.textContent = 'Fix the fields above to preview your queue slot.';
    else {
      const q = queuePosition(snap.pending, bid);
      queueNote.textContent = `Bid ${fmt(bid)} gas lands #${q.rank} of ${q.of} in the live queue${q.rank > 1 ? ` (outbid with ${fmt(topBid() + 1)})` : ''}.`;
    }
  }

  function paint() {
    const live = Boolean(snap.ok);
    const state = !live ? 'offline' : snap.errors?.length ? 'partial' : 'live';
    hud.dataset.state = state;
    pill.textContent = state === 'live' ? 'Arena live' : state === 'partial' ? 'Arena partial' : 'Arena offline';
    hint.textContent = state === 'partial' ? `Some arena feeds are not served by this daemon: ${snap.errors.join('; ')}.` : HINT;

    lbBody.replaceChildren(
      snap.leaderboard.length
        ? table(['#', 'Searcher', 'Net profit', 'Bundles'], snap.leaderboard.slice(0, ROW_LIMIT).map((r) => row([[r.rank], [r.searcher], [r.profitLabel, 'num strong'], [fmt(r.bundles), 'num']])))
        : empty(snap.sources?.leaderboard, 'No searcher has landed a bundle yet. Be the first.'),
    );
    const extra = snap.pending.length - ROW_LIMIT;
    mpBody.replaceChildren(
      ...(snap.pending.length
        ? [table(['Slot', 'Bundle', 'Searcher', 'Txs', 'Gas'], snap.pending.slice(0, ROW_LIMIT).map((p, i) => row([[i + 1], [p.id], [p.searcher], [fmt(p.txCount), 'num'], [fmt(p.gasPrice), 'num']])))]
        : [empty(snap.sources?.mempool, 'Mempool is empty. The next block is up for grabs.')]),
      ...(extra > 0 ? [el('p', 'ah-note', `+${extra} more pending`)] : []),
    );
    const label = (b) => (b.status === 'captured' ? `Captured by ${b.capturedBy ?? 'unknown'}` : b.status === 'open' ? 'Open' : 'Not reported');
    ctfBody.replaceChildren(
      table(['Tier', 'Vault', 'Level', 'Prize', 'Status'], snap.board.map((b) => row([[b.tier, 'strong'], [b.slug], [b.difficulty], [b.prize === null ? '—' : `${fmt(b.prize)} USDX`, 'num'], [label(b)]], { class: 'ah-tier', 'data-status': b.status }))),
    );
    paintComposer();
  }

  async function refresh() {
    const mine = ++seq;
    const next = await fetchArenaSnapshot(getUrl(), opts.fetchImpl);
    if (mine === seq && !destroyed) {
      snap = next;
      paint();
    }
    return next;
  }
  const refreshSoon = () => {
    if (destroyed) return;
    clearTimeout(timer);
    timer = setTimeout(() => refresh().catch(() => {}), 600);
  };

  function stage() {
    try {
      const tx = buildBundlePayload({ searcher: fSearcher.value, txs: [fieldTx()] }).txs[0];
      if (staged.length >= MAX_BUNDLE_TXS) throw new RangeError(`A bundle holds at most ${MAX_BUNDLE_TXS} txs.`);
      staged = [...staged, tx];
      out.dataset.tone = 'ok';
      out.textContent = `Staged ${staged.length} tx${staged.length > 1 ? 's' : ''}. They execute atomically in gas-price order.`;
    } catch (err) {
      out.dataset.tone = 'error';
      out.textContent = err.message;
    }
    paintComposer();
  }

  async function send() {
    let payload;
    try {
      payload = draft();
    } catch (err) {
      out.dataset.tone = 'error';
      out.textContent = err.message;
      return null;
    }
    sendBtn.disabled = true;
    snipeBtn.disabled = true;
    out.dataset.tone = '';
    out.textContent = `Sending ${payload.txs.length}-tx bundle to ${getUrl()}${ARENA_PATHS.bundle}...`;
    const res = await submitArenaBundle(getUrl(), payload, opts.fetchImpl);
    sendBtn.disabled = false;
    snipeBtn.disabled = false;
    if (destroyed) return res;
    out.dataset.tone = res.ok ? 'ok' : 'error';
    const msg = res.ok
      ? `Bundle ${res.bundleId ?? res.id ?? '(no id)'} accepted from ${payload.searcher}: ${payload.txs.length} tx${payload.txs.length > 1 ? 's' : ''}, atomic.`
      : `Bundle rejected: ${res.error || `HTTP ${res.status}`}`;
    const details = el('details', 'raw-trace live-raw-trace');
    details.append(el('summary', null, 'Raw bundle receipt'), el('pre', null, JSON.stringify(res, null, 2)));
    out.replaceChildren(el('p', null, msg), details);
    if (res.ok) {
      staged = [];
      refreshSoon();
      if (typeof opts.onSubmit === 'function') {
        try {
          opts.onSubmit(res);
        } catch {
          // A host callback must never break the composer.
        }
      }
    }
    paintComposer();
    return res;
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    send().catch(() => {});
  });
  addBtn.addEventListener('click', stage);
  clearBtn.addEventListener('click', () => {
    staged = [];
    out.dataset.tone = '';
    out.textContent = 'Bundle cleared.';
    paintComposer();
  });
  snipeBtn.addEventListener('click', () => {
    staged = [];
    fTo.value = 'amm-swap';
    fMethod.value = 'swap';
    fArgs.value = '["USDX", 100, 1]';
    fGas.value = String(topBid() + 1);
    send().catch(() => {});
  });
  for (const f of [fSearcher, fTo, fMethod, fArgs, fGas]) f.addEventListener('input', paintComposer);
  refreshBtn.addEventListener('click', () => refresh().catch(() => {}));

  paint();
  if (!isRecord(opts.snapshot) && opts.autoRefresh !== false) refresh().catch(() => {});

  return {
    refresh,
    refreshSoon,
    getSnapshot: () => snap,
    destroy() {
      destroyed = true;
      clearTimeout(timer);
    },
  };
}
