#!/usr/bin/env bash
set -euo pipefail
export HOBO_RELEASE_TURBO_BASE=origin/main
export HOBO_CI_JOB_LOG_DIR="$LANE_ARTIFACTS"
if [ "${HOBO_CI_BATCH_BUILD:-}" = "1" ]; then
  node --no-warnings scripts/dev/build-workspace.mts --filter @hobo/cli --verify-generated
else
  build_workers=$(node --no-warnings scripts/ci/dependent-tests.mts --build-concurrency)
  pnpm exec turbo run build --filter=@hobo/cli... \
    --output-logs=new-only --concurrency="$build_workers"
fi
HOBO_RELEASE_REALIZE_REQUIRED=1 node --no-warnings scripts/ci/run-job-command-report.mts \
  --label release-realize-vitest -- \
  pnpm exec vitest run scripts/test/release-freight-realize.test.ts
