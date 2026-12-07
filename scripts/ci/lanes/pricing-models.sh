#!/usr/bin/env bash
set -euo pipefail
SHARD="${LANE_SHARD:?LANE_SHARD is required}"
SHARD_TOTAL="${LANE_SHARDS:?LANE_SHARDS is required}"
export HOBO_TLA_TOOLS="$LANE_TMP/tla2tools.jar"
export JAVA_TOOL_OPTIONS="-XX:ActiveProcessorCount=2 -Djava.io.tmpdir=$LANE_TMP"
curl --fail --location --silent --show-error --retry 3 --max-time 60 \
  --output "$HOBO_TLA_TOOLS" \
  https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar
if [ "$SHARD" -eq 0 ]; then
  node --experimental-strip-types --test scripts/test/bounded-tlc.test.ts scripts/test/tla-model-runner.test.ts
  node --experimental-strip-types scripts/checks/specs-drift.mts
  node --experimental-strip-types scripts/checks/iac-models.ts
  node --experimental-strip-types scripts/checks/durable-topic-model.ts
fi
node --experimental-strip-types scripts/checks/run-tla-suite.mts --shard="${SHARD}/${SHARD_TOTAL}" --concurrency=2
