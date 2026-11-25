# Step 2 checkpoint

The Astra High worker implemented the deterministic ledger and the Solidity pool protocol. The lead integrated the local deployment, generated ABIs, treasury signing helpers, and dependent package checks. Base revision was `efdd2a8`. The [local deployment instructions](local-deployment.md) start an empty, independently addressed two-chain pool.

## Settlement and custody

- Each merchant keeps a local vault on each payment chain. The dedicated pool vault reserves spendable destination inventory, segregates deposits, quarantines unsolicited transfers and keeps committed or claimable amounts payable to the bound recipient. The coordinator holds one settlement slot per pool and one lock per source vault.
- The coordinator accepts authenticated origin evidence through the Omni system. Each router checks both the local callback proxy and the injected coordinator. Reconciliation uses increasing generations and origin positions. After both paid receipts, a separate authenticated source allocation assigns the operator payable and pool gain once. Terminal completion releases the locks.
- Each pool's coordinator-chain share register seals both local deposit queues, prices against one pre-flow NAV and supply and waits for acknowledgments on both chains. Full exits allocate rounding dust by largest remainder with exit-ID ties. Previously allocated exit claims survive a slow payout.
- The coordinator's immutable mandate contract checks merchant ownership, revision, recipient, fee and lot limits. The source router checks live inventory, the retained operating floor and the standing threshold during prepare. Manually signed intents use the source-router EIP-712 domain. A corrective participant uses separate funded custody. Each affected router checks its direction against local inventory.
- Replenishment is exercised in the bounded ledger simulation. The local EVM deployment uses a USDC test fixture, an Omni system recorder, and modeled callback delivery. The observed receipts establish local behavior. Public delivery and commercial settlement costs remain unmeasured.

## Reproduce the proof

Use Node 24.22.1 and pnpm 11.25.0. Run `pnpm generate` before consuming the [compiled ABI manifest](compiled-interfaces.json). Import `pooledAbis`, `pooledMatchId`, `pooledQuoteDigest`, `standingAuthorizationDigest`, and `treasuryIntentTypedData` from `@reactive402/shared/pooled`. Generation checks Solidity's match tuple against the frozen [semantic interface](interface-manifest.json).

```sh
pnpm --filter @reactive402/contracts exec hardhat test nodejs test/pool-model.ts test/pooled-local-deployment.ts test/pooled-epochs.ts test/pooled-settlement.ts
```

The signed receipt scenario opens a 50 USDC Base debit, pays 49.88 on Unichain, and credits the bound 0.03 operator fee and 0.09 pool gain. The reverse merchant's destination stalls after its source has paid. Recovery leads to LP2's basket of 41.676666 Base USDC and 58.383333 Unichain USDC. Both chains' total supplies reconcile to the final beneficiary balances. The full queue of 16 deposits was sealed and applied under the declared callback gas limit. Additional cases cover conflicting or repeated receipts, caps and seal order, stale-generation snapshots, full exits, independent claims, policy revocation, depleted inventory, and corrective flow. [Golden scenario](../../packages/contracts/test/pooled-settlement.ts) · [Epoch tests](../../packages/contracts/test/pooled-epochs.ts)

| Local check                                    | Result                                                                                                                                                                                             |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Root `pnpm test`                               | 57 Vitest and 60 Hardhat cases passed, including 19 Solidity tests.                                                                                                                                |
| ABI generation, workspace typechecks and build | All eight Turbo typecheck tasks and all six build tasks passed.                                                                                                                                    |
| Deployment CLI on three loopback RPCs          | Independently read and verified all 28 configuration and registration receipts. The run produced `reports/v02/0xfb1a2a5a5986f3e5a8c038d0314a1c79fcfbaf8f321c7a738aea20ba792355b8/deployment.json`. |
| Code checks                                    | Scoped ESLint, formatting and Knip passed. Solidity lint on the v0.2 contracts reported 90 warnings and zero errors.                                                                               |
| Root `pnpm verify`                             | Stops at the two Step 1 baseline Prettier findings in `docs/references/README.md` and `docs/v0.2/open-questions.md`.                                                                               |

Hosted CI, browser journeys and public testnets were outside this local protocol checkpoint.

## Next assignment

After the user's green light, a fresh Sol 6.2 Medium worker takes [Step 3](03-policy-and-services.md). Start with the deployment manifest, generated ABI and signed receipt fixture. Persist observations with their deployment, chain, block, transaction and log identity. The coordinator exposes the last reported free amount separately from observed cash. After asset movement, obtain current authenticated inventory before quoting. Implement restartable policy evaluation, merchant-scoped x402 configuration and read models. Standing mandate checks are already on-chain. Replenishment targets and provider funding observations must be tied to the selected release. The integration lead retains ownership of shared interfaces and generated code.
