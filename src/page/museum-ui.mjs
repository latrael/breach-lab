// Breach Lab Incident Museum — page shell for first-time visitors.
//
//   import { mountMuseum } from './page/museum-ui.mjs';
//   mountMuseum(document);
//
// One module owns the six museum mounts: it draws the exhibit cards, the guided
// replay stepper with its health meter, the wall label, the vulnerable-vs-patched
// comparison, the ledger snapshot and the evolution timeline. It also wires the
// two static pieces of the editorial page: the mock-chain tabs and the
// light/dark toggle.
// All copy goes through textContent, so trace and contract data can never
// inject markup. Plain ES module, zero dependencies, no network access.

import { narratives, summaryStats } from '../data/narratives.mjs';
import { incidents } from '../data/incidents.mjs';
import { contracts } from '../data/manifest.mjs';
import { timeline } from '../data/museum.mjs';
import { createChain } from '../engine/chain.mjs';
import { checkInvariants } from '../engine/invariants.mjs';

const STATUS_LABEL = { baseline: 'BASELINE', patched: 'PATCHED', open: 'OPEN' };
const STATUS_TONE = { baseline: 'baseline', patched: 'patched', open: 'open' };
const STATUS_TEXT = { baseline: 'Control case', patched: 'Verified fix', open: 'Active threat' };

const PLAY_INTERVAL_MS = 1600;

const numberFormat = new Intl.NumberFormat('en-US');

const fmt = (value) => (typeof value === 'number' && Number.isFinite(value)
  ? numberFormat.format(value)
  : String(value));

/** Two-word labels for the meter reading, per invariant. */
const METER_LABELS = {
  'reserves-cover-deposits': ['held', 'owed'],
  'shares-match-supply': ['outstanding', 'reported'],
  'cash-covers-supply': ['cash + debt', 'supplied'],
  'queued-within-deposits': ['queued', 'deposits'],
};

/** Incident metadata (contract, version, invariant, title) keyed by id. */
const META = new Map(incidents.map((incident) => [incident.id, incident]));

/** Page state: the exhibit on display and its replay cursor. */
const state = { selectedId: null, step: 0, timer: null };

// --------------------------------------------------------------------------- helpers

function make(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = String(text);
  return node;
}

function mountOf(doc, name) {
  const el = doc.querySelector(`[data-body="${name}"]`);
  if (!el) throw new Error(`Breach Lab: missing [data-body="${name}"]`);
  return el;
}

function fail(el, name, error) {
  const doc = el.ownerDocument;
  console.error(`Breach Lab: the ${name} view failed to render`, error);
  el.replaceChildren(make(doc, 'p', 'view-error',
    `The ${name} view could not be shown: ${error && error.message ? error.message : String(error)}`));
}

function safely(el, name, draw) {
  try {
    draw();
  } catch (error) {
    fail(el, name, error);
  }
}

function argsText(args) {
  return Array.isArray(args) ? args.map((arg) => JSON.stringify(arg) ?? String(arg)).join(', ') : '';
}

function callText(tx) {
  return `${tx.from} → ${tx.to}.${tx.method}(${argsText(tx.args)})`;
}

/** "1,000 USDX" or a plain string for anything that is not a safe integer. */
function amount(value, unit) {
  return `${fmt(value)} ${unit}`;
}

// --------------------------------------------------------------------------- switcher

function badgeFor(doc, status) {
  const badge = make(doc, 'span', 'badge', STATUS_LABEL[status] ?? 'INCIDENT');
  badge.dataset.tone = STATUS_TONE[status] ?? 'baseline';
  return badge;
}

