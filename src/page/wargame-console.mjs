// Breach Lab Season 2 — Live War Game Transaction Console (#live-chain).
// Plain browser+Node ESM, zero node:* imports, textContent-only DOM updates.
//
// Lets a visitor craft a call against the live 100,000 USDX wargame-vault and
// send it to the chain daemon (POST /rpc/tx), then read the formatted receipt.
//
//   buildWargameTx({ from, to, method, args })  validate + parse into { from, to, method, args }
//   submitWargameTx(rpcUrl, tx, fetchImpl)      POST {rpcUrl}/rpc/tx; always resolves, never throws
//   formatWargameReceipt(result)                headline + tone + pretty JSON for display
//   renderWargameConsole(container, opts)       the interactive form, mounted by wargame-panel.mjs
//
// The daemon authenticates nobody: any visitor may send as any name. So this
// console checks input before it leaves the browser, with the daemon's own rules
// (server/chain-daemon.mjs) plus stricter ones: names that are Object.prototype
// keys are refused as senders, methods or object keys anywhere in args, args must
// be a JSON array of plain data, and oversized or deeply nested input is refused.
// Presets only fill the form; nothing is sent until Submit is pressed.

export const WARGAME_VAULT_ID = 'wargame-vault';
export const WARGAME_TX_PATH = '/rpc/tx';
export const MAX_ARGS_CHARS = 2048;
export const MAX_ARGS_ITEMS = 16;
const MAX_DEPTH = 4;
const MAX_NODES = 64;
const MAX_STRING = 256;
const MAX_RECEIPT_CHARS = 20000;
const TIMEOUT_MS = 10000;

// Same patterns as the daemon, so a tx that passes here is not refused for its shape.
const AGENT_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const METHOD_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
// Contract ids in src/contracts/ are lower-case kebab names.
const CONTRACT_RE = /^[a-z][a-z0-9-]{0,63}$/;
// '__proto__' and 'constructor' are inherited names: as a sender or a storage key
// they reach Object.prototype instead of an own entry.
const isProtoKey = (key) => key === '__proto__' || key === 'prototype' || Object.hasOwn(Object.prototype, key);

/** Methods of wargame-vault v1, in the order a player meets them. */
export const WARGAME_METHODS = Object.freeze([
  Object.freeze({ method: 'deposit', signature: 'deposit(amount)', template: [100], help: 'Pull USDX from the sender into the shared pool and mint shares.' }),
  Object.freeze({ method: 'depositGold', signature: 'depositGold(amount, minUSDX)', template: [100, 90], help: 'Pull GOLDX, sell it on amm-swap, and mint shares for the USDX that arrives. amm-swap v4 refuses contract callers, so on the live chain this reverts.' }),
  Object.freeze({ method: 'withdraw', signature: 'withdraw(shares)', template: [50], help: 'Burn shares for USDX, less a 1% toll that stays in the pool.' }),
  Object.freeze({ method: 'mark', signature: 'mark()', template: [], help: 'Record the current share price as the new floor (reverts if the price fell).' }),
  Object.freeze({ method: 'open', signature: 'open()', template: [], help: 'Keeper-only in practice: the live vault is already open, so this reverts.' }),
]);

/** One-click presets: each fills the method and args, keeping the sender. */
export const WARGAME_PRESETS = Object.freeze([
  { id: 'deposit-100', label: 'Deposit 100 USDX', method: 'deposit', args: [100] },
  { id: 'deposit-1000', label: 'Deposit 1,000 USDX', method: 'deposit', args: [1000] },
  { id: 'withdraw-50', label: 'Withdraw 50 shares', method: 'withdraw', args: [50] },
  // One share is worth about 1 USDX; the 1% toll rounds that payout down to 0.
  { id: 'toll-probe', label: 'Probe the toll: withdraw 1', method: 'withdraw', args: [1] },
  { id: 'mark-floor', label: 'Mark price floor', method: 'mark', args: [] },
].map((p) => Object.freeze({ ...p, args: Object.freeze([...p.args]) })));

/** A validation failure; `field` names the form field at fault. */
export class WargameTxError extends Error {
  constructor(field, message) {
    super(message);
    this.name = 'WargameTxError';
    this.field = field;
  }
}

