#!/usr/bin/env bash
set -euo pipefail
bash scripts/ci/lanes/ci-deps-image.scope.sh || exit $?

key="$(node --no-warnings scripts/ci/deps-key.mts)"
actual="$(docker image inspect hobo-ci-deps:local --format '{{ index .Config.Labels "hobo.ci.deps-key" }}' 2>/dev/null || true)"
if [ "$actual" = "$key" ]; then
  echo "hobo-ci-deps:local already carries deps key ${key}"
  exit 0
fi

candidate="hobo-ci-deps:${key}"
remote="ghcr.io/${GITHUB_REPOSITORY,,}/hobo-ci-deps:${key}"
source=build
if docker image inspect "$candidate" >/dev/null 2>&1; then
  source=local
elif docker manifest inspect "$remote" >/dev/null 2>&1; then
  docker pull "$remote"
  docker tag "$remote" "$candidate"
  source=ghcr
fi

if [ "$source" = "build" ]; then
  trap 'docker image rm "$candidate" >/dev/null 2>&1 || true' EXIT
  HOBO_CI_DEPS_BUILD_WAIT_MS=300000 node --experimental-strip-types --no-warnings --import ./scripts/lib/ts-source-resolve.mts scripts/ci/wait-deps-build-window.mts
  HOBO_CI_DEPS_VALIDATE_ONLY=1 \
    bash packages/internal/providers/ci/gh-actions/deploy/ci-runner/deps/build-deps.sh --no-promote
fi

if [ "$source" != "build" ]; then
  HOBO_CI_DEPS_MOUNT_CONTRACT=1 HOBO_CI_DEPS_IMAGE="$candidate" HOBO_CI_DEPS_LAYER="$key" \
    node --experimental-strip-types --no-warnings --import ./scripts/lib/ts-source-resolve.mts --test scripts/test/ci-deps-image-mount.test.ts
fi
