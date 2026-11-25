# Step 1 checkpoint

The Sol 6.2 Medium worker mapped the v0.1 assumptions and safety tests and drafted the protocol boundary. The integration lead reviewed and froze revision 1, added the local Hardhat profiles and published the accounting fixture as `@reactive402/testkit/pooled-cutover.json`. [Cutover and balances](cutover.md) · [Semantic interface](interface-manifest.json) · [Local network profile](local-profile.json)

The release profile selects Base local (31337), Unichain local (31338) and Lasna local (31339). Each is an independent in-process EVM. The release label identifies the profile. Step 2 must generate a unique deployment ID, concrete addresses, authenticated registry entries and start blocks for each fresh deployment. The profile has no public RPCs or signing credentials.

Two fee-bearing fills, a later deposit at the reconciled share price, a committed but undelivered payout and a rounded two-chain exit form the golden accounting example. Both chains conserve cash across all beneficiaries. The fixture uses decimal strings for JSON portability and bigint for arithmetic. Its balances are expected outcomes for the contracts worker to reproduce. [Fixture](../../packages/testkit/src/pooled-cutover.json)

## Verification

Local runs used baseline revision `9b0f863`, Node 24.22.1 and pnpm 11.25.0 with the installed dependencies.

| Check                   | Result                                                                                                                   |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Baseline `pnpm verify`  | Stopped at Prettier on `docs/references/README.md` and `docs/v0.2/open-questions.md`. Both findings preceded Step 1.     |
| Baseline `pnpm test`    | 56 Vitest and 46 Hardhat tests passed.                                                                                   |
| Step 1 `pnpm test`      | 57 Vitest and 47 Hardhat tests passed, including per-chain conservation and live reads of the three local EVM chain IDs. |
| Step 1 `pnpm typecheck` | All eight tasks passed. ABI generation used the compiled legacy contracts.                                               |
| Changed files           | Scoped Prettier and TypeScript ESLint checks passed.                                                                     |

The service tests needed local loopback listeners. Hardhat needed write access to its installed compiler cache. Both succeeded when rerun with those permissions. Browser tests, hosted CI and public testnets were outside this checkpoint.

## Resume

After user progress and token-limit approval, assign one fresh Astra High worker to [Step 2](02-pool-protocol.md). Start with the deterministic ledger and simulated router pair. Demonstrate replay, competing reservations, epoch pricing and conservation before contract implementation. Use the frozen match tuple, including the source operating floor. Route interface changes through the lead and regenerate versioned ABIs and consumer bindings from compiled contracts. The lead retains the shared files, lockfile and integration. Economic scenario inputs and open pilot measurements remain in the [research register](open-questions.md).
