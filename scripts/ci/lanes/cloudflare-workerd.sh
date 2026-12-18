#!/usr/bin/env bash
set -euo pipefail
build_workers=$(node --no-warnings scripts/ci/dependent-tests.mts --build-concurrency)
pnpm exec turbo run build \
  --filter=@hobo/yard-cloudflare \
  --filter=@hobo/economics-broker \
  --filter=@hobo/economics-pricing \
  --filter=@hobo/bindles \
  --filter=@hobo/runtime-wit \
  --concurrency="$build_workers"
pnpm exec tsrs --noEmit -p packages/internal/providers/cloud/cloudflare-yard/tsconfig.cloudflare-storage-tests.json
pnpm exec vitest run packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-r2-wit.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-flagship.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-flagship-host.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-flagship-simulator.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-external-runtime.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-external-mapper.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-external-budget.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-external-routing.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-r2-workerd.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-kv-wit.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-kv-workerd.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-kv-deadlines.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-native-kv.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-storage-component-workerd.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-d1-queue.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-d1-queue-plan.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-d1-queue-component.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-d1-document.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-d1-document-plan.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-d1-topic-bus.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-d1-topic-bus-plan.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-d1-topic-component.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-static-schedule.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-static-schedule-plan.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-d1-composed-plan.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-r2-queue-composition.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-r2-queue-financial.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-http-workerd-compat.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-container-mapper.test.ts \
  packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-container-plan.test.ts \
  test/iac-alchemy-cloudflare-catalog.test.ts
