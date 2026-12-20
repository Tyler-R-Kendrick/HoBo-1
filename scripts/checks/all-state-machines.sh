#!/usr/bin/env bash
set -u -o pipefail

FORMAL_SKILL_TIMEOUT_SEC="${FORMAL_SKILL_TIMEOUT_SEC:-1500}"

repo_dir="$(git rev-parse --show-toplevel)"
cd "$repo_dir" || exit 2

list_only=false
shard_index=0
shard_count=1
shard_seen=false
jobs=1
jobs_seen=false
skills_csv=""
while (( $# > 0 )); do
	case "$1" in
		--) shift ;;
		--list) list_only=true; shift ;;
		--skills=*)
			skills_csv="${1#--skills=}"
			shift ;;
		--shard=*)
			if [[ "$shard_seen" == true || ! "${1#--shard=}" =~ ^(0|[1-9][0-9]?)/([1-9][0-9]?)$ ]]; then
				echo 'Shard must be a single zero-based INDEX/COUNT.' >&2
				exit 2
			fi
			shard_index="${BASH_REMATCH[1]}"
			shard_count="${BASH_REMATCH[2]}"
			if (( shard_index >= shard_count )); then
				echo 'Shard index must be less than its count.' >&2
				exit 2
			fi
			shard_seen=true
			shift ;;
		--jobs=*)
			if [[ "$jobs_seen" == true || ! "${1#--jobs=}" =~ ^[1-9][0-9]?$ ]]; then
				echo 'Jobs must be a single count from 1 to 99.' >&2
				exit 2
			fi
			jobs="${1#--jobs=}"
			jobs_seen=true
			shift ;;
		--*) echo "Unknown verification option: $1" >&2; exit 2 ;;
		*) break ;;
	esac
done