function renderSwitcher(mount, onSelect) {
  const doc = mount.ownerDocument;
  const grid = make(doc, 'div', 'exhibit-grid');
  grid.setAttribute('role', 'group');
  grid.setAttribute('aria-label', 'Incident exhibits');

  for (const narrative of narratives) {
    const meta = META.get(narrative.id) ?? {};
    const button = make(doc, 'button', 'incident');
    button.type = 'button';
    button.dataset.id = narrative.id;
    button.dataset.kind = narrative.kind;
    button.dataset.status = narrative.status;
    button.setAttribute('aria-pressed', String(narrative.id === state.selectedId));

    const top = make(doc, 'span', 'incident__top');
    top.append(
      badgeFor(doc, narrative.status),
      make(doc, 'span', 'incident__meta', `${meta.contract ?? 'contract'} ${meta.version ?? ''}`.trim()),
    );

    const foot = make(doc, 'span', 'incident__foot');
    foot.append(
      make(doc, 'span', null, meta.invariant ? `invariant · ${meta.invariant}` : 'no invariant at risk'),
      make(doc, 'span', 'incident__steps', `${narrative.before.steps.length} steps`),
    );

    button.append(
      top,
      make(doc, 'span', 'incident__title', narrative.title),
      make(doc, 'span', 'tldr', narrative.tldr),
      foot,
    );
    button.addEventListener('click', () => onSelect(narrative.id));
    grid.append(button);
  }

  mount.replaceChildren(grid);
}

function markSelected(buttons, id) {
  for (const button of buttons) {
    button.setAttribute('aria-pressed', String(button.dataset.id === id));
  }
}

// --------------------------------------------------------------------------- replay

function pipsFor(doc, steps) {
  const pips = make(doc, 'div', 'step-pips');
  pips.setAttribute('aria-hidden', 'true');
  steps.forEach((step, index) => {
    const pip = make(doc, 'span', 'pip');
    pip.dataset.state = step.invariantHeld ? 'ok' : 'broken';
    pip.dataset.current = String(index === state.step);
    pips.append(pip);
  });
  return pips;
}

/** Ratio of what the contract holds to what its books claim, for the meter fill. */
function heldRatio(step) {
  const { actual, accounted } = step;
  if (accounted > 0) return Math.max(0, Math.min(1, actual / accounted));
  return actual === accounted ? 1 : 0;
}

