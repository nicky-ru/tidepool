# Tidepool Runbook

## 1. Deterministic local verification

Use Node `24.22.1` (`.node-version`) and `pnpm@11.25.0`.

```sh
pnpm install --frozen-lockfile
pnpm generate    # Compile Solidity & regenerate ABIs (never edit generated ABIs manually)
pnpm verify      # Format check, ESLint/Solhint, typecheck, Vitest, Hardhat, builds, Knip, jscpd, Playwright
pnpm test:agent  # Disposable 3-chain autonomous agent x402 setup, LP share credit & Sweep
```

---

## 2. Autonomous agent setup (`agent:setup`)

Any funded EVM account can buy a 10,000 atomic USDC (0.01 USDC) setup job on Base Sepolia, open its own custody vault, and publish a Sweep mandate on Reactive Lasna. The facilitator sponsors checkout gas; the agent wallet needs native gas only on chains where it submits setup transactions (`createMerchantVault`, `setPolicy`, and optional `queueDeposit`).

```sh
export AGENT_ENTRY_URL=https://YOUR-HOST/api/v02/agent
export AGENT_JOURNAL=/private/path/to/setup.sqlite
export AGENT_REQUEST_JSON='{"floor":"0","trigger":"10000","lot":"10000","maximumFee":"100","validityHours":24}'
export AGENT_GAS_LIMITS_JSON='{"84532":"10000000000000000","1301":"10000000000000000","5318007":"300000000000000000"}'
export ALLOW_TESTNET_SERVICE=yes
# Set AGENT_PRIVATE_KEY privately before running
pnpm --filter @reactive402/merchant-api agent:setup
```

- Optional LP deposit: add `"deposit":{"chainId":84532,"amount":"1000000","minimumShares":"1"}` to `AGENT_REQUEST_JSON`.
- Re-running with the same `AGENT_JOURNAL` and request resumes safely from the last confirmed step.
- Discovery & API endpoints served by `apps/merchant-api`: `/api/v02/agent`, `/api/v02/agent/deployment`, `/api/v02/agent/openapi.json`, `/api/v02/treasury-setups/preview`, `/api/v02/treasury-setups`.

---

## 3. Run the 3-chain local stack & UI

Open three terminals for the local Hardhat chains (**Base `31337`**, **Unichain `31338`**, **Lasna `31339`**):

```sh
# Terminal 1 (Base)
pnpm --filter @reactive402/contracts exec hardhat --network baseLocalV02 node --hostname 127.0.0.1 --port 9545

# Terminal 2 (Unichain)
pnpm --filter @reactive402/contracts exec hardhat --network unichainLocalV02 node --hostname 127.0.0.1 --port 9546

# Terminal 3 (Lasna)
pnpm --filter @reactive402/contracts exec hardhat --network lasnaLocalV02 node --hostname 127.0.0.1 --port 9547
```

Deploy the contracts and initialize demo merchants, LP liquidity, reserves, and service env files:

```sh
pnpm --filter @reactive402/contracts deploy:pooled-local
# Export the printed deployment.json path:
export POOLED_DEPLOYMENT=/absolute/path/to/deployment.json
export demo_dir="$(dirname "$POOLED_DEPLOYMENT")/services"
pnpm --filter @reactive402/contracts setup:pooled-services
```

Start the local callback relay, services, and Vite UI in separate terminals (with `POOLED_DEPLOYMENT` and `demo_dir` exported):

```sh
pnpm --filter @reactive402/contracts relay:pooled-local
pnpm --filter @reactive402/facilitator exec node --env-file="$demo_dir/facilitator.env" --import tsx src/local.ts
pnpm --filter @reactive402/merchant-api exec node --env-file="$demo_dir/merchant.env" --import tsx src/local.ts
POOLED_DEPLOYMENT="$POOLED_DEPLOYMENT" pnpm --filter @reactive402/web dev --host 127.0.0.1
```

Trigger a local 0.01 USDC report purchase that pushes the strict demo merchant over its 50 USDC Sweep threshold:

```sh
pnpm --filter @reactive402/merchant-api exec node --env-file="$demo_dir/buyer.env" --import tsx src/buyer.ts
```

UI routes: `/treasury` (vaults, x402 settings, rebalancing, withdrawals), `/pools` (live chain inventory & deposits), `/liquidity` (LP share % & accrued fees), and `/operator/v02` (reserves, epoch pricing, recovery).

---

## 4. Public testnet (`pooled-testnet-002`)

Operator deployment uses Hardhat Ignition one step at a time with `REACTIVE_RPC`, `BASE_SEPOLIA_RPC`, `UNICHAIN_RPC`, `OPERATOR`, and Hardhat keystore `TESTNET_OPERATOR_PRIVATE_KEY`:

