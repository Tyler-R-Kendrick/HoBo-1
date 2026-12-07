#!/usr/bin/env bash
set -u -o pipefail

FORMAL_MODEL_TIMEOUT_SEC="${FORMAL_MODEL_TIMEOUT_SEC:-600}"
FORMAL_MODEL_JOBS="${FORMAL_MODEL_JOBS:-2}"
if [[ ! "$FORMAL_MODEL_JOBS" =~ ^[1-9][0-9]?$ ]]; then
	echo 'FORMAL_MODEL_JOBS must be a count from 1 to 99.' >&2
	exit 2
fi
export FORMAL_MODEL_JOBS

skill_dir="$(cd "${1:?pass a verification skill directory}" && pwd)"
repo_dir="$(git -C "$skill_dir" rev-parse --show-toplevel)"
scratch_dir="$(mktemp -d "${TMPDIR:-/tmp}/hobo-state-check.XXXXXX")"
trap 'rm -rf -- "$scratch_dir"' EXIT
java_tmpdir="${scratch_dir//\'/\'\"\'\"\'}"
export JAVA_TOOL_OPTIONS="${JAVA_TOOL_OPTIONS:+$JAVA_TOOL_OPTIONS }-Djava.io.tmpdir='$java_tmpdir'"

jar="${TLA2TOOLS:-$scratch_dir/tla2tools.jar}"
if [[ -z "${TLA2TOOLS:-}" ]]; then
	if ! curl -fsSL --retry 2 --max-time 60 \
		'https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar' \
		-o "$jar"; then
		echo 'Unable to download TLC 1.7.4; set TLA2TOOLS to its jar.' >&2
		exit 2
	fi
fi
if [[ ! -f "$jar" ]]; then
	echo "TLC jar not found: $jar" >&2
	exit 2
fi
jar="$(cd "$(dirname "$jar")" && pwd)/$(basename "$jar")"
if ! printf '%s  %s\n' \
	'936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88' \
	"$jar" | sha256sum -c --status; then
	echo 'TLC jar checksum does not match version 1.7.4.' >&2
	exit 2
fi

export TLA2TOOLS="$jar"

shopt -s nullglob
tests=("$skill_dir"/tests/*.mts)
models=("$skill_dir"/models/*.tla)
if (( ${#tests[@]} == 0 || ${#models[@]} == 0 )); then
	echo 'The skill must contain real-code tests and TLA+ models.' >&2
	exit 2
fi

result=0
for test_file in "${tests[@]}"; do
	if [[ "${HOBO_SM_SKIP_VITEST_DUPLICATES:-0}" == "1" ]] && grep -q 'vitest/vitest\.mjs' "$test_file"; then
		printf '\nSkipping vitest duplicate: %s\n' "$(basename "$test_file")"
		continue
	fi
	printf '\nExecutable check: %s\n' "$(basename "$test_file")"
	(cd "$repo_dir" && node --disable-warning=ExperimentalWarning --import tsx "$test_file") || result=1
done
check_model() {
	local model="$1" model_dir="$scratch_dir/models/$1"
	mkdir -p "$model_dir/tmp"
	cp "$skill_dir/models/$model.tla" "$skill_dir/models/$model.cfg" "$model_dir/"
	if (
		cd "$model_dir" &&
			timeout --kill-after=30s --signal=TERM "$FORMAL_MODEL_TIMEOUT_SEC" \
				java -XX:+UseParallelGC -Djava.io.tmpdir="$model_dir/tmp" -cp "$jar" tlc2.TLC \
				-workers 1 -fp 0 -lncheck final -metadir "$model_dir/states" \
				-config "$model.cfg" "$model.tla"
	) >"$model_dir/log" 2>&1; then
		echo 0 >"$model_dir/status"
	else
		echo 1 >"$model_dir/status"
	fi
}

trap 'tail -n +1 -- "$scratch_dir"/models/*/log; exit 143' TERM

checked=()
running=0
for model_file in "${models[@]}"; do
	model="$(basename "$model_file" .tla)"
	if [[ ! -f "$skill_dir/models/$model.cfg" ]]; then
		echo "Missing config for $model" >&2
		result=1
		continue
	fi
	if (( running >= FORMAL_MODEL_JOBS )); then
		wait -n
		running=$((running - 1))
	fi
	check_model "$model" &
	running=$((running + 1))
	checked+=("$model")
done
wait
for model in "${checked[@]}"; do
	printf '\nModel check: %s\n' "$model"
	cat "$scratch_dir/models/$model/log"
	if [[ "$(cat "$scratch_dir/models/$model/status" 2>/dev/null)" != 0 ]]; then
		result=1
		printf 'Model check timed out or failed: %s\n' "$model" >&2
	fi
done
exit "$result"
