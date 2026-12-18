#!/usr/bin/env bash
# Gives a GitHub-hosted machine the toolchain the hobo runner image bakes in,
# so a job routed there (scripts/ci/route-runner.mts) runs the same steps.
#
# Before the working tree holds the toolchain's own files (a sparse checkout
# that has not fetched them yet) only Node is put on PATH, which is all the
# checkout needs.
set -euo pipefail

if [ "${RUNNER_ENVIRONMENT:-}" != "github-hosted" ] && [ "${HOBO_CI_BOAT_DISPATCH:-}" != "true" ] &&
	{ command -v mise >/dev/null 2>&1 || [ -x "${HOME}/.local/bin/mise" ] || [ ! -f mise.toml ]; }; then
	exit 0
fi

node_runs_typescript() {
	"$1" -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 18) ? 0 : 1)'
}

mise_version_file=packages/internal/providers/ci/gh-actions/deploy/ci-runner/mise-version.txt
if [ -f mise.toml ] && [ -f scripts/lib/mise-path.sh ] && [ -f "${mise_version_file}" ]; then
	export MISE_EXPERIMENTAL=1
	export PATH="${HOME}/.local/bin:${PATH}"
	source scripts/lib/mise-path.sh
	if [[ -n "${MISE_INSTALL_PATH:-}" && "$MISE_INSTALL_PATH" != /* ]]; then
		echo "mise: install path must be absolute" >&2
		exit 1
	fi
	if [[ -n "${MISE_INSTALL_PATH:-}" && -f "$MISE_INSTALL_PATH" && -x "$MISE_INSTALL_PATH" ]]; then
		mise_ensure_on_path
	elif [[ -n "${MISE_INSTALL_PATH:-}" ]] || ! command -v mise >/dev/null 2>&1; then
		mise_version="$(tr -d '[:space:]' <"${mise_version_file}")"
		if [[ ! "$mise_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
			echo "::error::invalid pinned mise version" >&2
			exit 1
		fi
		installer_name="mise-v${mise_version}-install.sh"
		pin_file="$(dirname "${BASH_SOURCE[0]}")/mise-installer.sha256"
		if ! checksum="$(awk -v name="$installer_name" '$2 == name && $1 ~ /^[0-9a-f]+$/ && length($1) == 64 { value=$1; count++ } END { if (count != 1) exit 1; print value }' "$pin_file")"; then
			echo "::error::no unique checksum for ${installer_name}" >&2
			exit 1
		fi
		installer_dir="$(mktemp -d /tmp/hobo-mise-installer.XXXXXXXX)"
		trap 'rm -rf "${installer_dir}"' EXIT
		curl -fsSL --retry 3 --retry-all-errors -o "${installer_dir}/${installer_name}" "https://mise.jdx.dev/v${mise_version}/install.sh"
		if ! (cd "$installer_dir" && printf '%s  %s\n' "$checksum" "$installer_name" | sha256sum --check --status); then
			echo "::error::mise installer checksum mismatch" >&2
			exit 1
		fi
		MISE_VERSION="v${mise_version}"
		MISE_INSTALL_URL="file://${installer_dir}/${installer_name}"
		export MISE_VERSION MISE_INSTALL_URL
		mise_ensure_on_path
	fi
	hobo_mise trust ./mise.toml
	tool_args=()
	if [[ "${HOBO_CI_JOB_TOOLS-all}" != all ]] && [ -f scripts/ci/runner-preflight.mts ]; then
		cache="${RUNNER_TOOL_CACHE:-/opt/hostedtoolcache}"
		for candidate in "$(command -v node || true)" "${cache}"/node/{24,22}.*/*/bin/node; do
			[ -x "${candidate}" ] || continue
			node_runs_typescript "${candidate}" || continue
			requested_tools="$("${candidate}" --no-warnings scripts/ci/runner-preflight.mts --print-job-tools)"
			if [ -n "${requested_tools}" ]; then
				mapfile -t tools <<<"${requested_tools}"
				tool_args=("${tools[@]}")
			fi
			break
		done
	fi
	mise_install_tools_with_retry --locked "${tool_args[@]}"
	if [[ -n "${MISE_INSTALL_PATH:-}" ]]; then
		mise_bin_dir="${MISE_INSTALL_PATH%/*}"
		echo "${mise_bin_dir:-/}" >>"${GITHUB_PATH}"
	else
		echo "${HOME}/.local/bin" >>"${GITHUB_PATH}"
	fi
	hobo_mise bin-paths "${tool_args[@]}" >>"${GITHUB_PATH}"
	echo "hosted toolchain: $(hobo_mise --version), tools from mise.lock"
	exit 0
fi

cache="${RUNNER_TOOL_CACHE:-/opt/hostedtoolcache}"
for candidate in "$(command -v node || true)" \
	"${cache}"/node/24.*/*/bin/node "${cache}"/node/22.*/*/bin/node; do
	[ -x "${candidate}" ] || continue
	if node_runs_typescript "${candidate}"; then
		dirname "${candidate}" >>"${GITHUB_PATH}"
		echo "hosted toolchain: $("${candidate}" --version) from ${candidate}"
		exit 0
	fi
done
echo "::error::no Node 22.18 or later on this hosted runner" >&2
exit 1
