#!/usr/bin/env bash
# Idempotent Cursor Cloud Agent bootstrap (see .cursor/environment.json). No secrets; no daemons.
set -euo pipefail

T3_BOT_STORE=/cursor/stores/bot/t3-babysit
T3_BOOTSTRAP="${T3_BOT_STORE}/bootstrap.sh"
T3_VERSION=0.1.15
T3_RUNTIME_SHA256_X64=ea80913cdfb6c823614cac110dc86b32dc7a9fb3369cedacea029ef08414e7a4
T3_RUNTIME_SHA256_ARM64=e7dc5bb8d5fd0059fbca314810fd12e5e42b65f4222514059e6cd1b8c4670015

cursor_bot_store_mounted() {
	[[ -d "$T3_BOT_STORE" ]]
}

seed_t3_runtime_from_vendor_cache() {
	local archive="$1"
	local dir="${HOME}/.t3/runtime/versions/${T3_VERSION}"
	if [[ -f "${dir}/.install-complete" ]] && [[ "$(tr -d '\n' <"${dir}/.install-complete")" == "${T3_VERSION}" ]]; then
		if [[ -x "${dir}/t3" ]] && "${dir}/t3" --version >/dev/null 2>&1; then
			return 0
		fi
	fi
	local parent staging
	parent="$(dirname "$dir")"
	mkdir -p "$parent"
	staging="$(mktemp -d "${parent}/.staging-${T3_VERSION}-XXXXXX")"
	tar -xzf "$archive" -C "$staging" --strip-components=1
	if ! "${staging}/t3" --version >/dev/null 2>&1; then
		rm -rf "$staging"
		printf '%s\n' "image-build: vendored T3 runtime failed t3 --version" >&2
		return 1
	fi
	printf '%s\n' "$T3_VERSION" >"${staging}/.install-complete"
	rm -rf "$dir"
	mv "$staging" "$dir"
}

install_t3_image_build() {
	printf '%s\n' "bot store not mounted; image-build path; skipping t3-babysit bootstrap"
	local key expected archive
	case "$(uname -m)" in
		x86_64|amd64)
			key="linux-x64"
			expected="${T3_RUNTIME_SHA256_X64}"
			;;
		aarch64|arm64)
			key="linux-arm64"
			expected="${T3_RUNTIME_SHA256_ARM64}"
			;;
		*)
			printf '%s\n' "image-build: unsupported uname -m $(uname -m) (want x86_64 or aarch64)" >&2
			return 1
			;;
	esac
	archive="${HOME}/vendor-cache/v${T3_VERSION}/t3-${T3_VERSION}-${key}.tar.gz"
	if [[ ! -f "$archive" ]]; then
		printf '%s\n' "image-build: prefetched T3 runtime tarball missing: ${archive}" >&2
		return 1
	fi
	printf '%s  %s\n' "$expected" "$archive" | sha256sum -c -
	seed_t3_runtime_from_vendor_cache "$archive"
	export PATH="${HOME}/.local/bin:${PATH}"
	if ! command -v t3 >/dev/null 2>&1 || ! t3 --version 2>/dev/null | grep -q "${T3_VERSION}"; then
		mkdir -p "${HOME}/.local"
		npm install -g "t3@${T3_VERSION}" --prefix "${HOME}/.local" --no-audit --no-fund
	fi
	if ! command -v t3 >/dev/null 2>&1 || ! t3 --version 2>/dev/null | grep -q "${T3_VERSION}"; then
		printf '%s\n' "image-build: t3 CLI ${T3_VERSION} is not on PATH after npm install to ${HOME}/.local" >&2
		return 1
	fi
}

if cursor_bot_store_mounted && [[ ! -x "$T3_BOOTSTRAP" ]]; then
	printf '%s\n' "t3-babysit bootstrap is missing or not executable; fix the bot store before coding" >&2
	exit 1
fi

if ! bash scripts/dev/bootstrap.sh --skip-dotfiles; then
	printf '%s\n' "bootstrap-dev failed; fix mise/network then rerun"
fi

# Grok subscription auth lives in Hobo-Labs/dotfiles; optional local helper when seed is linked.
if command -v hobo-grok-auth >/dev/null 2>&1; then
	hobo-grok-auth || printf '%s\n' "grok subscription auth skipped"
fi

command -v grok >/dev/null 2>&1 && grok --version || printf '%s\n' "grok: not on PATH"

if ! pnpm run install:check; then
	printf '%s\n' "dependency install failed; rerun inside the agent"
fi

INSTALL_DEST="${HOME}/.local/bin" bash .github/actions/install-sjq/install-pinned-sjq.sh \
	|| printf '%s\n' "pinned sjq install skipped (arch/network)"

if cursor_bot_store_mounted; then
	if ! bash "$T3_BOOTSTRAP" --install-only; then
		printf '%s\n' "t3-babysit bootstrap failed; fix vendor/auth before coding" >&2
		exit 1
	fi
else
	install_t3_image_build
fi
