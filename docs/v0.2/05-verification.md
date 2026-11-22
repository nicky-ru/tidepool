# 5. Integration and release decision

Run the normal local entry points from a clean v0.2 manifest. Record the revision, commands, balances, receipts and outcome of each scenario. Use the repo's pinned pnpm toolchain. Run the root verify gate after integration, including ABI regeneration, dependent typechecks, contract tests and browser journeys. Label local, hosted CI and testnet results individually.

| Exercise                                                               | Required observation                                                                                                |
| ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Two merchants, two independent LP identities, one merchant also an LP  | Separate treasury and LP custody, one pool share supply and conserved total assets after fees                       |
| Fund before observation, then replay and reorder events                | Reconciliation converges without duplicate credits or duplicate fee collection                                      |
| Opposing intents, one-way bursts, and competing withdrawal             | Local reservations protect committed funds and LP ownership reconciles after settlement                             |
| Callback delivery failure, local transfer failure, missing receipt     | Each recovers by its own path. Timeouts and operator actions cannot refund a commit                                 |
| Operator runs out of gas or provider reserves                          | New treasury work reflects unavailability. Previously committed obligations persist; recovery resumes after funding |
| Strict and flexible destination policies                               | Only authorized flows change direction. An unaffordable quote leaves the merchant's funds available                 |
| Wrong wallet, stale quote, browser reload, and mobile wallet rejection | User can identify account, chain, amount and pending state; UI reconstructs from authoritative records              |

Replay identical timed demand with equal starting capital through a standing maker, pooled inventory, and pooled inventory with merchant steering. Include zero fills, asymmetric demand, a prolonged reservation and coincident LP exits. Report external USDC moved, fill rate, time to usable proceeds, peak and average capital, merchant total fees, LP net return and operator costs including unsuccessful attempts. Compare with independent consolidation at the same deadline once quotes exist. Record assumptions and subsidies.

Close the engineering sprint after reproducible local proof. Make a separate commercial decision using the living data register. Advance to a funded pilot when actual merchant economics compare favorably with available alternatives, LP return clears participants' hurdle on total supplied capital, and operator revenue covers native spend, recovery and operating margin at observed utilization.
