#!/usr/bin/env bash
set -euo pipefail
export MISE_IGNORED_CONFIG_PATHS=/etc/mise/config.toml
bash scripts/dev/bootstrap.sh --project-only
pnpm run install:check
pnpm exec turbo run build --filter=@hobo/core --concurrency=100%
