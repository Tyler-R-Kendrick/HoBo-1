#!/usr/bin/env bash
set -euo pipefail
repo="$PWD"
out="$LANE_TMP/scorecard"
mkdir -p "$out/docs/ci"
(cd "$out" && node --experimental-strip-types "$repo/scripts/ci/fleet-enrollment-scorecard.mts")
git diff --exit-code -- docs/ci/fleet-enrollment-scorecard.md
git diff --no-index --exit-code -- docs/ci/fleet-enrollment-scorecard.md "$out/docs/ci/fleet-enrollment-scorecard.md"
node --experimental-strip-types --test test/fleet-enrollment-scorecard.eval.test.ts
