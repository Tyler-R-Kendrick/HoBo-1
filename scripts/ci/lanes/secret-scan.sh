#!/usr/bin/env bash
set -euo pipefail
bash scripts/ci/lanes/secret-scan.scope.sh || exit $?
node --experimental-strip-types --no-warnings scripts/ci/betterleaks-main-scan.mts \
  --range "${PR_BASE_SHA:-}..$(git rev-parse HEAD)"