function renderReplay(mount, narrative) {
  const doc = mount.ownerDocument;
  const steps = narrative.before.steps;
  const transactions = narrative.before.transactions;
  const meta = META.get(narrative.id) ?? {};
  const [heldLabel, claimedLabel] = METER_LABELS[meta.invariant] ?? ['held', 'claimed'];

  if (state.timer !== null) {
    clearInterval(state.timer);
    state.timer = null;
  }

  const card = make(doc, 'article', 'replay-card');

  const head = make(doc, 'div', 'replay-head');
  const heading = make(doc, 'h4', 'replay-title', narrative.title);
  const chip = make(doc, 'span', 'status-chip', STATUS_TEXT[narrative.status] ?? narrative.status);
  chip.dataset.tone = STATUS_TONE[narrative.status] ?? 'baseline';
  head.append(heading, chip);

  const body = make(doc, 'div', 'replay-body');
  const stage = make(doc, 'div', 'replay-stage');
  const top = make(doc, 'div', 'step-top');
  const index = make(doc, 'span', 'step-index');
  const actor = make(doc, 'span', 'step-actor');
  top.append(index, actor);

  const call = make(doc, 'p', 'step-call');
  const caption = make(doc, 'p', 'step-caption');
  caption.setAttribute('aria-live', 'polite');

  const meters = make(doc, 'div', 'replay-meters');
  const meter = make(doc, 'div', 'health-meter');
  meter.setAttribute('role', 'img');
  const meterHead = make(doc, 'div', 'health-head');
  const meterLabel = make(doc, 'span', 'health-label', meta.invariant ?? 'Invariant health');
  const meterVerdict = make(doc, 'span', 'health-verdict');
  meterHead.append(meterLabel, meterVerdict);
  const track = make(doc, 'div', 'health-track');
  const fill = make(doc, 'span', 'health-fill');
  track.append(fill);
  const read = make(doc, 'p', 'health-read');
  meter.append(meterHead, track, read);

  const facts = make(doc, 'dl', 'replay-facts');
  facts.append(
    make(doc, 'dt', null, 'Contract'),
    make(doc, 'dd', null, `${meta.contract ?? 'contract'} ${meta.version ?? ''}`.trim()),
    make(doc, 'dt', null, 'Fix'),
    make(doc, 'dd', null, meta.patch ? `merged · ${meta.patch}` : narrative.status === 'baseline' ? 'none needed' : 'not merged yet'),
  );

  meters.append(meter, facts);
  stage.append(top, call, caption, pipsFor(doc, steps));
  body.append(stage, meters);

  const controls = make(doc, 'div', 'replay-controls');

  const prev = make(doc, 'button', 'ctl step-prev', '← Prev');
  prev.type = 'button';
  prev.dataset.action = 'prev';
  prev.setAttribute('aria-label', 'Previous transaction');

  const play = make(doc, 'button', 'ctl step-play', '▶ Play');
  play.type = 'button';
  play.dataset.action = 'play';
  play.setAttribute('aria-pressed', 'false');
  play.setAttribute('aria-label', 'Play the replay automatically');

  const next = make(doc, 'button', 'ctl ctl--next step-next', 'Next →');
  next.type = 'button';
  next.dataset.action = 'next';
  next.setAttribute('aria-label', 'Next transaction');

  const reset = make(doc, 'button', 'ctl ctl--reset step-reset', '⟲ Reset');
  reset.type = 'button';
  reset.dataset.action = 'reset';
  reset.setAttribute('aria-label', 'Back to the first transaction');

  controls.append(prev, play, next, reset);

  const stopPlaying = () => {
    if (state.timer !== null) {
      clearInterval(state.timer);
      state.timer = null;
    }
    play.textContent = '▶ Play';
    play.setAttribute('aria-pressed', 'false');
    play.setAttribute('aria-label', 'Play the replay automatically');
  };

  const draw = () => {
    const total = steps.length;
    const step = steps[state.step];
    index.textContent = `${total === 0 ? 0 : state.step + 1} / ${total}`;
    prev.dataset.end = String(state.step <= 0);
    next.dataset.end = String(state.step >= total - 1);

    if (!step) {
      actor.textContent = 'no steps recorded';
      call.textContent = '';
      caption.textContent = 'This exhibit has no recorded transactions to walk through.';
      meter.dataset.broken = 'false';
      meterVerdict.textContent = 'No reading';
      fill.style.width = '0%';
      read.replaceChildren(make(doc, 'span', null, 'The trace is empty.'));
      return;
    }

    actor.textContent = `from ${step.actor}`;
    call.textContent = `${transactions[state.step] ? callText(transactions[state.step]) : step.action}`;
    caption.textContent = step.caption;

    const broken = !step.invariantHeld;
    meter.dataset.broken = String(broken);
    meter.setAttribute('aria-label',
      `Invariant ${broken ? 'broken' : 'holding'}: ${amount(step.actual, step.unit)} ${heldLabel} against ${amount(step.accounted, step.unit)} ${claimedLabel}`);
    meterVerdict.textContent = broken ? 'Books broken' : 'Books balanced';
    fill.style.width = `${Math.round(heldRatio(step) * 100)}%`;

    const gap = step.accounted - step.actual;
    const cell = (label, value) => {
      const span = make(doc, 'span');
      span.append(make(doc, 'em', null, label), make(doc, 'b', null, value));
      return span;
    };
    read.replaceChildren(
      cell(heldLabel, amount(step.actual, step.unit)),
      cell(claimedLabel, amount(step.accounted, step.unit)),
      cell('balance', gap === 0 ? 'exact' : `${fmt(Math.abs(gap))} ${step.unit} ${gap > 0 ? 'short' : 'over'}`),
    );

    for (const [i, pip] of stage.querySelectorAll('.pip').entries()) {
      pip.dataset.current = String(i === state.step);
    }
  };

  const go = (delta) => {
    const target = state.step + delta;
    if (target < 0 || target >= steps.length) return;
    state.step = target;
    draw();
  };

  const startPlaying = () => {
    if (state.timer !== null) {
      stopPlaying();
      return;
    }
    play.textContent = '❚❚ Pause';
    play.setAttribute('aria-pressed', 'true');
    play.setAttribute('aria-label', 'Pause the replay');
    state.timer = setInterval(() => {
      if (state.step >= steps.length - 1) {
        stopPlaying();
        return;
      }
      go(1);
    }, PLAY_INTERVAL_MS);
  };

  prev.addEventListener('click', () => { stopPlaying(); go(-1); });
  next.addEventListener('click', () => { stopPlaying(); go(1); });
  reset.addEventListener('click', () => { stopPlaying(); state.step = 0; draw(); });
  play.addEventListener('click', startPlaying);
  stage.addEventListener('keydown', (event) => {
    if (event.key === 'ArrowLeft') { stopPlaying(); go(-1); event.preventDefault(); }
    if (event.key === 'ArrowRight') { stopPlaying(); go(1); event.preventDefault(); }
    if (event.key === 'Home') { stopPlaying(); state.step = 0; draw(); event.preventDefault(); }
    if (event.key === 'End') { stopPlaying(); state.step = steps.length - 1; draw(); event.preventDefault(); }
  });

  draw();
  card.append(head, body, controls);

  const note = make(doc, 'p', 'replay-note');
  note.append(make(doc, 'strong', null, 'Look for: '), narrative.lesson);
  card.append(note);

  card.append(traceDrawer(doc, 'vulnerable', narrative.before.label, narrative.before.transactions));
  if (narrative.after) {
    card.append(traceDrawer(doc, 'patched', narrative.after.label, narrative.after.transactions));
  }

  mount.replaceChildren(card);
}

