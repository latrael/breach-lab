// Breach Lab Incident Museum: Post-mortem Card view.
// Plain ESM, zero external dependencies, textContent-only DOM updates.

import { renderDiffViewer } from './diff-viewer.mjs';

const STYLE_ID = 'bl-postmortem-style';
const CSS = `
.postmortem { display: grid; gap: 0.5rem; }
.postmortem .pm-title { margin: 0; font-size: 1.15rem; }
.postmortem .pm-meta { display: flex; flex-wrap: wrap; gap: 0.5rem; font-size: 0.85rem; }
.postmortem .pm-contract,
.postmortem .pm-invariant,
.postmortem .pm-status {
  border: 1px solid var(--border, #d9d9d6);
  border-radius: 999px;
  padding: 0.15rem 0.65rem;
}
.postmortem[data-kind="baseline"] .pm-status { color: #1a7f37; font-weight: 600; }
.postmortem[data-kind="exploit"] .pm-status { color: #c62828; font-weight: 600; }
.postmortem .pm-summary { margin: 0.25rem 0 0; color: var(--muted, #5f6368); }
@media (prefers-color-scheme: dark) {
  .postmortem[data-kind="baseline"] .pm-status { color: #4cc26a; }
  .postmortem[data-kind="exploit"] .pm-status { color: #ff6b6b; }
}
`;

function injectStyle(doc) {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (doc.head ?? doc.documentElement).append(style);
}

export function render(el, incident) {
  el.replaceChildren();
  if (!incident || typeof incident !== 'object') return;

  const doc = el.ownerDocument;
  injectStyle(doc);

  const card = doc.createElement('article');
  card.className = 'postmortem';
  card.dataset.kind = String(incident.kind ?? '');

  const add = (parent, tag, cls, text) => {
    const node = doc.createElement(tag);
    node.className = cls;
    node.textContent = String(text);
    parent.appendChild(node);
    return node;
  };

  add(card, 'h2', 'pm-title', incident.title ?? '');

  const meta = doc.createElement('div');
  meta.className = 'pm-meta';
  add(meta, 'span', 'pm-contract', `${incident.contract ?? ''} ${incident.version ?? ''}`.trim());
  add(meta, 'span', 'pm-invariant', `invariant: ${incident.invariant == null ? 'none' : String(incident.invariant)}`);

  let statusText;
  if (incident.kind === 'baseline') {
    statusText = 'Baseline';
  } else if (incident.after && incident.after.label) {
    statusText = `Patched (${incident.after.label})`;
  } else {
    statusText = 'Open';
  }
  add(meta, 'span', 'pm-status', statusText);
  card.appendChild(meta);

  add(card, 'p', 'pm-summary', incident.summary ?? '');

  // Patched exhibits can show the exact vN -> vN+1 fix inline (diff-viewer.mjs).
  const patch = incident.patch ?? incident.after;
  if (patch && typeof patch === 'object' && (patch.beforeText != null || patch.afterText != null || Array.isArray(patch.diff))) {
    const diffHost = doc.createElement('div');
    diffHost.className = 'pm-diff';
    card.appendChild(diffHost);
    renderDiffViewer(diffHost, {
      beforeLabel: patch.beforeLabel ?? 'vN',
      afterLabel: patch.afterLabel ?? 'vN+1',
      beforeText: patch.beforeText ?? incident.beforeText ?? '',
      afterText: patch.afterText ?? incident.afterText ?? '',
      entries: patch.diff,
    });
  }

  el.appendChild(card);
}
