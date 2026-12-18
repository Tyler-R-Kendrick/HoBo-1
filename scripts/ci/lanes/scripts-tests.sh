#!/usr/bin/env bash
set -euo pipefail

chromium="$(bash scripts/ci/chromium.sh)"
export PLAYWRIGHT_CHROMIUM_PATH="$chromium"

node --import ./scripts/lib/ts-loader.mts scripts/ci/scripts-test-imports.mts > "$LANE_TMP/imported-builds"
mapfile -t filters < "$LANE_TMP/imported-builds"
if (( ${#filters[@]} > 0 )); then
	timeout 25m pnpm exec turbo run build "${filters[@]}" \
		--output-logs=new-only --concurrency="${HOBO_TURBO_BUILD_CONCURRENCY:-100%}"
fi

if [ -z "${NODE_V8_COVERAGE:-}" ]; then
	export NODE_COMPILE_CACHE="${NODE_COMPILE_CACHE:-${RUNNER_TEMP:-$LANE_TMP}/hobo-script-bytecode}"
fi
pnpm run test:scripts --include-manual
pnpm run test:root --manual
pnpm --filter @hobo/agent-skills run test
pnpm run skills:mirror-check
