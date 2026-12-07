#!/usr/bin/env bash
set -euo pipefail
if [ "${MERGE_GROUP_SMOKE:-}" = "false" ]; then
  echo "merge-group-smoke: the classifier planned no smoke for this group"
  exit 78
fi
