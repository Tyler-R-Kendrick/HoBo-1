#!/usr/bin/env bash
set -euo pipefail
if [ -z "${CI_BASE:-}" ]; then
  echo "No base to compare with; running release-integration"
  exit 0
fi
if ! git cat-file -e "${CI_BASE}^{commit}" 2>/dev/null; then
  echo "Base ${CI_BASE} is unreachable; running release-integration"
  exit 0
fi
scope="$(git diff --name-only "$CI_BASE" HEAD \
  | node --experimental-strip-types --no-warnings scripts/ci/job-scope.mts \
    scripts/ci/lanes/release-integration.sh \
    scripts/ci/lanes/release-integration.scope.sh \
    scripts/ci/lanes/release-integration.json \
    apps/cli/vitest.release-integration.config.ts \
    apps/cli/test/support/release-integration-test-files.ts)"
if [ "$scope" = "run=false" ]; then
  echo "The diff does not reach the slow integration suites"
  exit 78
fi