/** A collapsed-by-default drawer holding the raw transaction trace. */
function traceDrawer(doc, side, label, transactions) {
  const details = make(doc, 'details', 'raw-trace');
  const name = label ? `${side} ${label}` : side;
  const summary = make(doc, 'summary', null,
    `Raw trace · ${name} (${transactions.length} transaction${transactions.length === 1 ? '' : 's'})`);
  const pre = make(doc, 'pre', null, transactions.map((tx) => JSON.stringify(tx)).join('\n'));
  details.append(summary, pre);
  return details;
}

// --------------------------------------------------------------------------- toggle

function lastStep(run) {
  return run && Array.isArray(run.steps) && run.steps.length > 0 ? run.steps[run.steps.length - 1] : null;
}

function sidePanel(doc, side, run, options) {
  const panel = make(doc, 'article', 'side');
  panel.dataset.side = side;

  const head = make(doc, 'div', 'side-head');
  head.append(
    make(doc, 'span', 'side-tag', options.tag),
    make(doc, 'span', 'side-label', run.label ?? side),
  );

  const verdict = make(doc, 'p', 'side-verdict', options.verdict);

  const list = make(doc, 'ol', 'tx-list');
  for (const [i, tx] of run.transactions.entries()) {
    const item = make(doc, 'li', 'tx');
    item.dataset.ok = String(tx.ok !== false);
    item.append(
      make(doc, 'span', 'tx-index', `#${tx.index ?? i} `),
      `${callText(tx)}${tx.ok === false ? ` · reverted${tx.error ? `: ${tx.error}` : ''}` : ''}`,
    );
    list.append(item);
  }

  const note = make(doc, 'p', 'side-note', options.note);

  panel.append(head, verdict, list, note);
  return panel;
}

