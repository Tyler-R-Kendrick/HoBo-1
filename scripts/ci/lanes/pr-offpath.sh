#!/usr/bin/env bash
set -euo pipefail

lanes="$(bash "$(dirname "${BASH_SOURCE[0]}")/pr-offpath.scope.sh")"

if [ "$lanes" = "--filter=*" ]; then
	pnpm run build:packages
else
	mapfile -t filters <<<"$lanes"
	pnpm run lint:boundaries
	pnpm exec turbo run build "${filters[@]}" --output-logs=new-only
fi
