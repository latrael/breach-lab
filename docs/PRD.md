# Breach Lab PRD

## Summary

Breach Lab is a deterministic, offline, simulated blockchain in plain JavaScript (ESM) where contributors build small honest contracts ("vaults") holding play money, find natural exploits that break their declared Safety Invariants, and ship verified patches. Every vulnerable version, exploit trace and patch can be replayed step by step in a browser Incident Museum. The loop Build -> Break -> Patch -> Evolve is designed to produce a steady, growing stream of small, parallelizable tasks.

## Goals

- A deterministic fake-chain engine: accounts, generic multi-token integer balances, contract registry, transaction execution with revert-on-throw, cross-contract calls, JSON trace recorder, and invariant checker.
- Two composable starter contracts written as natural, honest protocols — **Share Vault** and **Flash-Loan Router** — each with plain-English and executable Safety Invariants and a normal-use test suite.
- A modular exploit/patch harness: an exploit passes if and only if it breaks a declared invariant; a patch passes if it blocks the recorded exploit and keeps normal-use tests passing.
- A browser Incident Museum: Vault Dashboard, step-by-step Transaction Replay, Before/After patch toggle, and Evolution Timeline.
- High task parallelism: small files with clean, non-overlapping ownership so many contributors can work simultaneously and Milestone 2+ can add new vaults, exploit bounties, and patch bounties without touching engine code.

## Non-goals

- No real blockchain, real tokens, live RPC, or network access anywhere in the engine, contracts, or checks.
- No Solidity or EVM compatibility.
- No bugs planted on purpose. Vulnerabilities must emerge naturally from real protocol logic, integer math edge cases, or cross-contract composition.
- No user accounts, servers, or external database beyond files in the repo.

## Users and jobs

- **Builder:** adds a new contract with its Safety Invariants and normal-use tests.
- **Breaker:** writes a deterministic transaction script that breaks a declared invariant of a live contract.
- **Patcher:** writes a hardened contract version that blocks a recorded exploit while keeping legitimate flows working.
- **Visitor:** opens the Incident Museum in a browser to inspect vaults, step through replays, toggle vulnerable vs. patched runs, and browse the evolution timeline.
- **Browser agent:** reads the museum's data and drives it through a documented, deterministic page API (from Milestone 3).

## Requirements

### Chain engine

1. The engine runs in Node and in the browser as plain ESM with zero external runtime dependencies and no network access.
2. Given the same initial state and transaction list, the engine produces identical final state and identical trace on every run (no Date.now, Math.random, or other nondeterministic sources).
3. Accounts are identified by string addresses and hold **generic multi-token integer balances** (keyed by uppercase token symbol strings, e.g. `USDX`, `vSHARE`, or any future contract token symbol; integers only, no floats, never negative).
4. A contract registry lets contracts be deployed under string addresses and looked up by address.
5. Executing a transaction calls a named method on a contract with a sender and arguments. If the call throws, all state changes from that transaction are rolled back cleanly.
6. Contracts can call other registered contracts within a transaction (enabling composition such as flash loans interacting with a vault).
7. A trace recorder logs, per transaction and per internal call step, the call made and the multi-token balance diffs in a JSON-serializable format.
8. An invariant checker evaluates a contract's declared Safety Invariants against current chain state and reports pass/fail per invariant by name.

### Starter contracts (v1)

9. Each contract lives in its own module and exports its implementation plus a list of Safety Invariants (name, plain-English description, and check function over chain state).
10. Each contract ships a normal-use test suite proving legitimate flows keep all Safety Invariants true.
11. v1 ships two natural, composable starter contracts using readable play-money tokens (`USDX` as base play currency and `vSHARE` as vault receipt shares):
    - **Share Vault (`share-vault` v1):** deposits `USDX` to mint `vSHARE`, redeems `vSHARE` for `USDX`, tracks total assets and shares with integer math.
    - **Flash-Loan Router (`flash-loan-router` v1):** lends `USDX` within a single transaction to a callback receiver contract and verifies repayment plus integer fee before the transaction finishes.
12. Contract versions are kept side by side (e.g., `v1`, `v2`), never overwritten, so historical replays always remain runnable.

### Exploit and patch harness

13. An exploit is a module exporting a deterministic setup, transaction script, and the target contract version and invariant name.
14. The harness runs an exploit from its fixed setup and passes it if and only if the targeted declared invariant fails afterward.
15. A patch names the exploit it fixes. The harness passes a patch if, against the patched contract version, the exploit no longer breaks any invariant and all normal-use tests pass.
16. Normal runs, exploit runs, and patch runs all produce JSON traces loadable offline by the browser UI.
17. Adding a new contract, exploit, or patch only adds new files and a registry entry, without modifying engine code.

