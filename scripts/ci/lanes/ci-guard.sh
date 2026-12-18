#!/usr/bin/env bash
set -euo pipefail
node --import ./scripts/lib/ts-loader.mts tools/ci-guard/bin/assert-ci-contract.ts
pnpm --filter @hobo/ci-guard run test
node --experimental-strip-types --no-warnings scripts/ci/jactionlint.mts
