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

Public funding preflight uses `setup:testnet --profile v0.2` with Lasna, Base Sepolia and Unichain Sepolia. It reports funding gaps for the 50 USDC Base-to-Unichain example. Maker is the liquidity provider.

Operator setup now runs one selected Ignition transaction at a time. Preflight verifies the chain and creation evidence, and broadcast uses the Hardhat Operator keystore. The [v0.2 testnet operator runbook](v0.2/testnet-operator.md) lists the steps, reserve inputs, verification and receipt recovery. Read-only `verify-pool` checks configuration and authenticates each of four vault snapshots against canonical payment-chain logs.

Local verification passed 58 Vitest, 64 Hardhat and 8 Playwright tests. The [pooled operator integration tests](../packages/contracts/test/pooled-testnet-deploy.ts) cover fresh deployment, adoption without new creations, one transaction per broadcast, receipt recovery, chain and signer mismatches, and authenticated snapshots for four vaults with distinct balances. ABI regeneration produced the tracked interfaces.

Public testnet preflight passed for `pooled-testnet-001 --step register-pool`. All six [creation receipts](evidence/pooled-testnet-001-creations.json) matched their constructor inputs and on-chain identities. The Base and Unichain routers share an address, as do the pool vaults, with different receipts on each chain. Lasna estimated 49,140 gas at 100 gwei per gas and the Operator held 0.699224499987479424 lREACT. No setup transaction was broadcast. The next guided operator action is the `register-pool` broadcast. Live setup and snapshots are pending. The Base merchant vault preflight follows completed operator setup.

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

## Permissionless pooled onboarding

The revised router derives a merchant identity from the deployment and wallet, creates one canonical custody vault per payment chain for that identity, and lets the wallet withdraw free USDC. Signed x402 settings can publish any chain where that wallet has a confirmed factory vault. The worker watches canonical router creation evidence and the current Lasna mandate and preferences. An eligible Sweep starts only with available capacity and a funded callback budget. Creation and ordinary factory vault outflows add no Reactive subscription work.

Any wallet can queue a fully funded canonical USDC deposit. Each payment chain seals at most five deposits per epoch, and unaccepted deposits return to the tail of the queue. Share minimums, per-chain capacity, and concentration checks apply when pricing the batch. The browser presents the wallet, chain, effect and estimated gas before merchant and LP transactions.

### Local verification

- Hardhat passed 65 tests. The new contract cases covered stale and forged evidence, duplicate enrollment, exhausted reserves, both receipts for one committed Sweep, and recovery after the merchant revoked its mandate and funding became unavailable. A five-deposit barrier was accepted in a system relay with a 750,000-gas limit.
- The new Chromium journey used two wallets absent from the deployment manifest. The merchant opened a vault, received a paid x402 purchase and withdrew free USDC before enrollment. The LP deposited and verified 10 credited shares on local Lasna. Callback debt blocked enrollment until cleared. Both origin receipts then confirmed payment for one committed match. The existing pooled browser regression also passed. [Local receipt evidence](evidence/pooled-permissionless-local.json)
- Vitest passed 58 tests. Typecheck, application builds, ESLint, formatting, and Knip passed. The local relay rebuilt authentication after restart without processing factory merchant token transfers as subscribed events.

### Public testnet