```sh
pnpm --filter @reactive402/contracts deploy:testnet --profile v0.2 \
  --release pooled-testnet-002 --step operator-setup --broadcast
```

To run the services against an exported `pooled-testnet-002` manifest (`POOLED_DEPLOYMENT`), set:

- `POOLED_ENDPOINT_DIRECTORY`, `BASE_SEPOLIA_RPC`, `UNICHAIN_RPC`, `REACTIVE_RPC`, and a shared high-entropy `POOLED_PERMISSIONLESS_FACILITATOR_KEY`
- **Facilitator:** `ALLOW_TESTNET_SERVICE=yes`, `SPONSOR_PRIVATE_KEY_84532`, `SPONSOR_PRIVATE_KEY_1301`, `COORDINATION_DB`
- **Merchant API:** `RESOURCE_DB` (plus `AGENT_SERVICE_OWNER` and `AGENT_PUBLIC_BASE_URL` for agent onboarding)
- **Web:** `POOLED_DEPLOYMENT` and the three RPC URLs (production hosting pairs static Vite with a persistent HTTPS gateway under `/api/v02`).

Launch commands (no treasury worker or indexer required):

```sh
ALLOW_TESTNET_SERVICE=yes pnpm --filter @reactive402/facilitator dev
pnpm --filter @reactive402/merchant-api dev
pnpm --filter @reactive402/web dev --host 127.0.0.1
```

### Closing & pricing share epochs via CLI (`cast`)

If your browser wallet returns EIP-1193 `4200` (`UnsupportedProviderMethodError`) on Reactive Lasna in `/operator/v02`, you can close and price the `PoolShareRegister` epoch directly from the terminal:

```sh
# 1. Close epoch (seals queued LP deposits on Base & Unichain)
cast send <SHARE_REGISTER_ADDRESS> "closeEpoch()" \
  --rpc-url https://lasna-rpc.rnk.dev/ \
  --private-key "$OPERATOR_PRIVATE_KEY"

# 2. Wait ~15s for both Barrier callbacks, then price epoch
cast send <SHARE_REGISTER_ADDRESS> "priceEpoch()" \
  --rpc-url https://lasna-rpc.rnk.dev/ \
  --private-key "$OPERATOR_PRIVATE_KEY"
```

---

## 5. `pooled-testnet-004` deploy & post-deploy checklist

### Replace the 004 SweepAutomator

The separate Lasna callback changes only `SweepAutomator`. The existing 004 coordinator continues to issue the authenticated Base and Unichain router callbacks. The 004 setup command assumes an empty automator slot, so the operator must perform this cutover separately.

1. Read the 004 manifest and check that `activeMatch(poolId)` is zero. If a match is active, finish or recover it under its existing decision before switching. Coordinate the cutover with merchant onboarding and inventory all currently subscribed and bound vaults. Record the old automator's pricing, destination floors, and active router and vault subscriptions.
2. On Lasna, deploy `SweepAutomator(existingCoordinator, existingPoolId)` using the 004 manifest's coordinator and pool ID. Fund the new contract's system reserve through `fundReserve()` and verify `fundingStatus()` shows a positive reserve and zero debt. Check the existing coordinator's reserve separately. Apply the old pricing and destination floors. At the December 10 incident check, pricing matched the constructor defaults and both floors were 1,000,000 atomic USDC.
3. As the 004 operator, call `registerRouteSubscription(84532)` and `registerRouteSubscription(1301)` on the new automator. Call `registerSeededMerchant(merchantId, owner, chainId, vault)` for each existing coordinator-bound vault that should remain subscribed. The new automator starts with an empty queue and discovery state. Review any merchant that created a vault before the cutover but never enrolled. Restore its coordinator binding through the authorized enrollment path before seeding its subscription.
4. Call the existing coordinator's operator-only `setAutomator(newAddress)` and confirm the value on-chain. As operator, call `reconcile(chainId, poolVault)` for both pools and wait for the new automator to record both observations. Run `syncMerchant(merchantId)` on the new automator for each active merchant to reconcile existing balances and rebuild eligible work. Verify Hermit's bound vault and subscribed tracker before testing the existing balance. Retire the old automator's route and merchant filters only after verifying the replacement filters.
5. Update `coordinator.automator` in the exported 004 manifest and publish the updated manifest to Tidepool's API/UI and other consumers that pin the address, including Hermit's integration metadata. Keep the coordinator, pool and deployment IDs, and all payment-chain addresses from 004.
6. On testnet, follow the snapshot receipt to the Lasna continuation request and delivery. Check that the continuation opens one match, then verify both prepares, COMMIT, the exact Unichain debit and Base payout, source fee allocation, and `MatchFinalized`. If a continuation fails delivery after the work was queued, inspect its trace and use `drainQueue()` with sufficient Lasna transaction gas after resolving the issue. A later eligible update can also request a new continuation after the in-flight timeout.

