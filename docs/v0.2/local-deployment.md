# Run the local pooled deployment

Use the repository's pinned Node 24.22.1 and pnpm 11.25.0. Start three independent Hardhat nodes from the repository root, one command per terminal. The network names and ports come from the [local profile](local-profile.json).

```sh
pnpm --filter @reactive402/contracts exec hardhat --network baseLocalV02 node --hostname 127.0.0.1 --port 9545
pnpm --filter @reactive402/contracts exec hardhat --network unichainLocalV02 node --hostname 127.0.0.1 --port 9546
pnpm --filter @reactive402/contracts exec hardhat --network lasnaLocalV02 node --hostname 127.0.0.1 --port 9547
```

In a fourth terminal, run the deployment. Keep the nodes running while using the manifest.

```sh
pnpm --filter @reactive402/contracts deploy:pooled-local
```

Each invocation checks all three chain IDs and local wallet identities before issuing transactions. It creates a fresh random deployment ID, two merchant identities, two merchant vaults on each payment chain, one pool vault per chain, a separate corrective vault on each origin for the first independent LP, and one coordinator-chain share register. The manifest also records the coordinator’s immutable treasury mandate contract. The command prints the path to `reports/v02/<deploymentId>/deployment.json` after registration transactions have mined. A later invocation creates another isolated deployment. Restarting a node discards the chain it held. Start a fresh deployment when resetting nodes.

The deployment uses local wallet index 0 for the operator, 1 and 2 for merchants, and 4 and 5 for independent LPs. The first merchant can also provide liquidity through a separate pool deposit. Index 3 deploys the coordinator so its test callback identity is distinct from contracts created by the operator on the payment chains. Each origin has a six-decimal local USDC fixture. Local transport uses the system recorder and callback proxy, with delivery driven explicitly by the integration harness. A successful registration receipt establishes the registry only. Fresh observations, deposits, share admission and settlement have their own receipts.

The local scenario starts empty. Its per-chain cap is 1,000 USDC, per-chain target is 100 USDC, destination floor is 1 USDC and per-provider cap is 1,000,000,000 atomic share units. These settings exercise the local flows. Pilot pricing and exposure limits require separate measurements.
