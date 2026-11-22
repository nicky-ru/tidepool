# Product UI handoff

Build two entrances into the same protocol. A participant should be able to discover a pool, judge whether its inventory is useful, and either supply USDC or automate treasury Sweeps. An operator should be able to identify which contract needs native funds and which committed payouts need attention. Give each audience its own navigation and landing page.

## Entry points and information hierarchy

| Entry                                               | First question to answer                                                    | Primary action                       |
| --------------------------------------------------- | --------------------------------------------------------------------------- | ------------------------------------ |
| Pools, public and readable before wallet connection | Which chains does this pool serve and how much can it deliver on each?      | Open pool                            |
| Pool detail                                         | What inventory is available, how are fees shared, and what can I redeem?    | Provide liquidity                    |
| My liquidity                                        | Where is my capital and what can I withdraw now?                            | Review withdrawal                    |
| Merchant treasury                                   | Where are my receipts accumulating and where will the next eligible lot go? | Configure rebalancing                |
| Operator console, separate entry                    | Which incidents block settlement or threaten fee runway?                    | Inspect the affected chain or intent |

Use one participant identity across Treasury and My liquidity. Independent providers can enter through Pools without merchant onboarding. Becoming a merchant leaves all treasury balances under merchant control. Supplying an amount requires a separate explicit confirmation. Build the console around authenticated operator capabilities. Direct navigation with another wallet must confer no authority to use privileged calls.

## Pool and treasury journeys

1. **Discover and supply.** Start with the actual two-chain pool in the registry. Show free and reserved liquidity per chain, the observation time, and dated fee and volume history when available. Keep one spacious detail view with a compact amount-entry panel. Select a deposit chain, funding account, and amount. Preview the applicable share terms, destination inventory effect, and any wallet approval before signing. Show the pending deposit separately until the protocol credits the position.
2. **Inspect or redeem.** Show shares owned, estimated USDC value across the pool, available redemption under current protocol terms, and any open requests. Explain the difference between share value and spendable USDC on a requested chain. Show costs and exposure to pool losses. Label any measured return with period and denominator. Show rounding and minimum proceeds before confirmation. Restore the request and receipt state after refresh.
3. **Set up acceptance.** Connect the merchant vaults, select supported acceptance chains, and display the current x402 payment options and onboarding status. Let a merchant accept payments with treasury automation paused. Keep payment configuration and pool contributions distinct.
4. **Set up automatic Sweeps.** Offer a strict destination by default. Allow explicitly authorized alternatives, source floors, lot or trigger amount, fee limit, and time constraints supported by the shared policy. Preview a concrete eligible receipt or explain the blocking condition. Example explanations include “4 USDC more needed on Unichain” and “Your Base floor would be breached.” Review and save a policy revision. Show when the change applies. A cheaper destination recommendation can be accepted only within the merchant's authorization.
5. **Follow the money.** On each intent show source gross, destination net, fees and recipients, expiry, policy revision, and both chain receipts. Distinguish prepared, committed awaiting delivery, claimable, paid, and completed. A local transaction confirmation advances only its corresponding leg. Reopen the same intent after a wallet switch or refresh. Keep participant claim or recovery actions attached to the relevant entitlement.

## Visual direction

Make the merchant's focal point a row of **chain buckets**. Give each acceptance chain a labelled vessel on a common scale with USDC ticks, a marker for the source floor, and distinct fills for free and reserved funds. Include exact values beside it. Indicate held or claimable entitlements separately wherever they overlap an existing balance. Show the destination and an arrow for a proposed or active intent, with a label describing its state. Show inactive chains that still hold merchant funds. Put pooled inventory on the pool detail page with its own title and scale so a merchant can tell which money belongs to them.

Use a quiet background, generous spacing, consistent chain colors, high-contrast typography and tabular amounts. Make pool detail and transaction review legible before adding motion. On a phone, stack the buckets and keep each amount beside its chain. Offer text equivalents for charts, visible keyboard focus, and reduced motion. Keep colors, arrows and animation supplementary to labels. Replace loading skeletons with a dated stale state or a clear retry action when reads fail. Render unknown balances as unknown.

## Operator workspace

Lead with incidents ordered by impact. Link each incident to the affected pool, chain, contract, last observed block, and any blocked intent. Follow with pool utilization by direction, fee income versus actual spend, and native funding balances. Separate the facilitator sponsor, coordinator and each callback provider reserve, including debt and spend windows. Show runway only when there is a usable spend history. Show pause scope, actor, and impact before administrative actions.

For missing decision delivery, show reserve/debt state and the recorded decision eligible for redelivery. For local transfer failure, identify the claimable recipient. For a missing receipt, expose authenticated reconciliation. Link successful recovery to its receipt and refreshed state. Preserve the original commit when a signer rejects a transaction, a retry reverts, or a receipt is delayed.

## Integration and review

Inspect the existing web wallet and receipt flows, shared atomic USDC formatting, and browser integration fixture before replacing the old single-maker shell. Bind views to the accepted v0.2 read models and authorization checks. Request missing shared fields from the integration lead. Carry staleness, chain identity and data provenance through to every financial action. Revalidate the active account, chain, quote and applicable policy before signature.

Demonstrate the following through the normal application entry points in the local integrated environment. Capture a desktop and narrow-screen review of the pool detail, merchant buckets, and console incident views.

- A disconnected user browses inventory. An independent LP supplies funds, refreshes, sees their credited position, and reviews a redemption limited by available inventory.
- A merchant configures two acceptance chains and a strict treasury destination, then supplies a separately chosen amount as an LP. Compare both balances before and after. The merchant can still accept a purchase during a treasury pause.
- A flexible policy permits a cheaper authorized route. A strict policy presented with the same state waits. Expired or changed quotes require a fresh review for manually submitted intents.
- A short destination balance, stale read, declined signature, wrong-chain wallet, and pending receipt each produce an actionable state. Refreshing or switching accounts preserves protocol state and clears any signing context tied to the previous account.
- An operator investigates and recovers each supported failure class. A participant following the same admin link cannot trigger a privileged operation. Confirm balances and receipts against protocol state after recovery.