For a manual drain, the operator can request both pool snapshots and then the merchant snapshot with `reconcile(chainId, vault)` on the coordinator. Wait for the replacement to record both new pool timestamps and for the merchant's `observation(chainId, vault)` to return `ready=true`. Call `drainQueue()` promptly with a 2,000,000 transaction gas limit. Both pool timestamps must be within the configured freshness window, which defaults to 120 seconds. The merchant observation separately expires 120 seconds after its snapshot request. If a drain only requests snapshots, its successful receipt does not establish that a match opened. Check the receipt for `AutoSweepOpened` before waiting for a payout.

### Run the 004 sweep keeper while self-callback delivery is unavailable

The deployed automator already exposes permissionless queue draining. The keeper watches that queue and submits a normal Lasna transaction when the pool can progress. Reactive Network still handles incoming events, both chains' prepare and commit callbacks, and finalization. The keeper needs a long-running process and a dedicated Lasna wallet. No contract redeploy, operator key, merchant key, or payment-chain funding is needed.

1. From the repo root, check the live target without loading a signer. This command is read-only.

   ```sh
   pnpm exec tsx packages/contracts/scripts/run-pooled-sweep-keeper.ts
   ```

2. Fund a dedicated wallet with about 0.5 lREACT as an initial test budget. Provide `SWEEP_KEEPER_PRIVATE_KEY` through your process host's secret store. Run one supervised process for that signer and let it restart on process failure. Use `REACTIVE_RPC` to override the default Lasna RPC if needed.

   ```sh
   pnpm exec tsx packages/contracts/scripts/run-pooled-sweep-keeper.ts --broadcast
   ```

3. Check for an `AutoSweepOpened` match ID in the keeper output and verify both payments and `MatchFinalized` on-chain. The keeper starts with existing queued work, so let it process eligible lots before funding a fresh test payment. Stop the keeper once automatic Lasna self-callback delivery is independently verified if you want to return to all-on-chain execution.

### Contract deployment

Deploy the v0.3 contract suite (including `SweepAutomator` on Reactive Lasna) with `REACTIVE_RPC`, `BASE_SEPOLIA_RPC`, `UNICHAIN_RPC`, `OPERATOR`, and Hardhat keystore `TESTNET_OPERATOR_PRIVATE_KEY`:

```sh
pnpm --filter @reactive402/contracts deploy:testnet --profile v0.2 \
  --release pooled-testnet-004 --step operator-setup --broadcast
```

### Post-deploy initialization

1. **Seed LP liquidity (> 1 USDC per chain) & finalize Epoch 1:**
   - Approve and call `PoolVault.queueDeposit(amount, minimumShares)` with `amount > 1_000_000` (> 1 USDC) on **both** Base Sepolia (`84532`) and Unichain Sepolia (`1301`).
   - Close and price Epoch 1 on `PoolShareRegister` (`closeEpoch()` → wait for Barrier callbacks → `priceEpoch()`) so pooled inventory is active and `SweepAutomator` records initial pool snapshots.
2. **Initialize dual-chain `AGENT_SERVICE_OWNER` vaults & long-TTL signed endpoint:**
   - From the `AGENT_SERVICE_OWNER` account, call `PooledRouter.createMerchantVault()` on **both** Base Sepolia (`84532`) and Unichain Sepolia (`1301`).
   - Sign and publish a long-TTL `SignedMerchantEndpoint` (`PUT /api/v02/merchants/<serviceMerchantId>/endpoint` with `acceptedChainIds: [84532, 1301]`, `endpointId: "report"`, and `expiresAt` far enough in the future for the deployment window) so both `/api/v02/agent` (Base Sepolia) and `/api/v1/onboard` (Base Sepolia or Unichain Sepolia) checkouts resolve cleanly.
   - For the current 004 deployment, the service owner is `0x3b829cDbc28af09FBB0477802DF60Bcbdf389d53` and its merchant ID is `0xae666a32b90734a8dec61f09f1dd0efa68d99ecd03ef584705f58c48a6f2176c`. Fetch the existing endpoint, increase its revision, set `issuedAt` and `expiresAt` as decimal Unix seconds, and sign the canonical `merchantEndpointMessage` with this owner. Publish the signed document to the endpoint above. Keep the expiry and revision in the release record and renew before expiry.
   - The last observed revision is `2`, with expiry `1796890977` (December 10, 2026 at 08:22:57 UTC). As of December 12 it is expired. The owner signer is required to publish a renewal.
