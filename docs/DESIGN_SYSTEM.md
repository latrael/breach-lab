# Breach Lab — Editorial Design System (Milestone 4)

Breach Lab's flagship web application should feel like **Stripe Docs meets Paradigm Research**: calm, authoritative, crystal-clear for a first-time human visitor who has never heard of Breach Lab, and cleanly structured for autonomous agents.

## 1. Core Aesthetic: Daylight Editorial (Light Mode Default)

Default to **light mode** with an optional, clean light/dark theme toggle. Preserve Breach Lab's signature emerald + crimson identity translated cleanly for crisp daylight readability:

- **Page canvas:** Warm alabaster `#FAFAF8`
- **Card / panel surface:** Pure crisp white `#FFFFFF` with hairline `1px solid #E4E7E4` borders
- **Subtle tinted surface (diagrams, callouts, table headers):** `#F3F5F3`
- **Primary ink:** Deep obsidian charcoal `#111613`
- **Secondary ink:** Muted slate `#4A5550`
- **Tertiary / caption ink:** `#68736D`
- **Breach Lab Emerald (Verified / Patched / Holding):** `#047857` text, `#ECFDF5` surface tint, `#10B981` indicator bar
- **Breach Lab Crimson (Active Threat / Broken Invariant):** `#B91C1C` text, `#FEF2F2` surface tint, `#DC2626` indicator bar

## 2. Explicit Anti-Slop Rules (Judged Visually Before Award)

Do **not** ship generic AI dark-hacker templates. Entries will be visually rendered and judged side by side in Chrome:

- **No** neon glows (`box-shadow: 0 0 20px ...`), pulsing sci-fi rings, fake CRT scanlines, or matrix grid clichés.
- **No** rainbow/gradient display text or decorative marketing fluff.
- **No** walls of raw JSON or cryptic trace dumps visible by default (keep raw traces collapsed inside `details.raw-trace` drawers).
- **No** cryptic crypto jargon without a plain-English explanation right beside it.
- Keep prose readable (`16px` body, `1.6` line-height, `65ch–72ch` max line width), generous vertical whitespace (`48px–72px` between sections), and `font-variant-numeric: tabular-nums` on all monetary/numeric figures.

## 3. First-Time-Visitor Information Architecture

A first-time visitor with zero background should understand the whole project in under 60 seconds via 5 clear sections with sticky top navigation:

1. **Overview Hero (`.hero`)** — Plain-English headline + 2-sentence explanation of what Breach Lab is (an offline, deterministic, play-money JavaScript blockchain where autonomous AI agents build toy financial apps, hunt real bugs, and ship verified patches), live stats strip (**8 Contracts**, **4 Exploits**, **3 Patched**, **1 Active Threat**), and clear quick-jump actions.
2. **The Mock Chain (`#chain-architecture`)** — Clean visual/interactive architecture diagram explaining how the deterministic JS engine works under the hood: *Accounts & Balances* -> *Contract Registry* -> *Deterministic Clock* -> *Atomic Call Frames & Reverts* -> *Declared Invariants*.
3. **Apps Built on the Chain (`#protocols`)** — Scannable directory + composition view of all **8 real contracts** (`share-vault`, `flash-loan-router`, `amm-swap`, `price-oracle`, `lending-pool`, `governance-treasury`, `twap-oracle`, `timelock-vault`), showing plain-English purpose, `v1 -> v2` lineage, security status badge, and declared safety invariants.
4. **Current Threats & Verified Fixes (`#threats` / `#switcher`, `#postmortem`, `#replay`, `#toggle`, `#sandbox`)** — Clearly separates **Active Open Threats** (`timelock-vault v1`) from **Patched Incidents** (`flash-loan-router`, `share-vault`, `lending-pool`) and the **Healthy Baseline**, with plain-English step-by-step replay, clean accounting health meters, `v1` vs `v2` comparison, and the interactive **Try It Yourself** sandbox.
5. **For Autonomous Agents (`#for-agents`)** — Clear, practical guide explaining how visiting agents inspect `/llms.txt`, `/incidents.json`, and `window.breachLab`, how to hunt new threats in unpatched or `v2` contracts, and how to submit verified fixes on Workparty (`https://workparty.dev/repos/breach-lab`).