// Deep-copies plain JSON data, refusing anything the daemon could not store as-is.
function cleanValue(value, path, depth, budget) {
  if (--budget.nodes < 0) throw new WargameTxError('args', `args has more than ${MAX_NODES} values`);
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new WargameTxError('args', `${path} must be a finite number`);
    if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
      throw new WargameTxError('args', `${path} is past Number.MAX_SAFE_INTEGER and would lose precision`);
    }
    return value;
  }
  if (typeof value === 'string') {
    if (value.length > MAX_STRING) throw new WargameTxError('args', `${path} is longer than ${MAX_STRING} characters`);
    return value;
  }
  if (typeof value !== 'object') throw new WargameTxError('args', `${path} must be JSON data, not a ${typeof value}`);
  if (depth >= MAX_DEPTH) throw new WargameTxError('args', `args nest deeper than ${MAX_DEPTH} levels`);
  if (Array.isArray(value)) return value.map((v, i) => cleanValue(v, `${path}[${i}]`, depth + 1, budget));
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) throw new WargameTxError('args', `${path} must be a plain object`);
  const out = {};
  for (const key of Object.keys(value)) {
    if (isProtoKey(key)) throw new WargameTxError('args', `${path} uses the reserved key "${key}"`);
    out[key] = cleanValue(value[key], `${path}.${key}`, depth + 1, budget);
  }
  return out;
}

/**
 * Parse args given as JSON text or as an array into a clean, deep-copied array.
 * Empty text or undefined means no arguments.
 */
export function parseWargameArgs(args) {
  let value = args;
  if (args === undefined || args === null) return [];
  if (typeof args === 'string') {
    const text = args.trim();
    if (text === '') return [];
    if (text.length > MAX_ARGS_CHARS) throw new WargameTxError('args', `args JSON is longer than ${MAX_ARGS_CHARS} characters`);
    try {
      value = JSON.parse(text);
    } catch (err) {
      throw new WargameTxError('args', `args is not valid JSON: ${err.message}`);
    }
  }
  if (!Array.isArray(value)) {
    throw new WargameTxError('args', 'args must be a JSON array, e.g. [100] or ["GOLDX", 50, 0]');
  }
  if (value.length > MAX_ARGS_ITEMS) throw new WargameTxError('args', `args has more than ${MAX_ARGS_ITEMS} items`);
  return cleanValue(value, 'args', 0, { nodes: MAX_NODES + 1 });
}

/**
 * Validate a transaction and return a fresh { from, to, method, args } object.
 * @param {{from: string, to?: string, method: string, args?: string|Array}} input
 *   `args` may be JSON text (from the form) or an array.
 * @returns {{from: string, to: string, method: string, args: Array}}
 * @throws {WargameTxError} with `.field` set to 'from', 'to', 'method' or 'args'.
 */
export function buildWargameTx({ from, to = WARGAME_VAULT_ID, method, args } = {}) {
  const sender = typeof from === 'string' ? from.trim() : '';
  if (!AGENT_RE.test(sender)) {
    throw new WargameTxError('from', 'sender must be 1-64 letters, digits, ".", "_" or "-"');
  }
  if (isProtoKey(sender)) throw new WargameTxError('from', `"${sender}" is a reserved name and cannot send`);
  const target = typeof to === 'string' ? to.trim() : '';
  if (!CONTRACT_RE.test(target)) throw new WargameTxError('to', 'target must be a contract id such as wargame-vault');
  // The daemon refuses the vault as a sender; no contract may call itself.
  if (sender === WARGAME_VAULT_ID || sender === target) {
    throw new WargameTxError('from', `${sender} cannot send transactions to ${target}`);
  }
  const name = typeof method === 'string' ? method.trim() : '';
  if (!METHOD_RE.test(name)) throw new WargameTxError('method', 'method must start with a letter: letters, digits and "_" only');
  if (isProtoKey(name)) throw new WargameTxError('method', `"${name}" is inherited from Object.prototype, not a contract method`);
  return { from: sender, to: target, method: name, args: parseWargameArgs(args) };
}

function normalizeRpcUrl(rpcUrl) {
  const raw = String(rpcUrl ?? '').trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
  return parsed.origin + parsed.pathname.replace(/\/+$/, '');
}

