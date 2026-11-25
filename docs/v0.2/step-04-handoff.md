# Step 4 checkpoint

Base revision `48603b6`. A fresh Sol 6.2 Medium worker built the participant and operator workspaces. The lead integrated signed merchant endpoint updates, local demo funding and the wallet browser fixture. See the [local product guide](local-product.md) for the normal application entry points.

## Product behavior

- The public pool shows free and reserved inventory and its observation time. An admitted LP reviews the wallet debit and share minimum, submits the approval and deposit separately, and follows the deposit into the share register. The redemption preview uses the free two-chain basket and shows the minimum proceeds on each chain.
- A merchant sees chain buckets for its own vaults, chooses acceptance chains and publishes signed revisions. The on-chain mandate and the published treasury preferences each have their own confirmation. The local config service validates the merchant's signature and rejects conflicting revisions.
- Participant intent pages show terms and both leg states. The operator console links funding and settlement incidents to their pool, chain, contract and last observation. Privileged actions revalidate the wallet and live coordinator binding. Origin receipts and transaction receipts remain visible across refresh.
- The product uses the local v0.2 manifest. Existing v0.1 routes still serve that release and link to the separate pools workspace.

## Verification

Run the [Playwright product scenario](../../e2e/pooled-product.spec.ts) from the local product guide. It starts with a fresh three-chain deployment and calls the ordinary application routes and wallet entry points. The injected test wallet forwards signatures and transactions to disposable Hardhat accounts. The fixture deliberately delays a browser receipt response and temporarily blocks a test-token payout to exercise the UI's pending and recovery states.

- The independent LP supplied 10 Base USDC and reloaded a credited 10-share position. A five-share redemption review displayed minima for Base and Unichain. The merchant supplied 5 USDC from its wallet and earned five shares while its Base merchant vault stayed at 49.99 USDC.
- The merchant signed acceptance on both chains and published a strict destination under its new mandate revision. A paid report succeeded during coordinator pause. A browser connected to the merchant could inspect the ensuing claimable intent from the operator URL while privileged controls stayed gated.
- After resume, the operator requested authenticated origin status, resent the recorded decision and retried the bound transfer. Both legs then reported paid under the original match ID. On the resulting Unichain shortfall, the strict merchant waited and the flexible merchant retained its Base receipts. The simulated missing-receipt and provider-debt cases have separate contract and relay coverage from Steps 2 and 3.
- The HTML report contains desktop and narrow-screen views of the pool, merchant buckets and operator incident. Local traces and test reports are generated beside the checkout.

The full local `pnpm verify` gate passed with 58 Vitest, 62 Hardhat and 8 Playwright tests. Solhint reported 151 warnings and zero errors. Hosted CI and public testnet remain separate verification milestones.

## Step 5 entry

Start with the [integration and release decision spec](05-verification.md). Use the product walkthrough and the prior contract and services evidence to expand the scenario matrix, run the reproducible release gates and compare pooled flow with a standing maker under the same timed demand.
