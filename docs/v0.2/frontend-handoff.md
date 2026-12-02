# Tidepool frontend handoff

Start on Treasury. A merchant uses Tidepool to receive USDC and can choose where future proceeds should arrive. A liquidity provider supplies the USDC used for local payouts. An operator funds transaction delivery and advances pool pricing. A single merchant can complete checkout without becoming either of the other two roles.

Vite alone shows the app shell. To try vault setup, deposits, and settlement on three local Hardhat chains, follow the [local development guide](local-product.md). To repeat the public testnet run, use the [testnet walkthrough](testnet-walkthrough.md).

Implement the journeys below. The first slice is Treasury onboarding through the first paid receipt. Follow with the settlement detail, liquidity forms, and operator views. The deployed contracts, EIP-712 signing domains, service identifiers, and existing links carry protocol meaning. Apply Tidepool branding in customer-facing presentation.

## Treasury

| Merchant wants           | Where to start                                                                                                                         | Evidence that the step worked                                                                                |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Open a vault             | In **Vaults**, connect the wallet that will own the vault and choose **Add a vault**. Pick a network, then review the signer and gas.  | Confirmed router transaction, network, and vault address. A failed read leaves vault status unknown.         |
| Configure a vault        | Choose **Configure** beside the vault. To receive USDC payments, sign the payment settings on that page. One vault is enough to start. | The page shows the settings expiry and distinguishes saved settings from a payment link that buyers can use. |
| Move funds automatically | Choose **Set up rebalancing**. Pick the source vault, destination network, and amount. Review the minimum payout and receiving wallet. | Lasna confirms the mandate, then the owner signs and publishes preferences for the same revision.            |
| Withdraw funds           | Choose **Withdraw funds** and select a vault. Review the available USDC, amount, and receiving owner wallet.                           | The vault’s network confirms the withdrawal and the available balance refreshes.                             |

Treasury lists available USDC for each open vault and shows recent payments. The withdrawal page shows available and reserved balances for the selected vault. A paid receipt names the service when it can be identified, identifies the credited vault, and links to the payment network’s explorer where available. A Sweep can pay the merchant wallet on the destination network even when that network has no receiving vault configured for payments.

## Navigation after onboarding

- **Pools** reads current available and reserved USDC directly from each pool vault. Each network reports its own observation and read failures. Pool detail loads historical fees separately from the treasury worker. Open the pool to deposit. Show chain, wallet balance, USDC amount, minimum shares, and estimated effect together. The wallet signs an exact allowance if needed, then signs a separate deposit. The confirmation links to My liquidity.
- **My liquidity** shows the wallet’s percentage of total pool liquidity, estimated position value, and estimated fees earned over time. Pool fees accrue to the position and are reflected in withdrawal proceeds. Deposits join the position after pricing. Link an empty position to the pool deposit form. The withdrawal form takes a percentage of the available position and can create claims on both chains. Show each claim’s chain, amount, and paid state separately.
- **Settlement detail** starts with the merchant outcome and destination wallet. Below it show each observed event with action, chain, amount, time, status, and its transaction link. Distinguish Lasna decision, source debit, destination payout, source fee allocation, and finalization. Use the [five distinct receipts](../STATUS.md#first-public-pooled-sweep-confirmed) as a design fixture. A commit is irrevocable. A paid destination receipt proves spendable funds on that chain. Completion also needs source payment and fee allocation.
- **Operator** belongs in a separate workspace. Show which chain and signer the next operation requires. Expose callback reserve/debt, retry, reconciliation, and epoch controls here. Explain the difference between retrying delivery, requesting a missing receipt, and retrying a failed local transfer to its bound recipient.

## Visual and interaction direction

Use a restrained blue palette, generous spacing, legible figures, and Tidepool’s own typography and iconography. “Pool”, “liquidity”, and “Sweep” already convey the theme. Use ordinary verbs such as “Receive”, “Deposit”, and “Withdraw” on money-moving controls. Show “Unknown” with the last observation when available. Preserve a genuine zero as a numeric value. Make status legible without color.

- Give recent activity a scannable ledger with amount, direction, chain, and state. Selecting a row reveals its details. [Mercury Transactions](https://mercury.com/blog/updated-transactions-page)
- Keep the asset, available balance and amount next to the deposit or withdrawal review. Put limits, fees, and the distinction between total and available liquidity within reach. [Morpho Vault App](https://docs.morpho.org/get-started/resources/apps/vault/)
- Make the settlement timeline answer who acted, what happened, and when. Every mined transaction opens the explorer for its own chain. Off-chain signatures get their own status. [Safe Activity Log](https://help.safe.global/articles/1970669787-activity-log)

## Acceptance and agent follow-up

Walk a new merchant through one-chain checkout on narrow and desktop screens. Ask them which wallet gets paid, whether they need another vault, and what they do when the configuration is saved but still waiting. Have an LP locate the deposit form from My liquidity and distinguish a queued deposit from spendable proceeds. Test wrong network, rejected signature, stale RPC data, changed account, pending publication, and a destination paid before source allocation. Each screen should identify the last confirmed action, the pending step, and who acts next.

Give amounts programmatic labels with units, name buttons by action and chain, expose status changes to assistive technology, and support keyboard navigation and stable detail URLs. For the next iteration, publish a reproducible agent demo starting with a funded test wallet and a public entry URL. Require an independent agent to discover deployment and chain IDs, open a vault, publish acceptance, configure and publish a Sweep, queue liquidity, and retrieve settlement receipts. Record exact authorized actions and spending bounds and prove a retry resumes from the last confirmed step. Human or delegated wallet signing requires explicit authority. Evaluate this against at least two independently implemented clients before making a portability claim.

Carry forward three product decisions for separate review: which reads need the off-chain worker, whether acceptance needs daily renewal, and when to automate epoch closing and pricing. The current frontend must explain the behavior users encounter today.
