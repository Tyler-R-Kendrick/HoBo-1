#!/usr/bin/env bash
set -euo pipefail

case "${VERIFICATION_SUITE}" in
  site-typecheck|cli-typecheck|relay-typecheck)
    printf 'task=%s:typecheck\ninstall=true\njava=false\ntools=\n' "${VERIFICATION_SUITE%-typecheck}" >> "${GITHUB_OUTPUT}"
    ;;
  *)
    [[ "${VERIFICATION_SUITE}" =~ ^[a-z0-9-]+$ ]]
    sjq -er --no-od '
      select(.events | index("workflow_dispatch")) |
      "task=ci:verify-manual\ninstall=\(.needs.install // false)\njava=\(.needs.java // false)\ntools=\(if .needs.tools_all then "all" else (.needs.tools // [] | join(" ")) end)"
    ' "scripts/ci/lanes/${VERIFICATION_SUITE}.json" >> "${GITHUB_OUTPUT}"
    ;;
esac
