#!/usr/bin/env bash
set -euo pipefail
if [ "${EVENT_NAME:-}" != "pull_request" ]; then
  echo "pull requests only: trunk runs scan full history in Main workspace plan"
  exit 78
fi
if [ "${ROUTE_ATTESTED:-}" = "true" ] && [[ "${ROUTE_ATTESTED_JOBS:-}" == *'"secret-scan"'* ]]; then
  echo "the route job verified a signed local run of secret-scan for this tree"
  exit 78
fi