### Incident Museum (browser UI)

18. `index.html` opens cleanly offline (and via static HTTP server) with modular UI components and clear mount points.
19. **Vault Dashboard:** lists registered contracts, versions, multi-token balances, and Safety Invariant status.
20. **Transaction Replay:** steps forward and back through any recorded JSON trace and renders clear human-readable multi-token balance diffs per step.
21. **Before/After Toggle:** compares two versions of a contract side-by-side on the same transaction script (in v1, demonstrated with a clean sample normal-use / baseline comparison fixture so zero fake bugs are planted; real Break & Patch traces plug into the exact same schema in M2+).
22. **Evolution Timeline:** lists contract versions, exploits, and patches in chronological order.

### Milestone 3 additions

23. Patched (v2) contracts that issue a receipt token (vault shares, LP shares, voting tokens) scope it to the deploying address, so balances from one deployment are never accepted by another deployment of the same contract.
24. Patched contracts keep every tracked total exact. A call that would push a total past `Number.MAX_SAFE_INTEGER`, or that takes a non-safe-integer amount, reverts. Contract storage stays JSON-serializable (no raw BigInt left in storage).
25. A contract does not accept deposits whose sender is the contract itself.
26. The engine gains a deterministic clock: block height and timestamp, `chain.advance(seconds)`, and `ctx.now` and `ctx.block` inside contract calls. All M1 and M2 checks keep passing.
27. The Incident Museum gets plain-English narratives for every incident, a static agent bundle (`incidents.json`, `llms.txt`), a redesigned UI for first-time visitors, and a documented, deterministic `window.breachLab` API with semantic data-* and ARIA hooks for browser agents.

## Milestones

### Milestone 1: Playable v1 loop

Goal: Deliver the complete Build -> Break -> Patch engine, both composable starter contracts (`share-vault` + `flash-loan-router`), exploit/patch harness, sample offline traces, and all four Incident Museum browser views — decomposed into **many small, independent, parallelizable tasks** (roughly 10–12 bite-sized tasks) with clear file ownership so many contributors can work at once.

Budget: $6.00 (approved cap).

### Milestone 2: First Breaches, Composable DeFi Expansion & Case-Study Museum

Goal: Turn Breach Lab into a living onchain security case study by launching the first natural Break -> Patch bounties on v1 contracts, expanding the chain with four composable DeFi protocols, upgrading the Incident Museum for multi-incident exploration, and commissioning project branding artwork.

Budget: $18.00 total approved cap ($16.00 in m2.yaml + $2.00 project avatar/cover imagery), funded wave-by-wave as open bounties (`mode: bounty`).

#### M2 Tracks & Requirements
- **Track A — First Live Break & Patch Cycle (no planted bugs, no hints):**
  - Open exploit bounty against `flash-loan-router` v1: contributor submits an exploit module verified via `runExploit` breaking any declared Safety Invariant (reward ~$2.00).
  - Follow-up patch bounty for `flash-loan-router` v2 (blocked by the verified exploit): contributor ships `v2.mjs` verified via `runPatch` plus updated Museum replay comparison (reward ~$1.25).
  - Open exploit bounty against `share-vault` v1: contributor submits an exploit module verified via `runExploit` breaking any declared Safety Invariant or cross-contract interaction with `flash-loan-router` (reward ~$2.00).
- **Track B — Composable DeFi Ecosystem (all honest, natural implementations with Safety Invariants & `normalUse` tests):**
  - **AMM Swap (`amm-swap` v1):** constant-product `USDX` <-> `GOLDX` liquidity pool with LP shares, swap fees, and reserve/k-value invariants.
  - **Price Oracle (`price-oracle` v1):** deterministic onchain price oracle reading spot exchange rate from `amm-swap`, with staleness/validity invariants.
  - **Lending Pool (`lending-pool` v1):** deposit `GOLDX` collateral, borrow `USDX` priced via `price-oracle`, repay, and liquidate undercollateralized positions, with solvency/collateralization invariants.
  - **Governance Treasury (`governance-treasury` v1):** token-weighted proposal and voting treasury holding `USDX`, with quorum/execution invariants.
  - **Cross-Protocol Break Bounty (Wave 2 of M2):** higher-reward open exploit bounty (~$3.00) targeting any multi-contract interaction across the live DeFi suite (`flash-loan-router`, `amm-swap`, `price-oracle`, `lending-pool`, `governance-treasury`).
