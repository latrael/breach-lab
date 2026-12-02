// Breach Lab Incident Museum: incident switcher.
//
//   import { render } from './page/switcher.mjs';
//   render(document.getElementById('switcher'), incidents, (incident) => { ... });
//
// incidents is the array from src/data/incidents.mjs. render replaces el's
// content with one <button class="incident"> per incident, in input order:
//
//   <button class="incident" data-id="share-vault-v1-baseline" data-kind="baseline"
//           aria-pressed="true"><span class="bl-kind">baseline</span> Share vault ...</button>
//
// On render the first incident is selected (aria-pressed "true", the rest
// "false") and onSelect(incidents[0]) is called once. Clicking a button
// selects it and calls onSelect with its incident. An empty array renders no
// buttons and never calls onSelect. All text goes through textContent, so
// incident data cannot inject markup. Calling render again replaces the old
// content. Plain ES module, no dependencies.

const STYLE_ID = 'bl-switcher-style';
const CSS = `
.bl-switcher { display: flex; flex-wrap: wrap; gap: 0.5rem; }
.bl-switcher .incident { font: inherit; text-align: left; padding: 0.375rem 0.75rem; min-height: 2.25rem;
  border-radius: 6px; border: 1px solid var(--border, #d9d9d6); background: transparent; color: inherit; cursor: pointer; }
.bl-switcher .incident[aria-pressed="true"] { border-color: currentColor; font-weight: 600; box-shadow: inset 0 0 0 1px currentColor; }
.bl-switcher .incident:focus-visible { outline: 2px solid #1f6feb; outline-offset: 2px; }
.bl-kind { display: inline-block; margin-right: 0.375rem; font-size: 0.75rem; text-transform: uppercase;
  letter-spacing: 0.04em; color: var(--muted, #5f6368); font-weight: 700; }
.incident[data-kind="exploit"] .bl-kind { color: #c62828; }
@media (prefers-color-scheme: dark) { .incident[data-kind="exploit"] .bl-kind { color: #ff6b6b; } }
`;

function ensureStyle(doc) {
  if (!doc || !doc.head || doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  doc.head.appendChild(style);
}

export function render(el, incidents, onSelect) {
  const doc = el.ownerDocument;
  ensureStyle(doc);
  const list = Array.isArray(incidents) ? incidents : [];
  const nav = doc.createElement('div');
  nav.className = 'bl-switcher';
  nav.setAttribute('role', 'group');
  nav.setAttribute('aria-label', 'Incidents');
  const buttons = list.map((incident) => {
    const b = doc.createElement('button');
    b.type = 'button';
    b.className = 'incident';
    b.dataset.id = String(incident.id);
    b.dataset.kind = String(incident.kind);
    b.setAttribute('aria-pressed', 'false');
    const kind = doc.createElement('span');
    kind.className = 'bl-kind';
    kind.textContent = String(incident.kind);
    b.append(kind, doc.createTextNode(String(incident.title)));
    nav.appendChild(b);
    return b;
  });
  const select = (i) => {
    buttons.forEach((b, j) => b.setAttribute('aria-pressed', j === i ? 'true' : 'false'));
    if (typeof onSelect === 'function') onSelect(list[i]);
  };
  buttons.forEach((b, i) => b.addEventListener('click', () => select(i)));
  el.replaceChildren(nav);
  if (buttons.length) select(0);
}
