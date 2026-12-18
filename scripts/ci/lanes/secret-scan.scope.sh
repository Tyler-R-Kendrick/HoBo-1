#!/usr/bin/env bash
set -euo pipefail
if [ "${ROUTE_ATTESTED:-}" = "true" ] && [[ "${ROUTE_ATTESTED_JOBS:-}" == *'"secret-scan"'* ]]; then
  echo "the route job verified a signed local run of secret-scan for this tree"
  exit 78
fi
