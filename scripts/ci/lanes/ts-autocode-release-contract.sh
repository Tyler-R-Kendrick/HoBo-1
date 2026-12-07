#!/usr/bin/env bash
set -euo pipefail
node --import tsx --test scripts/test/ts-autocode-consumer-surface.test.ts
(cd external/ts-autocode/packages/grounding && npm pack --dry-run --ignore-scripts)
