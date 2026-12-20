#!/usr/bin/env bash
set -euo pipefail
SHARD="${LANE_SHARD:?LANE_SHARD is required}"
SHARD_TOTAL="${LANE_SHARDS:?LANE_SHARDS is required}"
if [[ ! "$SHARD" =~ ^(0|[1-9][0-9]?)$ || ! "$SHARD_TOTAL" =~ ^[1-9][0-9]?$ ]] || (( SHARD >= SHARD_TOTAL )); then
  echo 'Invalid pricing-model shard' >&2
  exit 2
fi
models=(
  scripts/checks/iac-models.ts
  scripts/checks/durable-topic-model.ts
)
commands=()
if [ "$SHARD" -eq 0 ]; then
  commands+=(
    scripts/test/model-check.test.ts
    scripts/test/tla-model-runner.test.ts
    scripts/checks/specs-drift.mts
  )
fi
for i in "${!models[@]}"; do
  if (( i % SHARD_TOTAL == SHARD )); then
    commands+=("${models[i]}")
  fi
done

processors="$(nproc)"
workers="${HOBO_PRICING_MODEL_WORKERS:-$(( (processors + SHARD_TOTAL - 1) / SHARD_TOTAL ))}"
if [[ ! "$workers" =~ ^[1-9][0-9]?$ ]]; then exit 2; fi
# shellcheck disable=SC2317
run_pricing_model() {
  set -euo pipefail
  local checker="$1"
  temporary="$(mktemp -d "$LANE_TMP/model.XXXXXX")"
  trap 'rm -rf -- "$temporary"' EXIT
  export TMPDIR="$temporary"
  case "$checker" in
    *.test.ts) node --experimental-strip-types --test "$checker" ;;
    *) node --experimental-strip-types "$checker" ;;
  esac
}
export LANE_TMP
export -f run_pricing_model
status=0
if (( ${#commands[@]} > 0 )); then
  printf '%s\0' "${commands[@]}" | xargs -0 -r -n 1 -P "$workers" bash -c "run_pricing_model \"\$1\"" pricing-model || status=$?
fi
suite_tmp="$(mktemp -d "$LANE_TMP/suite.XXXXXX")"
trap 'rm -rf -- "$suite_tmp"' EXIT
suite_status=0
TMPDIR="$suite_tmp" node --experimental-strip-types scripts/checks/run-tla-suite.mts --shard "$SHARD/$SHARD_TOTAL" --concurrency "$workers" || suite_status=$?
if [ "$status" -ne 0 ]; then
  exit "$status"
fi
exit "$suite_status"
