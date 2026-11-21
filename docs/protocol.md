# Protocol revision 1

This freezes semantics and compiled interfaces, not an implemented settlement system. Atomic USDC is uint256/bigint, six decimals. Canonical USDC without hooks/rebases/transfer fees is the production token assumption. Other tokens are test fault injectors.

## Roles, domain and readiness

Immutable merchant and maker owner addresses differ; operator controls infrastructure admission. Deploy coordinator on Lasna, then each router with immutable coordinator, coordinatorChainId, proxy, token and both owners. Each admitted owner calls createVault once on that router; vault identities are immutable. Operator registers at most eight chain/router/token tuples while paused and idle; no replacement/removal. Registration subscribes to that router's Registered/Report events. Registered identifies only vaults actually created by the trusted router. Operator cannot nominate arbitrary vault owners.

A discovery report at generation 0 can recover a missed Registered event. On discovery, subscribe to token Transfer events addressed to each vault BEFORE requesting generation 1 snapshots. INITIALIZING becomes READY only on an authenticated report of the requested generation with matching fixed vault identities. Reconciliation advances generation while preserving journal and overflow watermark, requests a new report, and disables scheduling until its snapshot covers uncertainty. No generation can reactivate a retired policy. Reports of another generation do not advance accounting. Router generation is monotonic: requestReport uses max(currentGeneration, requestedGeneration), never rolls back on an old request; it emits fresh balances with its current generation. Registered duplicates cannot reset readiness or generation. Acceptance requires READY independently of treasury pause.

Callback request payloads reserve a leading address(0). Omni replaces it with coordinator identity. Router checks msg.sender == pinned proxy AND injected address == pinned coordinator. Coordinator react checks msg.sender == pinned system AND admitted origin chain/router or canonical token, topic count/signature, complete field shape and vault identities. Unrelated logs are ignored. Callers cannot nominate watermark positions.

## Immutable terms and hash

`Protocol.sol` defines exact field order: coordinatorChainId, coordinator, nonce, revision, sourceChainId, destinationChainId, sourceRouter, destinationRouter, sourceToken, destinationToken, sourceMerchant, sourceMaker, destinationMerchant, destinationMaker, gross, net, spread, deadline. All integers uint256, identities address. Match ID is keccak256(abi.encode(keccak256(bytes("Reactive402.Match.v1")), terms)). This is standard ABI tuple encoding, never packed. Domain and coordinator chain/address prevent cross-deployment replay. Router validates its local chain/router/token/vault pair, distinct source/destination, nonzero complete identities, gross >= 5_000_000, spread == 50_000, net == gross - spread and immutable coordinator identity. Same ID always implies same complete terms. Both prepares use identical terms; payout source merchant→source maker gross, destination maker→destination merchant net. Nonce increases, never reused.

## Coordinator transitions

| Current                | Input                                            | Result                                                                                                                                      |
| ---------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| idle                   | eligible source and not paused                   | PREPARING, deadline=now+300, request both prepares, hold one active slot                                                                    |
| PREPARING, no decision | exact PREPARED receipt before deadline           | record leg ack; both acks choose COMMIT once                                                                                                |
| PREPARING, no decision | REJECTED or receipt at/after deadline            | choose CANCEL once; CANCELLING; request both cancels                                                                                        |
| PREPARING, no decision | participant/operator expire at/after deadline    | CANCEL; early expiry reverts                                                                                                                |
| COMMITTED              | PAID report                                      | record paid monotonically; update fresh accounting in same handler; both paid plus ready accounting → COMPLETED, clear slot, schedule again |
| CANCELLING             | CANCELLED report                                 | record tombstone/release ack; both → CANCELLED, clear slot, schedule another eligible source                                                |
| decided                | delayed PREPARED/REJECTED, expire, duplicate ack | never reverse decision; expiry reverts once decided                                                                                         |
| decided                | authorized retry after 10 seconds                | resend stored decision and exact stored terms; no new decision                                                                              |
| any                    | unknown match or wrong-origin report             | no match progress; valid fresh balance report may reconcile only its authenticated chain                                                    |
| terminal               | replay/status                                    | no new transfer, no resurrection, no new active slot                                                                                        |

The authoritative decision is separate from delivery and accounting. Late success of both prepares cannot override cancellation. One delivered commit does not authorize local expiry of the other leg. Pausing prohibits new matches only. All existing decisions/recovery can progress while paused.

## Router transitions

