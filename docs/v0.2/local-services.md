# Run the pooled services locally

Start the three local nodes and deploy a fresh manifest using the [deployment instructions](local-deployment.md). From the repository root, select the absolute manifest path printed by the deploy command.

```sh
export POOLED_DEPLOYMENT=/absolute/path/to/deployment.json
export demo_dir="$(dirname "$POOLED_DEPLOYMENT")/services"
pnpm --filter @reactive402/contracts setup:pooled-services
```

Setup requires the disposable Hardhat wallets from the local profile. It funds a local sponsor and buyer, supplies 100 USDC per chain from the first LP, closes the share epoch and funds the coordinator and callback reserves. The two demo merchants sign their own endpoint configurations and mandate revisions. The strict merchant accumulates receipts on Base and sweeps 50 USDC to Unichain. The flexible merchant authorizes both directions and permits retaining local receipts. Both begin with 49.99 USDC on their source chain. Setup records its progress beside the manifest. Rerunning it on an initialized release reuses the existing configuration. To start the example over or replace its one-day demo authorizations, use a fresh deployment.

Run each service in its own terminal with the same `POOLED_DEPLOYMENT` and `demo_dir` settings. The generated role-specific environment files contain disposable local credentials and have owner-only permissions.

```sh
pnpm --filter @reactive402/contracts relay:pooled-local
pnpm --filter @reactive402/facilitator exec node --env-file="$demo_dir/facilitator.env" --import tsx src/local.ts
pnpm --filter @reactive402/merchant-api exec node --env-file="$demo_dir/merchant.env" --import tsx src/local.ts
pnpm --filter @reactive402/merchant-api exec node --env-file="$demo_dir/treasury.env" --import tsx src/pooled-treasury-local.ts
```

Once the treasury read endpoint responds, run the normal buyer and inspect the next synchronized view.

```sh
curl --fail --silent http://127.0.0.1:3003/treasury
pnpm --filter @reactive402/merchant-api exec node --env-file="$demo_dir/buyer.env" --import tsx src/buyer.ts
curl --fail --silent http://127.0.0.1:3003/treasury
```

The 0.01 USDC report purchase takes the strict merchant across the 50 USDC threshold. Follow the new match ID through both legs and source fee allocation. Its destination receives spendable USDC when the destination transfer is mined. The treasury database and local relay journal survive service restarts while the three local chains are running. After stopping and restarting the treasury service, the same deployment and match should be present. A failed read returns an unavailable state.

The relay scans only the selected deployment's coordinator requests, registered routers and scoped canonical-token transfers. It delivers callbacks via the local proxy and logs unsuccessful delivery separately in `relay.sqlite`. Debt-blocked delivery calls for funding and an authorized redelivery or reconciliation. A crash after a mined transaction but before its journal entry may redeliver the same effect. The contracts enforce replay protection. Keep the relay journal on the same filesystem as the deployment manifest. Resetting an EVM requires a new deployment.

## Run the services against pooled-testnet-002

