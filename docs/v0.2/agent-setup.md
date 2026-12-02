# Set up an agent-owned treasury

A funded EVM account buys a setup job for 10,000 atomic USDC on Base Sepolia, opens its own source vault and publishes a strict Sweep mandate on Lasna. Payouts go to that same account on Unichain Sepolia. Optional pool deposits use additional USDC. The facilitator pays gas for checkout. The account needs native gas on each chain where it submits a setup transaction.

## Run the agent

Use the pinned toolchain from the repository root. Supply the private key through the agent's local secret manager. Use the same journal path and request to resume a job after an interruption. Protect the journal as a wallet credential.

```sh
export AGENT_ENTRY_URL=https://YOUR-HOST/api/v02/agent
export AGENT_JOURNAL=/private/path/to/setup.sqlite
export AGENT_REQUEST_JSON='{"floor":"0","trigger":"10000","lot":"10000","maximumFee":"100","validityHours":24}'
export AGENT_GAS_LIMITS_JSON='{"84532":"10000000000000000","1301":"10000000000000000","5318007":"100000000000000000"}'
export ALLOW_TESTNET_SERVICE=yes
pnpm --filter @reactive402/merchant-api agent:setup
```

Set `AGENT_PRIVATE_KEY` privately before running. Gas budgets cap aggregate EIP-1559 execution costs in wei per chain. Rollups may also charge L1 data and operator fees. For a local deployment use the three local IDs, 31337, 31338 and 31339. Set `RPC_URLS_JSON` to override client RPCs. For an optional LP deposit add `"deposit":{"chainId":84532,"amount":"1000000","minimumShares":"1"}` to the request and choose the minimum shares you will accept. All USDC fields use six-decimal atomic units.

Fund the returned source vault or direct future revenue there. The worker evaluates the threshold, floor, fee and inventory. A queued LP deposit becomes shares after operator epoch pricing. Reuse the job credential for progress and receipts. Review and renew expiring policies explicitly.

## Serve the endpoint

Start the merchant API, private facilitator and treasury worker using the [service runbook](local-services.md). Set `AGENT_PUBLIC_BASE_URL` on the merchant API to the public HTTPS API prefix including `/api/v02/` when hosting behind a gateway. Set the same `AGENT_SERVICE_OWNER` on the merchant API and facilitator. This is the address of the Tidepool wallet that opened the canonical Base service vault and published current signed Base payment acceptance. Configure the shared permissionless facilitator secret. Keep the service endpoint record current. The new agent can purchase before opening its own vault.

The merchant API serves `/api/v02/agent`, `/api/v02/agent/deployment`, `/api/v02/agent/openapi.json`, and `/api/v02/treasury-setups` directly on its loopback listener. Vite proxies these paths during local development. For a hosted testnet, route these paths unchanged through the HTTPS gateway to that listener. Forward Authorization and x402 payment headers, preserve 402 and 409 responses, disable caching, and rate-limit preview and sponsored checkout. Keep the facilitator private. Mount persistent storage for the service databases and the shared preferences directory. [Hosting requirements](public-release.md)

Run `pnpm test:agent` with the local node and fixture ports available. The journey starts disposable chains, pays through the HTTP API, resumes the job, verifies LP credit and waits for a completed Sweep.
