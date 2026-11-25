# Repeat the Tidepool testnet walkthrough

Use this run to take a merchant from an empty Treasury through a sponsored Base Sepolia checkout and an automatic payout on Unichain Sepolia. A separate LP supplies the pool. Lasna coordinates settlement. This procedure uses the existing `pooled-testnet-002` contracts and a local app connected to public testnets.

## 1. Select the release and wallets

Use Node 24.22.1 and pnpm 11.25.0. From the repository root run `pnpm install --frozen-lockfile` and `pnpm generate`. For a warm repeat, reuse the operator-exported deployment manifest, endpoint directory and databases. For a fresh participant, use a new test wallet on that same release. Obtain the verified public manifest from the operator when starting from a clean checkout. An operator with the original deployment journals can regenerate it using the [export-manifest step](testnet-operator.md). For a disposable, entirely local rehearsal use [local deployment](local-deployment.md) and [local services](local-services.md).

| Role                | What to prepare                                                                                                           |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Merchant            | Browser wallet with Base Sepolia test ETH to open a vault and Lasna lREACT to record a Sweep mandate.                     |
| Buyer               | Disposable key with at least 0.01 canonical Base Sepolia USDC per purchase.                                               |
| Facilitator sponsor | Dedicated funded testnet gas key for each advertised chain. Buyer signs a USDC authorization and sponsor pays gas.        |
| LP                  | Separate browser wallet with 10 canonical USDC and test ETH on each payment chain to reproduce the original two deposits. |
| Operator            | The release's assigned signer, Lasna lREACT and payment-chain test ETH for operations and reserve funding.                |

Run these exports in each service terminal from the repository root. Supply the release's HTTPS RPC URLs in `BASE_SEPOLIA_RPC`, `UNICHAIN_RPC`, and `REACTIVE_RPC` for consistent reads. Stop any prior process that already owns the same port or worker lease before replacing it.

```sh
export run_dir="$PWD/reports/v02/pooled-testnet-002"
export POOLED_DEPLOYMENT="$run_dir/deployment.json"
export POOLED_ENDPOINT_DIRECTORY="$run_dir/endpoints"
export COORDINATION_DB="$run_dir/coordination.sqlite"
export RESOURCE_DB="$run_dir/resources.sqlite"
export POOLED_TREASURY_DB="$run_dir/treasury.sqlite"
test -s "$POOLED_DEPLOYMENT"
install -d -m 700 "$POOLED_ENDPOINT_DIRECTORY"
```

The last command creates the endpoint directory with access for its owner. Keep these release files across restarts. Import secrets from your local secret manager into the process that uses each one. Both merchant API and facilitator need the **same** high-entropy `POOLED_PERMISSIONLESS_FACILITATOR_KEY` (minimum 24 characters). For a new installation generate it once with `openssl rand -hex 32` and store it privately. The web process needs only the manifest and RPC configuration.

## 2. Start services and check readiness

Launch each line in its own prepared terminal. The facilitator additionally needs `SPONSOR_PRIVATE_KEY_84532` and `SPONSOR_PRIVATE_KEY_1301`. The worker needs `POOLED_OPERATOR_PRIVATE_KEY` matching the manifest operator. Enabling the service flag allows those processes to submit testnet transactions. Keep one worker for this deployment.

```sh
ALLOW_TESTNET_SERVICE=yes pnpm --filter @reactive402/facilitator dev
pnpm --filter @reactive402/merchant-api dev
ALLOW_TESTNET_SERVICE=yes pnpm --filter @reactive402/merchant-api treasury:pooled-local
pnpm --filter @reactive402/web dev --host 127.0.0.1
```

Open the URL printed by Vite and append `/treasury`. In another terminal check the worker. Health reports the running process. A successful treasury read returns the selected deployment ID and a current observation. A 503 with `unknown` or `stale` means indexing or an RPC read is pending or failed.

```sh
curl -sS http://127.0.0.1:3003/health
curl -sS -w '\nHTTP %{http_code}\n' http://127.0.0.1:3003/treasury
```

## 3. Receive a Base payment

1. Connect the merchant wallet on Treasury. Choose Base Sepolia and switch when prompted. Open its merchant vault, confirm the factory transaction, and verify the displayed Base vault address. On repeat, use the existing vault. For this route you need only the Base vault. The Unichain payout goes to the wallet.
2. In **Payment acceptance**, select Base Sepolia. Review and sign the chain settings with the merchant wallet. Wait until Base is advertised and the report link appears. The signed configuration lasts 24 hours. After expiry sign fresh settings to advertise new payments. Existing funds stay in the vault.
3. In a prepared buyer terminal, export `BUYER_PRIVATE_KEY` privately. Set `RESOURCE_URL` to the exact report URL copied from Treasury, using the local HTTP host. An unpaid GET should return **402** and a payment challenge. Set `BUYER_REVIEW_SPONSOR` to the sponsor's public Base address to see an estimate and prompt before submission.

