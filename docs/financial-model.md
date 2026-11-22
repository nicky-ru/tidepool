# Reactive402 financial feasibility model

The first live Sweep moved **10.00 USDC** from the merchant to the maker on Unichain Sepolia and **9.95 USDC** from the maker to the merchant on Base Sepolia. A **0.01 USDC** purchase triggered it after prior funding brought the source vault to 9.99 USDC. The **0.05 USDC gross spread** belongs to the maker under v0.1. The operator pays facilitator and automation fees. [Live Sweep evidence](evidence/first-live-sweep.md) · [v0.1 decisions](DECISIONS.md)

**Pilot decision.** Use **10 USDC lot / 10 USDC threshold** for the Base–Unichain testnet baseline. Budget sponsorship explicitly while measuring the cost of a purchase below the threshold and the incremental cost of a Sweep. In the production scenarios below, a larger lot can make treasury operations cheaper per dollar moved. Each purchase still incurs its own settlement and observation costs. Under the modeled fee and volume ranges, **0.01 USDC purchases require a subsidy, cheaper settlement, or a mix of larger purchases that covers the shortfall**. Price Ethereum independently.

## Live fee ledger

| Charge                                                  | Payer and asset                             | Recorded for the first live run                                                                                             |
| ------------------------------------------------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Buyer settlement on Unichain Sepolia                    | Facilitator sponsor, ETH                    | Signed limit of 200,000 gas and cap of 1,600,000 wei/gas. Actual receipt spend unavailable.                                 |
| Purchase observation and match processing on Lasna      | Coordinator, lREACT                         | Open, commit, and completion observed. Actual provider charges unavailable.                                                 |
| Source prepare and payout callbacks on Unichain Sepolia | Source router, ETH                          | Payout execution was 149,910 gas × 1,500,000 wei = **224,865,000,000 wei**. Full sender fee and router charges unavailable. |
| Preferred prepare and payout callbacks on Base Sepolia  | Preferred router, ETH                       | Payout execution was 149,953 gas × 6,000,000 wei = **899,718,000,000 wei**. Full sender fee and router charges unavailable. |
| Ethereum Sepolia                                        | Ethereum router or facilitator sponsor, ETH | No purchase or payout on this route in the measured match.                                                                  |