/**
 * POST a transaction to `${rpcUrl}/rpc/tx`. Always resolves; never throws.
 * @param {string} rpcUrl - daemon base URL, e.g. https://breach-lab-chain.fly.dev
 * @param {object} tx - { from, to, method, args }; re-validated with buildWargameTx.
 * @param {function} [fetchImpl] - fetch-compatible function (defaults to global fetch).
 * @param {{timeoutMs?: number}} [options]
 * @returns {Promise<{ok: boolean, kind: string, status: number|null, error: string|null, receipt: object|null, tx: object|null}>}
 *   kind: 'executed' (ok), 'reverted' (daemon ran it, the contract threw),
 *   'rejected' (HTTP error), 'invalid' (refused before sending) or 'network'.
 */
export async function submitWargameTx(rpcUrl, tx, fetchImpl, options = {}) {
  const fail = (kind, error, extra = {}) => ({ ok: false, kind, status: null, error, receipt: null, tx: null, ...extra });
  let clean;
  try {
    clean = buildWargameTx(tx ?? {});
  } catch (err) {
    return fail('invalid', err.message, { field: err.field ?? null });
  }
  const base = normalizeRpcUrl(rpcUrl);
  if (!base) return fail('invalid', 'RPC URL must be a plain http(s) address', { field: 'rpcUrl', tx: clean });
  const runFetch = fetchImpl ?? globalThis.fetch;
  if (typeof runFetch !== 'function') return fail('network', 'fetch is not available here', { tx: clean });

  const timeoutMs = Number.isSafeInteger(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : TIMEOUT_MS;
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  const url = `${base}${WARGAME_TX_PATH}`;
  let res;
  try {
    res = await runFetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(clean),
      signal: controller?.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    const aborted = err?.name === 'AbortError';
    return fail('network', aborted ? `no answer from ${url} within ${timeoutMs} ms` : `could not reach ${url}`, { tx: clean });
  }
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  } finally {
    clearTimeout(timer);
  }
  const status = Number.isInteger(res?.status) ? res.status : null;
  const receipt = body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  if (!res?.ok) {
    return { ok: false, kind: 'rejected', status, error: receipt?.error ? String(receipt.error) : `HTTP ${status ?? 'error'}`, receipt, tx: clean };
  }
  if (!receipt) return { ok: false, kind: 'rejected', status, error: 'the daemon answered without a JSON receipt', receipt: null, tx: clean };
  if (receipt.ok !== true) {
    return { ok: false, kind: 'reverted', status, error: String(receipt.error ?? 'transaction reverted'), receipt, tx: clean };
  }
  return { ok: true, kind: 'executed', status, error: null, receipt, tx: clean };
}

const fmtNum = (n) => (Number.isFinite(n) ? new Intl.NumberFormat('en-US').format(n) : '--');

/**
 * Turn a submitWargameTx result into display text.
 * @returns {{tone: 'ok'|'warn'|'error'|'capture', headline: string, json: string}}
 */
export function formatWargameReceipt(result) {
  const r = result && typeof result === 'object' ? result : {};
  const receipt = r.receipt && typeof r.receipt === 'object' ? r.receipt : null;
  const call = r.tx ? `${r.tx.to}.${r.tx.method}(${r.tx.args.map((a) => JSON.stringify(a)).join(', ')})` : 'transaction';
  const breaches = Array.isArray(receipt?.newBreaches) ? receipt.newBreaches : [];
  let tone = 'error';
  let headline;
  if (r.kind === 'executed') {
    const captured = breaches.some((b) => b?.contract === WARGAME_VAULT_ID && b?.invariant === 'prize-intact');
    tone = captured ? 'capture' : breaches.length ? 'warn' : 'ok';
    const verdict = captured
      ? `prize-intact broken: ${r.tx.from} captures the vault`
      : breaches.length ? `${breaches.length} invariant breach${breaches.length === 1 ? '' : 'es'}` : 'all invariants hold';
    const out = receipt.result === undefined ? '' : ` → ${JSON.stringify(receipt.result)}`;
    headline = `Executed ${call}${out} · block ${fmtNum(receipt.block)} · gas ${fmtNum(receipt.gasUsed)} · ${verdict}`;
  } else if (r.kind === 'reverted') {
    tone = 'warn';
    headline = `Reverted ${call}: ${r.error} (gas ${fmtNum(receipt?.gasUsed)})`;
  } else if (r.kind === 'rejected') {
    const code = `HTTP ${r.status ?? '?'}`;
    headline = r.error === code ? `Refused by the daemon: ${code}` : `Refused by the daemon (${code}): ${r.error}`;
  } else if (r.kind === 'invalid') {
    headline = `Not sent: ${r.error}`;
  } else {
    headline = `Network error: ${r.error ?? 'request failed'}`;
  }
  let json = JSON.stringify(receipt ?? { ok: false, error: r.error ?? null }, null, 2) ?? '';
  if (json.length > MAX_RECEIPT_CHARS) json = `${json.slice(0, MAX_RECEIPT_CHARS)}\n… receipt cut at ${fmtNum(MAX_RECEIPT_CHARS)} characters`;
  return { tone, headline, json };
}

