// Breach Lab Incident Museum: before/after comparison view.
//
// render(el, comparison) shows one run of a script at a time, either the
// vulnerable ("before") or the patched ("after") side, and a button that
// switches between them without reloading the page. Plain ES module, no
// dependencies, no network access.

const describeArgs = (args) => {
  if (!Array.isArray(args) || args.length === 0) return '';
  return `(${args.map((a) => String(a)).join(', ')})`;
};

/**
 * Render a before/after toggle into an element.
 * @param {HTMLElement} el target element (its content is replaced)
 * @param {{id?: string, title?: string, before?: object, after?: object}} comparison sides to compare
 */
export function render(el, comparison) {
  if (!el || typeof el.replaceChildren !== 'function') {
    throw new TypeError('render needs an element');
  }
  const data = comparison && typeof comparison === 'object' ? comparison : {};
  const sides = {
    before: data.before && typeof data.before === 'object' ? data.before : { label: 'before', transactions: [] },
    after: data.after && typeof data.after === 'object' ? data.after : { label: 'after', transactions: [] },
  };
  let current = 'before';

  el.replaceChildren();
  const root = document.createElement('div');
  root.className = 'toggle-view';

  const heading = document.createElement('h2');
  heading.className = 'toggle-title';
  heading.textContent = String(data.title ?? data.id ?? 'Before / after');
  root.appendChild(heading);

  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'toggle';
  root.appendChild(button);

  const sideEl = document.createElement('div');
  sideEl.className = 'side';
  root.appendChild(sideEl);

  const draw = () => {
    const side = sides[current];
    sideEl.dataset.side = current;
    sideEl.replaceChildren();

    const label = document.createElement('p');
    label.className = 'side-label';
    label.textContent = String(side.label ?? current);
    sideEl.appendChild(label);

    const txs = Array.isArray(side.transactions) ? side.transactions : [];
    if (txs.length === 0) {
      const empty = document.createElement('p');
      empty.className = 'side-empty';
      empty.textContent = 'No transactions on this side.';
      sideEl.appendChild(empty);
    } else {
      const list = document.createElement('ol');
      list.className = 'tx-list';
      for (const [i, tx] of txs.entries()) {
        const li = document.createElement('li');
        li.className = 'tx';
        const where = `${tx.from ?? '?'} -> ${tx.to ?? '?'}`;
        const status = tx.ok === false ? ` (reverted: ${String(tx.error ?? 'error')})` : '';
        li.textContent = `#${tx.index ?? i} ${where} ${String(tx.method ?? 'call')}${describeArgs(tx.args)}${status}`;
        list.appendChild(li);
      }
      sideEl.appendChild(list);
    }

    button.textContent = current === 'before' ? 'Show patched run' : 'Show vulnerable run';
    button.setAttribute('aria-pressed', current === 'after' ? 'true' : 'false');
  };

  button.addEventListener('click', () => {
    current = current === 'before' ? 'after' : 'before';
    draw();
  });

  draw();
  el.appendChild(root);
  return { get side() { return current; } };
}

export default { render };
