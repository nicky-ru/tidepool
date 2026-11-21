# Acceptance and evidence

Every result is one of NOT RUN, PASS, FAIL or BLOCKED. A screenshot/mock is not a live transaction. Record commands, source commit, environment and artifact paths. Do not describe prepared GitHub Actions YAML as a successful hosted CI run.

## Bootstrap gate (Session 1)

- B01: Frozen install succeeds in a clean checkout with pinned runtime/package manager.
- B02: Formatting, lint, typecheck, meaningful tests and builds run through documented root commands.
- B03: Deliberate temporary lint/type/test failures are detected; changes are reverted and clean checks pass.
- B04: Solidity compilation and both intended Solidity/TypeScript test paths work; generated ABI consumption is demonstrated.
- B05: A browser smoke test runs headlessly using local servers and cleans up its processes.
- B06: Knip workspace entry points and duplication exclusions are configured intentionally.
- B07: CI uses the same commands, no real secrets/testnets, and reports failure correctly.
- B08: Root instructions, package ownership, environment templates and cloud setup notes exist.

## Local protocol/service gate (Sessions 2–7)

- L01: Six simulated payment-chain entries; both directions of arbitrary selected source/preferred pairs use the same logic.
- L02: Threshold boundaries, threshold greater than lot, exact lot, insufficient net maker funds, repeated lots without incoming deposits.
- L03: Largest free balance selection; numeric chain-ID ties; preferred chain excluded; acceptance-disabled but sweep-enabled sources included.
- L04: Every legal state transition and illegal transition; unknown/duplicate match handling; complete term binding.
- L05: Callback proxy AND coordinator authentication; origin emitter/chain/token validation; unauthorized react/configuration/claim/withdrawal attempts rejected.
- L06: Reservations block withdrawals; no overspending/negative free balance; payout recipients cannot be changed.
- L07: Reordered and duplicate prepares/acks; cancellation arrives before prepare; deadline boundary; prepared leg cannot self-refund on timeout.
- L08: Commit before/after deadline rules; committed decisions cannot be cancelled; one leg paid and commit replayed; no double transfer.
- L09: Failed token transfer retains entitlement; authorized local claim works once; reentrant/malformed token mocks cannot bypass reservation safety.
- L10: Missing status/accounting receipt recovered without moving funds twice.
- L11: Pre-funded and empty snapshots; newer transfer before older snapshot; duplicate snapshot; delayed older snapshot; same-block ordering; paused/resumed reconciliation.
- L12: Transfers between registered vaults, withdrawals into a registered vault, self-transfers and payout receipts are accounted once.
- L13: Stale inventory rejects safely; cancellation completes before another source starts; a rejected source does not cause an infinite loop; top-ups resume.
- L14: Configuration revision and readiness; pause leaves payments active; mid-flight policy updates prohibited; existing terms immutable.
- L15: x402 supported/verify/settle behavior on all manifest routes using controlled local fixtures; explicit atomic token pricing; EIP-712 domain checks.
- L16: Acceptance updates and stale-config fail-closed behavior; a settled request still receives its response; duplicate requests are safe.
- L17: Concurrent facilitator requests/restarts cannot reuse sponsor nonces or double-settle a payment; recovery after uncertain submission is tested.
- L18: Dashboard onboarding, exact amounts, configuration, depletion and recovery flows exercised through component/browser tests.
- L19: Fresh checkout installs, generates ABIs, typechecks, tests and builds with no undocumented dependency on caches, private files or funded keys.

For meaningful Solidity fuzz/property testing, include no double payment, reserved <= owned balance under supported token behavior, immutable decisions and no committed refund. Fixed regression seeds must reproduce failures. Coverage is supporting evidence, not a substitute for these cases.

## Required live gate (Session 8; NOT runnable tonight)

- T01: Real 0.01 USDC x402 purchase on Base Sepolia, Ethereum Sepolia and Unichain Sepolia.
- T02: Seed 9.99 USDC; a real 0.01 purchase crosses threshold and produces gross 10 / net 9.95 settlement.
- T03: Both secondary sources settle sequentially into the same preferred vault, with source selection evidence.
- T04: More than one lot settles without a further deposit.
- T05: Preferred-chain maker depletion produces a waiting state; top-up resumes automatically.
- T06: Pre-funded vault initialization is correct; interruption/reconciliation resumes with accurate balances.
- T07: Deliberately prevent one commit delivery, then restore funding/clear debt and retry. Prove the paid leg never pays again. Exercise claim if an unpaid entitlement exists; do not manufacture a canonical-USDC failure claim.
- T08: Close dashboard during execution and verify automation completes independently.
- T09: Capture payment, coordinator decision, both payouts and recovery hashes with contract addresses, chain IDs and exact amounts.
- T10: Measure inclusion-to-both-payout latency, phase timing, Reactive charges, each router's fees and facilitator gas separately. Record time-source/finality assumptions.

Live token-transfer failure is not required with canonical USDC. That failure is proven locally with a controlled token, separately from live callback-delivery recovery.

## Publication gate (Session 9)

- P01: User-approved Vercel deployment; hosted x402 route and facilitator smoke test.
- P02: Public open-source repository with source attribution, setup instructions and limitations; actual hosted CI results recorded after push.
- P03: Submission addresses/hashes and sub-three-minute demo script/video assets.
- P04: No secret in Git history or exports; preview deployments do not accidentally sponsor public transactions using production/demo signer secrets.

Use the matrix in `docs/evidence/README.md`; initialize every live/publication item as NOT RUN.