The `pooled-testnet-002` setup is implemented as a separate Ignition release. The read-only preflight revalidated the six historical `pooled-testnet-001` creation receipts and verified Circle’s USDC signing domains on Base Sepolia and Unichain Sepolia. The Lasna Operator held 0.699224499987479424 lREACT. The coordinator quote was 0.6891863 lREACT, and the share register’s runtime code deposit alone would cost another 0.21934 lREACT. The shortfall is at least 0.209301800012520576 lREACT before share-register creation overhead, pool setup and the three provider reserves. Public broadcast, manifest export and signed acceptance are pending funding. [Operator runbook](v0.2/testnet-operator.md) · [Service setup](v0.2/local-services.md#run-the-services-against-pooled-testnet-002)

After faucet funding, the operator confirmed the new coordinator and share register on Lasna, both routers and pool vaults, and the Lasna pool registration, route registrations and share limits. Lasna Ignition now quotes a maximum fee with 10% headroom and checks the signed transaction against the RPC’s 1 lREACT fee cap. The interactive `--step operator-setup --broadcast` runner verifies confirmed receipts before offering the next transaction, asks for explicit approval, and exports the manifest after authenticating the four initial snapshots. [Operator runbook](v0.2/testnet-operator.md)

Live setup confirmed all 25 operator steps and four paired origin/Lasna snapshots. The runner exported `reports/v02/pooled-testnet-002/deployment.json`. During merchant onboarding, the tester read the `Merchant` and `wallet` identifiers as two wallet addresses. Clarify that `Merchant ID` is derived from the wallet and deployment, and the wallet controls the vault. No UI change was made during the run.

Merchant onboarding feedback for follow-up: guide the user from choosing a payment chain through the wallet network switch and vault creation. Clarify that one vault is enough to start and additional vaults enable acceptance on additional chains. After creation, show the next action for publishing acceptance and explain when a service is unavailable. The tester confirmed creation of the Base Sepolia merchant vault while the acceptance service was unavailable.

Read architecture feedback for follow-up: consider using the existing direct RPC readers with TanStack Query so vault balances, share balances and other current contract state remain visible when the treasury worker is offline. The worker currently builds the combined treasury view, maintains durable event history and evaluates and submits automated Sweeps.

Automation architecture question for follow-up: revisit why v0.2 relies on a separate off-chain worker to poll receipts and initiate Sweeps when Reactive Omni is the intended on-chain automation layer. Identify which triggers or policy checks genuinely require off-chain work and which Reactive can own. The tester will review this separately.

Acceptance feedback for follow-up: reassess the fixed 24-hour lifetime on the merchant's signed payment configuration. The tester found the recurring signature redundant. If expiry remains, make the impact on new payments and the renewal action clear in the review.

Liquidity navigation feedback for follow-up: the tester looked for deposits in My liquidity. The form lives on the pool detail page. Make that path clear from an empty position and show a way to recover when the worker's inventory view is unavailable.

Epoch operation feedback for follow-up: revisit why an operator must close and price share epochs manually. Consider what can trigger closure and pricing automatically while preserving both chains' authenticated deposit snapshots and the operator recovery path.

Receipt UX feedback for follow-up: link every transaction hash to its chain's explorer. In the settlement detail, show the actual source debit, destination payout, and later fee allocation as distinct receipts. For the first public pooled Sweep, the source card showed the newer fee-allocation receipt instead of the debit that transferred the merchant's USDC.

### First public pooled Sweep confirmed

On November 25, 2026, `pooled-testnet-002` accepted a 0.01 USDC x402 report purchase into a wallet-created Base Sepolia merchant vault. The HTTP response was 200. The successful settlement receipt showed the canonical USDC transfer of 10,000 atomic units and 102,820 gas used by the sponsor. [Purchase receipt](https://sepolia.basescan.org/tx/0xd896af69e9e0b07b3c1ed06260ef7965bb44703d53f64165cc6314ab59ef579a)

An independent LP queued 10 USDC on each payment chain. After the first epoch applied, a direct read of `shares(address)` on Lasna returned 20,000,000 atomic shares for the LP. [Base deposit](https://sepolia.basescan.org/tx/0xaa60da87eaf0444c8edf5e16cda483eb2d113b0597499c1839917217c4cd7d46) · [Unichain deposit](https://sepolia.uniscan.xyz/tx/0xb2a333b65361a9b6e808e83d6570ee785462c5a0377ac2c9a851301aa255ae13) · [Lasna epoch applied](https://lasna.reactscan.net/tx/0x772ab6235eb39323c62fefd76b3b54104435193599636dde5be5c8fcd2882d62)

The worker opened match `0x505b25274dcaef012406fb163e30db88b8afd8ac93cbbb784dae6369bb8c9545` under merchant mandate revision 1. Lasna recorded `COMMIT` and finalized the match after both payout reports and source allocation. The Base merchant vault sent 10,000 atomic USDC to the Base pool. The Unichain pool sent 9,970 atomic USDC to the merchant wallet. Source allocation recorded 10 atomic USDC for the operator and 20 for the pool. [Lasna commit](https://lasna.reactscan.net/tx/0x2810685ecf97a8b692c55270bee9a11cd3ef4fa03bcedcffc84837105a3a445b) · [Base debit](https://sepolia.basescan.org/tx/0x1bc48913d58bd20bb8a4a63e11131bf739b366f75263a21d88e14d9e1b83d01a) · [Unichain payout](https://sepolia.uniscan.xyz/tx/0xaadc198cba4af67a39128898eec406290cf6a800c31bb1cb391cb9df4f2c98df) · [Base allocation](https://sepolia.basescan.org/tx/0x8ca2e49735bd7eac2468163cb4c4f688056874ab1a106262d470f00be1e69ce5) · [Lasna finalization](https://lasna.reactscan.net/tx/0x332d8cce5ed0b6430dbb062db07f7535623201d7ff135525e94413a4aa19f222)

## Tidepool frontend handoff and public-release review

November 26, 2026. The web app now opens Treasury at the root and redirects the old testnet entry to Treasury. The pooled launchers and buyer use the v0.2 flow. Historical evidence retains the deployed identifiers. Solidity contracts and signing domains are unchanged. The [frontend handoff](v0.2/frontend-handoff.md) and [walkthrough](v0.2/testnet-walkthrough.md) cover merchant, LP and operator journeys. The next-iteration agent demo has acceptance criteria in the handoff.

The [fee report](evidence/pooled-testnet-002-costs.md) reconciles the walkthrough and records its coverage. The [public-release review](v0.2/public-release.md) documents the Git audit and outstanding hosted gateway, persistent backend and preview checks. Local verification passed 42 Vitest checks, 65 Hardhat tests and four Playwright journeys. Browser fixtures use dedicated service ports so running the tests alongside the testnet services preserves their state.

## GitHub Actions verification

The `pnpm verify` step now allows 4 GiB of Node old-space heap. ESLint exhausted the hosted runner's default heap during the previous `main` run. [Previous hosted failure](https://github.com/nicky-ru/tidepool/actions/runs/45657749404)

Hosted verification passed on `a8e2c27` in 5 minutes 11 seconds. The Ubuntu job passed 42 Vitest tests, 65 Hardhat tests, all four Chromium tests, and the generated-interface drift check. [Passing GitHub Actions run](https://github.com/nicky-ru/tidepool/actions/runs/45659063591)

## Autonomous agent treasury setup

The [agent setup runbook](v0.2/agent-setup.md) covers discovery, sponsored x402 checkout, headless wallet execution and resuming the same job. The dedicated local three-chain journey paid 10,000 atomic USDC, confirmed a wallet-owned vault and Sweep mandate, repeated the client with its original journal, verified LP share credit, and retrieved the source debit, destination payout and fee allocation for completed match `0x9ead4f691c4e535ac99202469ecf39b3d320395229748d5bc9decbe6a84fc11a`. Public HTTPS checkout, public testnet agent execution and independent-client portability still require separate verification.

## Treasury onboarding and first payment

Treasury guides a merchant through choosing a checkout chain, opening a wallet-owned vault and signing payment settings. The report link becomes available after the current settings advertise a payment option. Recent payments show successful x402 report purchases with the credited vault and a transaction reference. Receipt links remain usable after payment settings expire.

Local verification in an isolated Treasury snapshot passed 43 Vitest tests, the merchant and contracts typechecks, and five Chromium cases across two runs. The 1440 px and 390 px merchant journeys each paid an actual report on the local EVMs and confirmed that the receipt matched the credited vault and transaction after refresh. The journeys also exercised failed vault reads, wrong-network setup, rejected signatures, saved settings awaiting advertisement, expiry and account changes. The web build, changed-file ESLint and changed-file formatting passed. Hosted CI and public testnet verification are pending for this change.

Local verification passed `pnpm test:agent` and `pnpm verify`, including 54 Vitest checks, 65 contract tests and five browser tests. The browser run used separate service and RPC ports alongside ongoing UI work.

## Vault-first Treasury

Treasury starts with Vaults, Rebalancing, and Withdraw funds. Each open vault links to its own payment settings. The add-vault flow shows the confirmed vault and its configuration link. Rebalancing and withdrawals have dedicated pages. Withdrawals show available and reserved USDC and the receiving wallet before transaction review.

The web app uses a shared native select with an inset caret. Rebalancing fields explain the source and destination, transfer limits, fee cap, and how long a rule can start new transfers.

Local verification passed six Chromium tests, including the vault-first journeys at 1440 px and 390 px and the pooled-product regression. Web typechecking, changed-file ESLint, and formatting passed.

## Payment receipt service labels

Treasury receipts show the service for merchant report purchases and paid agent treasury setups. The setup fee appears in the receiving merchant’s payment history. The receipt page omits the service row when the label is unavailable.

Local verification passed 55 Vitest tests, both merchant browser journeys, and the paid agent setup journey.

## Direct pool and liquidity reads

Pools and pool detail read inventory directly from each payment chain. A failed RPC affects that chain’s row. Pool fee history still uses the treasury worker. LP deposits and withdrawal reviews use verified, block-pinned contract reads and check current terms again before requesting a wallet signature.

A read-only browser check displayed 10.009990 USDC on Base Sepolia and 9.990030 USDC on Unichain Sepolia with the testnet treasury endpoint still returning `503 indexing`. The Pools list made no treasury worker requests.

Six local Chromium tests passed. The pooled journey confirmed that a worker outage leaves LP review usable, an unavailable Unichain RPC leaves Base inventory visible, and an RPC outage after review blocks the wallet transaction. An unrelated pause observation timed out once and passed on rerun.

## Maker position and fee earnings

My liquidity shows the maker’s percentage of total pool liquidity and accepts a percentage of the available position in withdrawal requests. Estimated fee earnings use on-chain fee history and the maker’s ownership in each pricing interval. The fees accrue inside the position.

Two local attribution tests passed. Local Chromium covered the 1440 px and 390 px pooled journeys, plus fee accrual after a Sweep and a 50% withdrawal review. A read-only public testnet browser check showed a 100% pool position and 0.00002 USDC in estimated fees.
