#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib/bases.sh"

node --import ./scripts/lib/ts-loader.mts tools/ci-guard/bin/assert-ci-contract.ts

if [ "$EVENT_NAME" = "pull_request" ]; then
	DCO_BASE="${PR_STACK_BASE:-origin/${GITHUB_BASE_REF:-main}}"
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

	pnpm run lint:all
fi

same_group_tree() {
	local base_tree head_tree
	[ "$EVENT_NAME" = "merge_group" ] &&
		[ -n "${CI_BASE:-}" ] &&
		base_tree="$(git rev-parse --verify "${CI_BASE}^{tree}")" &&
		head_tree="$(git rev-parse --verify 'HEAD^{tree}')" &&
		[ "$base_tree" = "$head_tree" ]
}

run_plugin_validation() (
	unset GH_TOKEN GITHUB_TOKEN GHCR_TOKEN
	export GITHUB_HEAD_SHA="${PR_HEAD_SHA:-}"
	if [ "$1" = "cold" ]; then
		node --no-warnings scripts/release/ensure-nbgv-toolchain.mts &
		toolchain=$!
		trap 'kill "$toolchain" 2>/dev/null || true' EXIT
		node --no-warnings scripts/dev/build-workspace.mts --filter @hobo/cli --filter @hobo/agent-skills --verify-generated
	else
		pnpm exec turbo run build --filter=@hobo/cli... --filter=@hobo/agent-skills
	fi
	HOBO_AGENT_PLUGIN_LOCAL_BUILD=1 node --import ./scripts/lib/ts-loader.mts scripts/agent/build-plugin.mts
	if [ "$1" = "cold" ]; then
		wait "$toolchain"
		trap - EXIT
	fi
	HOBO_AGENT_PLUGIN_LOCAL_CHECK=1 node --import ./scripts/lib/ts-loader.mts scripts/agent/check-plugin.ts
)

unchanged=false
if same_group_tree; then unchanged=true; fi
shopt -s nullglob
turbo_archives=("${TURBO_CACHE_DIR:-.turbo/cache}"/*.tar.zst)
shopt -u nullglob
if [ "${HOBO_CI_BATCH_BUILD:-}" = "1" ] || { [ "$unchanged" = "true" ] &&
	[[ ",${TURBO_CACHE:-}," != *,remote:* ]] && [ "${#turbo_archives[@]}" -eq 0 ]; }; then
	run_plugin_validation cold
else
	run_plugin_validation turbo
fi

if [ "$EVENT_NAME" = "pull_request" ]; then
	BASE="$(lane_pr_base)"
	pnpm agent:check -- --promotion --base="$BASE" --external-workspace-tests --external-format-check --external-plugin-check
fi

if [ "$EVENT_NAME" = "merge_group" ]; then
	if [ "$unchanged" = "true" ]; then
		echo "Merge-group tree equals its base; changed-file checks are complete"
		exit 0
	fi
	if [ "${HOBO_CI_VERIFIED_IMPACT:-}" = "true" ]; then
		echo "Matching PR checkpoint covers affected checks. Plugin validation completed on the queue commit."
		exit 0
	fi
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
		timeout 30m pnpm agent:check -- --promotion --base="$BASE" --external-workspace-tests --external-plugin-check
	else
		timeout 30m mise run --skip-tools ci:check-wide
	fi
fi
