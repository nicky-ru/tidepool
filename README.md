# Reactive402 v0.1

This recovered workspace contains the sweep-only x402 treasury contracts, payment services and a local simulated dashboard. See [RECOVERY.md](RECOVERY.md) for provenance and verification results.

## Development

Install Node from `.node-version`, then `npm install --global pnpm@11.25.0`.
On this cloud host first export `XDG_DATA_HOME=/workspace/.local/share XDG_CACHE_HOME=/workspace/.cache PLAYWRIGHT_BROWSERS_PATH=/workspace/.cache/ms-playwright` to use writable caches.
Run `bash scripts/setup-cloud.sh` (idempotent frozen install, browser download, ABI generation). On a fresh Linux image install Playwright OS libraries with `pnpm exec playwright install --with-deps chromium`; this host already has them.

`pnpm verify` runs read-only formatting, ESLint/Solhint, strict types, Vitest and Hardhat Solidity/fuzz/viem tests, production builds, Knip, duplication reporting and headless Playwright. All commands fail on errors. `pnpm format` explicitly reformats. `pnpm generate` compiles and regenerates shared ABI exports; never edit generated ABIs. `pnpm --filter @reactive402/web dev --host 127.0.0.1` starts Vite; readiness is its HTTP response. Playwright starts and stops its own local server.

## Packages and ownership

The lead owns root configuration/lockfile, `packages/shared`, shared testkit interfaces and ABI generation. `packages/contracts` holds Hardhat; later workers own disjoint router/vault and coordinator files. `apps/merchant-api` and `apps/facilitator` are service boundaries; `apps/web` is React. `packages/config-ts` is strict TS configuration. ESLint is one flat root configuration rather than an unnecessary wrapper package. Session 3–6 ownership is assigned after Sessions 1–2 pass.

No secrets or public RPC are needed for default checks. Never put signing keys in browser environment variables. No remote, public deployment, live transaction or hosted CI execution is implied by local results. See [toolchain provenance](docs/toolchain.md) and [workflow](docs/WORKFLOW.md).
