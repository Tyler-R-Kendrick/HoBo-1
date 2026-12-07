#!/usr/bin/env bash
set -euo pipefail
bash scripts/ci/lanes/ci-guard.scope.sh || exit $?
node --import tsx --test scripts/test/ci-runner-image-contract.test.ts
node --import tsx tools/ci-guard/bin/assert-ci-contract.ts
node --experimental-strip-types --no-warnings scripts/ci/actionlint.mts
