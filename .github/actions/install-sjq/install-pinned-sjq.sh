#!/usr/bin/env bash
set -euo pipefail

install_dest="${INSTALL_DEST:-/usr/local/bin}"
pins_file="${PINS_FILE:-}"

script_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [[ -z "$pins_file" ]]; then
	for candidate in \
		"${script_dir}/pins.env" \
		"${GITHUB_WORKSPACE:-}/.github/action-pins.env" \
		"${script_dir}/../../action-pins.env"; do
		if [[ -f "$candidate" ]]; then
			pins_file="$candidate"
			break
		fi
	done
fi

if [[ -z "$pins_file" || ! -f "$pins_file" ]]; then
	echo "install-pinned-sjq: could not find sjq pins (pins.env or action-pins.env)" >&2
	exit 1
fi

sjq_version=""
sjq_linux_x64_sha256=""
sjq_linux_arm64_sha256=""
while IFS= read -r line || [[ -n "$line" ]]; do
	line="${line%%#*}"
	line="$(echo "$line" | tr -d '[:space:]')"
	[[ -z "$line" ]] && continue
	key="${line%%=*}"
	value="${line#*=}"
	case "$key" in
		sjq-version) sjq_version="$value" ;;
		sjq-linux-x64-sha256) sjq_linux_x64_sha256="$value" ;;
		sjq-linux-arm64-sha256) sjq_linux_arm64_sha256="$value" ;;
	esac
done <"$pins_file"

[[ -n "$sjq_version" ]] || {
	echo "install-pinned-sjq: missing sjq-version in $pins_file" >&2
	exit 1
}
[[ -n "$sjq_linux_x64_sha256" && -n "$sjq_linux_arm64_sha256" ]] || {
	echo "install-pinned-sjq: missing sjq linux sha256 pins in $pins_file" >&2
	exit 1
}

if command -v sjq >/dev/null 2>&1; then
	if [[ "$(sjq --version 2>/dev/null)" == "sjq ${sjq_version} ("* ]]; then
		exit 0
	fi
fi

arch="$(uname -m)"
case "$arch" in
	x86_64)
		suffix=x86_64
		digest="$sjq_linux_x64_sha256"
		;;
	aarch64 | arm64)
		suffix=aarch64
		digest="$sjq_linux_arm64_sha256"
		;;
	*)
		echo "install-pinned-sjq: unsupported architecture: $arch" >&2
		exit 1
		;;
esac

archive="sjq-linux-${suffix}.tar.gz"
url="https://github.com/simdjson/sjq/releases/download/v${sjq_version}/${archive}"
tmpdir="$(mktemp -d)"
trap 'rm -rf "$tmpdir"' EXIT

curl -fsSL --retry 3 --retry-connrefused --retry-delay 2 --connect-timeout 15 --max-time 120 \
	"$url" -o "${tmpdir}/${archive}"
echo "${digest}  ${tmpdir}/${archive}" | sha256sum -c -
tar -xzf "${tmpdir}/${archive}" -C "$tmpdir"
mkdir -p "$install_dest"
install -m 0755 "${tmpdir}/sjq-linux-${suffix}/sjq" "${install_dest}/sjq"