3. **Configure `ONBOARD_RELAYER_PRIVATE_KEY` (dedicated relayer key):**
   - Generate and fund a dedicated relayer key `ONBOARD_RELAYER_PRIVATE_KEY` (plus optional per-chain overrides `ONBOARD_RELAYER_PRIVATE_KEY_84532`, `ONBOARD_RELAYER_PRIVATE_KEY_1301`, `ONBOARD_RELAYER_PRIVATE_KEY_5318007`) with `lREACT` on Reactive Lasna (`5318007`) and native ETH on Base Sepolia (`84532`) and Unichain Sepolia (`1301`) to sponsor `PooledRouter.createMerchantVaultFor` and `TreasuryMandates.setPolicyBySig`.
   - **NEVER reuse facilitator `SPONSOR_PRIVATE_KEY_84532` or `SPONSOR_PRIVATE_KEY_1301` as `ONBOARD_RELAYER_PRIVATE_KEY*`!** Sharing an EOA key between the facilitator and the onboarding relayer causes concurrent nonce collisions and stalls both EIP-3009 settlements and onboarding transactions.
4. **Vercel environment configuration (`vercel.json`):**
   - **Never manually set `FACILITATOR_URL` on Vercel.** `vercel.json` defines a service binding from `facilitator` to `merchant` (`"env": "FACILITATOR_URL"`), so Vercel injects it automatically. Manually defining `FACILITATOR_URL` overrides the service binding.
   - Configure shared Postgres (`DATABASE_URL` or `POSTGRES_URL`), `ALLOW_TESTNET_SERVICE=yes`, `POOLED_PERMISSIONLESS_FACILITATOR_KEY`, `SPONSOR_PRIVATE_KEY_84532`, `SPONSOR_PRIVATE_KEY_1301`, `ONBOARD_RELAYER_PRIVATE_KEY`, `AGENT_SERVICE_OWNER`, `AGENT_PUBLIC_BASE_URL`, and RPC URLs (`BASE_SEPOLIA_RPC`, `UNICHAIN_RPC`, `REACTIVE_RPC`).

### `/api/v1` & Static Discovery Smoke Tests

Verify static agent discovery assets and live v1 API routes after deployment:

```sh
# Static discovery & CORS / Content-Type headers
curl -i https://tidepool-jade.vercel.app/SKILL.md
curl -i https://tidepool-jade.vercel.app/llms.txt
curl -i https://tidepool-jade.vercel.app/.well-known/agent-registration.json
curl -i https://tidepool-jade.vercel.app/tidepool-icon.svg

# Live manifest (or alias /api/deployments/current), quote & onboard preview
curl -s https://tidepool-jade.vercel.app/api/v1/manifest | jq
curl -s https://tidepool-jade.vercel.app/api/v02/merchants/0xae666a32b90734a8dec61f09f1dd0efa68d99ecd03ef584705f58c48a6f2176c/endpoint | jq '{revision: .document.revision, expiresAt: .document.expiresAt}'
curl -s "https://tidepool-jade.vercel.app/api/v1/quote?sourceChainId=84532&destinationChainId=1301&grossLot=1000000" | jq
curl -s "https://tidepool-jade.vercel.app/api/v1/onboard/preview?ownerAddress=<AGENT_EOA>&sourceChainId=84532" | jq

# Unpaid valid POST /api/v1/onboard returns 402 PAYMENT-REQUIRED (Base or Unichain $0.10 USDC)
curl -i -X POST https://tidepool-jade.vercel.app/api/v1/onboard \
  -H 'Content-Type: application/json' \
  -d '<signed-v1-onboard-payload>'
```

### Base Sepolia ERC-8004 Registration

1. Confirm `https://tidepool-jade.vercel.app/.well-known/agent-registration.json` returns HTTP `200` with `Content-Type: application/json; charset=utf-8` and `x402Support: true`.
2. Register the descriptor on the Base Sepolia (`84532`) ERC-8004 Identity Registry (`0x8004A818BFB912233c491871b3d84c89A494BD9e`; Reputation Registry is `0x8004B663056A597Dffe9eCcC1965A193B7388713`):
   ```sh
   cast send 0x8004A818BFB912233c491871b3d84c89A494BD9e \
     "register(string)" "https://tidepool-jade.vercel.app/.well-known/agent-registration.json" \
     --rpc-url "$BASE_SEPOLIA_RPC" \
     --private-key "$OPERATOR_PRIVATE_KEY"
   ```
3. Inspect the transaction receipt for the minted `agentId` token ID, write it back into `registrations[]` in `apps/web/public/.well-known/agent-registration.json`, and redeploy so domain and on-chain NFT verification match bidirectionally:
   ```json
   "registrations": [
     {
       "agentId": <MINTED_TOKEN_ID>,
       "agentRegistry": "eip155:84532:0x8004A818BFB912233c491871b3d84c89A494BD9e"
     }
   ]
   ```
