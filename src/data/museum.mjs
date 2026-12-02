// Breach Lab museum data built deterministically from starter contracts.

import * as shareVault from '../contracts/share-vault/v1.mjs';
import * as flashLoanRouter from '../contracts/flash-loan-router/v1.mjs';
import { createChain } from '../engine/chain.mjs';
import { checkInvariants } from '../engine/invariants.mjs';

const json = (v) => JSON.parse(JSON.stringify(v));

function runNormal(mod) {
  const chain = createChain();
  chain.deploy(mod.id, mod.contract);
  mod.normalUse(chain, mod.id);
  return chain;
}

const modules = [shareVault, flashLoanRouter];
const runs = Object.fromEntries(modules.map((m) => [m.id, runNormal(m)]));

export const traces = [
  {
    id: 'share-vault-v1-normal',
    title: 'Share Vault v1 normal deposit and redeem flow',
    transactions: json(runs['share-vault'].trace),
  },
  {
    id: 'flash-loan-router-v1-normal',
    title: 'Flash-Loan Router v1 normal deposit and repaid flash loan',
    transactions: json(runs['flash-loan-router'].trace),
  },
];

export const vaults = modules.map((mod) => {
  const chain = runs[mod.id];
  return {
    address: mod.id,
    id: mod.id,
    version: mod.version,
    balances: json(chain.state.balances[mod.id] ?? {}),
    invariants: json(checkInvariants({ state: chain.state, address: mod.id }, mod.invariants)),
  };
});

export const comparisons = [
  {
    id: 'share-vault-v1-baseline',
    title: 'Share Vault v1 baseline before and after',
    before: {
      label: 'v1',
      transactions: json(runs['share-vault'].trace),
    },
    after: {
      label: 'v1',
      transactions: json(runs['share-vault'].trace),
    },
  },
];

export const timeline = [
  {
    seq: 1,
    kind: 'contract',
    id: 'share-vault',
    version: 'v1',
    title: 'Share Vault v1 deployed',
  },
  {
    seq: 2,
    kind: 'contract',
    id: 'flash-loan-router',
    version: 'v1',
    title: 'Flash-Loan Router v1 deployed',
  },
];
