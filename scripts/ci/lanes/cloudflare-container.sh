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
docker pull postgres@sha256:81e77a4833487b8132fe4b00bedd39dc3f74b8641e387f19312a48f7de218c2e
docker pull cloudflare/proxy-everything:3cb1195@sha256:0ef6716c52430096900b150d84a3302057d6cd2319dae7987128c85d0733e3c8
HOBO_CLOUDFLARE_CONTAINER_EMULATOR=1 pnpm exec vitest run packages/internal/providers/cloud/cloudflare-yard/test/cloudflare-container-workerd.test.ts
