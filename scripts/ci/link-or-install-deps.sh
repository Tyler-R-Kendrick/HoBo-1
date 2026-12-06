#!/usr/bin/env bash
set -euo pipefail
if node --experimental-strip-types scripts/ci/deps-layer.mts link \
  && node --experimental-strip-types scripts/ci/deps-layer.mts check --require; then
  echo "reusing the runner's deps layer; skip pnpm install"
else
  pnpm install --frozen-lockfile --config.confirmModulesPurge=false
fi
