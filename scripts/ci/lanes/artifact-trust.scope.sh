#!/usr/bin/env bash
set -euo pipefail
if [ "${EVENT_NAME:-}" != "pull_request" ] && [ "${EVENT_NAME:-}" != "merge_group" ]; then
  echo "signed-artifact contract checks run for pull requests and merge groups"
  exit 78
fi
if [ "${ROUTE_ATTESTED:-}" = "true" ] && [[ "${ROUTE_ATTESTED_JOBS:-}" == *'"artifact-trust"'* ]]; then
  echo "the route job verified a signed local run of artifact-trust for this tree"
  exit 78
fi
if [ -z "${CI_BASE:-}" ]; then
  echo "no diff base; running the check"
  exit 0
fi
result="$(git diff --name-only "$CI_BASE" HEAD \
  | node --experimental-strip-types --no-warnings scripts/ci/job-scope.mts \
    tools/stage-gate/scripts/check-sign-verify.mts \
    tools/stage-gate/scripts/check-tamper-refuse.mts)"
printf '%s\n' "$result"
if grep -qx 'run=true' <<<"$result"; then exit 0; fi
echo "the diff does not reach the signed-artifact contract"
exit 78
