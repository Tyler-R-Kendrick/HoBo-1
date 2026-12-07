#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib/bases.sh"

case "$EVENT_NAME" in
	pull_request)
		TESTS=affected
		BASE="$(lane_pr_base)" || BASE=""
		;;
	*)
		lane_merge_group_plan >&2
		TESTS="$MERGE_TESTS"
		BASE="$MERGE_BASE"
		;;
esac
shards='[0, 1, 2, 3, 4, 5, 6, 7]'
if [ "$TESTS" = "affected" ] && [ -n "$BASE" ] && git cat-file -e "${BASE}^{commit}" 2>/dev/null; then
	described="$(mktemp)"
	planned="$(git diff --name-only "$BASE" HEAD |
		node --experimental-strip-types --no-warnings scripts/ci/dependent-tests.mts \
			--base="$BASE" --plan-shards=8 2>"$described")" || planned=""
	cat "$described" >&2
	if [ -n "$planned" ] && grep -q '^dependent-tests: 0 whole suite(s), 0 subset(s), 0 vitest-sharded suite(s)' "$described"; then
		echo "No workspace test depends on this change; skipping the workspace tests"
		exit 78
	fi
	if [[ "$planned" =~ ^\[[0-7](,\ [0-7])*\]$ ]]; then shards="$planned"; fi
fi
echo "workspace test shards: ${shards}" >&2
echo "shards=${shards}"
