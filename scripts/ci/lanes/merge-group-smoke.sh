#!/usr/bin/env bash
set -euo pipefail

MERGE_GROUP_BASE="${MERGE_GROUP_BASE_SHA:-}"
parent="$(git rev-parse HEAD^1)"
if [ "$parent" != "$MERGE_GROUP_BASE" ]; then
	echo "The merge group head's first parent $parent is not its base $MERGE_GROUP_BASE" >&2
	exit 1
fi
git diff --name-only --no-renames "$MERGE_GROUP_BASE" HEAD \
	| node --experimental-strip-types --no-warnings scripts/ci/affected-lanes.mts --base="$MERGE_GROUP_BASE" \
		> "$LANE_TMP/hobo-merge-group-lanes"
mapfile -t FILTERS < "$LANE_TMP/hobo-merge-group-lanes"
if [ "${#FILTERS[@]}" -eq 0 ]; then
	echo "Only inert paths changed; nothing to build"
	exit 0
fi
if printf '%s\n' "${FILTERS[@]}" | grep -qxF -- '--filter=*'; then
	echo "The group widens to every package, which the classifier should have sent to the full run" >&2
	exit 1
fi
build_workers=$(node --no-warnings scripts/ci/dependent-tests.mts --build-concurrency)
pnpm exec turbo run build typecheck \
	"${FILTERS[@]}" \
	--continue=never --concurrency="$build_workers"
