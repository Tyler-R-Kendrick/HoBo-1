#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib/bases.sh"

BASE="$(lane_scope_base)" || BASE=""
needed=true
skills=all
skills_file="$(mktemp)"
trap 'rm -f "$skills_file"' EXIT
if [ -n "$BASE" ] && git cat-file -e "${BASE}^{commit}" 2>/dev/null; then
	answer="$(git diff --name-only "$BASE" HEAD |
		node --experimental-strip-types --no-warnings scripts/ci/state-machine-scope.mts \
			--skills-out="$skills_file")" || answer=""
	if [ "$answer" = "false" ]; then needed=false; fi
	if [ "$answer" = "true" ] && [ -s "$skills_file" ]; then
		selected="$(tr -d '\n' < "$skills_file")"
		if [[ "$selected" =~ ^verify-[a-z0-9-]+(\ verify-[a-z0-9-]+)*$ ]]; then skills="$selected"; fi
	fi
fi
if [ "$needed" = "false" ]; then
	echo "state-machine verification needed: false"
	exit 78
fi
if [ -n "${STATE_MACHINE_SKILLS_OUT:-}" ]; then printf '%s\n' "$skills" > "$STATE_MACHINE_SKILLS_OUT"; fi
if [ "$skills" != all ]; then
	read -r -a picked <<< "$skills"
	count=$(( ${#picked[@]} < 3 ? ${#picked[@]} : 3 ))
	shards="$(seq -s, 0 $((count - 1)))"
	echo "shards=[${shards}]"
fi
echo "state-machine verification needed: true (skills: ${skills})"
