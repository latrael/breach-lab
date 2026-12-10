// Breach Lab Incident Museum: step-by-step Transaction Replay view.
//
//   import { render } from './page/replay.mjs';
//   render(document.getElementById('replay'), trace);
//
// trace is { id, title, transactions } where transactions is a chain trace
// (src/engine/chain.mjs): { index, from, to, method, args, ok, error?, diff, steps }.
// The view shows one transaction at a time, starting at the first:
//
//   .prev  .step-index "1 / n"  .next      move one transaction, stop at the ends
//   .step                                   method call, and 'reverted: <error>' on failure
//   .diff (one per diff entry)              "alice USDX -40 (100 → 60)"
//   internal calls                          one row per trace step, indented by depth
//
// The buttons stay enabled at the ends (marked data-end="true" and dimmed),
// so keyboard focus is never lost and a click there simply does nothing; a
// disabled button would drop focus and make automated clicks hang. Left and Right
// arrow keys step too while focus is inside the view. All text goes through
// textContent, so trace data cannot inject markup. Calling render again
// replaces the old content. Plain ES module; its only import is permalink.mjs.
//
// Permalinks: when trace.id is a non-empty string, the header carries a
// .copy-link "Copy Link" button. It copies the page URL with the hash
// '#exploits/<trace.id>?step=<n>' (n is the 0-based transaction on display,
// see permalink.mjs) and confirms with an inline "Copied!" that clears after
// two seconds. Without navigator.clipboard (plain http, older browsers) it
// falls back to a hidden textarea and execCommand('copy'); if that fails too,
// the link itself is shown so it can be selected by hand. A page opened at
// such a hash starts the replay on that step when the id matches this trace.

import { encodeWalkthroughHash, parseWalkthroughHash } from './permalink.mjs';

const COPIED_MS = 2000;
const STYLE_ID = 'bl-replay-style';
const CSS = `
.bl-replay { display: grid; gap: 0.75rem; }
.bl-replay h2 { margin: 0; font-size: 1.1rem; }
.bl-replay-head { display: flex; flex-wrap: wrap; align-items: center; gap: 0.5rem 0.75rem; }
.bl-replay-head h2 { flex: 1 1 auto; }
.bl-replay .copy-status { font-size: 0.9rem; font-weight: 600; overflow-wrap: anywhere; }
.bl-replay-controls { display: flex; align-items: center; gap: 0.75rem; }
.bl-replay button { font: inherit; padding: 0.375rem 0.75rem; min-height: 2.25rem; border-radius: 6px;
  border: 1px solid var(--border, #d9d9d6); background: transparent; color: inherit; cursor: pointer; }
.bl-replay button[data-end="true"] { opacity: 0.45; cursor: default; }
.bl-replay .step-index { font-variant-numeric: tabular-nums; font-weight: 600; }
.bl-replay .step { margin: 0; overflow-wrap: anywhere; }
.bl-call { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.9rem; }
.bl-status { display: inline-block; margin-left: 0.5rem; font-weight: 700; }
.bl-status[data-ok="true"] { color: #1a7f37; }
.bl-status[data-ok="false"] { color: #c62828; }
.bl-replay ul, .bl-replay ol { margin: 0; padding-left: 1.25rem; }
.bl-replay .diff, .bl-replay-calls li { overflow-wrap: anywhere; font-variant-numeric: tabular-nums; }
.bl-delta { font-weight: 700; }
.bl-muted { color: var(--muted, #5f6368); }
@media (prefers-color-scheme: dark) {
  .bl-status[data-ok="true"] { color: #4cc26a; }
  .bl-status[data-ok="false"] { color: #ff6b6b; }
}
`;

/**
 * Render a trace into el and show its first transaction.
 * @param {Element} el mount element; its content is replaced
 * @param {{ id: string, title: string, transactions: object[] }} trace
 * @throws {TypeError} on a missing element or a malformed trace (nothing is
 *   changed in that case)
 */
