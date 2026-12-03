# Tidepool Architecture

Tidepool separates **payment acceptance**, **treasury policy**, **pooled payout liquidity**, and **cross-chain coordination** across three EVM chains:

- **Payment chains:** Base Sepolia (`84532`) and Unichain Sepolia (`1301`) — host canonical 6-decimal USDC, `PooledRouter`, per-merchant `Vault` instances, and one shared `PoolVault` per route.
- **Coordination chain:** Reactive Lasna (`5318007`) — hosts `PooledCoordinator`, `TreasuryMandates`, and `PoolShareRegister`.

## Protocol roles & invariants

- **AI Agent / Merchant:** Opens a canonical custody `Vault` via `PooledRouter.createMerchantVault()`, signs off-chain x402 payment settings, and records an on-chain `TreasuryMandates` policy on Lasna. May withdraw unreserved vault USDC at any time.
- **Buyer / Payer Agent:** Signs an EIP-3009 `TransferWithAuthorization` for canonical USDC (`402` → `PAYMENT-SIGNATURE`). Pays zero native gas; the x402 facilitator sponsors submission.
- **Liquidity Provider (LP):** Deposits canonical USDC into `PoolVault` on Base or Unichain, receives non-transferable shares on `PoolShareRegister` after epoch pricing, accrues pool fees, and exits via pro-rata two-chain claims.
- **Operator:** Funds Reactive callback reserves, closes/prices share epochs, and triggers bounded manual recovery (`retryDecision`, status requests, or bound local payout retries).

**Core correctness invariants:**

1. **Integer atomic USDC:** All protocol amounts use 6-decimal integer atomic units (`uint256` in Solidity, `bigint` / decimal atomic strings in TypeScript).
2. **Irrevocable commit:** Once `PooledCoordinator` records `Decision.COMMIT`, no timeout, pause, owner action, or policy revision can cancel or refund the committed leg.
3. **Authenticated cross-chain messaging:** Routers verify both `_SERVICE_PROVIDER` (callback proxy) and injected `coordinator` address; `PooledCoordinator` verifies Reactive system caller and expected origin `(chainId, router, token)`.
4. **Separate recovery paths:** Callback-delivery retry, missing-receipt reconciliation, and local token-transfer retry to a bound recipient remain distinct and idempotent.

---

## System topology

```mermaid
flowchart TD
  subgraph Clients["Clients & Wallets"]
    AgentCLI["Autonomous Agent CLI / OpenAPI Client"]
    WebUI["Web App: /treasury · /pools · /liquidity · /operator/v02"]
  end

  subgraph Services["Off-Chain Services"]
    API["Merchant API (/api/v02/agent, /treasury-setups, /endpoints)"]
    Fac["Private x402 Facilitator (EIP-3009 Gas Sponsor)"]
  end

  subgraph Base["Base Sepolia (84532)"]
    BaseRouter["PooledRouter"]
    BaseMVault["Merchant Vault (USDC)"]
    BasePVault["PoolVault (USDC)"]
  end

  subgraph Unichain["Unichain Sepolia (1301)"]
    UniRouter["PooledRouter"]
    UniMVault["Merchant Vault (USDC)"]
    UniPVault["PoolVault (USDC)"]
  end

  subgraph Lasna["Reactive Lasna (5318007)"]
    Mandates["TreasuryMandates"]
    Coord["PooledCoordinator (AbstractReactive)"]
    Shares["PoolShareRegister"]
  end

  AgentCLI -->|"1. Discovery, preview, 402 checkout, step proofs"| API
  WebUI -->|"Reads & signed preferences"| API
  WebUI -->|"Direct RPC & wallet txs"| BaseRouter
  WebUI -->|"Direct RPC & wallet txs"| UniRouter
  WebUI -->|"Direct RPC & wallet txs"| Mandates

  API -->|"Verify & settle x402"| Fac
  Fac -->|"Sponsored transferWithAuthorization"| BaseMVault
  Fac -->|"Sponsored transferWithAuthorization"| UniMVault

  BaseRouter <-->|"Evidence events & Reactive callbacks"| Coord
  UniRouter <-->|"Evidence events & Reactive callbacks"| Coord
  Coord <-->|"Read SourceRule"| Mandates
  Coord <-->|"Close epoch & apply allocation"| Shares
  BaseRouter --- BaseMVault
  BaseRouter --- BasePVault
  UniRouter --- UniMVault
  UniRouter --- UniPVault
```

