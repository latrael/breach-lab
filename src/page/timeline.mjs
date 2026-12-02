// Evolution Timeline view for Breach Lab Incident Museum.
// Pure DOM APIs; sorts a copy by seq ascending without mutating the input array.

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

/**
 * Renders one <ol> with one <li> per entry sorted by seq ascending.
 */
export function render(root, entries = []) {
  if (!root) throw new TypeError('render requires a target element');
  const sorted = Array.isArray(entries)
    ? [...entries].sort((a, b) => Number(a.seq) - Number(b.seq))
    : [];

  const frag = document.createDocumentFragment();
  frag.appendChild(el('h2', 'section-title', 'Evolution Timeline'));

  const ol = el('ol', 'timeline-list');
  for (const entry of sorted) {
    const li = el('li', 'timeline-entry', `#${entry.seq} [${entry.kind}] ${entry.title} (${entry.version})`);
    li.dataset.kind = String(entry.kind ?? '');
    ol.appendChild(li);
  }
  frag.appendChild(ol);
  root.replaceChildren(frag);
}
