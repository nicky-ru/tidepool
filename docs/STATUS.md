# Reactive402 status

## Dashboard remake

The five merchant views use the shadcn `dashboard-01` shell and selected Radix primitives in the existing Vite workspace. The web package pins Tailwind and its Vite plugin at 4.3.5. The shadcn CLI was run at 4.23.0 through pnpm. The repository keeps one pnpm lockfile.

The overview and withdrawal form use actual vault reservations for free-balance calculations. Coordinator amounts remain estimates. The simulation and local Hardhat entry points use the same shell with distinct environment labels.

### Local verification

- Frozen pnpm install, typecheck, build, Knip, and duplication report passed.
- ESLint and Solidity lint passed. The separate Solhint run used `--disc` to skip its remote version check and reported 61 warnings and zero errors.
- Vitest passed 51 tests, including 14 dashboard component tests. Hardhat passed 45 tests.
- Playwright passed all six tests, including the local Hardhat settlement flow and keyboard navigation through the mobile drawer. Desktop and 390 px screenshots were reviewed and are available in the Playwright output directory.
- `pnpm verify` stopped at the pre-existing Prettier finding in `docs/references/README.md`. Changed files passed formatting, and the other gates were run individually.

### Graphite palette and select controls

The dashboard now uses the reference site's graphite and gray colors. The simulation, withdrawal, and policy selects share a native control with a 12 px chevron inset. The web build, all 14 dashboard component tests, all six Playwright tests, web ESLint, and Knip passed locally after the update.

### Handoff

This work has local deterministic evidence. Hosted CI and public testnet verification were not run for this change.
