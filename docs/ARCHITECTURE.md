# Engineering baseline

This is a design baseline to make Session 2 concrete. Session 2 must turn it into exact interfaces, state tables and executable fixtures. If a mechanism below conflicts with the current pinned Omni/x402 interfaces, adapt the mechanism and document why while preserving the accepted product decisions and invariants.

## Packages and ownership

Proposed layout (the bootstrap lead may refine names once, before parallel work):

```
apps/web/                  Vite React dashboard
apps/merchant-api/         Express paid endpoint and dynamic payment requirements
apps/facilitator/          official x402 SDK-backed verification/settlement service
packages/contracts/       Solidity, Hardhat, contract tests, deployment modules
packages/shared/          pure types, chain manifest schema, money, generated ABIs
packages/testkit/         event fixtures, simulated-chain adapters, local service fixtures
packages/config-eslint/   shared lint configuration
packages/config-ts/       shared TypeScript configuration
scripts/                  controlled setup, generation, evidence and export tools
docs/                     specs, decisions, status, handoffs and evidence
```

Keep shared code free of server-only secrets, wallet private keys and runtime side effects. Do not bundle server code into the dashboard. Raw ABI JSON and typed exports are generated from compiled interfaces/implementations, not hand-authored.

## Registry and readiness

Each chain entry identifies chain ID, CAIP-2 network, token address/decimals/EIP-712 metadata, RPC configuration, explorer links, callback proxy, router, merchant vault and maker vault. Static network metadata and deployed addresses are separate artifacts. Secrets and authenticated RPC URLs are not checked into the public manifest.

Suggested states: UNREGISTERED → SUBSCRIBING → INITIALIZING → READY, with PAUSED/NEEDS_RECONCILIATION operational flags. Separate acceptedForPayments, enabledForSweep and preferredChainId. Readiness must include authenticated subscription/snapshot completion, not just deployment of code.

The operator deploys coordinator then routers with the coordinator address, registers immutable router/token associations, and prepares maker vaults. The merchant's authorized wallet creates its vault through the appropriate router. Define an authenticated registration receipt path to Lasna; a user must not nominate arbitrary third-party vaults as their own. Finish registration/snapshots before exposing the chain in x402 options.

Use bounded registry iteration (default cap eight chains). Disable/removal cannot lose monitoring for a funded or reserved vault. Prefer retaining registry history over deleting identities.

## Match identity and state

Hash a domain-separated, complete immutable record: deployment/coordinator identity, match nonce, configuration revision, source/destination chain IDs, router/token/vault identities, source payer and recipient, destination payer and recipient, gross, net, fee and prepare deadline. The exact encoding must be shared by tests, events and clients.

Coordinator states:

| State      | Legal progression                                                 |
| ---------- | ----------------------------------------------------------------- |
| PREPARING  | collect exact matching prepared receipts; decide COMMIT or CANCEL |
| COMMITTED  | retry delivery, collect payout/status receipts; never cancel      |
| CANCELLING | resend cancellation, collect both cancellation acknowledgments    |
| COMPLETED  | both legs paid and accounting synchronized; immutable terminal    |
| CANCELLED  | both legs released/tombstoned; immutable terminal                 |

Store decision separately from delivery/accounting progress. COMMIT/CANCEL is write-once. CANCELLING is not a new opportunity to commit. Keep one active match until both payouts/accounting or both cancellation acknowledgments are complete.

When a prepared receipt is handled at/after the five-minute deadline and no decision exists, do not commit; choose cancellation or await explicit expiry according to the fixed Session 2 table. Recommended: record CANCEL immediately on such a receipt. A participant/operator may explicitly expire an undecided match at/after the deadline. No automatic expiry daemon is required.

Router leg states: UNKNOWN, PREPARED, REJECTED, CANCELLED, COMMITTED_UNPAID, PAID. Cancel an UNKNOWN match by recording a tombstone. PREPARED is reserved until authenticated commit/cancel, even after the deadline. Check deadline on a new prepare; never use deadline to reject a valid committed entitlement. Replays must compare the same terms, not accept a new payload under an old ID.

Rejects produce authenticated receipts instead of silently reverting when the reason is a normal inventory/readiness condition. Authorization/malformed inputs should revert. Rejected terms are terminal for that attempt; a later attempt has a new ID.

## Vault custody and payout

Each vault holds canonical USDC. Only its owner can request withdrawal of free funds. Only its registered router can reserve, release or pay reserved funds. No arbitrary external call, arbitrary ERC-20 allowance, delegatecall or owner bypass of reservations.

On commit, persist entitlement before attempting the token transfer. Structure the attempted payout so a token-transfer revert rolls back its local balance/reservation changes without erasing the parent's recorded entitlement. Use checks-effects-interactions, reentrancy protection and safe token wrappers. On success consume entitlement and reservation once. A claim cannot redirect the recipient. Both merchant and maker legs have symmetric recovery rights.

Do not mint tokens, implement a bridge, or add maker signatures per match. Maker consent comes from deployment admission and funding the vault under the fixed rules; its owner retains free-balance withdrawal rights.

## Accounting model and source positions

Use canonical source positions `(chainId, blockNumber, logIndex)` with block/transaction identity retained for duplicate detection and diagnostics. Confirm the pinned Omni `LogRecord` log-index semantics. Never compare positions across chains. Read event metadata from the authenticated log, not an arbitrary caller's proposed watermark.

Recommended implementable approach:

