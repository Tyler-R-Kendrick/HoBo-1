#!/usr/bin/env bash
set -euo pipefail
case "${EVENT_NAME:-}" in
  pull_request) ;;
  workflow_dispatch)
    echo "manual run; running the lane"
    exit 0
    ;;
  *)
    echo "pull requests and manual runs only; not in the merge queue's required set"
    exit 78
    ;;
esac
if [ -z "${CI_BASE:-}" ]; then
  echo "no diff base; running the lane"
  exit 0
fi
result="$(git diff --name-only "$CI_BASE" HEAD \
  | node --experimental-strip-types --no-warnings scripts/ci/job-scope.mts --base="$CI_BASE" --product-only \
    scripts/ci/data-live-servers.mts \
    scripts/dev/ensure-built.mts \
    vitest.config.ts \
    packages/internal/data/core/test/conformance.test.ts \
    packages/internal/data/sqlite/test/conformance.test.ts \
    packages/internal/data/postgres/test/engine-live.test.ts \
    packages/internal/data/postgres/test/engine-hardening-live.test.ts \
    packages/internal/data/postgres/test/native-live.test.ts \
    packages/internal/data/postgres/test/cross-engine-live.test.ts \
    packages/internal/economics/broker/test/budget-fleet-postgres.test.ts \
    packages/internal/data/mongodb/test/live.test.ts \
    packages/internal/data/mongodb/test/cross-engine-live.test.ts \
    packages/internal/core/trails/test/data-patterns-e2e.test.ts)"
printf '%s\n' "$result"
if grep -qx 'run=true' <<<"$result"; then exit 0; fi
echo "the diff does not reach the live data-engine suites"
exit 78
