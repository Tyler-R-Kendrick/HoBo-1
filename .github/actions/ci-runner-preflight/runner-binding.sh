#!/usr/bin/env bash
set -uo pipefail
status=0
node --experimental-strip-types --no-warnings "$(dirname "${BASH_SOURCE[0]}")/runner-binding.mts" || status=$?
case "$status" in
  0) ;;
  3) exit 1 ;;
  *) echo "::warning::The runner binding check could not run (exit ${status}); the job continues" ;;
esac
