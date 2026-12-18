#!/usr/bin/env bash
set -euo pipefail
node --import ./scripts/lib/ts-loader.mts --test scripts/test/ts-autocode-consumer-surface.test.ts
