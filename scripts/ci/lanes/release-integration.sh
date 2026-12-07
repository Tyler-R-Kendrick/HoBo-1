#!/usr/bin/env bash
set -euo pipefail
bash scripts/ci/lanes/release-integration.scope.sh || exit $?
export TURBO_RUN_SUMMARY=true
timeout 12m pnpm exec turbo run build --filter=@hobo/cli... \
  --filter=@hobo/bindles-hono... \
  --filter=@hobo/training-agentv... \
  --filter=@hobo/training-ax... \
  --filter=@hobo/cloud-browser-wasm... \
  --filter=@hobo/cloud-config... \
  --filter=@hobo/data-convex... \
  --filter=@hobo/cloud-flux... \
  --filter=@hobo/data-turso... \
  --filter=@hobo/data-vercel-blob... \
  --filter=@hobo/cloud-webernetes... \
  --output-logs=new-only --concurrency="${HOBO_TURBO_CONCURRENCY:-100%}"
timeout 6m pnpm --filter @hobo/cli run test:release-integration \
  --shard="$(( ${LANE_SHARD:-0} + 1 ))/${LANE_SHARDS:-1}"
