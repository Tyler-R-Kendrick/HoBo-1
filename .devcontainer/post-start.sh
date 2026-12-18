#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
node --import ./scripts/lib/ts-loader.mts packages/internal/providers/ci/gh-actions/scripts/local-runner.ts start
