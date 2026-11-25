# Reactive402 status

## Dashboard remake

The five merchant views use the shadcn `dashboard-01` shell and selected Radix primitives in the existing Vite workspace. The web package pins Tailwind and its Vite plugin at 4.3.5. The shadcn CLI was run at 4.23.0 through pnpm. The repository keeps one pnpm lockfile.

The overview and withdrawal form use actual vault reservations for free-balance calculations. Coordinator amounts remain estimates. The simulation and local Hardhat entry points use the same shell with distinct environment labels.

### Local verification

- Frozen pnpm install, typecheck, build, Knip, and duplication report passed.
- ESLint and Solidity lint passed. The separate Solhint run used `--disc` to skip its remote version check and reported 61 warnings and zero errors.
- Vitest passed 51 tests, including 14 dashboard component tests. Hardhat passed 45 tests.
- Playwright passed all six tests, including the local Hardhat settlement flow and keyboard navigation through the mobile drawer. Desktop and 390 px screenshots were reviewed and are available in the Playwright output directory.
- `pnpm verify` stopped at the pre-existing Prettier finding in `docs/references/README.md`. Changed files passed formatting, and the other gates were run individually.

### Graphite palette and select controls

The dashboard now uses the reference site's graphite and gray colors. The simulation, withdrawal, and policy selects share a native control with a 12 px chevron inset. The web build, all 14 dashboard component tests, all six Playwright tests, web ESLint, and Knip passed locally after the update.

### Handoff

This work has local deterministic evidence. Hosted CI and public testnet verification were not run for this change.

## Testnet deployment

The contracts package provides a Hardhat Ignition command for the Lasna coordinator and the three Sepolia routers. The default invocation is a read-only preflight. Broadcasting uses the funded operator key and an explicit release ID. Keep the per-chain journals to resume deployment and use the completed contract manifest for manual funding and vault onboarding. [Testnet wallet and deployment runbook](testnet-wallet-runbook.md)

Local verification passed the frozen install, contract build and typecheck, 46 Hardhat tests, and nine payment-service tests. The Ignition integration used four local chains to verify preflight, partial deployment recovery, same-release replay, and fresh addresses for a new release.

The testnet setup task reports wallet and funding status by default. Explicit flags create missing Foundry wallets and top up test gas. A local RPC fixture verified 14 initial transfers and zero transfers on rerun. Circle faucet claims remain a manual step.

The first public deployment attempt stopped when Lasna rejected a zero priority fee. Lasna Ignition configuration now sets a 1 wei tip, verified in the local deployment test. The `testnet-001` retry deployed the Lasna coordinator and all three Sepolia routers. The four deployment receipts are recorded in `packages/contracts/ignition/deployments/testnet-001/contracts.json`.

## Testnet dashboard onboarding

The dashboard serves the simulation at `/` and the manifest-backed `testnet-001` dashboard at `/testnet`. An injected wallet signs on the destination chain for vault operations and on Lasna for registration and Sweep configuration. The dashboard reads router vaults before registration. The services use Lasna's authenticated registry and verified local token signing domains for payment options. The merchant API and facilitator run on loopback with locally supplied sponsor credentials. This release uses direct USDC transfers from owner wallets for deposits, so each deposit takes one transaction. [Testnet onboarding and purchase runbook](testnet-wallet-runbook.md#7-open-the-testnet-dashboard)

- Local PASS on changes based on `5e801e0` with Node 24.22.1 and pnpm 11.25.0. `pnpm test` passed 54 Vitest and 46 Hardhat tests. `pnpm test:e2e` passed seven Chromium tests. The empty-registry browser test signed all 13 setup transactions through an injected local wallet, checked network rejection, pre-funded vault balances, confirmed receipts before authenticated readiness, and both fee-debt repayment paths. The Hardhat threshold purchase verified 10.000000 USDC on the source and 9.950000 USDC on the preferred chain from local receipts. The browser report is `playwright-report/index.html`.
- Public testnet read-only PASS on `testnet-001`. Chromium displayed all three manifest routes and the Lasna reserve. RPC reads confirmed a paused coordinator, zero registered chains, six uncreated vaults, nonzero fee reserves and zero provider debt across all four contracts, and canonical `USDC` version `2` signing domains on the three payment chains. The merchant wallet held 20 USDC on Unichain and the maker wallet held 20 USDC on Base.
- Public testnet signed onboarding and T01–T10 remain NOT RUN. The first live checkpoint requires the admitted Merchant and Maker browser wallets. The purchase also needs the disposable buyer and facilitator sponsor. Hosted CI was not run.

