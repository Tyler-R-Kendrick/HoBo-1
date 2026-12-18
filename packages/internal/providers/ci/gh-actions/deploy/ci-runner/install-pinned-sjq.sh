#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/../../../../../../.." && pwd)"
exec bash "${root}/.github/actions/install-sjq/install-pinned-sjq.sh" "$@"