#!/usr/bin/env bash
set -euo pipefail
if [ "${EVENT_NAME:-}" != "pull_request" ]; then
  echo "pull requests only: the old job ran only behind relay-dev-cold-loop-gate, which is pull_request-only"
  exit 78
fi

unset GITHUB_TOKEN GH_TOKEN TURBO_TOKEN
image="hobo-ci-worker:local"
runner_environment="${RUNNER_ENVIRONMENT:-unknown}"
if [ "$runner_environment" != "github-hosted" ]; then
  if ! docker image inspect "$image" >/dev/null 2>&1; then
    echo "${image} is not on this runner; materializing it from the host cache or GHCR"
    node --no-warnings scripts/ci/ensure-ci-worker-image.mts --materialize-only || true
  fi
  if ! docker image inspect "$image" >/dev/null 2>&1 && ! sudo -n true >/dev/null 2>&1; then
    echo "${image} could not be pulled; building it on this runner"
    HOBO_CI_SKIP_GHCR_PULL=1 node --no-warnings scripts/ci/ensure-ci-worker-image.mts || true
  fi
  if docker image inspect "$image" >/dev/null 2>&1; then
    unset GHCR_TOKEN
    tar -c --exclude=./.git . | docker run -i --rm --network=none \
      "$image" \
      bash -c 'set -euo pipefail
work="$(mktemp -d)"
cd "$work"
tar -x
pnpm --filter "ts-autocode-*" run build
pnpm exec turbo run build --filter=@hobo/commands^... --output-logs=errors-only
pnpm --filter @hobo/commands exec vitest run test/dev-verb.test.ts'
    exit 0
  fi
fi
if ! sudo -n true >/dev/null 2>&1; then
  echo "::error title=Cold dev loop cannot isolate the network::${image} is not on this ${runner_environment} runner, could not be pulled from GHCR or built here, and there is no passwordless sudo for an unshare --net namespace."
  exit 1
fi
unset GHCR_TOKEN
echo "using an unshare --net namespace on this ${runner_environment} runner"
work="$(mktemp -d -p "$LANE_TMP")"
tar -c --exclude=./.git . | tar -x -C "$work"
sudo --preserve-env unshare --net -- bash -c \
  'ip link set lo up && cd "$1" && exec sudo --preserve-env -u "#$2" env "PATH=$3" bash -c "$4"' \
  cold "$work" "$(id -u)" "$PATH" \
  'set -euo pipefail; pnpm --filter "ts-autocode-*" run build; pnpm exec turbo run build --filter=@hobo/commands^... --output-logs=errors-only; pnpm --filter @hobo/commands exec vitest run test/dev-verb.test.ts'
