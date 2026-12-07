#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib/bases.sh"

pnpm exec turbo run build --filter=@hobo/ci-dagger --output-logs=new-only --concurrency=1
pnpm --filter @hobo/ci-dagger checks --plan --config .hobo/dagger.json

TURBO_SCM_BASE="$(lane_pr_base)" || TURBO_SCM_BASE=""
export TURBO_SCM_BASE
if [ -z "$TURBO_SCM_BASE" ] || ! git cat-file -e "${TURBO_SCM_BASE}^{commit}"; then
	echo "PR base is missing or unreachable" >&2; exit 1
fi
git diff --name-only "${TURBO_SCM_BASE}"...HEAD \
	| node --experimental-strip-types --no-warnings scripts/ci/affected-lanes.mts --base="${TURBO_SCM_BASE}" \
		> "$LANE_TMP/hobo-affected-lanes"
mapfile -t FILTERS < "$LANE_TMP/hobo-affected-lanes"
if [ "${#FILTERS[@]}" -eq 0 ]; then
	echo "Only inert paths changed; skipping turbo impact lanes"
	exit 0
fi
pnpm exec turbo run build typecheck lint test:unit test:schema test:contract:consumer \
	"${FILTERS[@]}" \
	--continue=never --concurrency="${HOBO_TURBO_CONCURRENCY:-100%}" \
	--anon-profile="$LANE_ARTIFACTS/turbo-profile-pr-affected.json"
