#!/usr/bin/env bash
set -euo pipefail
SHARD="${LANE_SHARD:?LANE_SHARD is required}"
SHARD_TOTAL="${LANE_SHARDS:?LANE_SHARDS is required}"
export HOBO_TLA_TOOLS="$LANE_TMP/tla2tools.jar"
export JAVA_TOOL_OPTIONS="-XX:ActiveProcessorCount=2 -Djava.io.tmpdir=$LANE_TMP"
curl --fail --location --silent --show-error --retry 3 --max-time 60 \
  --output "$HOBO_TLA_TOOLS" \
  https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar
models=(
  scripts/checks/iac-models.ts
  packages/economics/broker/model/check-catalog-pricing.mts
  packages/providers/iac/alchemy/model/check-aws-vite.mts
  packages/providers/iac/alchemy/model/check-aws-static-schedule.mts
  scripts/checks/durable-topic-model.ts
  packages/runtime/core/model/check-topic-policy.mts
  packages/runtime/core/model/check-bindle-queue-host.mts
  packages/runtime/core/model/check-bindle-kv-grants.mts
  packages/runtime/core/model/check-bindle-kv-scope.mts
  packages/runtime/core/model/check-bindle-kv-startup.mts
  packages/runtime/core/model/check-bindle-storage-startup.mts
  packages/runtime/core/model/check-bindle-bucket-objects.mts
  packages/runtime/core/model/check-queue-input-outcome.mts
  packages/runtime/core/model/check-topic-interface-outcome.mts
  packages/runtime/core/model/check-object-wit-outcome.mts
  packages/runtime/core/model/check-bindle-kv-timer.mts
  packages/runtime/core/model/check-queue-grant-mapping.mts
  packages/runtime/core/model/check-queue-actor-capacity.mts
  packages/runtime/core/model/check-topic-provisioning.mts
  packages/core/kernel/model/check-job-submission.mts
  packages/data/core/model/check-atomic-document-engine.mts
  packages/data/sqlite/model/check-sqlite-document-executor.mts
  packages/data/sqlite/model/check-sqlite-authority-capacity.mts
  packages/data/core/model/check-document-record-scope.mts
  packages/data/core/model/check-bindle-document-grants.mts
  packages/runtime/core/model/check-topic-journal.mts
  packages/runtime/core/model/check-atomic-topic-journal.mts
  packages/runtime/core/model/check-atomic-topic-dead-letter.mts
  packages/providers/iac/alchemy-rivet/model/check-bindle-topic-mapping.mts
  packages/providers/iac/alchemy-rivet/model/check-bindle-messaging-mapping.mts
  packages/providers/iac/alchemy-rivet/model/check-bindle-composed-mapping.mts
  packages/providers/iac/alchemy-rivet/model/check-rivet-messaging-budget.mts
  packages/providers/iac/alchemy-rivet/model/check-rivet-document-binding.mts
  packages/providers/iac/alchemy-rivet/model/check-rivet-kv-binding.mts
  packages/core/kernel/model/check-messaging-settlement.mts
  packages/core/kernel/model/check-notification-submission.mts
  packages/providers/iac/alchemy/model/check-aws-crypto.mts
  packages/providers/iac/alchemy/model/check-aws-topic-subscription-binding.mts
  packages/providers/iac/alchemy/model/check-aws-job-dependency.mts
  packages/providers/iac/alchemy/model/check-aws-batch-job-source.mts
  packages/providers/iac/alchemy/model/check-aws-batch-job-sources.mts
  packages/providers/iac/alchemy/model/check-aws-http-job-binding.mts
  packages/providers/iac/alchemy/model/check-dependency-groups.mts
  packages/providers/iac/alchemy/model/check-aws-document-retry.mts
  packages/providers/iac/alchemy/model/check-aws-http-document-binding.mts
  packages/providers/iac/alchemy/model/check-aws-http-topic-binding.mts
  packages/providers/iac/alchemy/model/check-aws-shared-topic-binding.mts
  packages/providers/iac/alchemy/model/check-aws-source-revalidation.mts
  packages/providers/iac/alchemy/model/check-aws-graph-capture.mts
  packages/core/kernel/model/check-durable-queue.mts
  packages/core/kernel/model/check-atomic-queue-cas.mts
  packages/core/kernel/model/check-queue-compaction.mts
  packages/core/kernel/model/check-queue-reclamation.mts
  packages/core/kernel/model/check-queue-redrive.mts
  packages/core/kernel/model/check-queue-inspection.mts
  packages/core/kernel/model/check-queue-export.mts
  packages/core/kernel/model/check-queue-pagination.mts
  packages/core/kernel/model/check-queue-snapshot-time.mts
  packages/core/kernel/model/check-messaging-exhaustion.mts
  packages/providers/iac/alchemy/model/check-rivet-queue.mts
  packages/providers/iac/alchemy/model/check-rivet-kv.mts
  packages/providers/iac/alchemy/model/check-rivet-http-kv.mts
  packages/providers/iac/alchemy/model/check-rivet-http-queue.mts
  packages/providers/iac/alchemy/model/check-rivet-namespace.mts
  packages/providers/iac/alchemy/model/check-cloudflare-grants.mts
  packages/providers/iac/alchemy/model/check-http-ui-mapping.mts
  packages/providers/iac/alchemy/model/check-cloudflare-secret.mts
  packages/providers/iac/alchemy-rivet/model/check-http-topic-bus.mts
)
if [ "$SHARD" -eq 0 ]; then
  node --experimental-strip-types --test scripts/test/bounded-tlc.test.ts
fi
for i in "${!models[@]}"; do
  if (( i % SHARD_TOTAL == SHARD )); then
    node --experimental-strip-types "${models[i]}"
  fi
done