Complete Ignition setup and export the public deployment manifest using the [testnet operator runbook](testnet-operator.md). The manifest pins Circle’s Base Sepolia and Unichain Sepolia USDC contracts. The merchant API confirms the router-created custody and the token signing domain before publishing payment options. [Circle USDC contract addresses](https://developers.circle.com/stablecoins/usdc-contract-addresses#testnet)

Export the same `POOLED_DEPLOYMENT`, `POOLED_ENDPOINT_DIRECTORY`, `BASE_SEPOLIA_RPC`, `UNICHAIN_RPC` and `REACTIVE_RPC` in the service terminals. Use the absolute manifest path and create a private endpoint directory for this release. Start the processes below in separate loopback terminals. Keep keys in the service processes.

| Process         | Additional environment                                                                                                                                             |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Facilitator     | `ALLOW_TESTNET_SERVICE=yes`, `SPONSOR_PRIVATE_KEY_84532`, `SPONSOR_PRIVATE_KEY_1301`, `COORDINATION_DB`, `POOLED_PERMISSIONLESS_FACILITATOR_KEY`                   |
| Merchant API    | Same `POOLED_PERMISSIONLESS_FACILITATOR_KEY` as the facilitator, plus `RESOURCE_DB`                                                                                |
| Treasury worker | `ALLOW_TESTNET_SERVICE=yes`, `POOLED_OPERATOR_PRIVATE_KEY` matching the manifest, `COORDINATION_DB` pointing to the facilitator database, and `POOLED_TREASURY_DB` |
| Web             | `POOLED_DEPLOYMENT` and the same HTTPS RPC URLs. Loopback merchant and treasury ports default to 3001 and 3003.                                                    |

Use separate database paths for this release. The facilitator secret is shared by the merchant API and facilitator and must be high entropy. It authenticates merchant scopes without provisioning a key for each wallet.

```sh
pnpm --filter @reactive402/facilitator dev
pnpm --filter @reactive402/merchant-api dev
pnpm --filter @reactive402/merchant-api treasury:pooled-local
pnpm --filter @reactive402/web dev --host 127.0.0.1
```

The treasury worker observes public router receipts and uses Reactive's own callback delivery. It verifies factory custody from the canonical router and confirms the current signed mandate before budgeting new work. The per-chain budget includes the snapshot and subsequent settlement, using the current gas price, provider coefficient and surcharge. The worker issues at most one new snapshot, enrollment or standing intent per public scan. Ordinary factory payments and withdrawals leave the Reactive reserve untouched before or after enrollment. [Reactive fee model](https://dev.reactive.network/economy)

For acceptance, connect a funded merchant wallet in `/treasury`, open a vault and publish acceptance for that route. Use the report link with an x402 buyer holding test USDC. The CLI buyer accepts that loopback URL as `RESOURCE_URL` with `PAYMENT_CHAIN_ID`, `BUYER_PRIVATE_KEY` and `ALLOW_TESTNET_PURCHASE=yes`. From a separate LP wallet, open the pool from `/pools`, queue an exact USDC deposit there and verify credited shares after the operator closes and prices an epoch. The operator can advance further epochs for queued deposits. Each route seals up to five deposits per epoch. A deposit that misses a minimum or capacity constraint moves behind the remaining queue and can be returned while unsealed.

After the payment, sign the merchant's Sweep mandate and publish the matching treasury preferences from the app. Record the Lasna decision, match ID and both payment-chain router receipts. Compare the merchant and destination USDC transfers with the matched terms. A waiting observation, missing capacity or exhausted reserve blocks new work. Recover existing commitments through the existing decision and delivery paths.

## Replay the economics example

Run `node scripts/pooled-economics.mjs` to print all inputs and results in integer atomic USDC. This scenario starts with 100 USDC per chain, a 1 USDC retained floor and 50 USDC fills. Each modeled replenishment moves whole 50 USDC batches and costs 0.05 USDC per transfer. It assumes the rail completes immediately. Inputs are illustrative. No bridge transactions or measured commercial costs enter this calculation.

| Demand ordering                      | Pre-fee net shift | External principal moved | Rail costs | Minimum starting Base / Unichain without a rail | LP margin after rail and capital costs | Operator margin |
| ------------------------------------ | ----------------: | -----------------------: | ---------: | ----------------------------------------------: | -------------------------------------: | --------------: |
| Alternating, then four forward fills |               200 |                      100 |       0.10 |                                      1 / 199.08 |                               3.098904 |        −197.753 |
| All forward, then all reverse        |               200 |                    1,550 |       1.55 |                                      1 / 998.60 |                               1.648904 |        −197.753 |
| All reverse, then all forward        |               200 |                    1,500 |       1.50 |                                 799.08 / 199.08 |                               1.698904 |        −197.753 |
| Persistent forward demand only       |             1,000 |                      900 |       0.90 |                                      1 / 998.60 |                               0.858904 |        −109.913 |

Amounts in the table are USDC. The first three orderings each deliver 20 forward and 16 reverse fills. The last delivers 20 forward fills. Positive net shift denotes forward gross minus reverse gross. Rail principal counts movements in either direction. Pool-supplied capital stays at 200 USDC for the full 36 hours, with a modeled annual opportunity cost of 5% on the whole amount. LP economics include idle capital.

The first three orderings assume 180,000 sponsored 0.01 USDC purchases. At 0.001 USDC sponsorship and 0.0001 USDC observation cost per purchase, acceptance consumes 198 USDC. The operator earns 1.08 USDC on treasury fills and also bears modeled callback, failure, recovery and overhead costs. The scenario collects zero acceptance or subscription revenue. The JSON lists each charge and the separate LP and operator results.
