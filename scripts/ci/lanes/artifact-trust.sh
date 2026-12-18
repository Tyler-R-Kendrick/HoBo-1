#!/usr/bin/env bash
set -euo pipefail
bash scripts/ci/lanes/artifact-trust.scope.sh || exit $?
if [ "${HOBO_CI_BATCH_BUILD:-}" = "1" ]; then
	node --no-warnings scripts/dev/build-workspace.mts --filter @hobo/runtime-componentize --builders 1 --verify-generated
else
	pnpm exec turbo run build --filter=@hobo/runtime-componentize --output-logs=errors-only
fi
node --import ./scripts/lib/ts-loader.mts tools/stage-gate/scripts/check-sign-verify.mts
node --import ./scripts/lib/ts-loader.mts tools/stage-gate/scripts/check-tamper-refuse.mts