### Lasna wallet compatibility

Lasna wallet actions estimate the exact call and pass the gas limit, the larger of the quoted tip and 1 wei, and twice the latest base fee plus the tip. The adapter checks the active wallet account and chain before signing. The local dashboard can use optional private HTTPS RPC URLs from the ignored root `.env`, with public defaults. Brave can use a dedicated loopback RPC that reports unavailable percentile history when Lasna returns empty reward rows, allowing Brave to use its latest-block fee lookup. [Brave setup](testnet-wallet-runbook.md#7-open-the-testnet-dashboard)

- Local PASS based on `baa6747`. Vitest passed 56 tests and the targeted Playwright Chromium suite passed 2 tests. The browser regression checks the exact estimate and explicit signing fields, and records zero signing requests on estimate failure. The loopback RPC tests cover Brave's fallback response and signed transaction relay. The web build, typecheck and changed-file ESLint passed.
- Public testnet preflight PASS on `testnet-001`. The registry was empty, the Operator held `0.432246699996322467` lREACT, the exact registration estimated at 176,332 gas, and the Unichain merchant vault held 9,990,000 atomic USDC. The public endpoint returned empty percentile rows, and the loopback endpoint returned Brave's fallback code `-32601`.
- Reactive Lasna reported a `ChainAdmitted` event for Unichain Sepolia and the coordinator moved to `INITIALIZING`. The operator confirmed that the Brave retry succeeded and the dashboard reached the expected `READY` state with a 9.99 USDC coordinator balance. [Registration transaction](https://lasna.reactscan.net/tx/0x54e41eea818db834ac064528beede61bf9c7c577562048f5481a617cff014c99)

## v0.2 migration handoff

The [local migration instructions](v0.2/README.md) and [living research register](v0.2/open-questions.md) track the five-step sprint.

### Step 1 complete · local cutover

Based on `9b0f863`, the lead accepted revision 1 of the [v0.2 semantic interface](v0.2/interface-manifest.json). The [Step 1 handoff](v0.2/step-01-handoff.md) records the local signing domains, shared fixture, verification and remaining baseline formatting failures. The next gated assignment is Step 2, pooled accounting and contracts.

### Step 2 complete · local pool protocol

Implemented the pooled settlement contracts and share register on three local EVMs. Signed fills reproduce the frozen two-merchant accounting fixture, including an LP exit after both committed legs recover. The [Step 2 handoff](v0.2/step-02-handoff.md) records evidence, the fresh deployment command and the Step 3 entry point. Public v0.2 verification remains pending.

### Step 3 complete · policy and services

Merchant-scoped x402 acceptance and the treasury worker run against the deployed local pool. A paid report triggered a strict Sweep, and the completed intent and fees survived a service restart. The [Step 3 handoff](v0.2/step-03-handoff.md) links the demo, verification and economics example. Step 4 covers product surfaces.

### Step 4 complete · product surfaces

The local product connects the public pool, wallet-backed LP and treasury journeys, and an operator console. The browser fixture tested wallet signatures against three local EVMs and captured desktop and narrow layouts. The [Step 4 handoff](v0.2/step-04-handoff.md) records the verified journeys and the Step 5 entry point.

### Step 5 complete · local v0.2 release

The release run verifies wallet-funded recovery, reconciles both token supplies and the share register, and records the deployment, balances and receipts in the browser report. The [release checkpoint](v0.2/step-05-handoff.md) links the scenario evidence and reproduction commands. The [economics comparison](v0.2/economics-comparison.md) holds the funded pilot pending measured demand, comparable execution prices and sustainable operator and LP economics. Hosted CI and v0.2 public testnet evidence remain pending.
