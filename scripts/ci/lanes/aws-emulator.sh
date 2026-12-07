#!/usr/bin/env bash
set -euo pipefail
pnpm exec turbo run build \
  --filter=@hobo/yard-aws \
  --filter=@hobo/yard-cloudflare \
  --filter=@hobo/economics-pricing \
  --filter=@hobo/economics-broker \
  --filter=@hobo/economics-dispatcher \
  --filter=@hobo/bindles \
  --concurrency=1
pnpm --filter @hobo/yard-aws run test:aws-emulator
pnpm exec tsc --noEmit -p packages/providers/cloud/cloudflare-yard/tsconfig.cloudflare-storage-tests.json
pnpm exec vitest run packages/providers/cloud/cloudflare-yard/test/cloudflare-r2-wit.test.ts packages/providers/cloud/cloudflare-yard/test/cloudflare-r2-workerd.test.ts
pnpm exec vitest run packages/providers/cloud/cloudflare-yard/test/cloudflare-kv-wit.test.ts packages/providers/cloud/cloudflare-yard/test/cloudflare-kv-workerd.test.ts packages/providers/cloud/cloudflare-yard/test/cloudflare-native-kv.test.ts
