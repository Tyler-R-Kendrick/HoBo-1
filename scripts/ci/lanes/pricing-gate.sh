#!/usr/bin/env bash
set -euo pipefail
SHARD="${LANE_SHARD:?LANE_SHARD is required}"
SHARD_TOTAL="${LANE_SHARDS:?LANE_SHARDS is required}"
if [ "$SHARD_TOTAL" -ne 3 ]; then
  echo "pricing-gate runs as three shards: the composed Rivet live suite, the rest of @hobo/iac-alchemy-rivet, and the rest of the cone" >&2
  exit 1
fi
rivet_suite() {
  HOBO_TEST_TIMEOUT=120000 pnpm exec turbo run test \
    --filter=@hobo/iac-alchemy-rivet \
    --continue \
    --concurrency=1 \
    -- "$@"
}
case "$SHARD" in
  0)
    rivet_suite test/rivet-composed-live.test.ts
    exit 0
    ;;
  1)
    rivet_suite --exclude=test/rivet-composed-live.test.ts
    exit 0
    ;;
esac
node --experimental-strip-types --test test/iac-alchemy-core-boundary.test.ts
node --experimental-strip-types --test scripts/test/pricing-workflow-model-trigger.test.ts
HOBO_TEST_TIMEOUT=120000 pnpm exec turbo run build test \
  --filter=@hobo/economics-pricing \
  --filter=@hobo/economics-broker \
  --filter=@hobo/control-plane \
  --filter=@hobo/core \
  --filter=@hobo/runtime-core \
  --filter=@hobo/runtime-rivet \
  --filter=@hobo/testing-conformance \
  --filter=@hobo/runtime-wit \
  --filter=@hobo/iac-alchemy \
  --filter=@hobo/economics-dispatcher \
  --filter=@hobo/data-events \
  --filter=@hobo/manifest-provider \
  --continue \
  --concurrency=1
pnpm exec turbo run build --filter=@hobo/iac-alchemy-rivet --filter=@hobo/bindles --filter=@hobo/runtime-local --concurrency=1
pnpm exec vitest run test/iac-alchemy-integration.test.ts test/iac-alchemy-cloudflare-catalog.test.ts
pnpm --filter @hobo/runtime-wit run wit:check
pnpm --filter @hobo/economics-pricing run test:contract:consumer
pnpm --filter @hobo/economics-dispatcher run test:contract:consumer