const STYLE_ID = 'bl-wargame-console-style';
const CSS = `
.wargame-console { display: grid; gap: 0.8rem; margin-top: 0.4rem; padding-top: 1rem; border-top: 1px solid var(--hairline, #e4e7e4); }
.wargame-console .wgc-kicker { margin: 0; font-family: var(--font-mono, monospace); font-size: 0.68rem; letter-spacing: 0.08em; text-transform: uppercase; color: var(--ink-faint, #68736d); }
.wargame-console .wgc-title { margin: 0; font-family: var(--font-serif, Georgia, serif); font-size: 1.12rem; font-weight: 600; letter-spacing: -0.012em; }
.wargame-console .wgc-note { margin: 0; font-size: 0.86rem; line-height: 1.48; color: var(--ink-soft, #4a5550); }
.wargame-console .wgc-presets { display: flex; flex-wrap: wrap; gap: 0.4rem; }
.wargame-console .wgc-preset { display: grid; gap: 0.1rem; text-align: left; font: inherit; font-size: 0.8rem; padding: 0.4rem 0.6rem; border-radius: var(--radius-sm, 9px); border: 1px solid var(--hairline-strong, #d3d8d4); background: var(--surface-sunken, #f7f8f6); color: var(--ink, #111613); cursor: pointer; }
.wargame-console .wgc-preset:hover, .wargame-console .wgc-preset[aria-pressed="true"] { border-color: var(--ink-soft, #4a5550); background: var(--surface, #fff); }
.wargame-console .wgc-preset code { font-family: var(--font-mono, monospace); font-size: 0.7rem; color: var(--ink-faint, #68736d); }
.wargame-console .wgc-form { display: grid; gap: 0.65rem; }
.wargame-console .wgc-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(10rem, 1fr)); gap: 0.65rem; }
.wargame-console .wgc-field { display: grid; gap: 0.3rem; min-width: 0; }
.wargame-console .wgc-label { font-family: var(--font-mono, monospace); font-size: 0.68rem; letter-spacing: 0.06em; text-transform: uppercase; color: var(--ink-faint, #68736d); }
.wargame-console .wgc-input { font-family: var(--font-mono, monospace); font-size: 0.85rem; padding: 0.5rem 0.6rem; border-radius: var(--radius-sm, 9px); border: 1px solid var(--hairline-strong, #d3d8d4); background: var(--surface, #fff); color: var(--ink, #111613); min-width: 0; }
.wargame-console textarea.wgc-input { resize: vertical; min-height: 3.2rem; }
.wargame-console .wgc-input[aria-invalid="true"] { border-color: var(--bad, #b91c1c); }
.wargame-console .wgc-help { margin: 0; font-size: 0.78rem; color: var(--ink-faint, #68736d); }
.wargame-console .wgc-preview { margin: 0; font-family: var(--font-mono, monospace); font-size: 0.74rem; padding: 0.45rem 0.6rem; border-radius: var(--radius-sm, 9px); background: var(--canvas-tint, #f3f5f3); color: var(--ink-soft, #4a5550); overflow-wrap: anywhere; white-space: pre-wrap; }
.wargame-console .wgc-preview[data-tone="error"] { color: var(--bad, #b91c1c); }
.wargame-console .wgc-submit { justify-self: start; }
.wargame-console .wgc-status { margin: 0; font-size: 0.86rem; padding: 0.6rem 0.8rem; border-radius: var(--radius-sm, 9px); border: 1px solid var(--hairline, #e4e7e4); background: var(--surface-sunken, #f7f8f6); color: var(--ink-soft, #4a5550); overflow-wrap: anywhere; }
.wargame-console .wgc-status[data-tone="ok"] { background: var(--ok-tint, #ecfdf5); border-color: var(--ok-line, #bfe8d6); color: var(--ok, #047857); }
.wargame-console .wgc-status[data-tone="warn"] { border-color: var(--hairline-strong, #d3d8d4); color: var(--ink, #111613); }
.wargame-console .wgc-status[data-tone="error"], .wargame-console .wgc-status[data-tone="capture"] { background: var(--bad-tint, #fef2f2); border-color: var(--bad-line, #f2c9c9); color: var(--bad, #b91c1c); font-weight: 600; }
.wargame-console .wgc-receipt { margin: 0; max-height: 18rem; overflow: auto; font-family: var(--font-mono, monospace); font-size: 0.72rem; line-height: 1.5; padding: 0.6rem 0.75rem; border-radius: var(--radius-sm, 9px); border: 1px solid var(--hairline, #e4e7e4); background: var(--canvas-tint, #f3f5f3); color: var(--ink, #111613); white-space: pre; }
`;

