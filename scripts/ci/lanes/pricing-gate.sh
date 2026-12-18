#!/usr/bin/env bash
set -euo pipefail
SHARD="${LANE_SHARD:?LANE_SHARD is required}"
SHARD_TOTAL="${LANE_SHARDS:?LANE_SHARDS is required}"
if [ "$SHARD_TOTAL" -ne 2 ] || [[ "$SHARD" != 0 && "$SHARD" != 1 ]]; then
  echo "pricing-gate expects shard 0 (pricing) or 1 (Rivet) of 2" >&2
  exit 1
fi
case "$SHARD" in
  1)
    workers="${HOBO_TEST_MAX_WORKERS:-$(nproc)}"
    if [[ ! "$workers" =~ ^[1-9][0-9]*$ ]] || [ "$workers" -lt 2 ]; then
      rivet_args=()
      if [[ "${HOBO_PRICING_BUILT:-}" = 1 ]]; then
        rivet_args=(--only "--cache=local:,remote:")
      fi
      HOBO_TEST_TIMEOUT=120000 pnpm exec turbo run test \
        --filter=@hobo/iac-alchemy-rivet \
        --continue \
        --concurrency="${HOBO_TURBO_CONCURRENCY:-1}" "${rivet_args[@]}"
      exit 0
    fi
    if [[ "${HOBO_PRICING_BUILT:-}" != 1 ]]; then
      graph="$(pnpm exec turbo run test --filter=@hobo/iac-alchemy-rivet --dry=json)"
      builds="$(jq -er '[.tasks[] | select(.task == "build") | .taskId] | select(length > 0) | .[]' <<< "$graph")"
      mapfile -t build_tasks <<< "$builds"
      pnpm exec turbo run "${build_tasks[@]}" --concurrency="${HOBO_TURBO_BUILD_CONCURRENCY:-100%}"
    fi
    TURBO_HASH=prepared pnpm --filter @hobo/iac-alchemy-rivet run pretest
    count=4
    if [ "$workers" -lt "$count" ]; then count="$workers"; fi
    pids=()
    for ((shard=1; shard<=count; shard++)); do
      (
        scratch="$(mktemp -d "${TMPDIR:-/tmp}/rivet-ci.XXXXXX")"
        trap 'rm -rf -- "$scratch"' EXIT
        export TMPDIR="$scratch" XDG_STATE_HOME="$scratch/state" XDG_CACHE_HOME="$scratch/cache"
        HOBO_TEST_TIMEOUT=120000 HOBO_TEST_MAX_WORKERS=1 pnpm --filter @hobo/iac-alchemy-rivet exec vitest run \
          --config=../../../../scripts/ci/rivet-vitest-shard.config.ts \
          --shard="$shard/$count"
      ) > "$LANE_TMP/rivet-shard-$shard.log" 2>&1 &
      pids+=("$!")
    done
    status=0
    for i in "${!pids[@]}"; do
      wait "${pids[i]}" || status=1
      cat "$LANE_TMP/rivet-shard-$((i + 1)).log"
    done
    exit "$status"
    ;;
esac
node --experimental-strip-types --test test/iac-alchemy-core-boundary.test.ts
node --experimental-strip-types packages/internal/providers/cloud/cloudflare-yard/model/check-notification-dispatch.mts
exclusions=()
if [[ "${EVENT_NAME:-}" == pull_request ]]; then
  read -r -a exclusions <<< "${HOBO_PRICING_EXCLUSIONS:-}"
fi
integration=( --filter @hobo/control-plane --filter @hobo/iac-alchemy-rivet --filter @hobo/bindles --filter @hobo/runtime-local --filter @hobo/economics-broker )
prepared=false
affected=()
if [[ "${EVENT_NAME:-}" == pull_request && "${CI_BASE:-}" =~ ^[0-9a-f]{40}$ ]] &&
  git merge-base --is-ancestor "$CI_BASE" HEAD &&
  git diff --quiet --no-renames "$CI_BASE" HEAD -- . \
    ':(exclude)packages/internal/providers/iac/alchemy/**' \
    ':(exclude)packages/internal/providers/iac/alchemy-contracts/**' \
    ':(exclude)packages/internal/providers/iac/alchemy-rivet/**' \
    ':(exclude)tools/rivet-composition/test/**' \
    ':(exclude).agents/skills/**' ':(exclude).claude/skills/**' &&
  git diff --name-only --no-renames "$CI_BASE" HEAD -- packages/internal/providers/iac | grep '^packages/internal/providers/iac/' >/dev/null; then
  export TURBO_SCM_BASE="$CI_BASE" TURBO_SCM_HEAD=HEAD
  affected=(--affected)
  if [[ "${HOBO_CI_BATCH_BUILD:-}" == 1 ]]; then
    node --no-warnings scripts/dev/build-workspace.mts --verify-generated "${integration[@]}" --filter @hobo/testing-conformance --filter @hobo/data-eventstore-sqlite --filter @hobo/data-node-sqlite
    prepared=true
    HOBO_TEST_TIMEOUT=120000 pnpm exec turbo run test --only "${exclusions[@]}" --filter=@hobo/testing-conformance --concurrency="${HOBO_TURBO_CONCURRENCY:-1}"
  else
    HOBO_TEST_TIMEOUT=120000 pnpm exec turbo run test build "${exclusions[@]}" --filter=@hobo/testing-conformance --concurrency="${HOBO_TURBO_CONCURRENCY:-1}"
  fi
fi
filters="$(node --no-warnings scripts/ci/pricing-check.mts --targets)"
read -r -a targets <<< "$filters"
[[ "${#targets[@]}" -gt 0 ]] || exit 1
if [[ "${EVENT_NAME:-}" == pull_request && "${HOBO_CI_BATCH_BUILD:-}" == 1 && ${#affected[@]} == 0 ]]; then
  HOBO_TEST_TIMEOUT=120000 node --no-warnings scripts/ci/pricing-check.mts --validation "${targets[@]}" "${exclusions[@]}"
  prepared=true
else
  HOBO_TEST_TIMEOUT=120000 pnpm exec turbo run build test "${affected[@]}" "${exclusions[@]}" "${targets[@]}" \
    --continue --concurrency="${HOBO_TURBO_CONCURRENCY:-1}"
fi
if [[ "$prepared" != true ]]; then
  pnpm exec turbo run build "${integration[@]}" --concurrency="${HOBO_TURBO_CONCURRENCY:-1}"
fi
pnpm exec vitest run test/iac-alchemy-integration.test.ts
pnpm --filter @hobo/runtime-wit run wit:check
