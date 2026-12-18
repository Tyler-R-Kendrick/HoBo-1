#!/usr/bin/env bash
set -euo pipefail
bash scripts/ci/lanes/secret-scan.scope.sh || exit $?
node --experimental-strip-types --no-warnings scripts/ci/betterleaks-main-scan.mts \
  --range "${PR_STACK_BASE:-${PR_BASE_SHA:-${MERGE_GROUP_BASE_SHA:?missing scan base}}}..$(git rev-parse HEAD)"