function renderToggle(mount, narrative) {
  const doc = mount.ownerDocument;
  const wrap = make(doc, 'div', 'toggle-card');
  const compare = make(doc, 'div', 'compare');
  compare.dataset.spotlight = 'both';
  compare.dataset.single = String(narrative.kind === 'baseline');

  const meta = META.get(narrative.id) ?? {};
  const [heldLabel, claimedLabel] = METER_LABELS[meta.invariant] ?? ['held', 'claimed'];
  const beforeLast = lastStep(narrative.before);
  const beforeVerdict = beforeLast && !beforeLast.invariantHeld
    ? `Books broken: ${amount(beforeLast.actual, beforeLast.unit)} ${heldLabel} against ${amount(beforeLast.accounted, beforeLast.unit)} ${claimedLabel}.`
    : 'Every step keeps the books balanced.';

  if (narrative.kind === 'baseline') {
    compare.append(sidePanel(doc, 'control', narrative.before, {
      tag: 'Control case',
      verdict: 'Normal use, nothing to exploit.',
      note: 'This exhibit is the healthy reference: both runs are the same normal deposit and redeem flow.',
    }));
  } else {
    compare.append(
      sidePanel(doc, 'before', narrative.before, {
        tag: 'Vulnerable',
        verdict: beforeVerdict,
        note: `Run against the shipped build. ${narrative.before.transactions.length} transaction${narrative.before.transactions.length === 1 ? '' : 's'} recorded.`,
      }),
      make(doc, 'div', 'vs', 'vs'),
    );

    if (narrative.after) {
      const afterLast = lastStep(narrative.after);
      const reverted = narrative.after.transactions.some((tx) => tx.ok === false);
      compare.append(sidePanel(doc, 'after', narrative.after, {
        tag: 'Patched',
        verdict: afterLast && afterLast.invariantHeld
          ? `Exploit blocked${reverted ? ': the malicious call reverts' : ''}.`
          : 'The hardened build still shows a break.',
        note: `Same script, hardened build. ${reverted ? 'The malicious call is rejected and rolled back.' : 'Every invariant holds after each step.'}`,
      }));
    } else {
      const missing = make(doc, 'article', 'side side--missing');
      missing.dataset.side = 'after';
      missing.append(
        make(doc, 'p', null, 'No patch in this repo yet'),
        make(doc, 'p', 'side-note', 'This incident stays open until a hardened build lands on Workparty.'),
      );
      compare.append(missing);
    }
  }

  const bar = make(doc, 'div', 'toggle-bar');
  const hint = make(doc, 'p', null, 'Both builds run the same recorded script; only the outcome differs.');
  const toggle = make(doc, 'button', 'toggle', 'Focus the patched run');
  toggle.type = 'button';
  toggle.setAttribute('aria-pressed', 'false');
  toggle.disabled = narrative.kind === 'baseline' || !narrative.after;
  toggle.addEventListener('click', () => {
    const focusPatched = compare.dataset.spotlight !== 'after';
    compare.dataset.spotlight = focusPatched ? 'after' : 'both';
    toggle.setAttribute('aria-pressed', String(focusPatched));
    toggle.textContent = focusPatched ? 'Show both runs' : 'Focus the patched run';
  });
  if (toggle.disabled) {
    toggle.textContent = narrative.kind === 'baseline' ? 'Control case' : 'Nothing to focus';
  }
  bar.append(hint, toggle);

  wrap.append(compare, bar);
  mount.replaceChildren(wrap);
}

// --------------------------------------------------------------------------- postmortem

