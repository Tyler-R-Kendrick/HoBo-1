#!/usr/bin/env bash
set -euo pipefail
export HOBO_RELEASE_TURBO_BASE=origin/main
export HOBO_CI_JOB_LOG_DIR="$LANE_ARTIFACTS"
pnpm exec turbo run build --filter=@hobo/cli... \
  --output-logs=new-only --concurrency="${HOBO_TURBO_CONCURRENCY:-1}"
HOBO_RELEASE_REALIZE_REQUIRED=1 node --no-warnings scripts/ci/run-job-command-report.mts \
  --label release-realize-vitest -- \
  pnpm exec vitest run scripts/test/release-freight-realize.test.ts