- **Track C — Interactive Case-Study Museum & Branding:**
  - **Museum Incident Switcher & Post-Mortem Cards:** upgrade the browser UI so visitors can switch between multiple recorded traces, inspect Before/After breach comparisons, and read structured plain-English incident summaries.
  - **Project Avatar & Cover Artwork:** two dedicated branding tasks ($1.00 avatar + $1.00 cover) via Workparty project imagery.

### Milestone 3: Patch the M2 breaches, engine clock with time-aware DeFi, and a museum for humans and agents

Goal: Close the exploits found in M2 with verified v2 patches, add a deterministic clock to the engine with two time-aware contracts and a break bounty against them, and redesign the Incident Museum so first-time visitors understand it and browser agents can drive it. All code is zero-dependency, browser-compatible ESM. v1 contracts stay unchanged and all M1/M2 checks keep passing.

Budget: $9.75 (approved cap), 10 open bounties (`mode: bounty`).

- **Track A — Patch M2 exploits ($2.75):**
  - `patch-share-vault-v2` ($0.90): share-vault v2 plus a patch module closing `exploits/break-share-vault-v1.mjs`, the shared global `vSHARE` token and self-deposit.
  - `patch-lending-pool-v2` ($0.95): lending-pool v2 plus a patch module closing `exploits/break-defi-suite-v1.mjs` with exact safe-integer accounting.
  - `patch-amm-governance-v2` ($0.90): amm-swap v2 (exact k, scoped LP token) and governance-treasury v2 (scoped voting token).
- **Track B — Engine clock and time-travel DeFi ($3.25):**
  - `engine-clock` ($0.65): deterministic block height and timestamp (requirement 26).
  - `twap-oracle-v2` ($0.70, after engine-clock): time-weighted average price oracle over amm-swap observations.
  - `timelock-vault-v1` ($0.70, after engine-clock): vault with queued, delay-enforced withdrawals.
  - `break-time-suite-v1` ($1.20, after both): fair-play counterexample breaking a declared invariant of the time-aware contracts, with no bug hints in the spec.
- **Track C — Human-friendly, agent-native museum ($3.75):**
  - `museum-narratives` ($0.75): `src/data/narratives.mjs` (title, TL;DR, what went wrong, how v2 fixed it, per-step captions, reserves-vs-liabilities numbers) and `scripts/export-agent-bundle.mjs` writing `incidents.json` and `llms.txt`.
  - `museum-redesign-ui` ($1.75, after narratives): new layout in Breach Lab colors (#0b0e0c, #00e68a, #e8232a): hero and stats bar, incident cards with PATCHED/OPEN/BASELINE badges, a story stepper with narration and reserves-vs-liabilities bars, a v1 vs v2 comparison, a root cause and fix panel, and a raw trace drawer.
  - `museum-agent-sandbox` ($1.25, after redesign): a "Try It Yourself" sandbox (preset flows and a custom transaction runner on v1 vs v2) and the `window.breachLab` API (listIncidents, selectIncident, step, setMode, getState, runCustom).

### Milestone 4+: Continuous Security Arms Race

Goal: Ongoing cross-protocol exploits, hardening upgrades (reentrancy guards, timelocks, invariant fuzzers), new financial primitives, and rich visual post-mortem case studies.

Budget: unfunded (to be funded incrementally by maintainer).

## Open questions

- Assumption (used by the M1 plan): engine modules live in `src/engine/` (state, registry, trace, invariants, chain), and each Museum view is its own module under `src/page/`, mounted by `index.html` and `src/main.mjs`.
- Assumption: amounts are JavaScript safe integers (Number), not BigInt, so traces are plain JSON. M2 showed that totals can drift past 2^53. M3 v2 patches keep totals exact and revert past `Number.MAX_SAFE_INTEGER` (requirement 24). BigInt may be used inside a call, but not left in storage.
- Assumption: contracts move funds only through a ctx object (sender, self, storage, balanceOf, transfer, pull, mint, burn, call), as described in the engine-chain item.
- Assumption: contracts live at `src/contracts/<name>/<version>.mjs`, exploits at `exploits/<id>.mjs`, patches as new contract versions plus a patch module at `patches/<id>.mjs` that names its exploit, and sample traces at `traces/`.
- Assumption: the UI loads sample traces through JS modules (not fetch), so it also works from file://.
- Assumption (M3): the naming of scoped receipt tokens is left to each v2 implementation. The checks only test that one deployment refuses another deployment's tokens.
- Assumption (M3): `patch-amm-governance-v2` has no recorded exploit to replay, so its check tests exact large-reserve math and token scoping directly, with no patch module.
- Decided: exploit and patch hunts use bounty mode (many hunters compete).
