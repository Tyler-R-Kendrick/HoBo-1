#!/usr/bin/env bash
set -euo pipefail
bash scripts/ci/lanes/data-live.scope.sh || exit $?

timeout 420 pnpm exec turbo run build \
  --filter=@hobo/data-core... \
  --filter=@hobo/data-sqlite... \
  --filter=@hobo/data-node-sqlite... \
  --filter=@hobo/data-postgres... \
  --filter=@hobo/data-mongodb... \
  --filter=@hobo/trails... \
  --filter=@hobo/economics-broker... \
  --output-logs=new-only --concurrency="${HOBO_TURBO_CONCURRENCY:-100%}"

servers_started=false
finish() {
  local status=$?
  if [ "$servers_started" = "true" ]; then
    if [ "$status" -ne 0 ]; then
      node --experimental-strip-types --no-warnings scripts/ci/data-live-servers.mts logs || true
    fi
    node --experimental-strip-types --no-warnings scripts/ci/data-live-servers.mts down || true
  fi
  exit "$status"
}
trap finish EXIT

servers_started=true
urls="$(timeout 180 node --experimental-strip-types --no-warnings scripts/ci/data-live-servers.mts up)"
while IFS= read -r line; do
  case "$line" in
    HOBO_TEST_POSTGRES_URL=*|HOBO_TEST_MONGODB_URL=*) export "${line?}" ;;
  esac
done <<<"$urls"

[ -n "${HOBO_TEST_POSTGRES_URL:-}" ] || { echo "::error::the start step set no PostgreSQL URL"; exit 1; }
[ -n "${HOBO_TEST_MONGODB_URL:-}" ] || { echo "::error::the start step set no MongoDB URL"; exit 1; }
log="${LANE_TMP}/data-live.log"
timeout 420 pnpm run test:data-live 2>&1 | tee "$log"
node --experimental-strip-types --no-warnings scripts/ci/data-live-servers.mts verify "$log"
