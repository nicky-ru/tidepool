# Reactive402 builder instructions

Read `README.md`, `docs/ARCHITECTURE.md`, `docs/RUNBOOK.md`, and `docs/STATUS.md` before changing files.

## Mission and scope

Build and maintain Tidepool (v0.2): cross-chain x402 USDC acceptance and pooled treasury Sweep rebalancing coordinated by Reactive Network on Lasna across Base Sepolia and Unichain Sepolia. Refill, mainnet deployment, and the Canvas particle interface are deferred.

## Working method

- Work through numbered session specs. Sessions are milestones, not mandatory separate chats.
- Complete bootstrap and protocol interfaces before delegating parallel implementation.
- Explicitly use subagents for independent work when available. Respect the environment's concurrency limit. If delegation is unavailable, continue sequentially and record that fact.
- Assign exclusive file/package ownership. The lead owns root configuration, the lockfile, shared interfaces, ABI generation and integration. Workers request shared changes from the lead.
- If agents share a filesystem, do not assume their edits are isolated. Workers must not run root format-fix, mutate the lockfile, delete artifacts used by another worker, or create Git commits while another writer is active. The lead checkpoints coordinated changes.
- Resolve routine implementation details autonomously using pinned-version official documentation. Record meaningful decisions. Do not wait overnight for aesthetic choices or optional credentials.
- If an invariant cannot be met, stop the affected feature, document the exact blocker, and continue independent work. Do not replace real behavior with a mock and label it complete.
- Re-read the relevant spec after context compaction. Maintain `docs/STATUS.md` and session handoffs.

## Correctness rules

- Use integer atomic USDC values (`bigint` in TypeScript), never floating-point money. USDC has six decimal places.
- A commit is irrevocable. No local timeout, owner action, pause or configuration change may refund a committed reservation.
- Authenticate both the callback proxy and the injected coordinator address. Authenticate the system caller and expected origin chain/router/token for observed events.
- Owners may withdraw only unreserved tokens. A replay must never move funds twice.
- Separate cached observed balances from on-chain free balances, reservations and paid/claimable states. Routers check actual inventory when preparing.
- Do not claim cross-chain atomicity, guaranteed finality, guaranteed delivery or one-second settlement. The testnet model assumes canonical origin receipts and eventual funded callback delivery.
- Keep callback-delivery recovery, local token-transfer recovery and missing-receipt recovery distinct.
- Do not silently weaken checks, increase thresholds or add broad ignore rules to make CI green.

## Toolchain and verification

Follow `docs/RUNBOOK.md`. Pin compatible versions after checking current official documentation. Do not copy version numbers from reference code without validating them. Use one package manager and one committed lockfile.

Tests must exercise behavior and failure paths. No empty-suite success, fabricated evidence, skipped critical cases, or tests that merely duplicate implementation logic. Local results and hosted CI results must be labeled separately. Testnet proof is a later local milestone.

Never edit generated ABIs manually. Changes to contract interfaces require regenerated artifacts, shared-fixture updates and dependent consumer checks.
