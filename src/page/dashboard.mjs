// Breach Lab Incident Museum: Vault Dashboard view.
//
//   import { render } from './page/dashboard.mjs';
//   render(document.getElementById('dashboard'), vaults);
//
// vaults is an array of
//   { address, id, version, balances: { token: amount }, invariants: [{ name, ok, error? }] }
// (the shape of `vaults` in src/data/museum.mjs). render replaces el's
// content with one .vault element per vault, in input order:
//
//   <article class="vault" data-address="vault">
//     <h2>share-vault v1</h2> <p>at vault</p>
//     <ul> <li class="balance">USDX 100</li> ... </ul>        tokens in code unit order
//     <ul> <li class="invariant" data-ok="true">pass assets-backed</li> ... </ul>
//   </article>
//
// All text goes through textContent, never innerHTML, so contract names,
// tokens or error messages cannot inject markup. Amounts are printed as
// exact integers (no locale formatting, which would differ per browser).
// Calling render again replaces the old content. Plain ES module, no
// dependencies.

const STYLE_ID = 'bl-dashboard-style';
const CSS = `
.bl-vault { display: grid; gap: 0.5rem; padding: 0.75rem 0; border-bottom: 1px solid var(--border, #d9d9d6); }
.bl-vault:last-child { border-bottom: 0; }
.bl-vault h2 { margin: 0; font-size: 1.1rem; }
.bl-vault h3 { margin: 0; font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted, #5f6368); }
.bl-version, .bl-address { color: var(--muted, #5f6368); font-weight: normal; }
.bl-address { margin: 0; font-size: 0.9rem; }
.bl-vault ul { margin: 0; padding: 0; list-style: none; display: flex; flex-wrap: wrap; gap: 0.375rem; }
.bl-vault li { border: 1px solid var(--border, #d9d9d6); border-radius: 999px; padding: 0.125rem 0.625rem; font-size: 0.9rem; overflow-wrap: anywhere; }
.bl-amount { font-variant-numeric: tabular-nums; font-weight: 600; }
.bl-badge { font-weight: 700; margin-right: 0.25rem; }
.invariant[data-ok="true"] .bl-badge { color: #1a7f37; }
.invariant[data-ok="false"] .bl-badge { color: #c62828; }
.bl-error { color: var(--muted, #5f6368); }
@media (prefers-color-scheme: dark) {
  .invariant[data-ok="true"] .bl-badge { color: #4cc26a; }
  .invariant[data-ok="false"] .bl-badge { color: #ff6b6b; }
}
`;

/**
 * Render the Vault Dashboard into el.
 * @param {Element} el mount element; its content is replaced
 * @param {{ address: string, id: string, version: string,
 *   balances: Object<string, number>,
 *   invariants: { name: string, ok: boolean, error?: string }[] }[]} vaults
 * @throws {TypeError} on a missing element or malformed vault data (nothing
 *   is changed in that case)
 */
import { renderMevPanel } from './mev-panel.mjs';

export function render(el, vaults) {
  const doc = assertElement(el);
  assertVaults(vaults);
  injectStyle(doc);
  const mevSlot = doc.createElement('div');
  if (vaults.length === 0) {
    el.replaceChildren(make(doc, 'p', 'bl-empty', 'No vaults deployed yet.'), mevSlot);
  } else {
    el.replaceChildren(...vaults.map((vault) => renderVault(doc, vault)), mevSlot);
  }
  renderMevPanel(mevSlot);
}

function renderVault(doc, vault) {
  const card = make(doc, 'article', 'vault bl-vault');
  card.dataset.address = vault.address;

  const title = make(doc, 'h2', null, `${vault.id} `);
  title.append(make(doc, 'span', 'bl-version', vault.version));
  card.append(title, make(doc, 'p', 'bl-address', `at ${vault.address}`));

  // Balances, one .balance per token, in a stable code unit order.
  card.append(make(doc, 'h3', null, 'Balances'));
  const tokens = Object.keys(vault.balances).sort();
  const balances = make(doc, 'ul', 'bl-balances');
  for (const token of tokens) {
    const li = make(doc, 'li', 'balance');
    li.append(make(doc, 'span', 'bl-token', token), ' ', make(doc, 'span', 'bl-amount', String(vault.balances[token])));
    balances.append(li);
  }
  if (tokens.length === 0) balances.append(make(doc, 'li', 'bl-none', 'No balances'));
  card.append(balances);

  // Safety invariants, one .invariant per entry, in input order.
  const passing = vault.invariants.filter((inv) => inv.ok === true).length;
  card.append(make(doc, 'h3', null, `Safety invariants (${passing} / ${vault.invariants.length} pass)`));
  const invariants = make(doc, 'ul', 'bl-invariants');
  for (const inv of vault.invariants) {
    const ok = inv.ok === true;
    const li = make(doc, 'li', 'invariant');
    li.dataset.ok = String(ok);
    li.append(make(doc, 'span', 'bl-badge', ok ? 'pass' : 'FAIL'), ' ', make(doc, 'span', 'bl-name', inv.name));
    if (typeof inv.error === 'string' && inv.error.length > 0) {
      li.append(' ', make(doc, 'span', 'bl-error', `(error: ${inv.error})`));
    }
    invariants.append(li);
  }
  if (vault.invariants.length === 0) invariants.append(make(doc, 'li', 'bl-none', 'No invariants declared'));
  card.append(invariants);
  return card;
}

// ---------------------------------------------------------------------------
// Validation and DOM helpers

function assertElement(el) {
  if (!el || typeof el.replaceChildren !== 'function' || !el.ownerDocument) {
    throw new TypeError('render(el, vaults): el must be a DOM element');
  }
  return el.ownerDocument;
}

function assertVaults(vaults) {
  if (!Array.isArray(vaults)) throw new TypeError('render(el, vaults): vaults must be an array');
  vaults.forEach((v, i) => {
    const at = `vaults[${i}]`;
    if (v === null || typeof v !== 'object') throw new TypeError(`${at} must be an object`);
    for (const key of ['address', 'id', 'version']) {
      if (typeof v[key] !== 'string' || v[key].length === 0) throw new TypeError(`${at}.${key} must be a non-empty string`);
    }
    if (v.balances === null || typeof v.balances !== 'object' || Array.isArray(v.balances)) {
      throw new TypeError(`${at}.balances must be an object { token: amount }`);
    }
    for (const [token, amount] of Object.entries(v.balances)) {
      if (!Number.isSafeInteger(amount)) throw new TypeError(`${at}.balances.${token} must be a safe integer`);
    }
    if (!Array.isArray(v.invariants)) throw new TypeError(`${at}.invariants must be an array`);
    v.invariants.forEach((inv, j) => {
      if (inv === null || typeof inv !== 'object' || typeof inv.name !== 'string' || inv.name.length === 0) {
        throw new TypeError(`${at}.invariants[${j}] must be { name, ok }`);
      }
      if (typeof inv.ok !== 'boolean') throw new TypeError(`${at}.invariants[${j}].ok must be a boolean`);
    });
  });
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
