# v0.2 testnet operator setup

Use Node 24.22.1 and pnpm 11.25.0. Export the public `OPERATOR` address and the HTTPS URLs in `REACTIVE_RPC`, `BASE_SEPOLIA_RPC`, and `UNICHAIN_RPC`. On `pooled-testnet-002` the Operator owns the corrective vaults by default. The `MAKER` override is only needed to preserve setups created for a separate corrective owner. Merchants and LPs join through the web app. Broadcasts load the funded Operator from Hardhat’s encrypted `TESTNET_OPERATOR_PRIVATE_KEY` configuration. [Wallet and keystore setup](../testnet-wallet-runbook.md#5-configure-the-ignition-signer)

```sh
pnpm --filter @reactive402/contracts deploy:testnet --profile v0.2 \
  --release pooled-testnet-002 --step coordinator
```

Use the same command with the selected step. Preflight reads the deployment receipts and network reference, estimates the transaction, and prints the chain, signer, expected effect and fees. On Base Sepolia and Unichain Sepolia, review the separate L1 data fee estimate. Add `--broadcast` after reviewing the quote to submit the selected transaction. Lasna keeps its 1 wei tip. Automatic fee bumps are disabled.

To complete `pooled-testnet-002` in one terminal session, run the interactive operator setup.

```sh
pnpm --filter @reactive402/contracts deploy:testnet --profile v0.2 \
  --release pooled-testnet-002 --step operator-setup --broadcast
```

The runner checks confirmed receipts and prompts `Broadcast this transaction? [y/N]` only for a new transaction, after showing its quote. If a new reserve step has no configured amount, enter it in ETH or lREACT when prompted. To stop, decline the transaction or leave the reserve amount blank. Rerun the same command to resume. After the last transaction, the runner checks authenticated snapshots and exports the manifest.

## Operator step order

| Order | Step                                                                                                         | Chain                                 |
| ----- | ------------------------------------------------------------------------------------------------------------ | ------------------------------------- |
| 1     | `coordinator`, `share-register`                                                                              | Lasna                                 |
| 2     | `base-router`, `unichain-router`, `base-pool-vault`, `unichain-pool-vault`                                   | Respective payment chain              |
| 3     | `register-pool`, `register-base-route`, `register-unichain-route`, `configure-share-limits`                  | Lasna                                 |
| 4     | `base-corrective-vault`, `unichain-corrective-vault`                                                         | Respective payment chain              |
| 5     | `<base\|unichain>-admit-pool`, `<base\|unichain>-admit-corrective`, `<base\|unichain>-set-corrective-target` | Respective payment chain              |
| 6     | `fund-coordinator-reserve`, `base-fund-router-reserve`, `unichain-fund-router-reserve`                       | Lasna, Base Sepolia, Unichain Sepolia |
| 7     | `bind-<base\|unichain>-pool-vault`, `bind-<base\|unichain>-corrective-vault`                                 | Lasna                                 |
| 8     | `verify-pool` or `export-manifest`                                                                           | All three chains, read-only on-chain  |

Each name in a row is a separate step. The six [pooled-testnet-001 creation receipts](../evidence/pooled-testnet-001-creations.json) remain the record of that immutable deployment. Receipt verification for that release uses its recorded creation input hashes and the deployed contract identities. The new release uses a separate deployment ID and Ignition journal for every chain and step.

The limits are a 1,000 USDC cap and 100 USDC target per chain, a 1,000-share cap per liquidity provider, a 1 USDC inventory floor and a 100 USDC corrective target per payment chain. Set `LASNA_RESERVE_WEI`, `BASE_RESERVE_WEI`, and `UNICHAIN_RESERVE_WEI` to the reviewed native-currency deposit amounts in integer wei. Each reserve preflight shows the deposit separately from transaction fees. Provider deposits service outstanding debt first. The bind steps check the reserve receipts and current funding status, then subscribe to vault activity and request the first snapshots in their own transactions. [Reactive reserve and debt mechanics](https://dev.reactive.network/economy)

Run `export-manifest` after callback delivery. It runs the `verify-pool` checks on the limits, routes, bindings and live reserves. For each vault it verifies the current authenticated Lasna snapshot against the router’s canonical payment-chain event. If a snapshot is pending, check the callback and provider funding before using the protocol’s reconciliation path. On success it writes `reports/v02/pooled-testnet-002/deployment.json` for the web app and services, using deployment block heights from confirmed creation receipts. The exported manifest has empty merchant and LP lists.

## Receipt recovery

Keep the journals under `packages/contracts/ignition/deployments/<release>-<chainId>-<step>/`. Attachment journals use a `-adopt` suffix. Rerunning a completed step verifies and reports its canonical receipt. If a submission is uncertain, the step stops with the journal location. Compare the chain, Operator nonce, target, value and calldata hash in `intent.json` against the Operator’s on-chain transaction record. Preserve the intent and journal while reconciling. If Ignition explicitly requests `track-tx`, use it with the verified transaction hash, matching network, and deployment directory name, then rerun the preflight. Changed inputs also stop the step. [Ignition deployment journals](https://hardhat.org/ignition/docs/guides/deploy) · [Ignition error handling](https://hardhat.org/ignition/docs/explanations/error-handling)

## Participant handoff

Start the web app and services with the exported file in `POOLED_DEPLOYMENT`. [Service configuration](local-services.md#run-the-services-against-pooled-testnet-002) On `/treasury`, connect a merchant wallet with test gas and create a vault on Base Sepolia or Unichain Sepolia. After the receipt confirms, sign and publish that chain’s x402 settings. The merchant can withdraw free USDC and can separately authorize a Sweep with a Lasna mandate. From `/pools`, open the pool detail and connect any wallet with canonical test USDC and test gas, approve the pool vault and queue a deposit. The operator closes and prices the epoch, and the LP verifies the shares on Lasna after both chains apply the allocation.

## Public preflight on 2026-11-25

The `pooled-testnet-002` Lasna coordinator creation estimated 6,891,863 gas at 100 gwei per gas, or 0.6891863 lREACT. The Operator had 0.699224499987479424 lREACT. At that quote, the share register’s runtime code deposit alone costs 0.21934 lREACT, before its creation overhead, pool setup and provider reserve deposits. Full deployment requires more Lasna test gas and values for the three reserve inputs. The Operator held 0.001050686400487506 ETH on Base Sepolia and 0.001157735296731515 ETH on Unichain Sepolia. No deployment transactions were submitted.

The `pooled-testnet-001 --step register-pool` preflight verified all six historical creation receipts and estimated 49,140 gas at 100 gwei per gas without signing.

The canonical token on each payment chain returned `USDC`, six decimals and the expected chain-specific EIP-712 signing domain for version 2.