The two payout receipts account for **0.000001124583 ETH in transaction execution fees**. That figure describes the callback transactions at the chain level. Use the router's actual provider charge for the operator's cash cost. For facilitator receipts, use `gasUsed × effectiveGasPrice` plus L1 data and any applicable chain operator fee. Setup transactions are one-time expenses. Reserve deposits and vault funding are cash tied up, and paying existing provider debt settles fees already incurred. Record top-up transaction gas separately. Keep live testnet amounts in native units. [Machine-readable live evidence](evidence/first-live-sweep.json) · [Base network fees](https://docs.base.org/specifications/transactions/network-fees) · [OP Stack fee specification](https://specs.optimism.io/protocol/exec-engine.html) · [Reactive fee accounting](https://dev.reactive.network/economy)

## Model inputs and break-even rules

| Input in USDC unless specified                           |    Low |   Base | Stress |
| -------------------------------------------------------- | -----: | -----: | -----: |
| Base or Unichain purchase, including Lasna observation   | 0.0005 |  0.002 |  0.008 |
| Base–Unichain incremental automation per completed Sweep |  0.005 |  0.020 |  0.100 |
| Maker fixed cost per Base–Unichain lot                   |  0.005 |  0.010 |  0.050 |
| Ethereum purchase, including Lasna observation           |   0.10 |   0.50 |   2.00 |
| Incremental automation per Sweep with one Ethereum leg   |   0.10 |   0.50 |   2.00 |
| Maker fixed cost per lot with one Ethereum leg           |   0.02 |   0.10 |   0.30 |
| Maker variable cost per USDC swept, both route classes   |  5 bps | 12 bps | 30 bps |
| ETH price in USD for repricing native fees               |  2,000 |  3,500 |  5,000 |
| REACT price in USD for repricing native fees             |   0.02 |   0.05 |   0.10 |

These inputs are illustrative sensitivities. To update them, convert observed or quoted native fees using timestamped prices and a 1 USDC ≈ 1 USD assumption, then replace the USDC inputs. Use the Ethereum purchase row only for purchases on Ethereum. Use the Ethereum Sweep row whenever either payout leg is on Ethereum. Incremental Sweep costs include prepare, commit delivery, payout, and report processing above the cost of observing an ordinary purchase. Allocate retries and failed attempts to the operation that triggered them when repricing. The maker cost rows approximate inventory financing, occasional recovery, and the cost of returning inventory to the preferred chain. Replace those proxies with measured replenishment costs and average capital employed × annual funding rate × days / 365 when available.

The tables use one merchant and one active source route for a 30-day month. Use **30 USDC/month** of allocated operator overhead, a **50 bps** merchant ceiling for treasury spread, and a **5%** ceiling for combined payment and treasury fees as planning assumptions. Replace those ceilings with the merchant's actual unit margin and an independent consolidation quote. Compare the quote at the same size and frequency, including transaction fees, bridging costs, and time until funds can be used.

| Role      | Calculation                                                                                                                                                                                                                                                                       |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Merchant  | Preferred proceeds per lot = gross lot − spread. Monthly net proceeds = purchases × average ticket − total Sweep spread − merchant service fees. Check the merchant's product contribution after its own costs and compare treasury fees and wait with independent consolidation. |
| Maker     | Profit per settled lot = spread − coordinator fee − maker fixed cost − gross lot × maker variable cost. Track gains and capital by chain because the source receipt cannot replenish the preferred vault by itself.                                                               |
| Operator  | Monthly cost = purchases × cost per purchase + completed Sweeps × incremental cost per Sweep + allocated overhead. Compare with maker fees plus merchant service fees. Include deployment amortization in overhead if recovering that cost.                                       |
| All roles | Payments and vault principal are transfers. The spread and coordinator or merchant service fees cancel when summing role cash flows. External gas, infrastructure, financing, and replenishment costs remain.                                                                     |

Let `L` be the gross lot, `T` the threshold, `S` the spread, `q` daily source volume, and `A` the average ticket. For smooth inflow from an empty vault, estimate **first Sweep wait as `T / q` days** and steady-state interval as `L / q`. Increasing the threshold at a fixed lot leaves approximately `T − L` in the source vault immediately after a Sweep. It delays the first transfer without reducing steady-state Sweeps per dollar. These are accumulation targets. Execution, blocked inventory, and callback recovery add time. For bursty traffic, size from conservative per-chain volume and leave time for execution. The one-in-flight limit also caps aggregate throughput across routes. [Scheduling and recovery policy](PLAN.md) · [Coordinator implementation](../packages/contracts/contracts/Coordinator.sol)

With maker-funded Sweep automation and merchant-funded purchasing, the minimum break-even spread is **incremental Sweep cost + maker fixed cost + `L × maker variable cost`**. The maximum affordable spread is the smaller of **`0.005 × L`** and **`L × (0.05 − purchase cost / A − 30 / (30 × q))`** under these assumptions. A route is feasible when the minimum fits below that ceiling, the threshold fits the time target, and the maker can fund the destination. Add a margin buffer above break-even before quoting a fee. With a target of `D` days and a chosen spread, minimum daily source volume is the greater of `T / D` and `(monthly overhead / 30) / (0.05 − purchase cost / A − S / L)`. A zero or negative denominator leaves no volume that can recover overhead under the cap.

## Lot, threshold, and route decisions

Sweep economics below use candidate lots **5, 10, 25, 50, and 100 USDC** and the 50 bps treasury limit. Each row covers Sweep automation and maker costs. Purchase costs and the timing target are applied in the next table.

| Route and fee case       | Lots supported with the current 0.05 spread | Lots supported with variable spread | Break-even spread at 10 USDC |
| ------------------------ | ------------------------------------------- | ----------------------------------- | ---------------------------: |
| Base–Unichain low        | 10, 25, 50                                  | 5, 10, 25, 50, 100                  |                        0.015 |
| Base–Unichain base       | 10                                          | 10, 25, 50, 100                     |                        0.042 |
| Base–Unichain stress     | None                                        | 100                                 |                        0.180 |
| One Ethereum leg, low    | None                                        | 50, 100                             |                        0.125 |
| One Ethereum leg, base   | None                                        | None                                |                        0.612 |
| One Ethereum leg, stress | None                                        | None                                |                        2.330 |

The following table gives the **smallest qualifying lot** for one-day / three-day accumulation targets with `T = L`. It includes the 5% combined fee limit and operator overhead. A dash means no candidate lot qualifies. The mixed ticket averages **0.028 USDC** from 80% of purchases at 0.01, 15% at 0.05, and 5% at 0.25.

| Route and fee case                                 |                     Ticket | Volume per day | Current spread, 1d / 3d | Variable spread, 1d / 3d |
| -------------------------------------------------- | -------------------------: | -------------: | ----------------------- | ------------------------ |
| Base–Unichain, all cases                           |                       0.01 |  5, 25, or 100 | — / —                   | — / —                    |
| Base–Unichain low                                  |              0.028 or 0.05 |            100 | 10 / 10                 | 5 / 5                    |
| Base–Unichain low                                  |                       0.25 |      25 or 100 | 10 / 10                 | 5 / 5                    |
| Base–Unichain base                                 |                       0.25 |             25 | — / —                   | — / 50                   |
| Base–Unichain base                                 |                       0.25 |            100 | 10 / 10                 | 10 / 10                  |
| Base–Unichain stress                               |                       0.25 |            100 | — / —                   | 100 / 100                |
| L2 purchases, Ethereum payout, low                 |       0.028, 0.05, or 0.25 |            100 | — / —                   | 50 / 50                  |
| L2 purchases, Ethereum payout, low                 |                       0.25 |             25 | — / —                   | — / 50                   |
| Ethereum purchases and one Ethereum leg, all cases | 0.01–0.25, including mixed |  5, 25, or 100 | — / —                   | — / —                    |

All other pairings of the tested tickets, volumes, and cases have no qualifying lot. If customers buy on an L2 and treasury pays out on Ethereum, apply the L2 purchase fee separately. Under low fees, a 50 USDC lot at **0.145 USDC** spread would cover Sweep and maker costs. With 0.25 USDC L2 tickets and 25 USDC/day, it meets the three-day target with an estimated **4.49%** combined fee load. At base fees even a 100 USDC lot with one Ethereum leg requires a **0.72 USDC** spread, above the modeled 50 bps ceiling. An Ethereum purchase alone consumes **40%** of a 0.25 USDC ticket even in the low case.

**Threshold choice.** Start at one lot. At 25 USDC/day, a 50 USDC lot reaches its first Sweep in two days at `T = 50` and four days at `T = 100`. A two-lot threshold makes sense when the merchant deliberately wants to retain around one lot on the source chain and can wait longer. The 50 USDC L2 base case at a 0.25 ticket needs **at least 24.88 USDC/day** over a three-day horizon at `T = 50`, or **33.34 USDC/day** at `T = 100`, rounded up to cents.

## Who pays and how much capital is needed

| Funding model                         | Economics                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Operator-sponsored pilot              | Buyer pays the displayed price and maker keeps the full spread. The operator budgets all recurring fees. Set an explicit time and spend budget for the pilot.                                                                                                                                                                                                                                                                                                    |
| Maker shares spread with operator     | Charge per lot after both legs settle, from the existing spread. Cap the fee at spread minus maker costs and maker margin. At the 10 USDC base case the maker has **0.028 USDC** available before margin. A **0.020 USDC** fee can cover modeled Sweep automation and leaves the maker **0.008 USDC**. Purchase costs and overhead still need funding.                                                                                                           |
| Merchant service fee plus maker share | Use a merchant subscription or billed usage for per-purchase costs and overhead. Keep the buyer's 0.01 USDC price all-in. At a 10 USDC lot funded entirely by 0.01 purchases, the whole 0.05 spread would supply only **0.00005 USDC per purchase**, before maker costs or callbacks. To make one-cent purchases sustainable, measure a cheaper settlement path, identify an explicit subsidy or merchant budget, or quantify cross-subsidy from larger tickets. |

The lot and threshold are configurable today, with a 5 USDC minimum lot. The spread is fixed at 0.05 USDC, and the testnet endpoint quotes 0.01 USDC per purchase. A subscription, usage bill, or maker settlement could be invoiced off-chain. Automated fee collection and variable spread would require protocol changes and match terms that bind the agreed fees. Collecting USDC from the maker would still leave the operator responsible for funding ETH and REACT budgets. [Protocol parameters](protocol.md) · [Current fee allocation](DECISIONS.md)

### Worked Base–Unichain base case

Assume **100 USDC/day**, **0.25 USDC** tickets, a **10 USDC** lot and threshold, and one-way flow for 30 days. That gives **12,000 purchases** and **300 Sweeps**. The merchant pays **54 USDC** for purchase costs and overhead and **15 USDC** in spread. It retains **2,931 USDC**, a **2.3%** combined fee burden before its own product costs. The maker keeps **2.40 USDC** after **6.60 USDC** of modeled costs and **6 USDC** in fees to the operator. The operator breaks even on **24 USDC** of purchase costs, **6 USDC** of Sweep automation, and **30 USDC** of overhead. Combined role proceeds are **2,933.40 USDC**, equal to **3,000 USDC** of purchases minus **66.60 USDC** in modeled external costs. At the same volume with all **0.01 USDC** tickets, the worked fee schedule would consume **21.5%** of merchant sales. At the 0.042 USDC break-even spread, modeled costs alone consume **21.42%**.

Under the 5% fee ceiling, that one-cent-only case needs the combined settlement and Lasna observation cost to fall to **0.00035 USDC per purchase** or lower. At the modeled **0.002 USDC** cost per purchase, it could instead break even on a blended average ticket of at least **0.057143 USDC** at the same daily volume. With only 0.01 and 0.25 USDC tickets, roughly **one purchase in five** would need to be at 0.25 USDC. This assumes the merchant pools costs across purchases. The tested 80/15/5 mix falls short in the base fee case.

The maker needs **9.95 USDC** per pending destination payout. One day's expected drain is **99.50 USDC**. Starting with **109.45 USDC** covers that day plus one extra lot, provided replenishment arrives within a day. With solely one-way flow and no replenishment, the preferred vault can fund **11 lots**. For another route or lead time, budget `(ceil(q × replenishment days / L) + buffer lots) × (L − S)` at the destination. Use the combined drain when multiple sources share that vault. Retain extra inventory for delays, and check whether the resulting capital charge still fits the spread.

For operator runway, divide each usable wallet balance or fee reserve by its **own** daily spend in native units. Track the facilitator wallet per purchase chain and provider reserves per contract. To illustrate the base case, allocate the 0.002 purchase cost as 0.0018 to sponsorship and 0.0002 to Lasna, and the 0.020 Sweep cost as 0.004 to Lasna and 0.008 to each router. At the base FX inputs, a seven-day budget is **0.00144 ETH** in the Unichain sponsor wallet, **16.8 REACT** for the coordinator, and **0.00016 ETH per router**. These illustrative allocations sum to **7 USDC** of variable native fees over seven days. Allocated overhead adds another 7 USDC. Size a stress budget using stressed fee and traffic inputs and include recovery headroom. An operator surplus on one chain cannot directly cover a depleted reserve on another.

## Applying the model to pooled Sweeps

The variable-spread tables locate cost-coverage floors. Sustainable quotes also need to compensate LPs on total capital and cover coordinator operating risk. In v0.2, opposite merchant flows reuse inventory. Model external replenishment at its actual frequency and size. With 1,000 USDC swept one way and 800 in reverse, the net shift before fees is 200 USDC. The order of those fills determines how much spendable capital must already be on each chain.

For an illustrative 50 USDC fill, 49.88 reaches the destination merchant, 0.03 goes to the operator on source, and the pool receives the remaining 49.97 on source. Against the bilateral base proxies of 0.020 for automation and 0.070 for maker costs, this leaves 0.010 and 0.020 respectively. Pool-specific costs can move either margin. At 60 fills per month, the respective surpluses are only 0.60 and 1.20 USDC. Use the pooled replay to test whether pooling improves the returns enough to attract capital. [Migration handoff](v0.2/README.md)

Track missing receipts, market data, operating costs and pilot decisions in the [living evidence register](v0.2/open-questions.md).
