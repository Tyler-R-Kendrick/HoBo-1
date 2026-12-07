#!/usr/bin/env bash
set -euo pipefail
if [ "${EVENT_NAME:-}" != "pull_request" ]; then
  echo "pull requests only; Main workspace plan runs the deps image check on trunk"
  exit 78
fi
base="${CI_BASE:-}"
if [ -z "$base" ]; then exit 0; fi
changed="$(git diff --name-only "$base" HEAD -- \
  packages/providers/ci/gh-actions/deploy/ci-runner/deps \
  scripts/ci/deps-key.mts \
  scripts/ci/deps-layer-buckets.mts \
  scripts/ci/deps-layer.mts \
  scripts/lib/deps-key.mts \
  scripts/lib/ts-source-resolve.mts \
  packages/providers/ci/gh-actions/src/isolated-worker/worker-storage-fs.ts \
  packages/providers/ci/gh-actions/src/isolated-worker/work-dir-inode-breakdown.ts \
  packages/providers/ci/gh-actions/src/isolated-worker/work-dir-local-inodes.ts \
  scripts/test/ci-deps-image-mount.test.ts)"
if [ -z "$changed" ]; then
  echo "no deps image input changed"
  exit 78
fi
