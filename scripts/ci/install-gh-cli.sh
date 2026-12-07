#!/usr/bin/env bash
set -euo pipefail
if command -v gh >/dev/null 2>&1; then exit 0; fi
if [ "$(uname -m)" != "x86_64" ]; then
  echo "gh is missing and no pinned build exists for $(uname -m)" >&2
  exit 1
fi
dir="${RUNNER_TEMP}/gh-cli"
mkdir -p "$dir"
archive="${dir}/gh.tar.gz"
curl --fail --silent --show-error --location --retry 5 --retry-delay 3 --retry-all-errors \
  --output "$archive" "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.tar.gz"
echo "${GH_LINUX_AMD64_SHA256}  ${archive}" | sha256sum --check --status
tar -xzf "$archive" -C "$dir" --strip-components=1
echo "${dir}/bin" >> "$GITHUB_PATH"
