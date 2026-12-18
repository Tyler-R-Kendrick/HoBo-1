#!/usr/bin/env bash
set -euo pipefail

browsers="${PLAYWRIGHT_BROWSERS_PATH:-${XDG_CACHE_HOME:-$HOME/.cache}/ms-playwright}"
export PLAYWRIGHT_BROWSERS_PATH="$browsers"

select_chromium() {
	local binary version
	for binary in "$@"; do
		[[ "$binary" == /* && -x "$binary" ]] || continue
		version="$("$binary" --version 2>/dev/null)" || continue
		printf 'Using Chromium at %s (%s)\n' "$binary" "$version" >&2
		printf '%s\n' "$binary"
		return 0
	done
	return 1
}

headless=("$browsers"/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell "$browsers"/chromium_headless_shell-*/chrome-linux/headless_shell)
managed_chromium=("$browsers"/chromium-*/chrome-linux64/chrome "$browsers"/chromium-*/chrome-linux/chrome)
if select_chromium "${PLAYWRIGHT_CHROMIUM_PATH:-}" \
	"$(command -v chromium || true)" "$(command -v chromium-browser || true)" \
	"$(command -v google-chrome || true)" "$(command -v chrome-headless-shell || true)" \
	"${headless[@]}" "${managed_chromium[@]}"; then
	exit 0
fi

pnpm exec playwright install --only-shell chromium >&2
headless=("$browsers"/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell "$browsers"/chromium_headless_shell-*/chrome-linux/headless_shell)
if select_chromium "${headless[@]}"; then
	exit 0
fi
for binary in "${headless[@]}"; do
	if [[ -x "$binary" ]] && ldd "$binary" | grep -q '=> not found'; then
		pnpm exec playwright install-deps chromium >&2
		select_chromium "${headless[@]}"
		exit $?
	fi
done
printf 'Playwright Chromium is unavailable in %s\n' "$browsers" >&2
exit 1
