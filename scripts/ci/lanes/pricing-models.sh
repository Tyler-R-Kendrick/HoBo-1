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
  packages/internal/economics/broker/model/check-catalog-pricing.mts
  packages/internal/providers/iac/alchemy/model/check-runtime-effect-fence.mts
  packages/internal/providers/iac/alchemy/model/check-resource-lifecycle.mts
  packages/internal/core/control-plane/model/check-catalog-routing-disclosure.mts
  packages/internal/economics/broker/model/check-quoted-catalog.mts
  packages/internal/economics/broker/model/check-yard-unpriced-quote.mts
  packages/internal/economics/broker/model/check-yard-quote-enumeration.mts
  packages/internal/economics/broker/model/check-yard-quote-search.mts
  packages/internal/manifest/provider/model/check-manifest-pricing-snapshot.mts
  packages/internal/providers/iac/alchemy/model/check-aws-vite.mts
  packages/internal/providers/iac/alchemy/model/check-aws-static-schedule.mts
  packages/internal/providers/iac/alchemy/model/check-aws-calendar-schedule.mts
  packages/internal/providers/iac/alchemy/model/check-aws-rollout-strategy.mts
  packages/internal/providers/cloud/cloudflare-yard/model/check-notification-dispatch.mts
  packages/internal/providers/iac/alchemy/model/check-cloudflare-d1-queue.mts
  packages/internal/providers/iac/alchemy/model/check-cloudflare-d1-document-batch.mts
  packages/internal/providers/iac/alchemy/model/check-cloudflare-d1-document-init.mts
  packages/internal/providers/iac/alchemy/model/check-cloudflare-d1-document-verifier.mts
  packages/internal/providers/iac/alchemy/model/check-topic-bus-partitions.mts
  packages/internal/providers/iac/alchemy/model/check-existing-external.mts
  packages/internal/providers/iac/alchemy/model/check-external-composition.mts
  packages/internal/providers/iac/alchemy/model/check-binding-financial-coverage.mts
  packages/internal/providers/iac/alchemy/model/check-binding-ownership.mts
  packages/internal/providers/iac/alchemy/model/check-binding-financial-recheck.mts
  packages/internal/providers/iac/alchemy/model/check-external-check-capacity.mts
  packages/internal/providers/iac/alchemy/model/check-external-admission.mts
  packages/internal/providers/cloud/cloudflare-yard/model/check-external-endpoint-binding.mts
  scripts/checks/durable-topic-model.ts
  packages/internal/runtime/core/model/check-topic-policy.mts
  packages/internal/runtime/core/model/check-scheduler-outcome.mts
  packages/internal/runtime/core/model/check-websocket-sessions.mts
  packages/internal/runtime/core/model/check-websocket-admission.mts
  packages/internal/runtime/core/model/check-websocket-component-startup.mts
  packages/internal/runtime/core/model/check-websocket-callback-outcome.mts
  packages/internal/runtime/core/model/check-websocket-close.mts
  packages/internal/runtime/core/model/check-websocket-connect.mts
  packages/internal/runtime/core/model/check-websocket-outbound-events.mts
  packages/internal/providers/iac/alchemy-rivet/model/check-native-durable-kv.mts
  packages/internal/runtime/core/model/check-job-wit-host.mts
  packages/internal/runtime/core/model/check-bindle-job-grants.mts
  packages/internal/runtime/core/model/check-bindle-schedule-grants.mts
  packages/internal/runtime/core/model/check-messaging-scope-startup.mts
  packages/internal/runtime/core/model/check-messaging-operation-timer.mts
  packages/internal/providers/runtime/rivet/model/check-scheduler-reservation.mts
  packages/internal/providers/runtime/rivet/model/check-rivet-calendar-schedule.mts
  packages/internal/providers/runtime/rivet/model/check-calendar-schedule.mts
  packages/internal/providers/runtime/rivet/model/check-job-reservation.mts
  packages/internal/providers/iac/alchemy-rivet/model/check-bindle-scheduler-mapping.mts
  packages/internal/providers/iac/alchemy-rivet/model/check-bindle-job-mapping.mts
  packages/internal/runtime/core/model/check-bindle-queue-host.mts
  packages/internal/runtime/core/model/check-bindle-kv-grants.mts
  packages/internal/runtime/core/model/check-bindle-kv-scope.mts
  packages/internal/runtime/core/model/check-bindle-flag-scope.mts
  packages/internal/providers/cloud/cloudflare-yard/model/check-flagship-targeting.mts
  packages/internal/runtime/core/model/check-bindle-kv-startup.mts
  packages/internal/runtime/core/model/check-bindle-storage-startup.mts
  packages/internal/runtime/core/model/check-bindle-bucket-objects.mts
  packages/internal/runtime/core/model/check-queue-input-outcome.mts
  packages/internal/runtime/core/model/check-topic-interface-outcome.mts
  packages/internal/runtime/core/model/check-object-wit-outcome.mts
  packages/internal/runtime/core/model/check-bindle-kv-timer.mts
  packages/internal/runtime/core/model/check-queue-grant-mapping.mts
  packages/internal/runtime/core/model/check-queue-actor-capacity.mts
  packages/internal/runtime/core/model/check-topic-provisioning.mts
  packages/internal/core/kernel/model/check-job-submission.mts
  packages/internal/data/core/model/check-atomic-document-engine.mts
  packages/internal/data/sqlite/model/check-sqlite-document-executor.mts
  packages/internal/data/sqlite/model/check-sqlite-authority-capacity.mts
  packages/internal/data/core/model/check-document-record-scope.mts
  packages/internal/data/core/model/check-bindle-document-grants.mts
  packages/internal/runtime/core/model/check-topic-journal.mts
  packages/internal/runtime/core/model/check-atomic-topic-journal.mts
  packages/internal/runtime/core/model/check-atomic-topic-dead-letter.mts
  packages/internal/providers/iac/alchemy-rivet/model/check-bindle-topic-mapping.mts
  packages/internal/providers/iac/alchemy-rivet/model/check-bindle-messaging-mapping.mts
  packages/internal/providers/iac/alchemy-rivet/model/check-bindle-composed-mapping.mts
  packages/internal/providers/iac/alchemy-rivet/model/check-rivet-messaging-budget.mts
  packages/internal/providers/iac/alchemy-rivet/model/check-rivet-document-binding.mts
  packages/internal/providers/iac/alchemy-rivet/model/check-rivet-kv-binding.mts
  packages/internal/core/kernel/model/check-messaging-settlement.mts
  packages/internal/core/kernel/model/check-notification-submission.mts
  packages/internal/providers/iac/alchemy/model/check-aws-crypto.mts
  packages/internal/providers/iac/alchemy/model/check-aws-topic-subscription-binding.mts
  packages/internal/providers/iac/alchemy/model/check-aws-job-dependency.mts
  packages/internal/providers/iac/alchemy/model/check-aws-batch-job-source.mts
  packages/internal/providers/iac/alchemy/model/check-aws-batch-job-sources.mts
  packages/internal/providers/iac/alchemy/model/check-aws-http-job-binding.mts
  packages/internal/providers/iac/alchemy/model/check-dependency-groups.mts
  packages/internal/providers/iac/alchemy/model/check-aws-document-retry.mts
  packages/internal/providers/iac/alchemy/model/check-aws-http-document-binding.mts
  packages/internal/providers/iac/alchemy/model/check-aws-http-topic-binding.mts
  packages/internal/providers/iac/alchemy/model/check-aws-shared-topic-binding.mts
  packages/internal/providers/iac/alchemy/model/check-aws-topic-component-routing.mts
  packages/internal/runtime/core/model/check-topic-host-composition.mts
  packages/internal/runtime/core/model/check-notification-wit-host.mts
  packages/internal/providers/iac/alchemy/model/check-aws-source-revalidation.mts
  packages/internal/providers/iac/alchemy/model/check-aws-graph-capture.mts
  packages/internal/core/kernel/model/check-durable-queue.mts
  packages/internal/core/kernel/model/check-atomic-queue-cas.mts
  packages/internal/core/kernel/model/check-queue-compaction.mts
  packages/internal/core/kernel/model/check-queue-reclamation.mts
  packages/internal/core/kernel/model/check-queue-redrive.mts
  packages/internal/core/kernel/model/check-queue-inspection.mts
  packages/internal/core/kernel/model/check-queue-export.mts
  packages/internal/core/kernel/model/check-queue-pagination.mts
  packages/internal/core/kernel/model/check-queue-snapshot-time.mts
  packages/internal/core/kernel/model/check-messaging-exhaustion.mts
  packages/internal/providers/iac/alchemy/model/check-rivet-queue.mts
  packages/internal/providers/iac/alchemy/model/check-rivet-kv.mts
  packages/internal/providers/iac/alchemy/model/check-rivet-http-kv.mts
  packages/internal/providers/iac/alchemy/model/check-rivet-http-queue.mts
  packages/internal/providers/iac/alchemy/model/check-rivet-namespace.mts
  packages/internal/providers/iac/alchemy/model/check-cloudflare-grants.mts
  packages/internal/providers/iac/alchemy/model/check-http-ui-mapping.mts
  packages/internal/providers/iac/alchemy/model/check-cloudflare-secret.mts
  packages/internal/providers/iac/alchemy/model/check-cloudflare-schedule-binding.mts
  packages/internal/providers/iac/alchemy/model/check-cloudflare-messaging-requests.mts
  packages/internal/providers/iac/alchemy/model/check-cloudflare-container-mapping.mts
  packages/internal/providers/iac/alchemy/model/check-container-ports.mts
  packages/internal/providers/iac/alchemy-rivet/model/check-http-topic-bus.mts
)
commands=()
if [ "$SHARD" -eq 0 ]; then commands+=(scripts/test/model-check.test.ts); fi
for i in "${!models[@]}"; do
  if (( i % SHARD_TOTAL == SHARD )); then
    commands+=("${models[i]}")
  fi
done
if (( ${#commands[@]} == 0 )); then exit 0; fi

processors="$(nproc)"
workers="${HOBO_PRICING_MODEL_WORKERS:-$(( (processors + SHARD_TOTAL - 1) / SHARD_TOTAL ))}"
if [[ ! "$workers" =~ ^[1-9][0-9]?$ ]]; then exit 2; fi
run_pricing_model() {
  set -euo pipefail
  local checker="$1"
  temporary="$(mktemp -d "$LANE_TMP/model.XXXXXX")"
  trap 'rm -rf -- "$temporary"' EXIT
  export TMPDIR="$temporary"
  if [ "$checker" = scripts/test/model-check.test.ts ]; then
    node --experimental-strip-types --test "$checker"
  else
    node --experimental-strip-types "$checker"
  fi
}
export LANE_TMP
export -f run_pricing_model
printf '%s\0' "${commands[@]}" | xargs -0 -r -n 1 -P "$workers" bash -c "run_pricing_model \"\$1\"" pricing-model