export function render(el, trace) {
  const doc = assertElement(el);
  assertTrace(trace);
  injectStyle(doc);
  const txs = trace.transactions;
  const shareable = typeof trace.id === 'string' && trace.id !== '';
  const linked = shareable ? parseWalkthroughHash(doc.defaultView?.location?.hash) : null;
  let at = linked && linked.exhibitId === trace.id && linked.step < txs.length ? linked.step : 0;

  const root = make(doc, 'div', 'bl-replay');
  root.dataset.trace = trace.id;
  const head = make(doc, 'div', 'bl-replay-head');
  head.append(make(doc, 'h2', null, trace.title));
  if (shareable) head.append(...copyLink(doc, () => encodeWalkthroughHash({ exhibitId: trace.id, step: at })));
  const prev = button(doc, 'prev', '← Prev', 'Previous transaction');
  const next = button(doc, 'next', 'Next →', 'Next transaction');
  const index = make(doc, 'span', 'step-index');
  const controls = make(doc, 'div', 'bl-replay-controls');
  controls.append(prev, index, next);
  // The changing part is announced to screen readers when the user steps.
  const live = make(doc, 'div', 'bl-replay-live');
  live.setAttribute('aria-live', 'polite');
  root.append(head, controls, live);

  const show = () => {
    index.textContent = `${txs.length === 0 ? 0 : at + 1} / ${txs.length}`;
    prev.dataset.end = String(at <= 0);
    next.dataset.end = String(at >= txs.length - 1);
    live.replaceChildren(...(txs.length === 0
      ? [make(doc, 'p', 'step bl-muted', 'This trace has no transactions.')]
      : renderTransaction(doc, txs[at])));
  };
  const go = (delta) => {
    const target = at + delta;
    if (target < 0 || target >= txs.length) return; // stop at the ends
    at = target;
    show();
  };
  prev.addEventListener('click', () => go(-1));
  next.addEventListener('click', () => go(1));
  root.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') { go(-1); event.preventDefault(); }
    if (event.key === 'ArrowRight') { go(1); event.preventDefault(); }
  });

  show();
  el.replaceChildren(root);
}

/**
 * The inline status and the "Copy Link" button, status first so the button
 * does not move when "Copied!" appears. link() is called on each click, so
 * the copied hash always names the transaction on display.
 */
