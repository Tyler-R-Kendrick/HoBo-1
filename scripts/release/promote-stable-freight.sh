#!/usr/bin/env bash
set -euo pipefail
homes=()
for home in "$CD_ROOT"/oci/hobo-release-freight-oci-*/; do homes+=(--freight-home "${home%/}"); done
if [ "${#homes[@]}" -eq 0 ]; then echo "::error::no release Freight journal (oci) was downloaded"; exit 1; fi
if [ "$NPM_RESULT" = "success" ]; then homes+=(--freight-home "$CD_ROOT/npm"); fi
node --no-warnings scripts/release/create-github-release.mts promote-stable "${homes[@]}"
