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
2. **Initialize `AGENT_SERVICE_OWNER` vault & long-TTL signed endpoint:**
   - From the `AGENT_SERVICE_OWNER` account, call `PooledRouter.createMerchantVault()` on Base Sepolia (`84532`).
   - Sign and publish a long-TTL `SignedMerchantEndpoint` (`PUT /api/v02/merchants/<serviceMerchantId>/endpoint` with `acceptedChainIds: [84532]`, `endpointId: "report"`, and `expiresAt` far enough in the future for the deployment window) so `/api/v02/agent` onboarding fee checkouts resolve cleanly.
3. **Vercel environment configuration (`vercel.json`):**
   - **Never manually set `FACILITATOR_URL` on Vercel.** `vercel.json` defines a service binding from `facilitator` to `merchant` (`"env": "FACILITATOR_URL"`), so Vercel injects it automatically. Manually defining `FACILITATOR_URL` overrides the service binding.
   - Configure shared Postgres (`DATABASE_URL` or `POSTGRES_URL`), `ALLOW_TESTNET_SERVICE=yes`, `POOLED_PERMISSIONLESS_FACILITATOR_KEY`, `SPONSOR_PRIVATE_KEY_84532`, `SPONSOR_PRIVATE_KEY_1301`, `AGENT_SERVICE_OWNER`, `AGENT_PUBLIC_BASE_URL`, and RPC URLs (`BASE_SEPOLIA_RPC`, `UNICHAIN_RPC`, `REACTIVE_RPC`).