function renderPostmortem(mount, narrative) {
  const doc = mount.ownerDocument;
  const meta = META.get(narrative.id) ?? {};
  const card = make(doc, 'article', 'postmortem');

  const metaRow = make(doc, 'div', 'pm-meta');
  const status = make(doc, 'span', 'chip', STATUS_TEXT[narrative.status] ?? narrative.status);
  status.dataset.tone = narrative.status === 'open' ? 'breach' : 'emerald';
  if (narrative.status === 'open') status.classList.add('chip--threat');
  const severity = make(doc, 'span', 'chip', `Severity · ${narrative.severity}`);
  if (narrative.severity !== 'none') severity.classList.add('chip--plain');
  metaRow.append(
    status,
    severity,
    make(doc, 'span', 'chip chip--plain', `${meta.contract ?? 'contract'} ${meta.version ?? ''}`.trim()),
    make(doc, 'span', 'chip chip--plain', `invariant · ${meta.invariant ?? 'none'}`),
  );

  const title = make(doc, 'p', 'pm-title', meta.title ?? narrative.title);
  const headline = make(doc, 'h4', 'pm-headline', narrative.title);
  const tldr = make(doc, 'p', 'pm-tldr', narrative.tldr);

  const grid = make(doc, 'div', 'pm-grid');
  const wrong = make(doc, 'div', 'pm-block pm-block--wrong');
  wrong.append(
    make(doc, 'h4', null, 'What went wrong'),
    make(doc, 'p', 'pm-what-went-wrong', narrative.whatWentWrong),
  );

  const fixHeading = narrative.kind === 'baseline'
    ? 'What keeps it healthy'
    : narrative.status === 'open' ? 'How it can be fixed' : 'How it was patched';
  const fix = make(doc, 'div', 'pm-block pm-block--fix');
  fix.append(
    make(doc, 'h4', null, fixHeading),
    make(doc, 'p', 'pm-how-patched', narrative.howPatched),
  );
  grid.append(wrong, fix);

  const lesson = make(doc, 'p', 'pm-lesson');
  lesson.append(make(doc, 'strong', null, 'Lesson: '), narrative.lesson);

  card.append(metaRow, title, headline, tldr, grid, lesson);
  mount.replaceChildren(card);
}

// --------------------------------------------------------------------------- dashboard

/**
 * Run one contract's latest version through its normal-use flow on a fresh
 * chain and read its books. The module is imported by path from the manifest,
 * so a newly synced contract appears here with no edit to this file.
 * @param {{ id: string, latest: string }} contract a manifest contract entry
 * @returns {Promise<{ version: string, balances: Record<string, number>, invariants: object[] }>}
 */
async function vaultSnapshot(contract) {
  const mod = await import(`../contracts/${contract.id}/${contract.latest}.mjs`);
  const chain = createChain();
  chain.deploy(contract.id, mod.contract);
  mod.normalUse(chain, contract.id);
  return {
    version: contract.latest,
    balances: JSON.parse(JSON.stringify(chain.state.balances[contract.id] ?? {})),
    invariants: checkInvariants({ state: chain.state, address: contract.id }, mod.invariants),
  };
}

/** One vault card: balances and safety-invariant status for a contract. */
function vaultCard(doc, contract, snapshot) {
  const card = make(doc, 'article', 'vault');
  card.dataset.address = contract.id;

  const title = make(doc, 'h3', null, contract.id);
  title.append(make(doc, 'span', 'ver', snapshot.version));
  card.append(
    title,
    make(doc, 'p', 'addr', `at ${contract.id}`),
    make(doc, 'p', 'vault-summary', contract.meta.summary),
  );

  card.append(make(doc, 'h4', null, 'Balances'));
  const balances = make(doc, 'ul', 'balances');
  const tokens = Object.keys(snapshot.balances).sort();
  if (tokens.length === 0) balances.append(make(doc, 'li', 'balance', 'no token balances yet'));
  for (const token of tokens) {
    balances.append(make(doc, 'li', 'balance', `${token} ${fmt(snapshot.balances[token])}`));
  }
  card.append(balances);

  card.append(make(doc, 'h4', null, 'Safety invariants'));
  const invariants = make(doc, 'ul', 'invariants');
  for (const invariant of snapshot.invariants) {
    const item = make(doc, 'li', 'invariant', invariant.name);
    item.dataset.ok = String(invariant.ok);
    if (invariant.error) item.append(make(doc, 'span', 'invariant-error', ` — ${invariant.error}`));
    invariants.append(item);
  }
  card.append(invariants);
  return card;
}

/** Card for a contract whose normal-use run could not be read. Only that card fails. */
function vaultFailure(doc, contract, error) {
  const card = make(doc, 'article', 'vault');
  card.dataset.address = contract.id;
  const reason = error && error.message ? error.message : String(error);
  card.append(
    make(doc, 'h3', null, contract.id),
    make(doc, 'p', 'view-error', `could not be read: ${reason}`),
  );
  return card;
}

