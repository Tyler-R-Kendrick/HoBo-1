#!/usr/bin/env bash
set -euo pipefail
export HOBO_FLEET_ENROLLMENT_CI=1
test -S /var/run/docker.sock
docker info >/dev/null
mise exec -- pnpm exec turbo run test --filter=@hobo/ci-core --continue --output-logs=new-only --concurrency=100% -- \
  test/fleet-store-conformance.test.ts --testTimeout=240000
mise exec -- pnpm exec turbo run test --filter=@hobo/ci-gh-actions --continue --output-logs=new-only --concurrency=100% -- \
  test/fleet-start-fence-handler.test.ts
