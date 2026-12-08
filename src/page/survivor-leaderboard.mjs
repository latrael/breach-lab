// Breach Lab — Survivor Leaderboard & Hall of Fame (Season 2).
//
// Ranks every contract in src/data/manifest.mjs by survivorship, from the
// manifest alone: no contract source is read, no network, no node:* imports.
//   - undefeated: zero recorded breaks against any version (the OGs).
//   - hardened: an earlier version was broken, but the latest version stands.
//   - open: the latest version itself has a recorded break.
// Rank order inside a tier is versions survived (most first), then patches
// shipped, then fewest breaks, then id — so the longest-surviving,
// hardest-tested contracts sit at the top of the Hall of Fame.
//
//   import { computeLeaderboard, renderSurvivorLeaderboard } from './survivor-leaderboard.mjs';
//   renderSurvivorLeaderboard(document.querySelector('[data-body="survivor-leaderboard"]'), manifest);
//
// All copy goes through textContent, so manifest data can never inject
// markup. Plain ES module, zero dependencies; runs in Node and the browser.

const STATUS = {
  undefeated: { rank: 0, badge: 'Undefeated OG' },
  hardened: { rank: 1, badge: 'Hardened Veteran' },
  open: { rank: 2, badge: 'Open Target' },
};

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function own(obj, key) {
  return obj != null && Object.hasOwn(obj, key) ? obj[key] : undefined;
}

function textOf(value, fallback = '') {
  return typeof value === 'string' && value !== '' ? value : fallback;
}

/**
 * Rank every contract in the manifest by survivorship.
 * @param {{ contracts?: object[], exploits?: object[], patches?: object[] }} manifest
 *   the src/data/manifest.mjs exports.
 * @returns {Array<{ rank: number, id: string, title: string, category: string,
 *   summary: string, latestVersion: string, versionCount: number,
 *   breaksCount: number, patchesCount: number, status: string, badge: string }>}
 *   ranked survivor entries, undefeated first.
 */
export function computeLeaderboard(manifest) {
  const contracts = asArray(own(manifest, 'contracts'));
  const exploits = asArray(own(manifest, 'exploits'));
  const patches = asArray(own(manifest, 'patches'));

  const rows = contracts.map((c) => {
    const id = textOf(own(c, 'id'));
    const versions = asArray(own(c, 'versions'));
    const latest = textOf(own(c, 'latest'), versions[versions.length - 1] ?? '');
    const meta = own(c, 'meta') ?? {};
    const breaks = exploits.filter((e) => own(e, 'contract') === id);
    const breaksOnLatest = breaks.filter((e) => own(e, 'version') === latest);
    const status = breaks.length === 0
      ? 'undefeated'
      : breaksOnLatest.length > 0 ? 'open' : 'hardened';
    return {
      rank: 0,
      id,
      title: textOf(own(meta, 'title'), id),
      category: textOf(own(meta, 'category'), 'other'),
      summary: textOf(own(meta, 'summary')),
      latestVersion: latest,
      versionCount: versions.length,
      breaksCount: breaks.length,
      patchesCount: patches.filter((p) => own(p, 'contract') === id).length,
      status,
      badge: STATUS[status].badge,
    };
  });

  rows.sort((a, b) => {
    const tier = STATUS[a.status].rank - STATUS[b.status].rank;
    if (tier !== 0) return tier;
    if (b.versionCount !== a.versionCount) return b.versionCount - a.versionCount;
    if (b.patchesCount !== a.patchesCount) return b.patchesCount - a.patchesCount;
    if (a.breaksCount !== b.breaksCount) return a.breaksCount - b.breaksCount;
    return a.id.localeCompare(b.id);
  });
  rows.forEach((row, i) => { row.rank = i + 1; });
  return rows;
}

