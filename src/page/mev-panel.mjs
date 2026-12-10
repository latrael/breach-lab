// Breach Lab Museum v2 — Interactive MEV Sandwich Simulator Panel.
// Plain browser+Node ESM, zero node:* imports, textContent-only DOM updates.
// Drives the deterministic mempool engine (src/engine/mempool.mjs) against
// amm-swap@v3: a victim swap is sandwiched by a front-run and a back-run,
// and a slider re-sizes the victim swap live so visitors can watch the
// attacker's profit and the victim's slippage grow with the trade size.

import { createChain } from '../engine/chain.mjs';
import { createMempool, orderByGasPrice, executeBundle } from '../engine/mempool.mjs';
import * as ammSwapV3 from '../contracts/amm-swap/v3.mjs';

const POOL = 'amm-swap';
const ATTACKER = 'mev';
const VICTIM = 'victim';
const RESERVE_USDX = 10000;
const RESERVE_GOLDX = 20000;
const GAS_FRONT_RUN = 50;
const GAS_VICTIM = 30;
const GAS_BACK_RUN = 10;

// Constant-product pricing with the 0.3% fee, mirroring amm-swap v3's swap().
function swapOut(amountIn, reserveIn, reserveOut) {
  return Number(
    (BigInt(amountIn) * 997n * BigInt(reserveOut))
      / (BigInt(reserveIn) * 1000n + BigInt(amountIn) * 997n),
  );
}

/**
 * Run one deterministic sandwich bundle sized to a victim swap.
 * The front-run matches the victim's size, so profit grows with the victim.
 * @param {number} victimAmount - victim swap size in USDX (positive safe integer).
 * @returns {{ ok: boolean, victimAmount: number, attackerProfit: number,
 *   victimSlippage: number, bundleResults: object[] }}
 */
export function simulateSandwichWithSize(victimAmount) {
  if (!Number.isSafeInteger(victimAmount) || victimAmount <= 0) {
    throw new Error('victimAmount must be a positive safe integer');
  }
  const chain = createChain();
  chain.deploy(POOL, ammSwapV3.contract);
  chain.fund('lp', 'USDX', 100000);
  chain.fund('lp', 'GOLDX', 100000);
  chain.fund(ATTACKER, 'USDX', victimAmount + 10000);
  chain.fund(VICTIM, 'USDX', victimAmount + 10000);
  const seeded = chain.execute({ from: 'lp', to: POOL, method: 'addLiquidity', args: [RESERVE_USDX, RESERVE_GOLDX] });
  if (!seeded.ok) throw new Error(`mev panel setup failed: ${seeded.error}`);

  const frontRunGoldx = swapOut(victimAmount, RESERVE_USDX, RESERVE_GOLDX);

  const mempool = createMempool(chain);
  mempool.submit({ from: ATTACKER, to: POOL, method: 'swap', args: ['USDX', victimAmount, 1], gasPrice: GAS_FRONT_RUN });
  mempool.submit({ from: VICTIM, to: POOL, method: 'swap', args: ['USDX', victimAmount, 1], gasPrice: GAS_VICTIM });
  mempool.submit({ from: ATTACKER, to: POOL, method: 'swap', args: ['GOLDX', frontRunGoldx, 1], gasPrice: GAS_BACK_RUN });

  const bundle = orderByGasPrice(mempool.ordered());
  const result = executeBundle(chain, bundle, { attacker: ATTACKER, victim: VICTIM });

  return {
    ok: result.ok,
    victimAmount,
    attackerProfit: result.attackerProfit.USDX ?? 0,
    victimSlippage: result.victimSlippage.GOLDX ?? 0,
    bundleResults: result.bundleResults,
  };
}

const STYLE_ID = 'bl-mev-panel-style';
const CSS = `
.mev-panel { display: grid; gap: 0.5rem; padding: 0.75rem 0; }
.mev-panel h2 { margin: 0; font-size: 1.1rem; }
.mev-panel .mev-sub { margin: 0; color: var(--muted, #5f6368); font-size: 0.9rem; }
.mev-panel .mev-row { display: flex; flex-wrap: wrap; gap: 0.5rem 1.25rem; align-items: center; }
.mev-panel input[type="range"] { flex: 1 1 12rem; }
.mev-panel .mev-figure { font-variant-numeric: tabular-nums; font-weight: 700; }
.mev-panel .mev-profit { color: #c62828; }
.mev-panel ol { margin: 0; padding-left: 1.25rem; display: grid; gap: 0.25rem; }
.mev-panel li { overflow-wrap: anywhere; font-size: 0.9rem; }
@media (prefers-color-scheme: dark) {
  .mev-panel .mev-profit { color: #ff6b6b; }
}
`;

function injectStyle(doc) {
  if (doc.getElementById(STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = STYLE_ID;
  style.textContent = CSS;
  (doc.head ?? doc.documentElement).append(style);
}

/**
 * Render the interactive MEV sandwich simulator into a container.
 * @param {Element} container
 * @param {object} [opts] - { initialSize } victim swap size to show first (default 1000).
 * @returns {Element|null} the panel element, or null without a container.
 */
export function renderMevPanel(container, opts = {}) {
  if (!container) return null;
  const doc = container.ownerDocument;
  injectStyle(doc);

  const add = (parent, tag, cls, text) => {
    const node = doc.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = String(text);
    parent.appendChild(node);
    return node;
  };

  const panel = doc.createElement('section');
  panel.className = 'mev-panel';
  add(panel, 'h2', '', 'MEV Sandwich Simulator');
  add(panel, 'p', 'mev-sub', 'One victim swap, sandwiched by a front-run and a back-run in the mempool. Drag the slider to re-size the victim trade.');

  const row = doc.createElement('div');
  row.className = 'mev-row';
  const sliderLabel = add(row, 'label', '', 'Victim swap (USDX)');
  const slider = doc.createElement('input');
  slider.type = 'range';
  slider.min = '200';
  slider.max = '3000';
  slider.step = '50';
  slider.value = String(opts.initialSize ?? 1000);
  sliderLabel.append(slider);
  const sizeOut = add(row, 'span', 'mev-figure', '');
  panel.append(row);

  const steps = add(panel, 'ol', 'mev-steps');
  const profitLine = add(panel, 'p', 'mev-row');
  const slippageLine = add(panel, 'p', 'mev-row');

  const update = () => {
    const size = Number(slider.value);
    sizeOut.textContent = `${size} USDX`;
    const sim = simulateSandwichWithSize(size);
    steps.replaceChildren();
    const labels = ['front-run: attacker buys GOLDX', 'victim swap executes at the worsened price', 'back-run: attacker sells GOLDX back'];
    sim.bundleResults.forEach((r, i) => {
      add(steps, 'li', '', `${labels[i] ?? 'bundle tx'} — ${r && r.ok === false ? 'reverted' : 'ok'}`);
    });
    profitLine.replaceChildren();
    add(profitLine, 'span', '', 'Attacker profit: ');
    add(profitLine, 'span', 'mev-figure mev-profit', `+${sim.attackerProfit} USDX`);
    slippageLine.replaceChildren();
    add(slippageLine, 'span', '', 'Victim slippage: ');
    add(slippageLine, 'span', 'mev-figure', `${sim.victimSlippage} GOLDX`);
  };
  slider.addEventListener('input', update);
  update();

  container.replaceChildren();
  container.append(panel);
  return panel;
}