1. Each vault has an authoritative baseline `(balance, sourcePosition, initializationGeneration)` from an authenticated router snapshot or post-operation receipt.
2. Retain a bounded journal of canonical ordinary incoming transfers applied after that baseline. Deduplicate by source chain/block hash/transaction hash/log index.
3. When a newer baseline arrives at position P, replace the old baseline, discard journal entries at/before P, and retain/reapply ordinary incoming transfers after P. An older baseline cannot overwrite a newer one. A delayed incoming transfer at/before the baseline is already reflected and is ignored.
4. Every supported outflow occurs through a controlled vault/router operation. Its receipt includes actual post-operation balances for touched registered vaults. The receipt can advance those baselines rather than subtracting an outflow that an earlier/later snapshot already includes.
5. For a protocol payout, process sender and receiver together from the authenticated receipt. Do not independently credit a known managed-vault transfer and then credit it again from the receipt.
6. An owner withdrawal into another registered vault needs the same paired accounting. Unknown/external incoming transfers use ordinary transfer journals. Self-transfer cases must preserve the true balance.

For incoming transfers originating from a managed vault, defer credit pending its authenticated operation receipt. This is valid only if every possible outflow from a managed vault has the receipt path; enforce that contract invariant. Do not permanently discard an unexplained transfer. If its receipt is missing, reconciliation obtains an authoritative baseline that includes it. A receiver must not be scheduled using an unverified assumed paired credit.

Router functions should emit post-operation balance information immediately after their controlled token operation and before other mutable operations. A snapshot event must contain balances read in that source-chain transaction; the coordinator cannot obtain remote balances through a cross-chain Solidity view call.

A replayed status acknowledgment must not attach an old cached post-balance to a new source position. Emit a fresh balance report or a status-only receipt with no new accounting claim. Financial effect IDs and delivery receipt IDs are distinct. Replaying PAID status can confirm completion without repeating the transfer.

Before initialization, buffer events up to a defined limit. If a journal/buffer limit is reached, mark NEEDS_RECONCILIATION and pause scheduling for affected vaults; do not silently evict unincorporated entries. Reconciliation must allow progress without an unbounded gas loop. Specify bounded chunks or bounded ordered storage. Initial/rejoin snapshot generations cannot reactivate retired configurations.

This approach handles delayed older snapshots without subtracting unsigned balances into underflow. Session 2 must demonstrate same-block snapshots, transfers arriving before/after baseline delivery, paired operations and missing receipts with worked fixtures. Alternative algorithms are acceptable only with equally concrete proofs/tests and a recorded design decision.

## Scheduler and rejected attempts

Compute candidate free balances from observed balance minus known reservations, taking care that a post-payout baseline and its reservation release are applied atomically. The local router is the final authority during prepare.

After a rejection, await cancellation on both legs. Mark the rejected candidate ineligible until relevant inventory/readiness changes or explicit reconciliation/retry, rather than immediately selecting the same unchanged largest balance again. Use a balance/configuration revision per candidate or equivalent bounded mechanism. A later top-up must unblock it. Failures on preferred maker liquidity affect every source; do not burn gas cycling through them all.

Manual decision retries are authorized participant/operator actions. Resend only the stored decision and exact stored terms. A retry cannot choose a new recipient or amount. Rate-limit accidental repeated requests and show last requested/delivered status.

## Configuration and payment freshness

Only the merchant changes treasury policy. Registry/proxy/token mappings have operator-controlled setup rules; never let configuration swap custody identities under an active match. Stage policy changes while paused, reject changes while a match remains unresolved, refresh affected snapshots, and resume only when ready.

The paid endpoint obtains a coherent configuration revision and serves only ready accepted chains. Treasury pause is not an acceptance flag. Cache expiry is explicit and bounded (recommended 30 seconds); failed reads never renew it. On settlement, revalidate the submitted route and handle a concurrent configuration change before moving funds. A payment already successfully settled must still produce the resource response, even if acceptance is disabled immediately afterward.

For a quote invalidated before settlement, return refreshed payment requirements without charging. Document that acceptance propagation is bounded rather than instantaneous across server instances. Duplicate requests/payment authorizations need idempotent settlement/result handling.

## Facilitator runtime

Use official x402 scheme implementations and explicit token metadata. Confirm `/supported`, `/verify` and `/settle` interfaces against the pinned SDK. Do not assume the default public facilitator supports all demo chains.

Sponsor wallets, payment authorization IDs and transaction nonces must be safe across requests, crashes and multiple Vercel instances. A per-process mutex/nonce cache alone is insufficient. Session 5 must choose a durable coordination/idempotency mechanism (or prove a supported SDK mechanism does it). Provide a local implementation for tests and a documented hosted adapter/configuration. Do not buy/provision a remote database tonight. If a hosted dependency is needed, make it an explicit release prerequisite.

Scope gas sponsorship to admitted chains/tokens/merchant vaults. Put bounds on request sizes, timeouts and retries. Public access to a facilitator URL must not imply permission to spend gas on arbitrary routes. Secrets never enter client bundles or logs.

## Operational evidence

Capture source payment inclusion, observed Lasna event, prepare requests/acknowledgments, commit decision and both payouts. Use receipt/block timestamps plus observer monotonic timestamps where possible; label clock skew and finality assumptions. A route with insufficient liquidity is waiting, not successfully settled. Separately expose native balance, fee reserve and debt; use actual Omni payer/proxy interfaces to recover funding.

No mainnet guarantee follows from deterministic simulations or these testnet assumptions. The grant/CCTP comparison is documentation/future work only.
