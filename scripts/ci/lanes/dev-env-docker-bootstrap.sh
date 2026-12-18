#!/usr/bin/env bash
set -euo pipefail
git ls-files -z --recurse-submodules \
  | tar -c --null --no-recursion -T - \
  | docker run -i --rm \
    -e HOBO_SKIP_DOTFILES=1 \
    node:24-bookworm \
    bash -lc '
      set -euo pipefail
      mkdir -p /workspace
      cd /workspace
      tar -x
      bash scripts/dev/bootstrap.sh --project-only
      export PATH="$HOME/.local/bin:$HOME/.local/share/mise/shims:$PATH"
      pnpm run install:check
      pnpm exec turbo run build --filter=@hobo/core --concurrency=100%
    '
