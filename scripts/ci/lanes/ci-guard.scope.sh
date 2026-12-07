#!/usr/bin/env bash
set -euo pipefail
if [ "${EVENT_NAME:-}" != "pull_request" ]; then
  echo "pull requests only: on merge_group pr_gate_validation runs the contract test and assert-ci-contract"
  exit 78
fi
if [ "${ROUTE_ATTESTED:-}" = "true" ] && [[ "${ROUTE_ATTESTED_JOBS:-}" == *'"ci-guard"'* ]]; then
  echo "the route job verified a signed local run of ci-guard for this tree"
  exit 78
fi
