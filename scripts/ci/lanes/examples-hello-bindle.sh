#!/usr/bin/env bash
set -euo pipefail
export HOBO_SANDBOX_CLOUD_AUDIENCE=hobo:sandbox-cloud
run_id="${GITHUB_RUN_ID:?GITHUB_RUN_ID is required}"
fixture() {
  node --import ./scripts/lib/ts-loader.mts tools/ci-guard/bin/run-example-fixture.ts --fixture examples/hello-bindle --phase "$1" --run-id "$run_id"
}
finish() {
  local status=$?
  fixture teardown || status=1
  fixture sweep-orphans || status=1
  exit "$status"
}
node --import ./scripts/lib/ts-loader.mts tools/ci-guard/bin/assert-ci-contract.ts
trap finish EXIT
fixture deploy-and-assert