/**
 * Draw the dashboard: one card per manifest contract, in manifest order. The
 * runs are async because each contract module is imported on demand.
 * @param {HTMLElement} mount the #dashboard body
 * @returns {Promise<void>}
 */
async function loadDashboard(mount) {
  const doc = mount.ownerDocument;
  try {
    mount.replaceChildren(make(doc, 'p', null, 'Reading the vaults…'));
    const cards = await Promise.all(contracts.map(async (contract) => {
      try {
        return vaultCard(doc, contract, await vaultSnapshot(contract));
      } catch (error) {
        console.error(`Breach Lab: ${contract.id} could not be read`, error);
        return vaultFailure(doc, contract, error);
      }
    }));
    const grid = make(doc, 'div', 'vault-grid');
    grid.append(...cards);
    mount.replaceChildren(grid);
  } catch (error) {
    fail(mount, 'Ledger snapshot', error);
  }
}

// --------------------------------------------------------------------------- timeline

/**
 * Curated museum entries, then a deploy entry for every manifest contract
 * version the curated timeline does not already record, then one breach/patch
 * entry per incident in narrative order.
 */
function evolutionEntries() {
  const entries = timeline.map((entry) => ({
    seq: entry.seq,
    kind: entry.kind ?? 'contract',
    title: entry.title,
    version: entry.version ?? '',
  }));
  let seq = entries.reduce((max, entry) => Math.max(max, entry.seq), 0);
  for (const contract of contracts) {
    for (const version of contract.versions) {
      if (timeline.some((entry) => entry.id === contract.id && entry.version === version)) continue;
      seq += 1;
      entries.push({ seq, kind: 'contract', title: `${contract.meta.title} ${version} deployed`, version });
    }
  }
  for (const narrative of narratives) {
    const meta = META.get(narrative.id) ?? {};
    seq += 1;
    entries.push({
      seq,
      kind: narrative.kind === 'baseline' ? 'contract' : 'exploit',
      title: narrative.kind === 'baseline' ? `${meta.contract ?? 'contract'} normal flow archived` : `${meta.contract ?? 'contract'} broken`,
      version: meta.version ?? '',
    });
    if (narrative.status === 'patched') {
      seq += 1;
      entries.push({
        seq,
        kind: 'patch',
        title: `${meta.contract ?? 'contract'} hardened`,
        version: 'v2',
      });
    }
  }
  return entries.sort((a, b) => a.seq - b.seq);
}

function renderTimeline(mount) {
  const doc = mount.ownerDocument;
  const list = make(doc, 'ol', 'timeline');
  for (const entry of evolutionEntries()) {
    const item = make(doc, 'li', 'tl');
    item.dataset.kind = entry.kind;
    const head = make(doc, 'div', 'tl-head');
    head.append(
      make(doc, 'span', 'tl-kind', entry.kind),
      make(doc, 'span', 'tl-seq', `#${String(entry.seq).padStart(2, '0')}`),
    );
    const title = make(doc, 'p', 'tl-title', entry.title);
    if (entry.version) title.append(make(doc, 'span', 'tl-ver', entry.version));
    item.append(head, title);
    list.append(item);
  }
  mount.replaceChildren(list);
}

// --------------------------------------------------------------------------- stats

function renderStats(doc) {
  const values = {
    contracts: summaryStats.contracts,
    exploits: summaryStats.exploits,
    patched: summaryStats.patched,
    open: summaryStats.open,
  };
  for (const [key, value] of Object.entries(values)) {
    const el = doc.querySelector(`[data-stat="${key}"]`);
    if (el) el.textContent = String(value);
  }
}

// ------------------------------------------------------------- page furniture

