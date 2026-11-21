# Accepted decisions

These decisions came from the user during refinement. IDs are stable references for builders.

| ID  | Decision                                                                                                                                                |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D01 | Commit is irrevocable; indefinite delivery-related lock and one-in-flight blocking are acceptable for v0.1. Show the stalled state and recovery action. |
| D02 | Pre-funded onboarding must work. Request authenticated balance reports after subscribing; support future rejoining through reconciliation.              |
| D03 | Manual recovery first: clear debt/fund fee reserves, retry decision delivery, claim only if an unpaid entitlement exists.                               |
| D04 | Operator pays automation and facilitator gas; the 0.05 USDC maker spread is reported separately.                                                        |
| D05 | Largest eligible free merchant balance first; ascending chain-ID ties. No round-robin.                                                                  |
| D06 | Cloud builders implement/test; a local integration session deploys and verifies on testnets using funded disposable signers.                            |
| D07 | Configuration changes require pause, resolution of the current match, update, reconciliation, then resume.                                              |
| D08 | Operator deploys routers/coordinator and registers maker. Merchant connects, creates vaults, selects chains and configures Sweep in dashboard.          |
| D09 | Disabling payment acceptance removes new exported options but preserves monitoring and sweeping.                                                        |
| D10 | Full live validation gate is mandatory, not just a happy-path sweep.                                                                                    |
| D11 | Polished functional dashboard first. Canvas stream and draggable trays after validation.                                                                |
| D12 | Demo endpoint automatically refreshes coordinator configuration and fails closed when configuration is unreliable.                                      |
| D13 | Treasury pause does not stop valid x402 payment routes.                                                                                                 |
| D14 | One owner address per role across chains; merchant and maker are distinct roles. Different per-chain wallet linking is deferred.                        |
| D15 | Run locally first; the user later deploys the monorepo services to one Vercel project before publication.                                               |
| D16 | v0.1 is multichain Sweep-only. All Refill behavior is deferred to v0.2.                                                                                 |
| D17 | Tonight may build without pushing to origin. Publication comes later. Linters, formatting, tests, CI and code hygiene must be established in Session 1. |

## Builder defaults (engineering choices, not additional user answers)

These can be adjusted with a written rationale if correctness and scope remain intact:

- Bound the v0.1 registry at eight payment chains, test six, deploy three. No unbounded subscription/scanning loops.
- Keep the spread fixed at 50,000 atomic USDC units in v0.1. Neither merchant nor operator may silently change an existing match's economics.
- Manual retry calls are restricted to admitted participants/operator and protected against accidental rapid repeats. No autonomous retry daemon.
- Use an explicit configuration revision and initialization generation; match terms bind the revision and complete immutable terms.
- Establish a finite configuration freshness policy in Session 2/5; recommended maximum cache age is 30 seconds. Never extend freshness on an RPC failure.
- Use authenticated pause/reconcile operations and a safe degraded state on journal bounds or accounting uncertainty. Continue independent work; do not fabricate readiness.

Record deviations from these defaults in a new dated entry, with affected tests/specs. Do not silently change D01–D17.