shopt -s nullglob
if [[ -n "$skills_csv" ]] && (( $# == 0 )); then
	IFS=',' read -r -a requested_skills <<<"$skills_csv"
	skills=()
	for name in "${requested_skills[@]}"; do
		[[ -z "$name" ]] && continue
		if [[ ! "$name" =~ ^verify-[a-z0-9-]+$ || ! -d "$repo_dir/.agents/skills/$name" ]]; then
			echo "Unknown verification skill: $name" >&2
			exit 2
		fi
		skills+=("$repo_dir/.agents/skills/$name")
	done
elif (( $# == 0 )); then
	skills=("$repo_dir"/.agents/skills/verify-*)
else
	skills=()
	for name in "$@"; do
		if [[ ! "$name" =~ ^verify-[a-z0-9-]+$ || ! -d "$repo_dir/.agents/skills/$name" ]]; then
			echo "Unknown verification skill: $name" >&2
			exit 2
		fi
		skills+=("$repo_dir/.agents/skills/$name")
	done
fi
if (( ${#skills[@]} > 0 )); then
	sorted_skills="$(printf '%s\n' "${skills[@]}" | LC_ALL=C sort -u)" || exit 2
	mapfile -t skills <<< "$sorted_skills"
fi
if (( ${#skills[@]} == 0 )); then
	echo 'No state-machine verification skills found.' >&2
	exit 2
fi

selected=()
for index in "${!skills[@]}"; do
	if (( index % shard_count == shard_index )); then
		selected+=("${skills[index]}")
	fi
done
skills=("${selected[@]}")
if [[ "$list_only" == true ]]; then
	for skill in "${skills[@]}"; do printf '%s\n' "${skill##*/}"; done
	exit 0
fi
if (( ${#skills[@]} == 0 )); then
	echo 'No state-machine verification skills assigned to this shard.'
	exit 0
fi

scratch_dir="$(mktemp -d "${TMPDIR:-/tmp}/hobo-all-state-checks.XXXXXX")"
trap 'rm -rf -- "$scratch_dir"' EXIT

if [[ "${HOBO_MODEL_CHECKER:-default}" != default ]]; then
	if [[ -z "${TLA2TOOLS:-}" ]]; then
		TLA2TOOLS="$scratch_dir/tla2tools.jar"
		if ! curl -fsSL --retry 2 --max-time 60 \
			'https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar' \
			-o "$TLA2TOOLS"; then
			echo 'Unable to download TLC 1.7.4; set TLA2TOOLS to its jar.' >&2
			exit 2
		fi
	fi
	if [[ ! -f "$TLA2TOOLS" ]] || ! printf '%s  %s\n' \
		'936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88' \
		"$TLA2TOOLS" | sha256sum -c --status; then
		echo 'TLA2TOOLS must be the checksum-pinned TLC 1.7.4 jar.' >&2
		exit 2
	fi
	export TLA2TOOLS
fi

needs_z3=false
for skill in "${skills[@]}"; do
	[[ -f "$skill/tests/proof.mts" ]] && needs_z3=true
done
if [[ "$needs_z3" == true ]]; then
	if [[ -z "${HOBO_Z3:-}" ]]; then
		HOBO_Z3="$(mise which z3 2>/dev/null)" || {
			mise install --locked z3 >&2 && HOBO_Z3="$(mise which z3)"
		} || {
			echo 'Unable to install the mise-pinned Z3; run mise install or set HOBO_Z3.' >&2
			exit 2
		}
	fi
	if [[ "$("$HOBO_Z3" --version 2>/dev/null)" != "Z3 version 4.15.4 "* ]]; then
		echo 'HOBO_Z3 must be the Z3 4.15.4 binary.' >&2
		exit 2
	fi
	export HOBO_Z3
fi

run_skill() {
	local skill="$1" name="${1##*/}" started="$SECONDS" status=0
	if [[ -n "${HOBO_SM_CACHE_DIR:-}" ]] && [[ -f "$repo_dir/scripts/ci/state-machine-cache.mts" ]]; then
		if node --experimental-strip-types --no-warnings "$repo_dir/scripts/ci/state-machine-cache.mts" --check "$HOBO_SM_CACHE_DIR" "$skill" >/dev/null 2>&1; then
			printf '0 0\n' >"$scratch_dir/$name.result"
			printf 'cached hit %s\n' "$name" >"$scratch_dir/$name.log"
			return 0
		fi
	fi
	timeout --kill-after=60s --signal=TERM "$FORMAL_SKILL_TIMEOUT_SEC" \
		bash scripts/checks/state-machine.sh "$skill" >"$scratch_dir/$name.log" 2>&1 || status=$?
	if (( status == 0 )) && [[ -n "${HOBO_SM_CACHE_DIR:-}" ]] && [[ -f "$repo_dir/scripts/ci/state-machine-cache.mts" ]]; then
		node --experimental-strip-types --no-warnings "$repo_dir/scripts/ci/state-machine-cache.mts" --record "$HOBO_SM_CACHE_DIR" "$skill" >/dev/null 2>&1 || true
	fi
	printf '%s %s\n' "$status" "$((SECONDS - started))" >"$scratch_dir/$name.result"
}

execution=("${skills[@]}")
durations="$repo_dir/scripts/checks/formal-skill-seconds.tsv"
if (( jobs > 1 )) && [[ -r "$durations" ]]; then
	declare -A duration_by_skill=()
	while IFS=$'\t' read -r name seconds; do
		if [[ "$name" =~ ^verify-[a-z0-9-]+$ && "$seconds" =~ ^[1-9][0-9]{0,5}$ ]]; then
			duration_by_skill["$name"]="$seconds"
		fi
	done < "$durations"
	sorted_execution="$(
		for skill in "${skills[@]}"; do
			name="${skill##*/}"
			printf '%s\t%s\n' "${duration_by_skill[$name]:-0}" "$skill"
		done | LC_ALL=C sort -s -t $'\t' -k1,1nr | cut -f2-
	)" || exit 2
	mapfile -t execution <<< "$sorted_execution"
fi
running=0
for skill in "${execution[@]}"; do
	if (( running >= jobs )); then
		wait -n
		running=$((running - 1))
	fi
	run_skill "$skill" &
	running=$((running + 1))
done
wait

failed=0
for skill in "${skills[@]}"; do
	name="${skill##*/}"
	status=1
	seconds=0
	read -r status seconds 2>/dev/null <"$scratch_dir/$name.result"
	if [[ "$status" == 0 ]]; then
		printf 'PASS %s (%ss)\n' "$name" "$seconds"
	else
		printf 'FAIL %s (%ss)\n' "$name" "$seconds" >&2
		cat "$scratch_dir/$name.log" >&2
		failed=$((failed + 1))
	fi
done
printf 'Checked %s skills with %s jobs in %ss; %s failed.\n' "${#skills[@]}" "$jobs" "$SECONDS" "$failed"
(( failed == 0 ))
