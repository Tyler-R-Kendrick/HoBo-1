#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib/bases.sh"

if [ "${HOBO_CI_BATCH_BUILD:-}" = "1" ]; then
	node --no-warnings scripts/dev/build-workspace.mts --filter @hobo/ci-dagger --builders 1 --verify-generated
else
	pnpm exec turbo run build --filter=@hobo/ci-dagger --output-logs=new-only --concurrency=1
fi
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
for filter in "${FILTERS[@]}"; do
	case "$filter" in
		'--filter=*'|--filter=./packages/internal/providers/data/wasm-sqlite)
			chromium="$(bash scripts/ci/chromium.sh)"
			export PLAYWRIGHT_CHROMIUM_PATH="$chromium"
			break
			;;
	esac
done
checks=(lint test:unit)
if [[ "${EVENT_NAME:-}" == pull_request && ( "${HOBO_PR_ROOT_LINT:-}" == 1 || -n "${HOBO_WORKSPACE_SUITES:-}" ) ]]; then
  if pnpm exec turbo run lint test:unit "${FILTERS[@]}" --dry=json |
    node --no-warnings scripts/ci/affected-lanes.mts --remaining-checks > "$LANE_TMP/remaining-checks"; then
    mapfile -t checks < "$LANE_TMP/remaining-checks"
  else
    echo "Unable to verify shared checks. Running package lint and unit tests." >&2
  fi
fi
pnpm exec turbo run build typecheck "${checks[@]}" test:schema test:contract:consumer \
	"${FILTERS[@]}" \
	--continue=never --concurrency="${HOBO_TURBO_CONCURRENCY:-100%}" \
	--anon-profile="$LANE_ARTIFACTS/turbo-profile-pr-affected.json"
