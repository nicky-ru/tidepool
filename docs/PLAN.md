# Reactive402 v0.1 product plan

## Product

A merchant accepts x402 USDC payments on enabled chains and automatically consolidates proceeds on its preferred chain. Reactive Omni coordinates two local transfers between the merchant and a prefunded standing maker. USDC is not bridged or minted by this system.

Demo payment chains: Base Sepolia (84532), Ethereum Sepolia (11155111), Unichain Sepolia (1301). Coordinator: Reactive Lasna (5318007). Verify chain/token/proxy addresses against official sources before deployment. The registry and UI must support at least six simulated payment chains without chain-specific application branches.

Each deployment admits one merchant and one maker. Each role uses one owner address across chains; the two roles have distinct addresses. Each enabled chain has a callback router, merchant vault and maker vault. The operator deploys infrastructure, registers maker infrastructure, and funds automation. The merchant connects a wallet, creates its vaults, selects accepted chains, chooses a preferred chain and configures Sweep.

## Sweep

The merchant configures a fixed gross lot and a threshold. Default gross lot is 10 USDC (10,000,000 atomic units), minimum 5 USDC (5,000,000). Threshold must be at least the lot. The v0.1 maker spread is a fixed 0.05 USDC (50,000); net is gross minus spread.

A source is eligible when it is a ready, sweep-enabled secondary chain, its merchant free balance reaches the threshold and covers the lot, and the preferred chain's maker free balance covers the net. Select the eligible source with the largest observed free merchant balance; ties use ascending numeric chain ID. Do not resize a lot to fit partial inventory. Routers recheck actual inventory during prepare.

There is one in-flight match per merchant deployment. After both payouts are confirmed and accounting is updated, recompute eligibility. Repeat until no source qualifies. With threshold=lot=10 and a 25 USDC source, two successful sweeps leave 5 USDC even without another deposit. A higher threshold is reapplied after every lot; threshold=20, lot=10, balance=25 produces one lot and leaves 15.

Maker top-ups and relevant balance events can resume waiting work. A failed prepare cancels the attempt and must not create an immediate infinite retry loop. Other eligible sources may proceed once cancellation is acknowledged on both sides.

## Settlement

The source router reserves the merchant's gross amount for the source maker vault. The preferred router reserves the maker's net amount for the preferred merchant vault. Both report authenticated reservations. Lasna commits only after both valid acknowledgments arrive before the prepare deadline.

The prepare deadline is five minutes. Before commitment, a rejection or participant-triggered expiry results in a durable CANCEL decision. Unknown/late prepares cannot reopen a cancelled match. A COMMIT decision is immutable: no time limit refunds it. If delivery stalls, reserved funds may remain locked indefinitely and subsequent matches wait.

On commit, a router records the recipient's entitlement and attempts payout. A token-transfer failure preserves a claimable entitlement. If commit delivery fails, replenish the relevant fee funding/clear debt, resend the recorded decision, then claim only if needed. A missing acknowledgment is recovered through authenticated status/snapshot reporting. Replays never transfer twice.

Pause stops new matches but allows existing ones to finish or cancel. Owners can withdraw only free USDC. Configuration updates follow pause → resolve current match → update → reconcile affected vaults → resume.

## Accounting

Initialize from authenticated balance snapshots after subscriptions are active. Empty vaults are convenient but not required. Pre-funded onboarding and recovery reconciliation are mandatory. A vault remains initializing until its accounting baseline is established.

Observe narrowly filtered canonical USDC incoming transfers and authenticated router receipts. Account for both sides of protocol payouts without double-counting their ERC-20 transfers. Withdrawals to another registered vault also need an exact single-credit path. Maintain event identities, source-position watermarks and enough journal information to handle snapshots and transfers arriving out of order. Session 2 must make this algorithm explicit and prove it with fixtures before feature implementation.

Cached balance estimates schedule work; local vault inventory checks protect funds. A stale cache may cause a rejected prepare, never an unauthorized spend.

## Acceptance and configuration

Payment acceptance, sweep eligibility and readiness are separate concepts. Disabling acceptance removes a chain from new x402 options but keeps monitoring and allows remaining balances to sweep. Old snippets and authorizations cannot be recalled, and ordinary token transfers cannot be prohibited.

Treasury pause alone does not disable payments. The demo endpoint reads coordinator configuration and refreshes payment options automatically. It fails closed if it cannot establish a sufficiently fresh valid configuration. Already-settled purchases must still receive their response. Third-party endpoints using exported snippets need their own configuration update.

Export one x402 v2 `accepts` option per accepted ready chain with CAIP-2 ID, canonical USDC, chain-specific vault `payTo`, explicit atomic amount and verified EIP-712 metadata, plus the facilitator URL.

## Interface and economics

Build a polished functional React dashboard: onboarding, configuration, balances, reservations, maker inventory, current and past matches, transaction links, fee funding/debt, exact gross/spread/net amounts and manual recovery actions. Keep six-decimal amounts exact. All automation runs without the dashboard open.

The demo operator pays coordinator REACT, router destination ETH and facilitator purchase gas. Wallet users pay their own setup, withdrawal and manual recovery transactions. Report the 0.05 USDC as gross maker spread, not profit. Track facilitator gas separately from automation.

Measure payment inclusion to both payouts and phase latency. Do not equate Lasna block time with end-to-end settlement time. Report Ethereum separately. Snapshot/cron alternatives and profitability claims require measurements; implementing cron is not v0.1 work.

## Stack and delivery

pnpm + Turborepo; Hardhat 3 + viem; Vite + React + wagmi/viem; Express with official x402 SDK and self-hosted facilitator; shared manifest and generated ABIs.

Cloud builders use simulated chains and no funded secrets. Local integration performs live writes. Start with a reproducible local stack; prepare a single Vercel Services project containing frontend, merchant API and facilitator for the user's later deployment. Avoid correctness dependent on persistent in-process memory or background polling.

## Deferred

v0.2: Refill floors/targets, variable quote sizing, 0.50 USDC minimum refill, shortfall handling and multi-source refill policy. Also deferred: Canvas grains/draggable trays until live validation, per-chain owner identity linking, multiple merchants/makers, mainnet pilot, automatic retries, CCTP implementation, delegation for outbound x402 payments and public deployment tonight.
