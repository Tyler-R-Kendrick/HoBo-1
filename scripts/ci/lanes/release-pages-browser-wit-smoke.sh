#!/usr/bin/env bash
set -euo pipefail
export HOBO_RELEASE_CHECKOUT_REF="${GITHUB_SHA:-$(git rev-parse HEAD)}"
export HOBO_RELEASE_TURBO_BASE=""
export HOBO_TURBO_CONCURRENCY=1
node --no-warnings scripts/release/build-release-browser-wit-on-runner.mts
