# Run the local product

Start the three EVMs, provision a fresh deployment, and start the local relay, facilitator, merchant API and treasury worker using the [local services guide](local-services.md). From the repository root, point Vite at the same deployment manifest.

```sh
POOLED_DEPLOYMENT=/absolute/path/to/deployment.json pnpm --filter @reactive402/web dev --host 127.0.0.1
```

Open `/pools` at the address printed by Vite. Browse the pool without a wallet. Open the pool detail and connect an admitted local wallet to fund a deposit. Use `/liquidity` to review the request, credited shares, or a redemption. The amount comes from that wallet's USDC balance. An operator closes and prices the share epoch before a queued deposit becomes a credited position. Fresh local setup funds the second provider and first merchant wallets with 20 Base USDC each for deposits.

The manifest lists the demo addresses under `providers`, `merchants` and `operator`. Use the corresponding disposable local accounts from the Hardhat nodes in an isolated wallet profile. Base, Unichain and Lasna use chain IDs 31337, 31338 and 31339, with loopback RPC ports 9545, 9546 and 9547.

On `/treasury`, a registered merchant can sign payment chain settings and review a Sweep mandate. Submitting a mandate is a coordinator-chain transaction. Publishing its treasury preferences is a second wallet signature against that confirmed revision. The merchant can retry publication after a delay. Follow intent links to inspect balances, terms and the two origin legs.

On `/operator/v02`, connect the deployment's operator wallet to review incidents, reserve balances and protocol operations. Inspect a committed intent to request a recorded redelivery, ask the origins to report their status or retry a local payout to the bound recipient. Each action shows its own chain receipt and the settlement view advances as authenticated evidence arrives.

The local bridge accompanies the Vite development server. The built client also requires the same deployment, treasury, payment configuration and read-only RPC endpoints. This demonstration uses the local callback relay and three Hardhat EVMs.

## Browser evidence

```sh
pnpm exec playwright test e2e/pooled-product.spec.ts --workers=1
```

The browser fixture provisions a fresh deployment, supplies test assets and launches the normal local entry points. Keep the local demo stopped when running it so the fixture can bind the local RPC and service ports. Playwright attaches desktop and narrow-screen views to its HTML report.
