# Tidepool public testnet transaction costs

The November 25, 2026 walkthrough contains **85 identified mined transactions** for deployment `pooled-testnet-002`. Base Sepolia received the buyer’s 0.01 USDC in the merchant vault. A separate pooled Sweep paid 0.00997 USDC on Unichain Sepolia and allocated 0.00001 USDC to the operator and 0.00002 USDC to the pool. Release ID `0x7a8ca220d89fb2ee78d2b5a682e1ed872efd4211fd757d460d4fa1152f54147e`, mandate revision 1, match `0x505b25274dcaef012406fb163e30db88b8afd8ac93cbbb784dae6369bb8c9545`. The precise working-tree commit at signing was not recorded. [Full CSV with explorer links](pooled-testnet-002-fees.csv) · [Walkthrough receipts](../STATUS.md#first-public-pooled-sweep-confirmed)

The buyer paid at **14:27:07 UTC**. After operator and merchant setup, the worker opened the intent at **15:16:37**, the Base debit landed at **15:16:41**, and the Unichain payout and Lasna finalization both landed at **15:16:42**. That gives **5 seconds** from opening the intent to the spendable payout by block clocks. The full **49 minutes 35 seconds** from purchase includes manual setup. The walkthrough did not time finality or isolate the worker polling delay.

## Expenses by activity

These amounts sum the transaction sender’s cost for direct calls and the operator-funded provider charge for callbacks and reactions. Each row in the CSV contributes once. The two ETH networks share a unit. Their chain IDs remain separate in the ledger. All native values are testnet units.

| Activity                                                                    | Mined transactions |                  ETH |               lREACT |
| --------------------------------------------------------------------------- | -----------------: | -------------------: | -------------------: |
| Deploy contracts, admit participants, fund initial reserves and reconcile   |                 33 | 0.000055871801831870 | 1.117042300010298935 |
| Create merchant vault and record mandate                                    |                  2 | 0.000004216947084440 | 0.034169900000341699 |
| Sponsor the purchase                                                        |                  1 | 0.000000756652623942 |                    0 |
| LP approvals and deposits                                                   |                  4 | 0.000002964524394075 |                    0 |
| LP deposit observations, epoch close, pricing, delivery and acknowledgments |                 14 | 0.000004546855500000 | 0.247883900000614509 |
| Later coordinator reserve top-up                                            |                  1 |                    0 | 0.004408900000044089 |
| Enroll merchant, request inventory and process reconciliation               |                  9 | 0.000001787849250000 | 0.091944300000337555 |
| Open, prepare, commit, pay and allocate the Sweep                           |                 19 | 0.000006358829400000 | 0.313703900000888109 |
| Collect the operator fee and observe collection                             |                  2 | 0.000000819554765662 | 0.017762800000000000 |

## Who paid

The merchant paid **0.00000421694708444 ETH + 0.034169900000341699 lREACT**, the LP paid **0.000002964524394075 ETH**, and the facilitator paid **0.000000756652623942 ETH**. The buyer authorized a 0.01 USDC debit. The connected wallets’ gasless acceptance and preference signatures generated no transaction fee. The two LP deposits contributed 20 USDC of principal.

The operator directly spent **0.000054716215847532 ETH + 1.218319700012183197 lREACT**. Its provider reserves funded another **0.0000146686749 ETH + 0.5744264 lREACT**. Native transfer values in the CSV include reserve principal. For example, the 2.4 lREACT top-up cost 0.004408900000044089 lREACT in transaction fees.

The origin callback relayer paid **0.000024186984605802 ETH** in submission fees and received **0.0000146686749 ETH** from the callback providers. Its net gas expense was **0.000009518309705802 ETH**. The successful Base debit alone cost the relayer 0.000002856231742451 ETH while the Base reserve paid it 0.0000015501024 ETH. The Unichain payout cost 0.000002328332479184 ETH and its reserve paid 0.00000030132465 ETH. Include only the relayer’s _net_ expense if combining these roles. [Base debit](https://sepolia.basescan.org/tx/0x1bc48913d58bd20bb8a4a63e11131bf739b366f75263a21d88e14d9e1b83d01a) · [Unichain payout](https://sepolia.uniscan.xyz/tx/0xaadc198cba4af67a39128898eec406290cf6a800c31bb1cb391cb9df4f2c98df)

The Lasna executor received **0.5744264 lREACT** in 29 system-contract reimbursements and spent **0.42654 lREACT** in network fees. Its observed net receipt was **0.1478864 lREACT** before operating expenses. For each execution the transaction-level state diff confirms that the executor’s balance change equals reimbursement less submission fee. Eleven of the 16 origin callback submissions served setup, epoch operations or reconciliation outside the five Sweep callbacks.

## Production gas sensitivity

The last three CSV columns reprice the 37 Base and Unichain transactions using their measured gas, the public mined testnet transaction bytes and the production GasPriceOracle. The matched production blocks at 2026-11-25 15:16:41 UTC were **Base 62147131** (5,964,302 wei/gas base fee) and **Unichain 64871442** (500,000 wei/gas base fee). Execution uses a zero tip. L1 data pricing uses `getL1Fee(bytes)` and operator pricing uses `getOperatorFee(uint256)` at those blocks. The final three columns are hypothetical sender costs. Production contract state, chain IDs, signatures, inclusion tips and reserve tariffs can change the result. [Base reference block](https://basescan.org/block/62147131) · [Unichain reference block](https://uniscan.xyz/block/64871442)

The example Base payment reprices to **653,120,357,409 wei** (613,249,531,640 execution + 39,870,825,769 data + 0 operator fee), or **0.002286 USD** using the model’s illustrative 3,500 USD/ETH. On a 0.01 USDC purchase the sponsor would spend roughly 23% of the ticket at those inputs. The testnet buyer and merchant did not pay that USD amount. Production Lasna-equivalent coordinator pricing and provider fee schedules require separate assumptions.

## Compare with the benchmark

The actual merchant paid 30 bps in settlement fees. Applying that same rate to larger lots gives the following **illustrative merchant quotes** versus the November 25 Base → Unichain Circle schedule. Circle subtotals use medium forwarding and exclude source gas. The original $0.01 fill provides one observed Tidepool price. The larger lots have no matched live Tidepool quote, inventory commitment or delivery-time sample. [Benchmark and route parameters](../v0.2/open-questions.md#circle-replenishment-benchmark)

| Lot in USDC | Tidepool at 30 bps | Circle Fast plus forwarding | Circle Standard plus forwarding |
| ----------: | -----------------: | --------------------------: | ------------------------------: |
|          10 |           0.030000 |                    0.051954 |                        0.050654 |
|          50 |           0.150000 |                    0.057154 |                        0.050654 |
|         100 |           0.300000 |                    0.063654 |                        0.050654 |

At 50 USDC the illustrative Tidepool quote is 0.092846 USDC above the Fast subtotal. The comparison changes with source gas, execution deadlines and actual quoted spreads. The reverse direction requires separate measurement.

## How to audit the ledger

1. Start with the release-specific Ignition journals, the facilitator receipt, indexed router/coordinator events, and the worker’s pending and completed transaction hashes. Read receipts from chain IDs 84532, 1301 and 5318007. Check the historical LP approval events on each token and operator nonces through the walkthrough. Discover Reactive work that emits no application event by examining coordinator reserve changes and transactions invoking the system contract. Deduplicate by chain ID and transaction hash. Preserve each block hash, transaction index and receipt status.
2. For Base and Unichain, calculate execution fee as receipt gas used times effective gas price. Add receipt L1 data fee and the historical GasPriceOracle result for `getOperatorFee(gasUsed)` at that receipt block. For a Lasna user transaction, the RPC supplies gas price on the transaction and gas used on the receipt. Direct wallet balance changes provide a cross-check after accounting for sent value. [OP Stack fee components](https://docs.optimism.io/stack/transactions/fees)
3. For a reactive execution, inspect the successful system-contract transfer to the transaction origin with `debug_traceTransaction` and the call tracer. For origin callbacks, compare provider `reserves(router)` and `debt(router)` immediately before and after the block, checking that there was one provider call and corroborating against trace transfers when available. The reserve expense is the drop in reserve plus any increase in debt. Preserve the observed amount even if the relayer’s gas cost differs. [Reactive provider accounting](https://dev.reactive.network/economy)
4. Attribute the five origin match callbacks and Lasna blocks 9226405–9226409 to this Sweep. Count the enrollment/reconciliation before opening and fee collection after finalization separately. Include the failed wallet submission with a zero tip only as an unmined attempt, with no chain receipt or fee charged. A failed RPC response alone cannot establish a payment failure. Use canonical receipts to resolve journal timeouts.

Coverage follows this deployment, the test accounts’ protocol interactions and the evidenced match. Faucet transfers, pre-existing balances, operator time, RPC subscriptions, server hosting, unused liquidity and opportunity cost require separate records. No dated invoice or dollar price for testnet tokens was available. The v0.1 comparison backfills the evidenced first-match window. The archived v0.1 deployment’s entire operating lifetime falls outside that window. [v0.1 fee ledger](first-live-sweep-fees.csv)
