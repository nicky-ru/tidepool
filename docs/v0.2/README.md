# v0.2 builder handoff • pooled treasury Sweeps

For the Tidepool product, start with the [frontend handoff](frontend-handoff.md) and [public testnet walkthrough](testnet-walkthrough.md).

Build an automated cross-chain rebalancer for micropayment revenue. A merchant keeps collecting x402 USDC into its own vaults and can authorize pooled inventory to deliver usable treasury funds on another chain. Independent liquidity providers and merchants with idle working capital can own shares in the same pool. A merchant can use either service independently.

## Start a sprint

Read the root builder instructions and [v0.1 entry point](../START-HERE.md), then read this pack. This is the target for the explicitly commissioned v0.2 migration. Historical plans, acceptance records and testnet evidence describe v0.1. Some historical session files referenced by older guides are absent in this checkout. Use the current package manifests and [toolchain guide](../toolchain.md) to reproduce the baseline.

| Iteration                                           | Owner and deliverable                                                                     | Exit condition                                                                   |
| --------------------------------------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| [1. Establish the new boundary](01-cutover.md)      | Lead defines interfaces, terms, accounting fixtures and ownership                         | A reader can trace a two-merchant fill and LP exit across all balances           |
| [2. Pool and settlement](02-pool-protocol.md)       | Contracts worker builds pool accounting and authenticated settlement                      | Local receipts and failure tests establish conservation and safe recovery        |
| [3. Policy and services](03-policy-and-services.md) | Coordinator and services owners connect inventory signals, merchant policy and acceptance | A real local purchase and an eligible treasury intent follow separate lifecycles |
| [4. Product surfaces](04-product-ui.md)             | Web owner builds the merchant/LP product and operator console                             | Wallet-backed journeys pass on desktop and mobile layouts                        |
| [5. Integration and decision](05-verification.md)   | Lead integrates, runs gates and records evidence                                          | Another builder can reproduce the local release and explain its limits           |

Start with one shared pool across Base and Unichain local chain equivalents, canonical six-decimal USDC on each, and Reactive coordination modeled on Lasna. Allow multiple merchants and LPs. Keep chain identifiers explicit throughout. Treat Ethereum as a separately priced future pool candidate. Keep Refill, buyer discounts, agent rewards, production deployment and automatic bridge execution outside this sprint. Test scarce-side liquidity delivery by a participant through the same bounded two-leg settlement path.

At each checkpoint record changed assumptions, checks run, outstanding failures, ownership and the next entry point in the session handoff and status log. Keep raw economic observations and unanswered research prompts in the [living data register](open-questions.md). Builders can proceed with labeled local scenario inputs while the research agent collects evidence.

The [Step 1 checkpoint](step-01-handoff.md) links the frozen interface, local profile, accounting fixture and verification results.

The [Step 2 checkpoint](step-02-handoff.md) records the local pool protocol, signed settlement and LP accounting evidence.

The [Step 3 checkpoint](step-03-handoff.md) records merchant-scoped acceptance, treasury policy, the restartable local demo and the product UI entry point.

The [Step 4 checkpoint](step-04-handoff.md) links the wallet-backed product, operator console and local browser evidence.

The [Step 5 release checkpoint](step-05-handoff.md) links the local verification commands, scenario receipts, common-demand economics and funded-pilot decision.
