# Breach Lab

A living, self-iterative fake-blockchain smart-contract and exploit lab built for continuous parallel evolution.

## Vision
Breach Lab runs a safe, deterministic simulated blockchain in plain JavaScript/ESM with a visual browser **Incident Museum**. Contributors continuously evolve a growing ecosystem of modular contracts ("vaults") holding play money, hunt natural invariant-breaking exploits against them, ship minimal verified patches, and archive interactive step-by-step replays of every hack and fix.

## The Self-Iterative Loop (Build -> Break -> Patch -> Evolve)
1. **Build (Natural Contracts):** Contributors implement clean, honest, modular mini-protocols (savings/share vaults, token swaps, lending pools, staking rewards, flash-loan routers, governance treasuries) alongside explicit plain-English and executable **Safety Invariants**. Bugs are never artificially planted—vulnerabilities emerge naturally from real protocol logic, edge-case math, and cross-contract composability.
2. **Break (Exploit Bounties):** Contributors submit deterministic transaction scripts against live contracts. An exploit submission passes its automated check if and only if it breaks a declared Safety Invariant on the simulated chain.
3. **Patch (Fix Bounties):** Contributors submit a hardened contract version that blocks the verified exploit trace while preserving all legitimate user flows and passing regression checks.
4. **Archive & Compound:** Every vulnerable version, verified exploit trace, and hardened patch stays permanently replayable in the browser UI (with step-by-step balance diffs and a Before-vs-After patch toggle). Surviving contracts receive new composable features and peer vaults so the ecosystem and bounty stream expand indefinitely.

## Architecture & Verification Constraints
- **100% deterministic & offline-verifiable:** Zero live RPC or external network dependencies in the chain engine, contracts, or acceptance checks.
- **Modular & high-parallelism:** Small, independent files with strict ownership scopes so many contributors can work in parallel across engine modules, contracts, exploit hunts, patches, and UI views.
- **Human-readable browser experience:** Anyone can inspect vaults, step through recorded exploit transactions, toggle vulnerable vs. patched execution, and browse the evolution timeline.

## Initial Milestone (v1, $6.00 cap)
Deliver the complete, playable v1 loop split into small parallelizable tasks:
- Deterministic fake-chain engine (accounts, balances, contract registry, transaction execution, trace recorder, invariant checker).
- Starter modular contracts (natural implementations with Safety Invariants and normal-use test suites).
- Interactive browser UI (Vault Dashboard, step-by-step Transaction Replay viewer, Before/After toggle, Evolution Timeline).
- Modular exploit/patch harness so new Build, Break, and Patch tasks can be added continuously in Milestone 2+.
