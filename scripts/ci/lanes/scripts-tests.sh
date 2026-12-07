#!/usr/bin/env bash
set -euo pipefail

SELECTED_LIST="${LANE_TMP:?LANE_TMP is required}/scripts-tests-selected"
SCRIPTS_TESTS_LIST="$SELECTED_LIST" bash "$(dirname "${BASH_SOURCE[0]}")/scripts-tests.scope.sh"
SELECTED=()
if [ -f "$SELECTED_LIST" ]; then SELECTED=(--files-from="$SELECTED_LIST"); fi

SHARD="${LANE_SHARD:?LANE_SHARD is required}"
SHARD_TOTAL="${LANE_SHARDS:?LANE_SHARDS is required}"

BASE="$(git rev-parse --verify HEAD^1 2>/dev/null || true)"
if [ -z "$BASE" ]; then
	echo "Scripts-test build base is empty" >&2
	exit 1
fi
node --import tsx scripts/ci/scripts-test-imports.mts --shard="$SHARD/$SHARD_TOTAL" "${SELECTED[@]}" \
	> "$LANE_TMP/scripts-tests-import-filters"
mapfile -t IMPORTED < "$LANE_TMP/scripts-tests-import-filters"
git diff --name-only "$BASE" HEAD \
	| node --experimental-strip-types --no-warnings scripts/ci/affected-lanes.mts --base="$BASE" \
		> "$LANE_TMP/scripts-tests-affected-lanes"
mapfile -t AFFECTED < "$LANE_TMP/scripts-tests-affected-lanes"
if (( ${#IMPORTED[@]} == 0 && ${#AFFECTED[@]} == 0 )); then
	echo "No workspace packages are required for this scripts shard"
else
	timeout 25m pnpm exec turbo run build \
		"${IMPORTED[@]}" \
		"${AFFECTED[@]}" \
		--output-logs=new-only --concurrency="${HOBO_TURBO_BUILD_CONCURRENCY:-100%}"
fi

if command -v mise >/dev/null 2>&1; then
	python_bin="$(mise which python3)"
	test -x "$python_bin"
	PATH="$(dirname "$python_bin"):$PATH"
	export PATH
fi
timeout 12m env -u GITHUB_HEAD_REF -u GITHUB_BASE_REF pnpm run test:scripts --shard="$SHARD/$SHARD_TOTAL" "${SELECTED[@]}"
