#!/usr/bin/env bash
set -euo pipefail

bash "$(dirname "${BASH_SOURCE[0]}")/cd-mutation.scope.sh"

pnpm exec turbo run build --filter=@hobo/cd-core --filter=@hobo/cd-resolver-components \
	--filter=@hobo/example-cd-conformance-kit \
	--concurrency="${HOBO_TURBO_BUILD_CONCURRENCY:-100%}" --output-logs=new-only

shard="${LANE_SHARD:?LANE_SHARD is required}"
typecheck=0
if [ "${EVENT_NAME:-}" = "workflow_dispatch" ]; then typecheck=1; fi
HOBO_MUTATION_SHARD="$((shard + 1))" HOBO_MUTATION_TYPECHECK="$typecheck" \
	timeout 15m pnpm run test:mutation:cd
