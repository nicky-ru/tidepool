# Tidepool Status & Testnet Proof

## Current release (`v0.2`)

- **Protocol & Contracts:** Pooled two-chain settlement (`PooledRouter`, `PoolVault`, `PooledCoordinator`, `TreasuryMandates`, `PoolShareRegister`) deployed as `pooled-testnet-002` on Base Sepolia (`84532`), Unichain Sepolia (`1301`), and Reactive Lasna (`5318007`).
- **Autonomous Agent Onboarding:** x402-gated treasury setup API (`/api/v02/agent`, `/api/v02/agent/openapi.json`, `/api/v02/treasury-setups`) and resumable CLI (`agent:setup`) verified end-to-end via `pnpm test:agent`.
- **Web App:** Vault-first `/treasury` onboarding & x402 payment receipts, direct-RPC `/pools` & `/liquidity` (maker share % and accrued fees), and `/operator/v02` epoch & recovery controls.

---

## Live public testnet evidence (`pooled-testnet-002`)

Confirmed on November 25, 2026 across 85 mined transactions ([itemized fee report](evidence/pooled-testnet-002-costs.md) · [CSV ledger](evidence/pooled-testnet-002-fees.csv)):

- **x402 Report Purchase (0.01 USDC on Base Sepolia):** HTTP `200`, 10,000 atomic USDC transferred into the wallet-created merchant vault (102,820 gas sponsored by facilitator).
  - [Base purchase receipt](https://sepolia.basescan.org/tx/0xd896af69e9e0b07b3c1ed06260ef7965bb44703d53f64165cc6314ab59ef579a)
- **LP Deposits & Epoch Share Pricing (10 USDC per chain → 20,000,000 atomic shares):**
  - [Base LP deposit](https://sepolia.basescan.org/tx/0xaa60da87eaf0444c8edf5e16cda483eb2d113b0597499c1839917217c4cd7d46) · [Unichain LP deposit](https://sepolia.uniscan.xyz/tx/0xb2a333b65361a9b6e808e83d6570ee785462c5a0377ac2c9a851301aa255ae13) · [Lasna epoch applied](https://lasna.reactscan.net/tx/0x772ab6235eb39323c62fefd76b3b54104435193599636dde5be5c8fcd2882d62)
- **5-Second Base → Unichain Sweep (`match 0x505b25274dcaef012406fb163e30db88b8afd8ac93cbbb784dae6369bb8c9545`, mandate rev 1):**
  - Base merchant vault debited `10,000` atomic USDC; Unichain pool paid `9,970` atomic USDC to the merchant wallet; Base source allocation credited `10` atomic USDC to the operator and `20` to the pool.
  - Opened at `15:16:37 UTC`, Base debit at `15:16:41 UTC`, Unichain payout & Lasna finalization at `15:16:42 UTC`.
  - [Lasna commit](https://lasna.reactscan.net/tx/0x2810685ecf97a8b692c55270bee9a11cd3ef4fa03bcedcffc84837105a3a445b) · [Base debit](https://sepolia.basescan.org/tx/0x1bc48913d58bd20bb8a4a63e11131bf739b366f75263a21d88e14d9e1b83d01a) · [Unichain payout](https://sepolia.uniscan.xyz/tx/0xaadc198cba4af67a39128898eec406290cf6a800c31bb1cb391cb9df4f2c98df) · [Base fee allocation](https://sepolia.basescan.org/tx/0x8ca2e49735bd7eac2468163cb4c4f688056874ab1a106262d470f00be1e69ce5) · [Lasna finalization](https://lasna.reactscan.net/tx/0x332d8cce5ed0b6430dbb062db07f7535623201d7ff135525e94413a4aa19f222)

---

## Pre-public release checklist

- [x] Deterministic CI gates (`pnpm verify`: format, lint, typecheck, Vitest, Hardhat, builds, Knip, jscpd, Playwright) and `pnpm test:agent`
- [x] Gitleaks secret scan passed on repository history (flagging only public testnet USDC contract addresses)
- [ ] Add `LICENSE` file before inviting external reuse
- [ ] Move internal financial/commercial models (`docs/financial-model.md`, `docs/v0.2/economics-comparison.md`, `docs/v0.2/open-questions.md`, `scripts/pooled-economics.mjs`, `scripts/pooled-release-comparison.mjs`) to Google Drive and remove from repo
- [ ] Re-run `gitleaks git --redact --log-opts=--all .` and confirm `git ls-files -- reports .vercel` is empty before making repository public
