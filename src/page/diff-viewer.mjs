// Breach Lab Incident Museum: vN -> vN+1 contract diff viewer.
// Plain ESM, zero external dependencies, textContent-only DOM updates so the
// same module runs in the browser and in Node tests (no node:* imports).

const STYLE_ID = 'bl-diff-viewer-style';
const CSS = `
.diff-viewer { display: grid; gap: 0.4rem; }
.diff-viewer .dv-title { margin: 0; font-size: 1rem; }
.diff-viewer .dv-legend { display: flex; gap: 0.75rem; font-size: 0.8rem; color: var(--muted, #5f6368); }
.diff-viewer .dv-legend span::before { content: ''; display: inline-block; width: 0.6rem; height: 0.6rem; margin-right: 0.3rem; border-radius: 2px; vertical-align: middle; }
.diff-viewer .dv-legend .dv-add::before { background: #1a7f37; }
.diff-viewer .dv-legend .dv-remove::before { background: #c62828; }
.diff-viewer .dv-legend .dv-context::before { background: #9e9e9b; }
.diff-viewer .dv-table { width: 100%; border-collapse: collapse; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.82rem; }
.diff-viewer .dv-row td { padding: 0 0.45rem; white-space: pre-wrap; vertical-align: top; }
.diff-viewer .dv-row .dv-num { width: 3.2rem; text-align: right; color: var(--muted, #5f6368); user-select: none; }
.diff-viewer .dv-row .dv-sign { width: 1.1rem; text-align: center; user-select: none; }
.diff-viewer .dv-row.is-add { background: rgba(26, 127, 55, 0.12); }
.diff-viewer .dv-row.is-remove { background: rgba(198, 40, 40, 0.12); }
`;

export const DIFF_ADD = 'add';
export const DIFF_REMOVE = 'remove';
export const DIFF_CONTEXT = 'context';

function splitLines(text) {
  const value = typeof text === 'string' ? text : text == null ? '' : String(text);
  if (value === '') return [];
  const lines = value.replace(/\r\n?/g, '\n').split('\n');
  // A trailing newline is a terminator, not an extra empty line.
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function entry(type, line, beforeLine, afterLine) {
  return { type, kind: type, line, beforeLine, afterLine };
}

/**
 * Deterministic unified line diff.
 *
 * Implemented as a longest-common-subsequence walk over line arrays, so the
 * output depends only on the two inputs (no timestamps, hashes, or ordering
 * heuristics). Removed lines come before added lines at a change hunk, which
 * keeps the result stable when a line is rewritten in place.
 *
 * @param {string} beforeText
 * @param {string} afterText
 * @returns {Array<{type: 'context'|'add'|'remove', line: string, beforeLine: number|null, afterLine: number|null}>}
 */
export function computeLineDiff(beforeText, afterText) {
  const a = splitLines(beforeText);
  const b = splitLines(afterText);
  const n = a.length;
  const m = b.length;

  // lcs[i][j] = length of the LCS of a[i..] and b[j..].
  const width = m + 1;
  const lcs = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lcs[i * width + j] = a[i] === b[j]
        ? lcs[(i + 1) * width + (j + 1)] + 1
        : Math.max(lcs[(i + 1) * width + j], lcs[i * width + (j + 1)]);
    }
  }

  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      out.push(entry(DIFF_CONTEXT, a[i], i + 1, j + 1));
      i += 1;
      j += 1;
    } else if (lcs[(i + 1) * width + j] >= lcs[i * width + (j + 1)]) {
      // Prefer removals first so a rewritten line reads as "-old" then "+new".
      out.push(entry(DIFF_REMOVE, a[i], i + 1, null));
      i += 1;
    } else {
      out.push(entry(DIFF_ADD, b[j], null, j + 1));
      j += 1;
    }
  }
  while (i < n) {
    out.push(entry(DIFF_REMOVE, a[i], i + 1, null));
    i += 1;
  }
  while (j < m) {
    out.push(entry(DIFF_ADD, b[j], null, j + 1));
    j += 1;
  }
  return out;
}

/** Compact summary used by the museum counters. */
export function summarizeDiff(entries) {
  const list = Array.isArray(entries) ? entries : [];
  return {
    added: list.filter((d) => d.type === DIFF_ADD).length,
    removed: list.filter((d) => d.type === DIFF_REMOVE).length,
    context: list.filter((d) => d.type === DIFF_CONTEXT).length,
    total: list.length,
  };
}

function injectStyle(doc) {
  if (!doc || typeof doc.getElementById !== 'function') return;
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (doc.head ?? doc.documentElement)?.append(style);
}

/**
 * Render a unified diff into `container`.
 *
 * @param {Element} container
 * @param {{beforeLabel?: string, afterLabel?: string, beforeText?: string, afterText?: string, entries?: Array}} opts
 * @returns {{added: number, removed: number, context: number, total: number}}
 */
export function renderDiffViewer(container, opts = {}) {
  if (!container || typeof container.replaceChildren !== 'function') {
    return summarizeDiff(opts.entries);
  }
  const doc = container.ownerDocument;
  injectStyle(doc);
  container.replaceChildren();

  const entries = Array.isArray(opts.entries)
    ? opts.entries
    : computeLineDiff(opts.beforeText ?? '', opts.afterText ?? '');
  const summary = summarizeDiff(entries);

  const root = doc.createElement('section');
  root.className = 'diff-viewer';

  const title = doc.createElement('h3');
  title.className = 'dv-title';
  const beforeLabel = String(opts.beforeLabel ?? 'before');
  const afterLabel = String(opts.afterLabel ?? 'after');
  title.textContent = `${beforeLabel} → ${afterLabel}`;
  root.appendChild(title);

  const legend = doc.createElement('div');
  legend.className = 'dv-legend';
  for (const [cls, text] of [['dv-add', `+${summary.added} added`], ['dv-remove', `-${summary.removed} removed`], ['dv-context', `${summary.context} unchanged`]]) {
    const item = doc.createElement('span');
    item.className = cls;
    item.textContent = text;
    legend.appendChild(item);
  }
  root.appendChild(legend);

  const table = doc.createElement('table');
  table.className = 'dv-table';
  const tbody = doc.createElement('tbody');
  for (const row of entries) {
    const tr = doc.createElement('tr');
    tr.className = `dv-row is-${row.type}`;
    const numBefore = doc.createElement('td');
    numBefore.className = 'dv-num';
    numBefore.textContent = row.beforeLine == null ? '' : String(row.beforeLine);
    const numAfter = doc.createElement('td');
    numAfter.className = 'dv-num';
    numAfter.textContent = row.afterLine == null ? '' : String(row.afterLine);
    const sign = doc.createElement('td');
    sign.className = 'dv-sign';
    sign.textContent = row.type === DIFF_ADD ? '+' : row.type === DIFF_REMOVE ? '-' : ' ';
    const code = doc.createElement('td');
    code.className = 'dv-code';
    code.textContent = row.line;
    tr.append(numBefore, numAfter, sign, code);
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  root.appendChild(table);
  container.appendChild(root);
  return summary;
}

export default { computeLineDiff, renderDiffViewer, summarizeDiff };