> **v0.3 On-Chain Automation Note:** In `pooled-testnet-002`, Reactive Lasna handles all cross-chain prepare, commit, payout, and fee-allocation callbacks on-chain, while `apps/merchant-api/src/pooled-treasury.ts` currently opens eligible matches and applies scarcity fee bands. Planned v0.3 work ports match opening and scarcity pricing directly into `PooledCoordinator` using [Reactive Cron subscriptions](https://dev.reactive.network/reactive-contracts#subscribing-to-cron-events) so no off-chain worker is required.

---

## Data model

```mermaid
erDiagram
  DEPLOYMENT ||--|{ ROUTE : configures
  DEPLOYMENT ||--|{ MERCHANT : scopes
  MERCHANT ||--o{ MERCHANT_VAULT : owns
  MERCHANT ||--|| TREASURY_MANDATE : authorizes
  ROUTE ||--|| POOL_VAULT : hosts
  POOL_VAULT ||--o{ LP_DEPOSIT : queues
  SHARE_REGISTER_EPOCH ||--o{ LP_DEPOSIT : prices
  SHARE_REGISTER_EPOCH ||--o{ EXIT_CLAIM : issues
  TREASURY_MANDATE ||--o{ SETTLEMENT_MATCH : governs
  SETTLEMENT_MATCH ||--|{ LEG_RECEIPT : settles
  AGENT_SETUP_JOB ||--|{ AGENT_SETUP_STEP : tracks

  DEPLOYMENT {
    bytes32 deploymentId PK
    uint256 coordinatorChainId
    address coordinator
    bytes32 poolId
  }
  ROUTE {
    uint256 chainId PK
    address router
    address token
    address poolVault
  }
  MERCHANT {
    bytes32 merchantId PK
    bytes32 participantId
    address owner
  }
  MERCHANT_VAULT {
    address vault PK
    uint256 chainId
    uint256 observedBalance
    uint256 reservedBalance
  }
  TREASURY_MANDATE {
    bytes32 merchantId PK
    uint256 revision
    uint256 sourceChainId
    uint256 destinationChainId
    uint256 accumulationThreshold
    uint256 operatingFloor
    uint256 grossLot
    uint256 minimumNet
    uint256 maximumFee
    uint256 expiresAt
  }
  POOL_VAULT {
    address vault PK
    uint256 accountedCash
    uint256 pendingDeposits
    uint256 payoutReserved
    uint256 exitClaims
    uint256 operatorFeesPayable
    uint256 poolFeesEarned
  }
  SHARE_REGISTER_EPOCH {
    uint256 epoch PK
    string phase
    uint256 supply
    uint256 preFlowNav
  }
  LP_DEPOSIT {
    bytes32 id PK
    address maker
    uint256 amount
    uint256 minimumShares
    string state
  }
  EXIT_CLAIM {
    bytes32 id PK
    address maker
    uint256 chainId
    uint256 amount
  }
  SETTLEMENT_MATCH {
    bytes32 matchId PK
    uint256 policyRevision
    string decision
    uint256 grossDebit
    uint256 netCredit
    uint256 operatorFee
    uint256 poolFee
    bool terminal
  }
  LEG_RECEIPT {
    bytes32 matchId FK
    uint256 chainId
    string legState
    uint256 amount
    bool allocated
  }
  AGENT_SETUP_JOB {
    bytes32 jobId PK
    bytes32 quoteId
    string paymentKey
    string nextAction
  }
  AGENT_SETUP_STEP {
    bytes32 jobId FK
    string step PK
    string chainReceipt
  }
```

---

## Autonomous agent onboarding & cross-chain Sweep

```mermaid
sequenceDiagram
  autonumber
  participant Agent as "Autonomous AI Agent"
  participant API as "Merchant API & Facilitator"
  participant Base as "Base Sepolia (Router / Vault / PoolVault)"
  participant Lasna as "Reactive Lasna (Coordinator / Mandates)"
  participant Uni as "Unichain Sepolia (Router / PoolVault)"

  Note over Agent,API: 1. x402-gated treasury setup
  Agent->>API: GET /api/v02/agent, /agent/deployment, /agent/openapi.json
  Agent->>API: POST /api/v02/treasury-setups/preview
  API-->>Agent: 200 {quote, plan} (verified locally via Keccak-256)
  Agent->>API: POST /api/v02/treasury-setups {quoteId}
  API-->>Agent: 402 Payment Required (0.01 USDC on Base Sepolia)
  Agent->>API: POST /api/v02/treasury-setups (PAYMENT-SIGNATURE + orderSignature)
  API->>Base: Facilitator settles EIP-3009 USDC into service vault
  API-->>Agent: 200 {jobId, accessToken, receipt}

  Note over Agent,Lasna: 2. Agent deploys its own vault & mandate
  Agent->>Base: PooledRouter.createMerchantVault()
  Agent->>API: POST /treasury-setups/{id}/steps/vault {hash}
  Agent->>Lasna: TreasuryMandates.setPolicy(merchantId, rev, rules)
  Agent->>API: POST /treasury-setups/{id}/steps/policy {hash}
  Agent->>API: POST /treasury-setups/{id}/steps/preferences {signature}

  Note over Base,Uni: 3. Incoming revenue triggers automatic 5s Sweep
  API->>Base: Buyer x402 payment settles into Agent Merchant Vault
  Lasna->>Base: PooledCoordinator prepare callback (reserve grossLot)
  Lasna->>Uni: PooledCoordinator prepare callback (reserve netCredit)
  Base-->>Lasna: Evidence(PREPARED)
  Uni-->>Lasna: Evidence(PREPARED)
  Lasna->>Lasna: Record irrevocable Decision.COMMIT
  Lasna->>Base: Execute source debit (Merchant Vault -> Base PoolVault)
  Lasna->>Uni: Execute destination payout (Unichain PoolVault -> Agent Wallet)
  Lasna->>Base: Allocate operatorFee + poolFee
  Base-->>Lasna: Evidence(PAID + SourceAllocated)
  Uni-->>Lasna: Evidence(PAID)
  Lasna->>Lasna: Finalize match (terminal = true)
```

---

## LP epoch deposit & pricing flow

```mermaid
sequenceDiagram
  autonumber
  participant LP as "Liquidity Provider"
  participant Base as "Base PoolVault & Router"
  participant Uni as "Unichain PoolVault & Router"
  participant Lasna as "PooledCoordinator & ShareRegister"

  LP->>Base: USDC.approve() + PooledRouter.queueDeposit(poolId, amount, minShares)
  LP->>Uni: USDC.approve() + PooledRouter.queueDeposit(poolId, amount, minShares)
  Note over Lasna: Operator closes epoch when ready
  Lasna->>Base: Seal up to 5 queued deposits & snapshot Barrier
  Lasna->>Uni: Seal up to 5 queued deposits & snapshot Barrier
  Base-->>Lasna: Evidence(Barrier: cash, free, feesEarned)
  Uni-->>Lasna: Evidence(Barrier: cash, free, feesEarned)
  Lasna->>Lasna: PoolShareRegister prices NAV, mints LP shares & opens exit claims
  Lasna->>Base: Callback applyAllocation(accepted, claims)
  Lasna->>Uni: Callback applyAllocation(accepted, claims)
  Base-->>LP: Credit accepted deposit or return excess to queue
  Uni-->>LP: Credit accepted deposit or unlock exit claim payout
```
