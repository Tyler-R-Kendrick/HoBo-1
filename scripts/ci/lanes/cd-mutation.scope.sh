#!/usr/bin/env bash
set -euo pipefail

if [ "${EVENT_NAME:-}" = "workflow_dispatch" ]; then
	echo "Running the requested CD mutation sweep"
	exit 0
fi
if [[ "${CI_BASE:-}" =~ ^[0-9a-f]{40}$ ]] && git cat-file -e "${CI_BASE}^{commit}" 2>/dev/null; then
	BASE="$CI_BASE"
elif BASE="$(git rev-parse --verify --quiet HEAD^1)"; then
	:
else
	echo "No base to compare with; running the cd mutation lane"
	exit 0
fi
changed="$(git diff --name-only "$BASE" HEAD)"
if grep -qE '^(packages/internal/cd/(core|resolver-components)/(src|test)/|examples/cd-conformance-kit/|test/mutation/((stryker|tsconfig|vitest)\.cd\.|tsrs-checker\.mts$)|scripts/ci/lanes/cd-mutation\.)' <<<"$changed"; then
	echo "The change reaches the cd mutation lane"
	exit 0
fi
echo "Nothing the cd mutation lane reads changed; skipping it"
exit 78
