#!/usr/bin/env bash
set -euo pipefail
if [ "${EVENT_NAME:-}" = "merge_group" ]; then
  echo "merge_group: the PR run already evaluated the runner image inputs"
  exit 78
fi
if [ "${EVENT_NAME:-}" = "workflow_dispatch" ] || [ -z "${CI_BASE:-}" ]; then
  exit 0
fi
changed="$(git diff --name-only "$CI_BASE" HEAD)"
if grep -qE \
  '^(mise\.(toml|lock)|packages/internal/providers/ci/gh-actions/deploy/ci-runner/|scripts/(lib/ci-runner-contract\.mts|ci/runner-preflight\.mts|test/ci-runner-image-contract\.test\.ts))' \
  <<<"${changed}"; then
  exit 0
fi
echo "no runner image input changed"
exit 78
