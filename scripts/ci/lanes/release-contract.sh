#!/usr/bin/env bash
set -euo pipefail
pnpm run lint:shell:changed -- --base="${PR_STACK_BASE:-HEAD^1}"
staging="$LANE_TMP/hobo-release-staging"
mkdir -p "$staging"
node --no-warnings scripts/release/npm-publish-scope.mts packages/internal/core/kernel/package.json "$staging/package.json"
grep -q '@hobo-labs/core' "$staging/package.json"