| State            | Prepare                                                                                         | COMMIT                                                  | CANCEL                                      | Claim/status                                         |
| ---------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------- | ------------------------------------------- | ---------------------------------------------------- |
| UNKNOWN          | validate terms; before deadline and sufficient inventory reserve → PREPARED, otherwise REJECTED | reject (coordinator only commits acknowledged prepares) | validate terms, durable CANCELLED tombstone | no claim; fresh report                               |
| PREPARED         | same terms idempotent                                                                           | irrevocable COMMITTED_UNPAID; attempt payout            | release once → CANCELLED                    | no claim before commit; fresh report                 |
| REJECTED         | remains rejected                                                                                | reject                                                  | CANCELLED                                   | report                                               |
| CANCELLED        | remains cancelled                                                                               | reject                                                  | idempotent                                  | report                                               |
| COMMITTED_UNPAID | no regression                                                                                   | retry only fixed entitlement                            | reject                                      | admitted participant/operator claim, fixed recipient |
| PAID             | no regression                                                                                   | status only                                             | reject                                      | no transfer; fresh report                            |

A prepared reservation has NO local timeout release or owner override. Entitlement is recorded in the parent call before a separately reverting payout attempt. Token failure rolls back the attempted token/reservation mutation while retaining COMMITTED_UNPAID. On success, reservation is consumed exactly once. Vault has no approvals/arbitrary calls; owner withdrawal checks free balance and is routed back through an authenticated router accounting hook. Reentrancy guards cover payout/withdrawal and router control flow. Self-transfer withdraw changes neither true balance nor final free balance.

## Accounting: bounded baseline plus journal

Per vault: initialized baseline (balance, blockNumber, logIndex, generation); at most 64 canonical ordinary incoming journal entries (event ID, position, amount); degraded flag and maximum uncertain source position. Event ID hashes chainId/blockHash/txHash/logIndex. Position ordering is lexicographic (blockNumber, logIndex), within one chain only. Omni exposes normalized EVM logIndex; block-global ordering is the standard EVM assumption and MUST be cross-checked against real source receipts in Session 8 before live readiness. Local fixtures explicitly use block-global indices. Conflicting canonical identities for one position mark reconciliation required; no claim of reorg handling.

An incoming transfer from an external address to a vault is journaled once when after the baseline. At/before the baseline it is already reflected and ignored. Before initialization it is buffered by the same bound. Observed balance = baseline balance + sum(journal entries after baseline). A fresh report reads BOTH vault balances in its origin transaction, emitted immediately after any controlled outflow and before another mutable operation. Its authenticated log position is the watermark: if newer, replace both baselines and discard entries at/before it; retain/reapply later entries. A report cannot supply an arbitrary proposed position. Never subtract an outflow asynchronously from a potentially newer baseline.

Transfers whose sender is either managed vault are deferred, never independently credited. Every vault outflow emits the router's fresh paired Report, so both sides of payouts, vault-to-vault withdrawals and self-transfers reconcile together. A missing operation report leaves receiver credit unavailable; requestStatus/reconcile emits a NEW report with NEW balance reads. A paid status retry cannot reuse an old post-balance at a new position. A report includes matchId and LegState only as status, never as a second financial delta. PAID status is monotonic even if its older accounting watermark is superseded by a newer report. Completion requires both PAID statuses and valid accounting, not callback submission.

On journal overflow, do not silently evict unseen credits: set degraded, retain bounded entries, and track maximum discarded source position. A reconciliation report may restore readiness only when its position >= that maximum, then its authoritative balance covers dropped entries. An older snapshot cannot clear degraded. Each handler scans at most 64 entries per affected vault; at most eight chains. No unbounded historical duplicate set is needed: baseline filters older logs and the bounded journal identifies retained events. Managed transfer deferral tracks the maximum pending source position; a report past it clears uncertainty. It can conservatively pause scheduling until a report, rather than scheduling a known incomplete balance.

### Independent worked traces (atomic units abbreviated)

- Baseline 10 at position 90; deposit +3 at 105 arrives; snapshot balance 12 at 100 arrives last: replace baseline with 12, retain +3 at 105, result 15. Replay 105 leaves 15. Delayed deposit at 99 is ignored.
- Deposit +5 at 98; withdrawal leaves actual balance 7 at 100, report arrives first: baseline 7; delayed deposit 98 ignored, balance 7. Deposit +2 at 101 makes 9.
- Source 20, receiver 4; payout 10 emits Transfer at 100 and paired Report at 101 with (10,14). Transfer first: defer then report (10,14). Report first: establish (10,14), older Transfer ignored. A status replay at 110 reads current balances, not the cached (10,14).
- Withdrawal from merchant to maker has identical paired handling; self-transfer leaves (20,4) unchanged. Missing paired receipt: don't assume receiver gained; fresh report at 120 recovers actual balances without invoking payment.
- Same-block report index 5 after transfer index 4 includes it; transfer index 6 survives. Numeric chain IDs do not order positions across chains.

