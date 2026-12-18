#!/usr/bin/env bash
lane_pr_base() {
	if [ -n "${CI_BASE:-}" ]; then
		printf '%s\n' "$CI_BASE"
		return 0
	fi
	if [[ ! "${PR_BASE_SHA:-}" =~ ^[0-9a-f]{40}$ ]]; then
		echo "PR base SHA is missing or invalid" >&2
		return 1
	fi
	local second
	second="$(git rev-parse -q --verify 'HEAD^2' || true)"
	if [[ -n "$second" && "$second" == "${PR_HEAD_SHA:-}" ]]; then
		git rev-parse 'HEAD^1'
	else
		git cat-file -e "${PR_BASE_SHA}^{commit}" 2>/dev/null || git fetch --no-tags origin "$PR_BASE_SHA" >&2
		git merge-base "$PR_BASE_SHA" HEAD
	fi
}

lane_merge_group_plan() {
	MERGE_BASE="${CI_BASE:-${MERGE_GROUP_BASE_SHA:-}}"
	if [ "${EVENT_NAME:-}" = "workflow_dispatch" ]; then
		MERGE_BASE="$(git rev-parse --verify HEAD^1)"
	fi
	if [ -n "$MERGE_BASE" ] && ! git cat-file -e "${MERGE_BASE}^{commit}" 2>/dev/null; then MERGE_BASE=""; fi
	export MERGE_TREE=""
	if [ -n "$MERGE_BASE" ] && [ -n "${PROVEN_BASE:-}" ]; then
		local proven
		proven="$(node --experimental-strip-types --no-warnings scripts/ci/proven-tree.mts \
			--proven="$PROVEN_BASE" --tree="${PROVEN_TREE:-}" --base="$MERGE_BASE")" || proven=""
		if [ -n "$proven" ] && [ "$proven" = "$PROVEN_BASE" ]; then
			echo "merge group gate: proven-tree delta from ${proven} (pr ${PROVEN_PR:-}, run ${PROVEN_RUN:-})"
			MERGE_BASE="$proven"
			MERGE_TREE="${PROVEN_TREE:-}"
		fi
	fi
	MERGE_SCOPE="repo-wide"
	MERGE_TESTS="all"
	if [ -n "$MERGE_BASE" ]; then
		local changed lanes
		changed="$(git diff --name-only "$MERGE_BASE" HEAD)"
		MERGE_SCOPE="$(node --experimental-strip-types --no-warnings scripts/ci/affected-lanes.mts --main-gate --base="$MERGE_BASE" <<<"$changed")"
		lanes="$(node --experimental-strip-types --no-warnings scripts/ci/affected-lanes.mts --base="$MERGE_BASE" <<<"$changed")"
		if [ "$lanes" != "--filter=*" ]; then MERGE_TESTS="affected"; fi
	fi
	echo "merge group gate: ${MERGE_SCOPE}, workspace tests: ${MERGE_TESTS} (base ${MERGE_BASE:-none})"
}

lane_scope_base() {
	case "${EVENT_NAME:-}" in
		pull_request) lane_pr_base ;;
		*)
			lane_merge_group_plan >&2
			printf '%s\n' "$MERGE_BASE"
			;;
	esac
}
