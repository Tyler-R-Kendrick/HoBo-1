#!/usr/bin/env bash
set -euo pipefail
export TURBO_RUN_SUMMARY=true
if [ "${HOBO_CI_BATCH_BUILD:-}" = "1" ]; then
  timeout 12m node --no-warnings scripts/dev/build-workspace.mts --filter @hobo/cli --verify-generated
else
  build_workers=$(node --no-warnings scripts/ci/dependent-tests.mts --build-concurrency)
  timeout 12m pnpm exec turbo run build --filter=@hobo/cli... \
    --output-logs=new-only --concurrency="$build_workers"
fi
timeout 6m pnpm --filter @hobo/cli exec vitest run --config vitest.release-integration.config.ts --project release-candidate
