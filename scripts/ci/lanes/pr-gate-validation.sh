#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib/bases.sh"

if [ "$EVENT_NAME" = "merge_group" ]; then
	node --import tsx --test scripts/test/ci-runner-image-contract.test.ts
	node --import tsx tools/ci-guard/bin/assert-ci-contract.ts
fi

if [ "$EVENT_NAME" = "pull_request" ]; then
	DCO_BASE="origin/${GITHUB_BASE_REF:-main}"
	dco_status=0
	(
		set -euo pipefail
		commits="$(git rev-list --no-merges "${DCO_BASE}..HEAD")" || exit 1
		missing=0
		while read -r sha; do
			[ -z "$sha" ] && continue
			author="$(git show -s --format='%an <%ae>' "$sha")"
			message="$(git show -s --format='%B' "$sha")"
			if ! grep -qiF "Signed-off-by: $author" <<<"$message"; then
				echo "::warning::missing or mismatched DCO sign-off on $(git show -s --format='%h %s' "$sha") (expected 'Signed-off-by: $author')"
				missing=$((missing + 1))
			fi
		done <<<"$commits"
		if [ "$missing" -gt 0 ]; then
			echo "$missing commit(s) without a matching DCO sign-off. Fix with: git rebase --signoff ${DCO_BASE}"
			exit 1
		fi
		echo "All commits carry a matching DCO sign-off."
	) || dco_status=$?
	if [ "$dco_status" -ne 0 ]; then
		echo "::warning::DCO sign-off check failed (advisory, exit ${dco_status})"
	fi

	pnpm run lint:code
fi

env -u GH_TOKEN -u GITHUB_TOKEN -u GHCR_TOKEN GITHUB_HEAD_SHA="${PR_HEAD_SHA:-}" pnpm run agent-plugin:build
env -u GH_TOKEN -u GITHUB_TOKEN -u GHCR_TOKEN GITHUB_HEAD_SHA="${PR_HEAD_SHA:-}" pnpm run agent-plugin:check

if [ "$EVENT_NAME" = "pull_request" ]; then
	BASE="$(lane_pr_base)"
	pnpm agent:check -- --base="$BASE" --external-workspace-tests --external-format-check --external-plugin-check
fi

if [ "$EVENT_NAME" = "merge_group" ]; then
	lane_merge_group_plan
	export HOBO_RELEVANT_CHECK_CONCURRENCY=1
	SCOPE="$MERGE_SCOPE"
	BASE="$MERGE_BASE"
	TREE="$MERGE_TREE"
	MERGE_GROUP_BASE="${MERGE_GROUP_BASE_SHA:-}"
	node --experimental-strip-types --no-warnings scripts/ci/prune-stray-workspace-packages.mts
	if [ "$SCOPE" = "affected" ] && [ -n "$TREE" ]; then
		proven="$(node --experimental-strip-types --no-warnings scripts/ci/proven-tree.mts \
			--proven="$BASE" --tree="$TREE" --base="$MERGE_GROUP_BASE")" || proven=""
		if [ "$proven" != "$BASE" ]; then BASE="$MERGE_GROUP_BASE"; SCOPE="repo-wide"; fi
	fi
	if [ "$SCOPE" = "affected" ]; then
		timeout 30m pnpm agent:check -- --base="$BASE" --external-workspace-tests --external-plugin-check
	else
		timeout 30m pnpm run check:all
	fi
fi
