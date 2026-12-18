#!/usr/bin/env bash
set -euo pipefail
build_workers=$(node --no-warnings scripts/ci/dependent-tests.mts --build-concurrency)
pnpm exec turbo run build \
  --filter=@hobo/yard-aws \
  --filter=@hobo/economics-pricing \
  --filter=@hobo/economics-broker \
  --filter=@hobo/economics-dispatcher \
  --filter=@hobo/bindles \
  --concurrency="$build_workers"
pnpm --filter @hobo/yard-aws run test:aws-emulator
