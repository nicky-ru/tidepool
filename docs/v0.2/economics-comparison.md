# v0.2 release economics comparison

**Commercial decision on 2026-11-25: hold the funded pilot.** The synthetic replay supports sharing inventory across merchants with opposite flows and honoring explicit permission to retain funds locally. It also shows missed deadlines under sustained one-way flow and a committed payout that delays both LP exits. Operator revenue falls short of modeled costs in every case. A commercial decision needs observed corridor demand, all-in consolidation prices for equivalent execution, participant return requirements, and receipts for acceptance, settlement and recovery. [Living data register](open-questions.md)

## Reproduce the replay

From the repository root, run this dependency-free script with the [repository's pinned Node version](../../.node-version). It emits fixture inputs, order-level outcomes, the settlement and exit timeline, and separate cash ledgers in atomic USDC. No credentials, external requests or chain state enter the replay.

```sh
node scripts/pooled-release-comparison.mjs > /tmp/reactive402-release-economics.json
```

The three designs start each six-hour case with **120 USDC on Base and 120 on Unichain**. They receive the same merchant receipts, order release times, deadlines and authorized destinations. Each merchant releases a 50 USDC order once synthetic purchases have accumulated the required lot. Each order has 65 minutes from release to usable funds. The ordinary cross-chain payout takes five minutes after admission. These are fixture values.

| Design               | Inventory access and mandate handling                                                                                                                                                                                                                           |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Standing maker       | One standing dealer services both merchants through two bilateral books, each funded with 60 USDC per chain and a 0.50 USDC per-chain floor. The dealer pays the requested chain from that merchant's assigned book. It cannot borrow the other book's capital. |
| Pooled               | Both merchants can draw from one book with a 1 USDC per-chain floor. The pool pays the requested chain.                                                                                                                                                         |
| Pooled with steering | The same pooled book and fee schedule. When the merchant has authorized keeping the receipt on the originating chain, the merchant can use the full 50 USDC there at release. Retaining it consumes zero pool liquidity and incurs zero treasury spread.        |

The standing maker is a modeled bilateral counterfactual. A single dealer permitted to share inventory across merchants would get the same inventory access as the pooled design under these scheduling and fee assumptions. The replay measures effects of sharing and steering under that capital allocation. Effects attributable to the ownership structure remain unmeasured.

Each design uses one settlement slot across both merchants. Admit the oldest funded order while there is enough time for a normal payout. If all eligible orders lack destination funds, use the slot to send one 50 USDC replenishment when the source book can afford principal, cost and its floor, and the modeled arrival still leaves five minutes to settle. The simulated rail takes 45 minutes and costs the LPs 0.05 USDC per batch, inclusive of modeled rail and gas costs. There is no extra capital injection, entry or closing transfer. A simulated normal fill reconciles both legs at payout, with fees realized once. The test does not estimate actual rail performance, per-chain payout timing or deployment costs.

## Merchant execution and external USDC

Cross-chain fill rate counts completed cross-chain payouts over all requested orders, including any resolved locally. Cross-chain wait is from order release to spendable destination USDC and includes the late committed payout. Missed and cancelled orders have no observed time to destination funds. The on-time column counts cross-chain payouts and authorized local retentions separately. External USDC counts replenishment principal in either direction and excludes internal settlement, exiting LP funds, and merchant purchase receipts.

| Scenario                                   | Design               | Cross-chain fills | On time, cross-chain + local | Mean / max wait, min | External USDC | Merchant fees, USDC |
| ------------------------------------------ | -------------------- | ----------------: | ---------------------------: | -------------------: | ------------: | ------------------: |
| Zero fills                                 | All three            |               0/1 |                        0 + 0 |                    — |             0 |                   0 |
| Opposing demand                            | Standing maker       |               3/6 |                        3 + 0 |              20 / 50 |            50 |                0.36 |
| Opposing demand                            | Pooled or steered    |               6/6 |                        6 + 0 |                5 / 5 |             0 |                0.72 |
| Asymmetric burst                           | Standing maker       |              7/10 |                        7 + 0 |           44.29 / 65 |           100 |                0.84 |
| Asymmetric burst                           | Pooled               |              6/10 |                        6 + 0 |              35 / 60 |           100 |                0.72 |
| Asymmetric burst                           | Pooled with steering |              7/10 |                        7 + 2 |           27.86 / 60 |            50 |                0.84 |
| Prolonged reservation and coincident exits | Standing maker       |               2/6 |                        1 + 0 |          117.5 / 180 |            50 |                0.24 |
| Prolonged reservation and coincident exits | Pooled               |               4/6 |                        3 + 0 |             63 / 180 |            50 |                0.48 |
| Prolonged reservation and coincident exits | Pooled with steering |               4/6 |                        3 + 1 |             63 / 180 |            50 |                0.48 |

The zero-fill case combines 5 USDC of below-threshold acceptance with a qualifying lot cancelled before commit. The opposing case has 150 USDC gross demand in each direction. The asymmetric case has 400 USDC forward and 100 reverse, with reverse demand arriving after the initial burst. The pooled queue without steering loses one more order to expiry than the standing maker in that ordering. Steering retains two authorized 50 USDC lots and frees the shared book to satisfy other orders. A lower merchant fee total can accompany fewer successful payouts because the fee is charged only on settlement.

In the lock case, an irrevocable commit at minute 10 reserves 49.88 USDC at destination against a 50 USDC merchant source debit. Delivery fails at minute 20. Recovery makes proceeds usable at minute 190, 115 minutes after the merchant's deadline. Two LPs request redemption at minute 55. Both price at minute 190 from the same pre-exit snapshot and are fully paid at minute 200, a 145-minute wait. Each LP is redeeming half its original position. The pool reserves a basket of 42.4925 Base USDC and 17.53 Unichain USDC per LP. The standing dealer pays a different basket from each bilateral book. The steered merchant can use a locally authorized lot at minute 60 while the slot remains locked.

## Liquidity provider and operator results

Peak supplied capital is 240 USDC in every row. Average supplied capital includes all idle, reserved and in-transit principal and keeps pending exit principal in the denominator through delivery. It is 240 USDC in the first three scenarios and 186.666666 USDC in the lock scenario, after 120 USDC of original principal has been returned at minute 200. Fee income and changes in NAV are tracked separately from supplied principal. This excludes merchant vault money and the operator's native reserves.

LP net return includes realized LP fees less external rail charges. The modeled capital charge uses 5% annual simple opportunity cost with a 365-day year, on time-weighted supplied capital. The charge is 0.008220 USDC at full capital and 0.006393 USDC in the lock scenario. This is an illustrative hurdle. A six-hour synthetic return does not establish a repeatable annual return or compensate for unmeasured loss and indefinite exit delay.

| Scenario                                   | Design               | Peak / avg supplied capital, USDC | LP net return, USDC | LP return after capital charge, USDC | Operator cost, USDC equiv. | Operator margin, USDC equiv. |
| ------------------------------------------ | -------------------- | --------------------------------: | ------------------: | -----------------------------------: | -------------------------: | ---------------------------: |
| Zero fills                                 | All three            |                         240 / 240 |                   0 |                            −0.008220 |                      6.164 |                       −6.164 |
| Opposing demand                            | Standing maker       |                         240 / 240 |                0.22 |                             0.211780 |                     33.160 |                      −33.070 |
| Opposing demand                            | Pooled or steered    |                         240 / 240 |                0.54 |                             0.531780 |                     33.220 |                      −33.040 |
| Asymmetric burst                           | Standing maker       |                         240 / 240 |                0.53 |                             0.521780 |                     55.240 |                      −55.030 |
| Asymmetric burst                           | Pooled               |                         240 / 240 |                0.44 |                             0.431780 |                     55.220 |                      −55.040 |
| Asymmetric burst                           | Pooled with steering |                         240 / 240 |                0.58 |                             0.571780 |                     55.240 |                      −55.030 |
| Prolonged reservation and coincident exits | Standing maker       |                  240 / 186.666666 |                0.13 |                             0.123607 |                     33.169 |                      −33.109 |
| Prolonged reservation and coincident exits | Pooled or steered    |                  240 / 186.666666 |                0.31 |                             0.303607 |                     33.209 |                      −33.089 |

A completed cross-chain payout deducts 0.12 USDC from the merchant's lot, directing 0.09 to the maker or pool and 0.03 to the operator. The assumed operator cost is 0.006 per prepare and 0.014 per completed settlement, with 0.008 per unsuccessful attempt, 0.005 per manual recovery, 0.004 per paid exit leg, and 0.10 of overhead per window. The cancellation costs 0.014 and earns no revenue. The prolonged commit incurs 0.013 of failure and recovery cost in addition to ordinary settlement and 0.016 of exit delivery costs. There are no modeled principal losses, native-token conversion costs or native working-capital charges. Gas and recovery costs are synthetic USDC equivalents.

The buyer pays 0.01 USDC for each purchase. The operator sponsors acceptance at 0.001 USDC per purchase plus 0.0001 USDC for observation. This subsidy applies to every completed purchase in the input, even if its treasury order expires, stays local or never reaches the threshold. It totals 6.05 USDC in the zero-fill case, 33 USDC in each six-order case and 55 USDC in the asymmetric case. Merchant acceptance fees and acceptance or subscription revenue are all zero. This leaves even the subsidy-free operator margin slightly negative in some cases, including the steered asymmetric burst at −0.03 USDC.

## Independent consolidation at the same deadline

The living register records both directions of Circle's production fee API on 2026-11-25. The quoted components below apply to one 50 USDC transfer using medium forwarding. The replay fee for a completed cross-chain Sweep is 0.12 USDC. This comparison uses the same transfer size and would require the same 65-minute deadline to spendable funds. [Dated Circle benchmark](open-questions.md#circle-replenishment-benchmark)

| Direction       | Circle speed | Quoted charge incl. forwarding, USDC | Remaining below 0.12 USDC for source gas and any other charges |
| --------------- | ------------ | -----------------------------------: | -------------------------------------------------------------: |
| Base → Unichain | Fast         |                             0.057154 |                                                       0.062846 |
| Base → Unichain | Standard     |                             0.050654 |                                                       0.069346 |
| Unichain → Base | Fast         |                             0.064110 |                                                       0.055890 |
| Unichain → Base | Standard     |                             0.054110 |                                                       0.065890 |

Circle's documented averages of approximately 8 seconds for Fast attestation and 15–19 minutes for Standard attestation on these routes cover the attestation stage. A direction-matched quote and receipt including source execution, destination minting and spendable arrival are still needed to rank the options at the deadline. An independent route would be cheaper than the modeled Sweep at this size if its remaining costs fit the corresponding amount above and the funds arrive in time. Grouping transfers can change the result only when the merchant's cash-out cadence and deadline permit it. Compare acceptance costs separately using the merchant's actual payment mix. [Dated Circle benchmark](open-questions.md#circle-replenishment-benchmark)

Before funding a pilot, establish how many merchants need these moves and how often, price both options through actual receipt-to-spendable outcomes, and confirm that LP net return on total supplied capital clears participants' required return under stressed exit timing. Confirm that collected operator revenue funds native execution, recovery and operating margin at observed utilization or explicitly funds the acceptance subsidy. The [Step 5 verification spec](05-verification.md) tracks the separate local engineering gate.
