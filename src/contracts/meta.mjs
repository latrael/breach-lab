// Breach Lab contract metadata for the manifest.
//
// The manifest (src/data/manifest.mjs) needs a title, summary, category and
// dependsOn list for every contract. A contract that exports its own `meta`
// from its newest version module describes itself. The starter contracts were
// shipped before that convention and their version files are frozen history,
// so their descriptions live in this table instead.
//
// scripts/sync-manifest.mjs reads this table only for a contract whose newest
// version exports no `meta`, so a contract's own export always wins. Entries
// for contracts that are not on disk are ignored.
//
// Plain browser ESM: zero dependencies, zero imports, plain JSON data.

/**
 * @typedef {object} ContractMeta
 * @property {string} title        human name shown on cards and in the timeline
 * @property {string} summary      one plain-English sentence on what it does
 * @property {string} category     grouping label such as 'vault' or 'oracle'
 * @property {string[]} dependsOn  ids of the contracts it calls or reads
 */

/**
 * Build one frozen entry. Freezing keeps a consumer from changing the shared
 * table for every other importer.
 * @param {string} title
 * @param {string} summary
 * @param {string} category
 * @param {string[]} dependsOn
 * @returns {Readonly<ContractMeta>}
 */
const entry = (title, summary, category, dependsOn) =>
  Object.freeze({ title, summary, category, dependsOn: Object.freeze([...dependsOn]) });

/**
 * Metadata for the eight starter contracts, keyed by contract id.
 * `dependsOn` lists direct dependencies only: price-oracle reads amm-swap, so
 * lending-pool lists price-oracle and not amm-swap.
 * @type {Readonly<Record<string, Readonly<ContractMeta>>>}
 */
export const contractMeta = Object.freeze({
  'amm-swap': entry(
    'AMM Swap',
    'Constant-product pool that swaps USDX for GOLDX, issues LP shares and charges a swap fee.',
    'exchange',
    [],
  ),
  'flash-loan-router': entry(
    'Flash-Loan Router',
    'Lends USDX inside one transaction to a callback receiver, which must repay the loan plus an integer fee before the transaction ends.',
    'router',
    [],
  ),
  'governance-treasury': entry(
    'Governance Treasury',
    'Holds USDX for a treasury that token-weighted votes can spend through proposals once quorum is met.',
    'governance',
    [],
  ),
  'lending-pool': entry(
    'Lending Pool',
    'Takes GOLDX as collateral and lends USDX at the price the price oracle reports, with repayment and liquidation.',
    'lending',
    ['price-oracle'],
  ),
  'price-oracle': entry(
    'Price Oracle',
    'Reports an exchange rate read from the AMM pool reserves, with validity checks on every reading.',
    'oracle',
    ['amm-swap'],
  ),
  'share-vault': entry(
    'Share Vault',
    'Accepts USDX deposits for vSHARE receipt shares and pays USDX back when shares are redeemed.',
    'vault',
    [],
  ),
  'timelock-vault': entry(
    'Timelock Vault',
    'Holds USDX and pays a withdrawal only after it is queued and its delay has passed on the engine clock.',
    'vault',
    [],
  ),
  'twap-oracle': entry(
    'TWAP Oracle',
    'Reports a time-weighted average price over AMM swap observations, timed by the engine clock.',
    'oracle',
    ['amm-swap'],
  ),
});
