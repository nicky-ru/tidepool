#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
test "$(node --version)" = v24.22.1
test "$(pnpm --version)" = 11.25.0
pnpm install --frozen-lockfile
pnpm exec playwright install chromium
pnpm generate