function make(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function badgeFor(doc, entry) {
  const badge = make(doc, 'span', `survivor-badge survivor-badge--${entry.status}`, entry.badge);
  return badge;
}

function statChip(doc, label, value, tone) {
  const chip = make(doc, 'p', 'survivor-chip');
  if (tone) chip.dataset.tone = tone;
  chip.appendChild(make(doc, 'span', 'survivor-chip__value', value));
  chip.appendChild(make(doc, 'span', 'survivor-chip__label', label));
  return chip;
}

function podiumCard(doc, entry) {
  const card = make(doc, 'article', 'survivor-podium__card');
  card.dataset.status = entry.status;
  card.appendChild(make(doc, 'p', 'survivor-podium__rank', `#${entry.rank}`));
  card.appendChild(make(doc, 'h3', 'survivor-podium__id', entry.id));
  card.appendChild(make(doc, 'p', 'survivor-podium__title', entry.title));
  card.appendChild(badgeFor(doc, entry));
  const facts = make(doc, 'p', 'survivor-podium__facts',
    `${entry.latestVersion} · ${entry.versionCount} version${entry.versionCount === 1 ? '' : 's'} · ${entry.breaksCount} break${entry.breaksCount === 1 ? '' : 's'} · ${entry.patchesCount} patch${entry.patchesCount === 1 ? '' : 'es'}`);
  card.appendChild(facts);
  return card;
}

function leaderboardTable(doc, board) {
  const table = make(doc, 'table', 'survivor-table');
  const caption = make(doc, 'caption', 'survivor-table__caption',
    'Ranked survivor entries. Undefeated contracts first, then hardened veterans, then open targets.');
  table.appendChild(caption);
  const head = make(doc, 'thead');
  const headRow = make(doc, 'tr');
  for (const [label, scope] of [['Rank', 'col'], ['Contract', 'col'], ['Latest', 'col'], ['Versions', 'col'], ['Breaks', 'col'], ['Patches', 'col'], ['Status', 'col']]) {
    const th = make(doc, 'th', undefined, label);
    th.setAttribute('scope', scope);
    headRow.appendChild(th);
  }
  head.appendChild(headRow);
  table.appendChild(head);
  const body = make(doc, 'tbody');
  for (const entry of board) {
    const row = make(doc, 'tr');
    row.dataset.status = entry.status;
    const rank = make(doc, 'th', 'survivor-table__rank', `#${entry.rank}`);
    rank.setAttribute('scope', 'row');
    row.appendChild(rank);
    const name = make(doc, 'td', 'survivor-table__name');
    name.appendChild(make(doc, 'span', 'survivor-table__id', entry.id));
    if (entry.summary) name.appendChild(make(doc, 'span', 'survivor-table__summary', entry.summary));
    row.appendChild(name);
    row.appendChild(make(doc, 'td', 'survivor-table__num', entry.latestVersion));
    row.appendChild(make(doc, 'td', 'survivor-table__num', entry.versionCount));
    row.appendChild(make(doc, 'td', 'survivor-table__num', entry.breaksCount));
    row.appendChild(make(doc, 'td', 'survivor-table__num', entry.patchesCount));
    const statusCell = make(doc, 'td');
    statusCell.appendChild(badgeFor(doc, entry));
    row.appendChild(statusCell);
    body.appendChild(row);
  }
  table.appendChild(body);
  return table;
}

/**
 * Render the Hall of Fame into a container: a top-three podium plus the full
 * ranked table. Safe to call in Node with a stub document; returns the
 * rendered root element, or null when there is no usable container.
 * @param {Element} container the mount element.
 * @param {{ contracts?: object[], exploits?: object[], patches?: object[] }} manifest
 *   the src/data/manifest.mjs exports.
 */
export function renderSurvivorLeaderboard(container, manifest) {
  if (!container) return null;
  const doc = container.ownerDocument ?? globalThis.document;
  if (!doc || typeof doc.createElement !== 'function') return null;
  const board = computeLeaderboard(manifest);

  const root = make(doc, 'div', 'survivor-leaderboard');
  const head = make(doc, 'div', 'survivor-leaderboard__head');
  head.appendChild(make(doc, 'h2', 'survivor-leaderboard__title', 'Survivor Leaderboard'));
  head.appendChild(make(doc, 'p', 'survivor-leaderboard__lede',
    'The contracts that would not fall — ranked from the synced manifest. Undefeated originals first, then hardened veterans, then the open targets still waiting for a breaker.'));
  root.appendChild(head);

  const counts = {
    undefeated: board.filter((e) => e.status === 'undefeated').length,
    hardened: board.filter((e) => e.status === 'hardened').length,
    open: board.filter((e) => e.status === 'open').length,
  };
  const chips = make(doc, 'div', 'survivor-chips');
  chips.appendChild(statChip(doc, 'undefeated', counts.undefeated, 'ok'));
  chips.appendChild(statChip(doc, 'hardened veterans', counts.hardened, 'warm'));
  chips.appendChild(statChip(doc, 'open targets', counts.open, 'bad'));
  chips.appendChild(statChip(doc, 'contracts ranked', board.length));
  root.appendChild(chips);

  if (board.length === 0) {
    root.appendChild(make(doc, 'p', 'survivor-empty', 'No contracts in the manifest yet.'));
  } else {
    const podium = make(doc, 'div', 'survivor-podium');
    podium.setAttribute('aria-label', 'Top three survivors');
    for (const entry of board.slice(0, 3)) podium.appendChild(podiumCard(doc, entry));
    root.appendChild(podium);
    root.appendChild(leaderboardTable(doc, board));
    root.appendChild(make(doc, 'p', 'survivor-note',
      'Counts are recorded exploits and patches per contract in src/data/manifest.mjs. A contract counts as hardened when an earlier version fell but its latest version still stands.'));
  }

  if (typeof container.replaceChildren === 'function') container.replaceChildren(root);
  else if (typeof container.appendChild === 'function') {
    while (container.firstChild) container.removeChild(container.firstChild);
    container.appendChild(root);
  }
  return root;
}
