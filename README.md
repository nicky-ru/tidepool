# Tidepool

Tidepool is a non-custodial, cross-chain USDC treasury and x402 payment acceptance protocol coordinated by **Reactive Network (Lasna)** across **Base Sepolia** and **Unichain Sepolia**.

Autonomous AI agents and merchants collect x402 USDC micropayments into their own on-chain vaults and publish Sweep mandates on Reactive Lasna. Independent liquidity providers (LPs) supply pooled USDC inventory on both payment chains so agents and merchants receive spendable payouts on their target chain in seconds without holding cross-chain gas or managing bridges.

```mermaid
flowchart LR
  Agent["AI Agent / Buyer"] -->|"x402 EIP-3009 USDC"| Fac["Gasless x402 Facilitator"]
  Fac -->|"Canonical USDC transfer"| Vault["Source Merchant Vault (Base Sepolia)"]
  Vault -->|"Sweep debit on COMMIT"| PoolSrc["PoolVault (Base Sepolia)"]
  RouterSrc["PooledRouter (Base)"] <-->|"Reactive events & callbacks"| Coord["PooledCoordinator & TreasuryMandates (Reactive Lasna)"]
  Coord <-->|"Epoch pricing & shares"| ShareReg["PoolShareRegister (Reactive Lasna)"]
  Coord <-->|"Reactive callbacks"| RouterDst["PooledRouter (Unichain)"]
  PoolDst["PoolVault (Unichain Sepolia)"] -->|"Net USDC payout"| Wallet["Agent / Merchant Wallet (Unichain Sepolia)"]
  LP["Liquidity Providers"] -->|"Supply & withdraw USDC"| PoolSrc
  LP -->|"Supply & withdraw USDC"| PoolDst
```

## Key capabilities

- **Autonomous Agent Onboarding (`x402` + OpenAPI):** Agents discover deployment metadata at `/api/v02/agent` and `/api/v02/agent/openapi.json`, pay a gasless 0.01 USDC setup fee via x402 (`402 Payment Required` → `PAYMENT-SIGNATURE`), deploy their own source vault, publish a Sweep mandate on Lasna, and resume deterministically from a local SQLite journal.
- **Non-Custodial Merchant Vaults:** Each merchant/agent identity gets a deterministic `Vault` per payment chain via `PooledRouter.createMerchantVault()`. Unreserved USDC is always withdrawable by its owner.
- **Pooled Liquidity & LP Shares:** Shared `PoolVault` contracts on Base Sepolia and Unichain Sepolia fund instant destination payouts. `PoolShareRegister` on Reactive Lasna prices two-chain NAV across epochs and accrues LP fees.
- **Web App (`apps/web`):** Wallet-backed UI for Treasury (`/treasury`), Pools (`/pools`), LP positions & fees (`/liquidity`), and Operator recovery (`/operator/v02`).

## Quick start

Requires Node `24.22.1` (see `.node-version`) and `pnpm@11.25.0`.

```sh
pnpm install --frozen-lockfile
pnpm verify        # Formatting, ESLint/Solhint, typecheck, Vitest, Hardhat, builds, Knip, jscpd, Playwright
pnpm test:agent    # End-to-end 3-chain autonomous agent setup, x402 payment, LP credit & Sweep
```

To run the full 3-chain local stack with the browser UI or reproduce the public testnet run, see [the runbook](docs/RUNBOOK.md).

## Live testnet proof (`pooled-testnet-002`)

Verified on **Base Sepolia (`84532`)**, **Unichain Sepolia (`1301`)**, and **Reactive Lasna (`5318007`)** on November 25, 2026:

- **End-to-end Sweep latency:** **5 seconds** from intent open (`15:16:37 UTC`) to spendable Unichain payout and Lasna finalization (`15:16:42 UTC`).
- **Explorer receipts & measured gas ledger:** See [docs/STATUS.md](docs/STATUS.md) and [docs/evidence/pooled-testnet-002-costs.md](docs/evidence/pooled-testnet-002-costs.md).

## Repository layout

| Workspace            | Purpose                                                                                                                                  |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/contracts` | Solidity (`PooledRouter`, `PoolVault`, `PooledCoordinator`, `TreasuryMandates`, `PoolShareRegister`), Hardhat tests & Ignition deployers |
| `packages/shared`    | Integer atomic USDC helpers, EIP-712 signing domains, generated ABIs, shared v0.2 read models                                            |
| `packages/testkit`   | Deterministic settlement fixtures and reference state machines                                                                           |
| `apps/facilitator`   | Sponsored x402 verification & EIP-3009 settlement service                                                                                |
| `apps/merchant-api`  | x402 gateway, autonomous agent setup API (`/api/v02/agent`), treasury worker & CLI client (`agent:setup`)                                |
| `apps/web`           | React + Vite UI (`/treasury`, `/pools`, `/liquidity`, `/operator/v02`)                                                                   |
| `e2e`                | Headless Chromium Playwright journeys                                                                                                    |

> **Note:** Workspace package names (`@reactive402/*`) and signed EIP-712 protocol domains retain the `Reactive402` identifier to preserve deployed contract and signature compatibility.
>
> **v0.3 On-Chain Automation Roadmap:** On `pooled-testnet-002`, Reactive Lasna executes all cross-chain prepare, commit, payout, and fee-allocation callbacks on-chain while a lightweight match-opener service (`apps/merchant-api/src/pooled-treasury.ts`) evaluates scarcity pricing and calls `openIntent()`. Migrating match opening and scarcity pricing directly into `PooledCoordinator` via [Reactive Cron subscriptions](https://dev.reactive.network/reactive-contracts#subscribing-to-cron-events) is planned for v0.3 to eliminate the off-chain opener completely.

## Documentation

- [Architecture & Diagrams](docs/ARCHITECTURE.md) — System topology, ERD, agent/Sweep sequence, and LP epoch flow
- [Runbook](docs/RUNBOOK.md) — Local 3-chain setup, autonomous agent CLI, and public testnet instructions
- [Status & Live Evidence](docs/STATUS.md) — Current build status and canonical `pooled-testnet-002` explorer receipts
- [Measured Testnet Costs](docs/evidence/pooled-testnet-002-costs.md) — Itemized 85-transaction gas and fee report ([CSV](docs/evidence/pooled-testnet-002-fees.csv))
