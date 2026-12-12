# Tidepool Status & Testnet Proof

## Current release (`v0.3` in progress — Zero Worker · Zero Indexer)

### Onboarding fee endpoint expired (December 12, 2026)

The signed service merchant endpoint revision 2 expired at Unix time `1796890977` (December 10, 2026 at 08:22:57 UTC). The public manifest reports onboarding disabled and no accepted fee chains. The Base and Unichain source-vault relayer keys are reported as configured. Publishing a renewed endpoint requires the service owner signer `0x3b829cDbc28af09FBB0477802DF60Bcbdf389d53`, which was unavailable in the local environment. No renewal was submitted. See the [renewal procedure](RUNBOOK.md#post-deploy-initialization).

- **Protocol & Contracts:** Pooled two-chain settlement (`PooledRouter`, `PoolVault`, `PooledCoordinator`, `TreasuryMandates`, `PoolShareRegister`, `SweepAutomator`) with pure event-driven on-chain Sweep automation on Reactive Lasna (no worker, no Cron, no indexer). `pooled-testnet-004` deployed on Base Sepolia (`84532`), Unichain Sepolia (`1301`), and Reactive Lasna (`5318007`); `pooled-testnet-002` evidence preserved below.
- **Autonomous Agent Onboarding:** x402-gated treasury setup API (`/api/v02/agent`, `/api/v02/agent/openapi.json`, `/api/v02/treasury-setups`) and resumable CLI (`agent:setup`) with direct-RPC status reads.
- **Web App:** Direct-RPC `/treasury`, `/pools`, `/liquidity`, and `/operator/v02` (including `SweepAutomator` reserve tracking and client-side corrective rebalancing).

### Hermit Unichain → Base Sweep stall on 004 (December 9, 2026)

Hermit’s revision 1 policy was saved, but its Unichain vault never enrolled. The Lasna call trace shows that `onPolicyUpdated` received 20,831 gas and `enrollMerchant` received 294. Both calls ran out of gas. The coordinator caught the hook failure, so the policy receipt succeeded. The later 0.25 USDC x402 payment reached the policy’s source vault at Unichain block 69,979,689. [Policy transaction](https://lasna.reactscan.net/tx/0xf390d8f4d8354e5b5326196fdd263b01820cd352689792f3f6bc617382bfc132) · [Payment receipt](https://sepolia.uniscan.xyz/tx/0x0d3c8d11d29371da45fdd7c7b2bc14f0e943bd680d08450d810baf72054d6846)

On December 10, `syncMerchant` emitted `MerchantEnrolled` and `MerchantTracked` at Lasna block 10,393,524. Two blocks later the coordinator recorded 850,000 atomic USDC free in Hermit’s Unichain vault. [Enrollment receipt](https://lasna.reactscan.net/tx/0x34b3a5d99bab47ef391d94ef12003e3d6a0bb4ec20751bc47da215b91b945453) · [Vault snapshot](https://lasna.reactscan.net/tx/0xd0ddefba499714083dd21f0a27aed9c7a11899451e99398048bb3d64260259ea)

At block 10,393,528, the coordinator recorded the Unichain pool snapshot. The nested `openIntent` exhausted its 496,208 gas and `onCoordinatorUpdate` exhausted its 765,992 gas. The sweep stayed queued. No match opened through Lasna block 10,393,587 and no pool payout reached HermitTreasury through Base Sepolia block 69,827,974. [Unichain pool snapshot and call trace](https://lasna.reactscan.net/tx/0xf3cd6ecf8275994585917aa4578a191a21198dee4688b106d7606f34cb7cdaa8)

The replacement automator schedules an authenticated Lasna callback for match opening. In a read-only simulation against the historical 004 coordinator and system, overriding only the automator bytecode let the capped snapshot request that callback in 226,183 gas. A separate simulation of callback delivery with the corresponding snapshot and pending-request state used 1,080,997 gas, opened the 0.20 USDC lot, and requested both prepares. These simulations did not send transactions. Live callback delivery and payout remain pending. [Automator cutover](RUNBOOK.md#replace-the-004-sweepautomator)

Local verification covered all six snapshot arrival orders, wrong callback identities, insufficient callback gas followed by retry, duplicate delivery, and finalization under 900,000-gas reactive transactions. With Hermit's policy and pre-existing 850,000 atomic USDC, the local integration test settled three 200,000 lots and left 250,000 in the vault without a new deposit. The full Hardhat suite and the three-chain agent journey passed locally.

The operator installed the replacement automator at `0xdA4628E6aEC62b666C3b8D4a016Ea733B3aA93F4`. Lasna recorded its self-callback requests at blocks 10,407,206, 10,407,519 and 10,407,674. The system returned no delivery records for any of the three through block 10,408,065. The manual `drainQueue()` transaction at block 10,407,672 succeeded and requested two pool refreshes. It never called `openIntent`. The pool observations were already more than 120 seconds old, and Hermit's merchant observation had also expired by the time the new pool snapshots arrived. With all three observations fresh at historical block 10,407,534, a read-only simulation against the deployed replacement used 1,080,557 gas, opened a 200,000 atomic USDC match with 199,400 net credit, and requested both prepares. Live automatic callback delivery and payout remained unverified. [Manual drain trace](https://lasna.reactscan.net/tx/0x88c1e8cb0aa653e5d6b5e607840aa706370c63fc87d352b3737fc039ff6922fe) · [Latest self-callback request](https://lasna.reactscan.net/tx/0x12b599bc425fb9b900f1bd514f657e1082323ea760c62fdcee366ec26ec9e758)

---

### First live Hermit lot settled manually

After refreshing both pools and the merchant vault, the operator used `drainQueue()` at Lasna block 10,408,532. The match finalized as COMMIT at block 10,408,538 with both legs paid and fees allocated. Unichain debited 200,000 atomic USDC, Base paid 199,400 to HermitTreasury, and 600 went to fees. At Lasna block 10,408,626 there was no active match, one job remained queued, and the merchant vault held 650,000 atomic USDC. The manual settlement does not establish automatic continuation delivery. [Match opened](https://lasna.reactscan.net/tx/0xdca47491324360608bda27ea4774f94ee99d4307f8bf1fa1cc47c28a49b8bcb8) · [Unichain debit](https://sepolia.uniscan.xyz/tx/0x9d33573ec554bdf9b0cbe77461161bd9fb9fb844af0a184e0da233121fdc1807) · [Base payout](https://sepolia.basescan.org/tx/0x2aa6254a7732c1baae75f7f7a4525e38f52dd6dc80b919f9a1ca21b0724f523f) · [Finalization](https://lasna.reactscan.net/tx/0xbe13291069287d6d4086f77abc03f0ba143777178d8a54a707e10a41d3d5dc0d)

### Automatic continuation fallback

The Reactscan relay backend showed five pending Lasna self-callback requests with no relay record or destination transaction. For the manual match, the same backend showed confirmed relay submissions for both payment-chain prepares. This locates the missing evidence before execution on Lasna. The provider has not established the cause. [Lasna continuation relay record](https://lasna-api.reactscan.net/callbacks?txHash=0xbe13291069287d6d4086f77abc03f0ba143777178d8a54a707e10a41d3d5dc0d&page=1) · [Cross-chain prepare relay records](https://lasna-api.reactscan.net/callbacks?txHash=0xdca47491324360608bda27ea4774f94ee99d4307f8bf1fa1cc47c28a49b8bcb8&page=1)

The permissionless keeper fallback is implemented. In the three-chain test, a fresh Unichain transfer settled with the self-callback withheld, and late delivery of that self-callback did not open another match. Its live read-only mode located the current 004 automator and reported an eligible queue check. Live keeper submission requires a funded signer and a running process. [Keeper runbook](RUNBOOK.md#run-the-004-sweep-keeper-while-self-callback-delivery-is-unavailable)

An isolated Lasna probe with no Tidepool dependencies reproduced the self-callback stall. At block 10,409,792 it requested two callbacks to itself, with gas limits of 300,000 and 1,700,000. Through block 10,409,891, both had no recorded relay submission, destination transaction or delivery event. The probe still had 0.1 lREACT in reserve and zero debt. This reproduces the stall before application execution at both gas limits. The relay's internal cause remains unknown. [Probe request receipt](https://lasna.reactscan.net/tx/0x0fe3a4b23957198e39791f60bc17084ab45ac38c7fd525b63cd67d5fbf67c277) · [Probe relay status](https://lasna-api.reactscan.net/callbacks?txHash=0x0fe3a4b23957198e39791f60bc17084ab45ac38c7fd525b63cd67d5fbf67c277&page=1)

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
- [x] Add `LICENSE` file before inviting external reuse
- [x] Internal financial and commercial models moved out of the public repository
- [x] Re-run `gitleaks git --redact --log-opts=--all .` and confirm `git ls-files -- reports .vercel` is empty before making repository public