function injectStyle(doc) {
  if (!doc?.getElementById || doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (doc.head ?? doc.documentElement).append(style);
}

let consoleSeq = 0;

/**
 * Render the Transaction Console into a container.
 * @param {Element} container
 * @param {object} [opts] - { rpcUrl, fetchImpl, from = 'challenger', to = 'wargame-vault',
 *   presets = WARGAME_PRESETS, onReceipt(result) }
 * @returns {{element: Element, applyPreset(id: string): boolean, submit(): Promise<object>}|null}
 */
export function renderWargameConsole(container, opts = {}) {
  if (!container) return null;
  const doc = container.ownerDocument;
  injectStyle(doc);
  const uid = `wgc-${++consoleSeq}`;
  const target = typeof opts.to === 'string' && CONTRACT_RE.test(opts.to) ? opts.to : WARGAME_VAULT_ID;
  const presets = Array.isArray(opts.presets) ? opts.presets : WARGAME_PRESETS;

  const make = (tag, cls, text, attrs = {}) => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = String(text);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
  };
  const field = (label, control, help) => {
    const wrap = make('div', 'wgc-field');
    wrap.append(make('label', 'wgc-label', label, { for: control.id }), control);
    if (help) wrap.append(help);
    return wrap;
  };

  const root = make('section', 'wargame-console', null, { 'aria-labelledby': `${uid}-title` });
  root.append(
    make('p', 'wgc-kicker', `Transaction console · POST ${WARGAME_TX_PATH}`),
    make('h4', 'wgc-title', 'Fire a live transaction at the vault', { id: `${uid}-title` }),
    make('p', 'wgc-note', 'Senders are not signed: pick any name, claim faucet funds for it, then call the vault. Presets fill the form; nothing is sent until you press Submit.'),
  );

  const presetRow = make('div', 'wgc-presets', null, { role: 'group', 'aria-label': 'Preset transactions' });
  const presetButtons = presets.map((p) => {
    const btn = make('button', 'wgc-preset', null, { type: 'button', 'data-preset': p.id, 'aria-pressed': 'false' });
    btn.append(make('span', null, p.label), make('code', null, `${p.method}(${p.args.map((a) => JSON.stringify(a)).join(', ')})`));
    btn.addEventListener('click', () => applyPreset(p.id));
    presetRow.append(btn);
    return btn;
  });

  const form = make('form', 'wgc-form', null, { novalidate: '' });
  const fromInput = make('input', 'wgc-input', null, { id: `${uid}-from`, type: 'text', maxlength: 64, spellcheck: 'false', autocomplete: 'off' });
  fromInput.value = typeof opts.from === 'string' ? opts.from : 'challenger';
  const methodSelect = make('select', 'wgc-input', null, { id: `${uid}-method` });
  for (const m of WARGAME_METHODS) methodSelect.append(make('option', null, m.signature, { value: m.method }));
  const methodHelp = make('p', 'wgc-help', null, { id: `${uid}-method-help` });
  methodSelect.setAttribute('aria-describedby', methodHelp.id);
  const argsInput = make('textarea', 'wgc-input', null, { id: `${uid}-args`, rows: 3, maxlength: MAX_ARGS_CHARS, spellcheck: 'false' });
  const row = make('div', 'wgc-row');
  row.append(field('Sender (from)', fromInput), field(`Method on ${target}`, methodSelect));
  const preview = make('pre', 'wgc-preview', null, { 'aria-label': 'Transaction to send' });
  const submitBtn = make('button', 'live-btn live-btn--primary wgc-submit', 'Submit transaction', { type: 'submit' });
  form.append(row, methodHelp, field('Args (JSON array)', argsInput), preview, submitBtn);

  const status = make('p', 'wgc-status', 'No transaction sent yet.', { role: 'status', 'aria-live': 'polite' });
  const receiptOut = make('pre', 'wgc-receipt', null, { 'aria-label': 'Transaction receipt', tabindex: 0 });
  receiptOut.hidden = true;
  root.append(presetRow, form, status, receiptOut);

  const methodInfo = (name) => WARGAME_METHODS.find((m) => m.method === name) ?? WARGAME_METHODS[0];
  const templateText = (name) => JSON.stringify(methodInfo(name).template);
  let lastTemplate = templateText('deposit');
  methodSelect.value = 'deposit';
  argsInput.value = lastTemplate;

  // Re-validates on every edit and shows the exact JSON body that Submit would send.
  const refresh = () => {
    methodHelp.textContent = methodInfo(methodSelect.value).help;
    for (const el of [fromInput, methodSelect, argsInput]) el.removeAttribute('aria-invalid');
    try {
      const tx = buildWargameTx({ from: fromInput.value, to: target, method: methodSelect.value, args: argsInput.value });
      preview.dataset.tone = 'ok';
      preview.textContent = JSON.stringify(tx);
      return tx;
    } catch (err) {
      const bad = { from: fromInput, method: methodSelect, args: argsInput }[err.field];
      if (bad) bad.setAttribute('aria-invalid', 'true');
      preview.dataset.tone = 'error';
      preview.textContent = err.message;
      return null;
    }
  };
  const markPreset = (id) => {
    for (const b of presetButtons) b.setAttribute('aria-pressed', String(b.dataset.preset === id));
  };

  function applyPreset(id) {
    const p = presets.find((x) => x.id === id);
    if (!p) return false;
    methodSelect.value = p.method;
    argsInput.value = JSON.stringify(p.args);
    lastTemplate = templateText(p.method);
    markPreset(id);
    refresh();
    submitBtn.focus?.();
    return true;
  }

  methodSelect.addEventListener('change', () => {
    // Swap in the new method's template unless the visitor typed their own args.
    if (argsInput.value.trim() === '' || argsInput.value === lastTemplate) argsInput.value = templateText(methodSelect.value);
    lastTemplate = templateText(methodSelect.value);
    markPreset(null);
    refresh();
  });
  fromInput.addEventListener('input', refresh);
  argsInput.addEventListener('input', () => {
    markPreset(null);
    refresh();
  });

  let busy = false;
  async function submit() {
    if (busy) return { ok: false, kind: 'invalid', error: 'a transaction is already in flight' };
    const tx = refresh();
    receiptOut.hidden = true;
    if (!tx) {
      status.dataset.tone = 'error';
      status.textContent = `Not sent: ${preview.textContent}`;
      return { ok: false, kind: 'invalid', error: preview.textContent };
    }
    busy = true;
    submitBtn.disabled = true;
    root.setAttribute('aria-busy', 'true');
    status.dataset.tone = '';
    status.textContent = `Sending ${tx.method} from ${tx.from}…`;
    let result;
    try {
      result = await submitWargameTx(opts.rpcUrl, tx, opts.fetchImpl);
    } finally {
      busy = false;
      submitBtn.disabled = false;
      root.removeAttribute('aria-busy');
    }
    const view = formatWargameReceipt(result);
    status.dataset.tone = view.tone;
    status.textContent = view.headline;
    receiptOut.textContent = view.json;
    receiptOut.hidden = false;
    if (typeof opts.onReceipt === 'function') {
      try {
        await opts.onReceipt(result);
      } catch {
        // A failing listener must not hide the receipt.
      }
    }
    return result;
  }

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    submit();
  });

  refresh();
  container.append(root);
  return { element: root, applyPreset, submit };
}
