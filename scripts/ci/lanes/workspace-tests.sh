#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib/bases.sh"
unset GITHUB_HEAD_REF GITHUB_BASE_REF

SHARD="${LANE_SHARD:?LANE_SHARD is required}"
SHARD_TOTAL="${LANE_SHARDS:?LANE_SHARDS is required}"
test_args=("--shard=$SHARD/$SHARD_TOTAL" --run "--anon-profile=$LANE_ARTIFACTS/turbo-profile-workspace-tests-${SHARD}.json")
if [ -n "${WORKSPACE_SHARD_BATCH:-}" ]; then
	test_args=("--parallel-shards=$WORKSPACE_SHARD_BATCH")
fi

case "$EVENT_NAME" in
	pull_request)
		TESTS=affected
		BASE="$(lane_pr_base)"
		;;
	merge_group)
		lane_merge_group_plan
		TESTS="$MERGE_TESTS"
		BASE="$MERGE_BASE"
		MERGE_GROUP_BASE="${MERGE_GROUP_BASE_SHA:-}"
		if [ -n "$MERGE_TREE" ]; then
			proven="$(node --experimental-strip-types --no-warnings scripts/ci/proven-tree.mts \
				--proven="$MERGE_BASE" --tree="$MERGE_TREE" --base="$MERGE_GROUP_BASE")" || proven=""
			if [ "$proven" != "$MERGE_BASE" ]; then BASE="$MERGE_GROUP_BASE"; TESTS="all"; fi
		fi
		;;
	*) echo "Unexpected event: $EVENT_NAME" >&2; exit 1 ;;
esac

case "$TESTS" in
	affected)
		if [ -z "$BASE" ] || ! git cat-file -e "${BASE}^{commit}"; then
			echo "Merge-group base is missing or unreachable" >&2
			exit 1
		fi
		git diff --name-only "$BASE" HEAD |
			timeout 30m node --experimental-strip-types --no-warnings scripts/ci/dependent-tests.mts \
				--base="$BASE" "${test_args[@]}"
		;;
	all)
		printf "" | timeout 30m node --experimental-strip-types --no-warnings scripts/ci/dependent-tests.mts \
			"${test_args[@]}"
		;;
	*) echo "Invalid or missing merge-group test scope: $TESTS" >&2; exit 1 ;;
esac
