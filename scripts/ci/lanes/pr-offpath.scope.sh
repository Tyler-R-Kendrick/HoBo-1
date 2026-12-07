#!/usr/bin/env bash
set -euo pipefail

if ! git rev-parse --verify --quiet HEAD^2 >/dev/null; then
	echo "HEAD is not a PR merge commit; running every check"
	exit 0
fi
CHANGED="$(git diff --name-only HEAD^1 HEAD)"
LANES="$(printf '%s\n' "$CHANGED" | node --experimental-strip-types --no-warnings scripts/ci/affected-lanes.mts --base=HEAD^1)"
PINS="$(printf '%s\n' "$CHANGED" | grep -E '^(external/|tools/pins/|\.gitmodules$|scripts/test/ts-autocode-|scripts/dev/bootstrap-siblings\.mts$|scripts/checks/package-boundaries)' || true)"
if [ -z "$LANES" ] && [ -z "$PINS" ]; then
	echo "Only inert paths changed; skipping install, ts-autocode surface and production packages gate"
	exit 78
fi
