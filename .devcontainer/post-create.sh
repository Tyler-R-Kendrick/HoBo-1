#!/usr/bin/env bash
# Devcontainer bootstrap: mise project tools, deps, CI act shim, common agent helpers.
set -euo pipefail
cd "$(dirname "$0")/.."

export PATH="${HOME}/.local/bin:${PATH}"
bash scripts/dev/bootstrap.sh

eval "$(mise activate bash)" 2>/dev/null || true

mkdir -p .tools/ci
pnpm install --frozen-lockfile --config.confirmModulesPurge=false
pnpm exec turbo run build --filter=@hobo/ci-gh-actions --concurrency=100%
node packages/internal/providers/ci/gh-actions/scripts/act-install.ts --directory .tools/ci
bash scripts/agent/setup-tools.sh --common-only --no-gbrain
INSTALL_DEST="${HOME}/.local/bin" bash .github/actions/install-sjq/install-pinned-sjq.sh