```sh
curl -sS -o /dev/null -w 'HTTP %{http_code}\n' "$RESOURCE_URL"
ALLOW_TESTNET_PURCHASE=yes PAYMENT_CHAIN_ID=84532 \
  pnpm --filter @reactive402/merchant-api exec node --import tsx src/buyer.ts
```

Confirm one purchase after reviewing payer, vault, amount, and network. Expect **200**, a successful payment response and a Base transaction hash. Open that hash on Base Sepolia and check the canonical USDC transfer of 10,000 atomic units into your vault. If the paid request returns 503 or times out, check the facilitator receipt and vault transfer before generating a new buyer authorization. Rerunning the CLI can make another purchase.

## 4. Supply liquidity and credit shares

1. Open **Pools**, select the Base / Unichain pool, and connect the LP wallet. Under **Provide liquidity**, select Unichain Sepolia, enter 10 USDC and review the minimum shares and allowance. Switch to Unichain when prompted. Confirm the exact allowance if required, then confirm the separate queue transaction.
2. Repeat on Base Sepolia with 10 USDC. Open **My liquidity**. Check the two deposit amounts, chains and queued IDs. A queued deposit has no credited shares yet. If the existing pool already has sufficient free inventory and you only need to repeat checkout and the Sweep, reuse its liquidity.
3. As the operator open `/operator/v02`, connect to Lasna, close the share epoch, and wait for the two route snapshots. Price the epoch when ready. Check each allocation applies and both chains report back. Return to My liquidity as the LP. The original run credited **20 shares** after the inaugural epoch. On an existing pool the share price, limits, queue and minimum shares govern the outcome. A deposit still queued can be returned using its chain action.

## 5. Fund delivery, authorize the Sweep and verify payout

1. As operator open **Native funding**. Inspect each origin callback reserve and the Lasna coordinator reserve, including debt. If funding is required choose **Top up reserve** on the corresponding card, switch to its network, review target and native amount, then confirm. Check updated provider reserve and debt. Reserve principal and the gas paid to top up are separate. The reported walkthrough added 2.4 lREACT on Lasna. Size a repeat from the current balance, debt and budget.
2. Switch back to the merchant wallet on Treasury. Open **Automatic Sweeps** and configure strict Base Sepolia → Unichain Sepolia, floor 0 USDC, trigger 0.01 USDC, lot 0.01 USDC, maximum fee 0.0001 USDC and validity 24 hours. Confirm minimum net 0.0099 USDC and the destination wallet in the review. Save the policy on Lasna and wait for confirmation. If reusing a merchant with these settings, check validity and revision first.
3. Click **Publish policy preferences**, sign the endpoint preferences, and check publication for that exact mandate revision. If publication failed after Lasna confirmed the mandate, retry publication of that revision. Once a policy is active, each eligible lot can trigger a Sweep. Use a fresh merchant with a single eligible lot to isolate this run.
4. Open the new settlement intent. Follow the coordinator decision and both origin receipts. Verify the actual USDC transfers and the fee allocation in their respective explorers. For the reference run 0.01 USDC left the Base merchant vault, 0.00997 USDC arrived in the merchant wallet on Unichain, and Base allocation accounted for 0.00001 USDC operator fee plus 0.00002 USDC pool fee. Check finalized status after both paid receipts and source allocation. [Purchase, deposits and settlement receipts](../STATUS.md#first-public-pooled-sweep-confirmed)

## If progress stops

- **Inventory stale or `eth_getLogs` range/rate errors.** Check worker output, the selected deployment and treasury HTTP status. Use an RPC supporting the required reads and available rate quota. Restart the same worker with the same journals if changing its RPC. Wait for a fresh observation on the affected chain before reviewing a deposit. A listening port alone cannot predict the sync time.
- **Lasna wallet rejects a zero tip.** If the RPC explicitly says “gas tip cap 0, minimum needed 1”, review the wallet priority fee. Set at least 1 wei (0.000000001 gwei) and ensure the maximum fee covers the base fee and tip. Verify wallet history for a transaction hash before retrying.
- **Sweep waiting.** Check active policy publication, trigger, fresh authenticated source observation, destination free inventory, and callback reserves. Once Lasna commits, use Operator to inspect delivery, local transfer failure or a missing receipt. Retry the affected action for that match and bound recipient. A successful destination transfer may precede finalization.
- **Finish.** Save chain, hash, block, payer, native fee and the actual USDC amounts. Use the chain-specific explorer for each mined action. Keep keys, endpoint records, signed payloads and SQLite files private. Ctrl-C the four local processes when finished.
