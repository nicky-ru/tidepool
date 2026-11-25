# First live x402 Sweep

On **2026-11-22**, Reactive402 completed its first public testnet Sweep on release `testnet-001`, policy revision `1`. A **0.01 USDC** x402 purchase brought the pre-funded Unichain Sepolia merchant vault from **9.99 to 10.00 USDC**. Lasna committed the match and confirmed both payouts. [Machine-readable evidence](first-live-sweep.json)

## Event trace

| Phase            | Chain (ID)              |      Block | Block time (UTC) | Events and token movement                                                                                                                                                                                                 |
| ---------------- | ----------------------- | ---------: | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Purchase         | Unichain Sepolia (1301) | 68,487,641 | 09:34:29         | USDC `AuthorizationUsed` and `Transfer`. Buyer → merchant vault, **0.01 USDC** (10,000 atomic). [Receipt](https://sepolia.uniscan.xyz/tx/0x5ecc814d141502993bf1230e45221157507ef9da97c272200b8cf100a4d20fa0)              |
| Open             | Lasna (5318007)         |  8,964,250 | 09:34:28         | `MatchOpened` selected Unichain as source and Base as preferred destination. [Transaction](https://lasna.reactscan.net/tx/0xfe79d124ccaebc1aa7476c99afb175b4f8409b98769170ce091f5d3d5dbf1857)                             |
| Commit           | Lasna (5318007)         |  8,964,252 | 09:34:30         | `DecisionRecorded(COMMIT)`. [Transaction](https://lasna.reactscan.net/tx/0x3be0316ca667198501009ff1f253edc6bae7b963672468bc9b9b7415454eff38)                                                                              |
| Preferred payout | Base Sepolia (84532)    | 62,091,020 | 09:34:32         | USDC `Transfer` and router `Report(PAID)`. Maker vault → merchant vault, **9.95 USDC** (9,950,000 atomic). [Receipt](https://sepolia.basescan.org/tx/0xd4d3abc11745614a1374e839480b894893673f6bde8b7bd5eba91c69b0833e03)  |
| Source payout    | Unichain Sepolia (1301) | 68,487,645 | 09:34:33         | USDC `Transfer` and router `Report(PAID)`. Merchant vault → maker vault, **10.00 USDC** (10,000,000 atomic). [Receipt](https://sepolia.uniscan.xyz/tx/0xccae72eecb1b0577458758adb1809dc48202e56460c56f4512ea171b62ce8ccc) |
| Complete         | Lasna (5318007)         |  8,964,254 | 09:34:33         | `MatchFinished(COMPLETED)`. Both payout reports carry the same match ID. [Transaction](https://lasna.reactscan.net/tx/0x4ba82a3cd86eabc1cd2c44e5995dbd3bea3ad977f7db46a05ad01550bb3c495a)                                 |

During payout processing, the Lasna coordinator emitted `ChainReadiness` events for both routes, each moving through `NEEDS_RECONCILIATION` and back to `READY`. All three transfers used the canonical six-decimal testnet USDC on their respective chains. The two payout amounts differ by the **0.05 USDC** maker spread (50,000 atomic).

## Timing and gas

- **4 seconds** from payment inclusion to the later payout by block timestamp. The Unichain payout was four blocks after the purchase. The Base payout’s timestamp was **3 seconds** after the purchase. Lasna took **2 seconds** from `MatchOpened` to `COMMIT`, then **3 seconds** to `COMPLETED`.
- Lasna’s open block is timestamped one second before the Unichain payment block. Treat cross-chain deltas as block-clock observations from one run. Wall-clock delivery and time to finality were unmeasured.
- Payout receipts used **149,910 gas** on Unichain and **149,953 gas** on Base. The facilitator’s stored envelope records a **200,000 gas limit** for the purchase. The November 26 backfill recovered actual facilitator gas, Lasna charges and both routers’ callback expenses. [Reactive fee accounting](https://dev.reactive.network/economy#fee-model)

## November 26 archive backfill

The facilitator spent 128,610,000,274 wei on the purchase. Four origin callbacks drew 0.0000039140442 ETH in total from router reserves, and seven Lasna reactions drew 0.2390609 lREACT from the coordinator reserve. The ledger records both prepares, both payouts, the full sender fees, and the provider charges. [Per-transaction costs](first-live-sweep-fees.csv)
