#!/usr/bin/env bash
set -euo pipefail

if ! git rev-parse --verify --quiet HEAD^2 >/dev/null; then
	echo "HEAD is not a PR merge commit; running every check" >&2
	echo "--filter=*"
	exit 0
fi
BASE="${PR_STACK_BASE:-HEAD^1}"
CHANGED="$(git diff --name-only --no-renames "$BASE" HEAD)"
LANES="$(printf '%s\n' "$CHANGED" \
	| node --experimental-strip-types --no-warnings scripts/ci/affected-lanes.mts --base="$BASE" \
	| sed '/^--filter=\.\/tools\/ci-guard$/d')"
PINS="$(printf '%s\n' "$CHANGED" | grep -E '^(external/|tools/pins/|\.gitmodules$|scripts/test/ts-autocode-|scripts/dev/bootstrap-siblings\.mts$|scripts/(checks|lib)/package-boundaries)' || true)"
if [ -z "$LANES" ] && [ -z "$PINS" ]; then
	echo "Only inert paths changed; skipping install, ts-autocode surface and production packages gate" >&2
	exit 78
fi

if [ -n "$PINS" ]; then
	echo "--filter=*"
else
	printf '%s\n' "$LANES"
fi
