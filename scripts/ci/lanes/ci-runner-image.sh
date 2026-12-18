#!/usr/bin/env bash
set -euo pipefail
bash scripts/ci/lanes/ci-runner-image.scope.sh || exit $?

if timeout 300 node --no-warnings scripts/ci/ensure-ci-worker-image.mts --materialize-only; then
  echo "runner image materialized from the host cache or GHCR"
  exit 0
fi

base="${CI_BASE:-HEAD~1}"
build_log="/tmp/hobo-ci-job-logs/ci-runner-oci-build.log"
if ! MISE_EXPERIMENTAL=1 timeout 900 \
  node --no-warnings scripts/ci/run-job-command-report.mts \
  --label ci-runner-oci-build -- \
  bash -lc "set -euo pipefail
bash -n packages/internal/providers/ci/gh-actions/deploy/ci-runner/build.sh
pnpm run lint:shell:changed -- --base=${base}
bash packages/internal/providers/ci/gh-actions/deploy/ci-runner/build.sh"; then
  if [ -f "$build_log" ]; then cp "$build_log" "$LANE_ARTIFACTS/ci-runner-oci-build.log"; fi
  exit 1
fi

if [ "${EVENT_NAME:-}" = "workflow_dispatch" ]; then
  exit 0
fi

head_repo="${PR_HEAD_REPO_FULL_NAME:-}"
same_repo=false
if [ -n "$head_repo" ]; then
  [ "$head_repo" = "${GITHUB_REPOSITORY:-}" ] && same_repo=true
elif [ "${PR_HEAD_REPO_FORK:-}" = "false" ]; then
  same_repo=true
fi

if [ "${EVENT_NAME:-}" = "pull_request" ]; then
  if [ "$same_repo" = "true" ]; then
    node --no-warnings scripts/ci/push-ci-runner-image-ghcr.mts --pull-request
  fi
elif [ "${GITHUB_REPOSITORY:-}" = "Hobo-Labs/HoBo" ]; then
  MISE_EXPERIMENTAL=1 node --no-warnings scripts/ci/push-ci-runner-image-ghcr.mts
fi
