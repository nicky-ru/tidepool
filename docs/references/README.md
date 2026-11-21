# Reference sources and provenance

Official links below were used during planning; builders must check the API/version they actually pin. This file makes the bundle independent of the original conversation and local machine paths.

## Reactive Omni

- Buildathon brief: https://blog.reactive.network/reactive-omni-buildathon-thirty-days-to-find-out-what-one-second-buys/
- Origins/destinations and callback proxies: https://dev.reactive.network/origins-and-destinations
- Reactive contracts, subscriptions, LogRecord and callback requests: https://dev.reactive.network/reactive-contracts
- Callback authentication: https://dev.reactive.network/callback-contracts
- Fee funding, reserves, debt and gas rules: https://dev.reactive.network/economy
- Lasna/testnet funding: https://dev.reactive.network/reactive-mainnet

Planning observations: both proxy identity and injected coordinator identity must be checked; incoming token transfers do not call the vault; debt, fee reserves and the contract's own native balance are distinct. Verify the current library/chain behavior rather than treating this prose as an ABI.

## x402 and Circle

- Official x402 repository/spec: https://github.com/x402-foundation/x402
- EVM exact scheme: https://github.com/x402-foundation/x402/blob/main/specs/schemes/exact/scheme_exact_evm.md
- Networks/explicit token amounts/runtime registration: https://docs.x402.org/core-concepts/network-and-token-support
- Seller quickstart: https://docs.x402.org/getting-started/quickstart-for-sellers
- Canonical USDC addresses: https://developers.circle.com/stablecoins/usdc-contract-addresses
- USDC faucet: https://faucet.circle.com/
- Future CCTP comparison: https://developers.circle.com/cctp/concepts/supported-chains-and-domains

Do not assume the default hosted facilitator supports Unichain Sepolia. Use the agreed self-hosted facilitator and prove all three routes. Validate EIP-712 metadata and token precision; do not guess based on display symbols.

## Tooling and hosting

- Hardhat 3: https://hardhat.org/docs
- viem: https://viem.sh/docs/getting-started
- pnpm: https://pnpm.io/
- Turborepo: https://turborepo.com/docs
- ESLint: https://eslint.org/docs/latest/
- Prettier: https://prettier.io/docs/
- Solhint: https://github.com/protofire/solhint
- Vitest: https://vitest.dev/guide/
- Playwright: https://playwright.dev/docs/intro
- Knip: https://knip.dev/overview/configuration
- jscpd: https://github.com/kucherenko/jscpd
- Vercel Services: https://vercel.com/kb/guide/vercel-services

Vercel Services documentation changed during 2026. Use current `services` guidance, not an older private-beta `experimentalServices` example. Recheck deployed runtime limits and durable state requirements during release work.

