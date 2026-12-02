# Run the local product

Tidepool uses three blockchains on your laptop. Base and Unichain handle payments, and Lasna coordinates settlement. Hardhat runs each chain as a separate process.

## Start the local chains

Use Node 24.22.1 and pnpm 11.25.0. On a fresh checkout, run `pnpm install --frozen-lockfile` from the repository root. Open three terminal tabs in that same directory and run one command in each. Leave all three tabs running.

**Terminal 1 · Base**

```sh
pnpm --filter @reactive402/contracts exec hardhat --network baseLocalV02 node --hostname 127.0.0.1 --port 9545
```

**Terminal 2 · Unichain**

```sh
pnpm --filter @reactive402/contracts exec hardhat --network unichainLocalV02 node --hostname 127.0.0.1 --port 9546
```

**Terminal 3 · Lasna**

```sh
pnpm --filter @reactive402/contracts exec hardhat --network lasnaLocalV02 node --hostname 127.0.0.1 --port 9547
```

When each tab prints `Started HTTP` with its local address, open a fourth terminal in the repository root and deploy the demo contracts.

```sh
pnpm --filter @reactive402/contracts deploy:pooled-local
```

Copy the deployment file path printed at the end. If you restart a chain, run the deployment again and use the new path.

## Start the services and frontend

Continue in the fourth terminal at the first `export POOLED_DEPLOYMENT` command in the [local services guide](local-services.md). Use the path you just copied. Follow the setup and service launch steps there, then open one more terminal in the repository root and start Vite with that same path.

```sh
POOLED_DEPLOYMENT=/absolute/path/to/deployment.json pnpm --filter @reactive402/web dev --host 127.0.0.1
```

Open the address printed by Vite to start on Treasury. For the liquidity flow, open `/pools`. Browse the pool without a wallet. Open the pool detail and connect an admitted local wallet to fund a deposit. Use `/liquidity` to review the request, credited shares, or a redemption. The amount comes from that wallet's USDC balance. An operator closes and prices the share epoch before a queued deposit becomes a credited position. Fresh local setup funds the second provider and first merchant wallets with 20 Base USDC each for deposits.

The manifest lists the demo addresses under `providers`, `merchants` and `operator`. Use the corresponding disposable local accounts from the Hardhat nodes in an isolated wallet profile. Base, Unichain and Lasna use chain IDs 31337, 31338 and 31339, with loopback RPC ports 9545, 9546 and 9547.

On `/treasury`, a registered merchant can sign payment chain settings and review a Sweep mandate. Submitting a mandate is a coordinator-chain transaction. Publishing its treasury preferences is a second wallet signature against that confirmed revision. The merchant can retry publication after a delay. Follow intent links to inspect balances, terms and the two origin legs.

On `/operator/v02`, connect the deployment's operator wallet to review incidents, reserve balances and protocol operations. Inspect a committed intent to request a recorded redelivery, ask the origins to report their status or retry a local payout to the bound recipient. Each action shows its own chain receipt and the settlement view advances as authenticated evidence arrives.

The local bridge accompanies the Vite development server. The built client also requires the same deployment, treasury, payment configuration and read-only RPC endpoints. This demonstration uses the local callback relay and three Hardhat EVMs.

## Browser evidence

```sh
pnpm exec playwright test e2e/pooled-product.spec.ts --workers=1
```

The browser fixture provisions a fresh deployment, supplies test assets and launches the normal local entry points. The fixture uses RPC ports 19545–19547 and service ports 18301–18303 so it can run alongside the local demo. Playwright attaches desktop and narrow-screen views to its HTML report.