## Scheduler, policy and retries

Observed free balance is max(0, observed balance minus outstanding local reservations) until paid/cancelled reports atomically update accounting and release observed locks. A newer unrelated snapshot may already include a payout while its PAID status is delayed; saturating free avoids underflow/double scheduling, and the one-active gate waits for the missing status. A fresh snapshot is never proof that an unresolved entitlement was cancelled. Only ready sweep-enabled secondary chains qualify at threshold>=gross; preferred maker free must cover net. Select maximum source free, ties ascending numeric chain ID. Acceptance=false does not exclude sweeping. Fixed lots: 25 with lot/threshold10 → 15 → 5; threshold20 →15 then wait.

Failed prepare chooses cancellation, waits for both acknowledgments, suppresses the failed candidate at its inventory/config revision. A fresh report with unchanged balances is NOT a relevant change. Actual relevant balance/readiness/config changes or explicit participant reconciliation can unblock it. Destination maker rejection suppresses all sources until preferred inventory changes/reconciliation. Retry decision is manual and rate-limited; a missing transport receipt, failed token transfer and missing accounting receipt have distinct recovery paths.

Merchant configuration requires paused, no unresolved match, valid preferred chain/lot/threshold, bounded unique admitted chain lists. Revision increments; affected chains need reconciliation before resume. Monitoring never stops merely because acceptance is disabled. Treasury pause leaves accepted READY payment options available.

## Service/UI contract and freshness

Shared `TreasuryAdapter` owns coherent configuration, explicit per-chain values/status, bounded history and action receipts. Unknown/unavailable data is a tagged value, never zero. Mock adapter implements this same interface and is visibly simulated. Only real adapters switch wallets or submit transactions.

Config cache age max 30 seconds; failed refresh never renews fetchedAt. Routes bind revision, CAIP-2 network, canonical token/EIP-712 metadata, vault and explicit 10_000 atomic price (0.01 USDC). Revalidate a submitted route BEFORE sponsor settlement; changed revision returns fresh requirements without charging. Successfully settled purchases keep a durable result and can be retrieved after acceptance changes. Third-party exported snippets are revision/time snapshots and require independent updating. Durable authorization idempotency and sponsor nonce coordination are Session 5 requirements, with no in-memory production fallback.

## Trust and deferred proof

Canonical origin logs and eventual funded Omni delivery are assumptions, not atomicity/finality guarantees. Commit can lock funds indefinitely and block subsequent matches. Gas funding is operator-paid; owner setup/withdrawal/recovery wallet actions are separate. Native contract balance, provider reserve and provider debt differ. Read/pin actual economy interfaces before live funding; never assume an ETH transfer clears debt. No mainnet/public deployment is authorized. Session 8 must validate real log positions, proxy injection, USDC domains, fee interfaces and funded delivery.

## Authorization and read surface freeze

Only merchant can pause/resume/configure. Operator alone admits chains. Both admitted owners plus operator may reconcile, expire, requestStatus, retryDecision, claim and coverDebt. Router announce is callable by those same admitted roles and reports only immutable created vaults. createVault is only for the corresponding owner. Vault withdraw is owner only. Vault reserve/release/pay and its router accounting hook are router/vault authenticated. Recovery cannot change recipients or committed terms. Native top-ups may be sent by anyone; privileged recovery uses admitted roles.

ICoordinator freezes configuration(), participants(), chainIds(), chainView(), activeMatch(), getMatch(). ChainView combines readiness, flags, observed balances and known reservation amounts. Consumers saturate free at zero if a newer balance precedes a delayed paid status. Bounded history is reconstructed from MatchOpened/DecisionRecorded/MatchFinished using deployment start blocks and pages; no unbounded browser scan. Fee reserve/provider debt read adapters use separately pinned provider metadata; unsupported/unavailable fee reads stay unavailable, never zero.

Review regression: journal at150; deferred managed transfer at200; conflicting event at150 must retain uncertainty200. Snapshot175 cannot clear degradation. All uncertain-position updates take max, including conflict paths. Invalid/nonfinite configuration times and zero/invalid route addresses fail closed.

The testkit mock intentionally admits only the merchant wallet and represents report delivery synchronously; it is not proof of chain transport. It enforces expiry time, fixed leg/chain claim recipients, paired claim balances and managed/self withdrawal accounting. Reconcile/createVault mark READY only as explicit simulated report delivery. Real adapters must await authenticated readiness.