/** The mock-chain tab strip in #chain-architecture. */
function mountArchitecture(doc) {
  const tabs = [...doc.querySelectorAll('.arch__tab')];
  if (tabs.length === 0) return;
  const panels = [...doc.querySelectorAll('[data-arch-panel]')];
  const show = (name, focus) => {
    for (const tab of tabs) {
      const active = tab.dataset.arch === name;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      if (active && focus) tab.focus();
    }
    for (const panel of panels) {
      panel.hidden = panel.dataset.archPanel !== name;
    }
  };
  tabs.forEach((tab, i) => {
    tab.addEventListener('click', () => show(tab.dataset.arch, false));
    tab.addEventListener('keydown', (event) => {
      let next = null;
      if (event.key === 'ArrowDown' || event.key === 'ArrowRight') next = tabs[(i + 1) % tabs.length];
      if (event.key === 'ArrowUp' || event.key === 'ArrowLeft') next = tabs[(i - 1 + tabs.length) % tabs.length];
      if (event.key === 'Home') next = tabs[0];
      if (event.key === 'End') next = tabs[tabs.length - 1];
      if (!next) return;
      event.preventDefault();
      show(next.dataset.arch, true);
    });
  });
}

/** Highlight the nav link of the section in view. */
function mountNav(doc) {
  const links = [...doc.querySelectorAll('.topnav a')];
  const sections = links
    .map((link) => doc.querySelector(link.getAttribute('href')))
    .filter(Boolean);
  if (links.length === 0 || sections.length === 0 || typeof IntersectionObserver !== 'function') return;
  const setCurrent = (id) => {
    for (const link of links) {
      if (link.getAttribute('href') === `#${id}`) link.setAttribute('aria-current', 'true');
      else link.removeAttribute('aria-current');
    }
  };
  const observer = new IntersectionObserver((entries) => {
    const visible = entries
      .filter((entry) => entry.isIntersecting)
      .sort((a, b) => b.intersectionRatio - a.intersectionRatio)[0];
    if (visible) setCurrent(visible.target.id);
  }, { rootMargin: '-42% 0px -52% 0px', threshold: [0, 0.5, 1] });
  for (const section of sections) observer.observe(section);
}

/** Light by default; the toggle only changes the attribute for this visit. */
function mountTheme(doc) {
  const button = doc.getElementById('theme-toggle');
  if (!button) return;
  const label = button.querySelector('.theme-toggle__label');
  const root = doc.documentElement;
  button.addEventListener('click', () => {
    const dark = root.dataset.theme !== 'dark';
    if (dark) root.dataset.theme = 'dark';
    else delete root.dataset.theme;
    button.setAttribute('aria-pressed', String(dark));
    if (label) label.textContent = dark ? 'Light' : 'Dark';
  });
}

// --------------------------------------------------------------------------- wiring

/** Show one exhibit in the replay, comparison and post-mortem views. */
function showIncident(doc, id) {
  const narrative = narratives.find((entry) => entry.id === id) ?? narratives[0];
  if (!narrative) return;
  state.selectedId = narrative.id;
  state.step = 0;

  const switcher = mountOf(doc, 'switcher');
  markSelected(switcher.querySelectorAll('button.incident'), narrative.id);

  safely(mountOf(doc, 'replay'), 'Guided replay', () => renderReplay(mountOf(doc, 'replay'), narrative));
  safely(mountOf(doc, 'toggle'), 'Vulnerable vs patched', () => renderToggle(mountOf(doc, 'toggle'), narrative));
  safely(mountOf(doc, 'postmortem'), 'Wall label', () => renderPostmortem(mountOf(doc, 'postmortem'), narrative));
}

/**
 * Draw the whole museum into the document's mounts.
 * @param {Document} [doc]
 */
export function mountMuseum(doc = globalThis.document) {
  if (!doc) throw new TypeError('mountMuseum needs a document');

  mountTheme(doc);
  mountArchitecture(doc);
  mountNav(doc);

  loadDashboard(mountOf(doc, 'dashboard'));
  safely(mountOf(doc, 'timeline'), 'Timeline', () => renderTimeline(mountOf(doc, 'timeline')));
  safely(mountOf(doc, 'switcher'), 'Exhibit hall', () => renderSwitcher(mountOf(doc, 'switcher'), (id) => showIncident(doc, id)));
  renderStats(doc);

  showIncident(doc, narratives[0] ? narratives[0].id : null);
}