function copyLink(doc, link) {
  const copy = button(doc, 'copy-link', 'Copy Link', 'Copy a link to this step');
  const status = make(doc, 'span', 'copy-status');
  status.setAttribute('role', 'status');
  let timer = null;
  copy.addEventListener('click', () => {
    const win = doc.defaultView;
    const url = (win?.location ? win.location.href.replace(/#.*$/, '') : '') + link();
    const clipboard = win?.navigator?.clipboard;
    const copied = typeof clipboard?.writeText === 'function'
      ? clipboard.writeText(url).then(() => true, () => copyWithTextarea(doc, url))
      : Promise.resolve(copyWithTextarea(doc, url));
    copied.then((ok) => {
      clearTimeout(timer);
      // On failure show the link itself, so it can still be selected and copied.
      status.textContent = ok ? 'Copied!' : url;
      timer = ok ? setTimeout(() => { status.textContent = ''; }, COPIED_MS) : null;
    });
  });
  return [status, copy];
}

/** Fallback without navigator.clipboard: copy through a hidden textarea. */
function copyWithTextarea(doc, text) {
  const focused = doc.activeElement;
  const area = doc.createElement('textarea');
  area.value = text;
  area.setAttribute('readonly', '');
  area.style.cssText = 'position: fixed; top: 0; left: 0; opacity: 0;';
  (doc.body ?? doc.documentElement).append(area);
  area.select();
  try {
    return doc.execCommand('copy') === true;
  } catch {
    return false;
  } finally {
    area.remove();
    focused?.focus?.(); // keep keyboard focus on the button
  }
}

/** The .step line, the .diff list and the internal call list of one transaction. */
function renderTransaction(doc, tx) {
  const step = make(doc, 'p', 'step');
  step.append(make(doc, 'span', 'bl-call', `#${tx.index ?? '?'} ${callText(tx)}`));
  const status = make(doc, 'span', 'bl-status', tx.ok ? 'ok' : `reverted: ${tx.error ?? 'unknown error'}`);
  status.dataset.ok = String(tx.ok);
  step.append(status);

  const nodes = [step];
  if (tx.diff.length > 0) {
    nodes.push(make(doc, 'h3', 'bl-muted', 'Balance changes'));
    const list = make(doc, 'ul', 'bl-diffs');
    for (const d of tx.diff) {
      const li = make(doc, 'li', 'diff');
      li.append(`${d.address} ${d.token} `, make(doc, 'span', 'bl-delta', signed(d.delta)), ` (${d.before} → ${d.after})`);
      list.append(li);
    }
    nodes.push(list);
  } else {
    nodes.push(make(doc, 'p', 'bl-muted', tx.ok ? 'No balance changes.' : 'Reverted: every change was rolled back.'));
  }

  if (tx.steps.length > 0) {
    nodes.push(make(doc, 'h3', 'bl-muted', 'Internal calls'));
    const calls = make(doc, 'ol', 'bl-replay-calls');
    for (const s of tx.steps) {
      const li = make(doc, 'li', null, callText(s));
      li.style.marginLeft = `${Math.min(s.depth, 8)}rem`;
      const changes = s.diff.map((d) => `${d.address} ${d.token} ${signed(d.delta)}`).join(', ');
      if (changes) li.append(make(doc, 'span', 'bl-muted', `  ${changes}`));
      calls.append(li);
    }
    nodes.push(calls);
  }
  return nodes;
}

/** "alice → vault.deposit(100)" */
function callText(call) {
  return `${call.from} → ${call.to}.${call.method}(${call.args.map(formatArg).join(', ')})`;
}

function formatArg(value) {
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** '+10', '-10' or '0'. */
function signed(n) {
  return n > 0 ? `+${n}` : String(n);
}

// ---------------------------------------------------------------------------
// Validation and DOM helpers

function assertElement(el) {
  if (!el || typeof el.replaceChildren !== 'function' || !el.ownerDocument) {
    throw new TypeError('render(el, trace): el must be a DOM element');
  }
  return el.ownerDocument;
}

function assertTrace(trace) {
  if (trace === null || typeof trace !== 'object') throw new TypeError('trace must be { id, title, transactions }');
  if (typeof trace.title !== 'string') throw new TypeError('trace.title must be a string');
  if (!Array.isArray(trace.transactions)) throw new TypeError('trace.transactions must be an array');
  trace.transactions.forEach((tx, i) => {
    const at = `trace.transactions[${i}]`;
    if (tx === null || typeof tx !== 'object') throw new TypeError(`${at} must be an object`);
    assertCall(tx, at);
    if (typeof tx.ok !== 'boolean') throw new TypeError(`${at}.ok must be a boolean`);
    assertDiff(tx.diff, `${at}.diff`);
    if (!Array.isArray(tx.steps)) throw new TypeError(`${at}.steps must be an array`);
    tx.steps.forEach((s, j) => {
      if (s === null || typeof s !== 'object') throw new TypeError(`${at}.steps[${j}] must be an object`);
      assertCall(s, `${at}.steps[${j}]`);
      if (!Number.isSafeInteger(s.depth) || s.depth < 0) throw new TypeError(`${at}.steps[${j}].depth must be a non-negative integer`);
      assertDiff(s.diff, `${at}.steps[${j}].diff`);
    });
  });
}

function assertCall(call, at) {
  for (const key of ['from', 'to', 'method']) {
    if (typeof call[key] !== 'string') throw new TypeError(`${at}.${key} must be a string`);
  }
  if (!Array.isArray(call.args)) throw new TypeError(`${at}.args must be an array`);
}

function assertDiff(diff, at) {
  if (!Array.isArray(diff)) throw new TypeError(`${at} must be an array`);
  diff.forEach((d, k) => {
    if (d === null || typeof d !== 'object' || typeof d.address !== 'string' || typeof d.token !== 'string'
      || ![d.before, d.after, d.delta].every(Number.isSafeInteger)) {
      throw new TypeError(`${at}[${k}] must be { address, token, before, after, delta } with integer amounts`);
    }
  });
}

function button(doc, className, text, label) {
  const b = make(doc, 'button', className, text);
  b.type = 'button';
  b.setAttribute('aria-label', label);
  return b;
}

function make(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Add the view's stylesheet once per document. */
function injectStyle(doc) {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (doc.head ?? doc.documentElement).append(style);
}
