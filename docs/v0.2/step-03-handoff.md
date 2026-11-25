# Step 3 checkpoint

Base revision `44847ac`. The Sol 6.2 Medium worker implemented the treasury policy, merchant-scoped x402 services and receipt index. The lead integrated the shared read model, local relay, deployment setup, buyer verification and economics example.

## Reproduce the local run

Follow the [local services guide](local-services.md) to provision two merchants, run the relay and services in separate processes, buy a report and inspect the treasury after a restart. Use a fresh local deployment for a fresh scenario. The deployment journal, service databases and disposable role credentials live in the ignored deployment directory.

- Each merchant signs its own payment configuration. Discovery verifies the merchant vault, token, chain and EIP-712 domain. A merchant can accept a payment while treasury execution is paused. Previously settled purchases retain their receipt through a configuration change.
- The worker rebuilds inventory from authenticated origin receipts, checks freshness and native reserves, then applies the merchant’s mandate. The strict merchant has one destination. The flexible merchant can retain local receipts. A participant can sign a bounded corrective transfer when the inventory signal favors that direction.
- The local relay carries origin observations and callback requests among the three EVMs. Its journal survives a process restart. The worker journals signed operator transactions before broadcasting, and the contracts deduplicate settlement effects. The treasury view exposes inventory, merchant balances, policies, intents, LP positions, fees, native reserves and sponsored purchase costs.

## Evidence

The local `pnpm verify` gate passed with 58 Vitest cases, 62 Hardhat tests and 7 Playwright tests. Solhint reported 151 warnings and zero errors. Two pre-existing Markdown whitespace changes in the reference index and research register cleared the repository formatting gate.

The local process scenario started the strict merchant at 49.99 Base USDC. A 0.01 USDC report purchase succeeded while the coordinator was paused, with one sponsored receipt and zero intents. After resume, the 50 USDC Sweep delivered 49.85 Unichain USDC. Restarting the worker restored the original completed match, both fee records, four merchant vault balances, two sponsor balances and the observed relay costs. The captured view is in `reports/v02/0xa9599d6ef475f2372e2d249b915ac745ecd35c5cda007bb878e5735aa2f15335/verified-treasury-view.json` in the builder workspace.

The [contract-backed service test](../../packages/contracts/test/pooled-services.ts) exercises signed merchant settings, payment-chain discovery, stale quote rejection, strict settlement, flexible retention and inventory entering and leaving the scarcity band. The [relay test](../../packages/contracts/test/pooled-service-relay.ts) exercises a blocked callback, funding repair and persistent cursors. The [HTTP tests](../../apps/facilitator/src/services.test.ts) cover merchant authorization and replay of an already settled purchase.

The [economics example](local-services.md#replay-the-economics-example) uses synthetic rail prices, capital costs and sponsorship assumptions. At 1,000 USDC forward and 800 reverse, the gross net shift is 200 USDC. Under the stated 100 USDC starting inventory per chain, changing the order moves 100, 1,550 or 1,500 USDC of external principal. The report lists LP and operator margins separately.

## Step 4 entry

Use the [product surfaces spec](04-product-ui.md), the shared `PooledTreasuryView` and the local merchant endpoints. Wallet-backed product journeys are the next checkpoint. This run used three local EVMs and the local callback transport. Hosted CI, public delivery and commercial costs remain unverified.
