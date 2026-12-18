#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/../../../../../../../.." && pwd)"
cd "$root"

promote=1
validate_only=0
case "${1:-}" in
  "") ;;
  --no-promote) promote=0 ;;
  *) echo "usage: $0 [--no-promote]" >&2; exit 2 ;;
esac
if [ "${HOBO_CI_DEPS_VALIDATE_ONLY:-0}" = 1 ]; then
  promote=0
  validate_only=1
fi

context="$(mktemp -d)"
verification="$(mktemp -d)"
contract_log="$(mktemp)"
cap="${HOBO_CI_WORKER_BUILDER_CACHE_CAP:-4GB}"
if [[ ! "$cap" =~ ^[0-9]+([.][0-9]+)?[KMGT]B$ ]]; then
  echo "invalid BuildKit cache cap: ${cap}" >&2
  exit 1
fi
read -r _default_inode_headroom _default_byte_headroom < <(
  node --experimental-strip-types --no-warnings --import "$root/scripts/lib/ts-source-resolve.mts" \
    "$root/scripts/ci/deps-build-headroom-defaults.mts"
)
inode_headroom="${HOBO_CI_DEPS_BUILD_INODE_HEADROOM:-$_default_inode_headroom}"
byte_headroom="${HOBO_CI_DEPS_BUILD_BYTE_HEADROOM:-$_default_byte_headroom}"
if [[ ! "$inode_headroom" =~ ^[0-9]+$ ]]; then
  echo "invalid HOBO_CI_DEPS_BUILD_INODE_HEADROOM" >&2
  exit 1
fi
if [[ ! "$byte_headroom" =~ ^[0-9]+$ ]]; then
  echo "invalid HOBO_CI_DEPS_BUILD_BYTE_HEADROOM" >&2
  exit 1
fi

sample_docker_headroom() {
  local sample_path="$1"
  local image="${2:-}"
  local iavail avail
  if [[ "$sample_path" == host:* ]]; then
    local docker_root="${sample_path#host:}"
    if [[ -z "$image" ]]; then
      echo "deps headroom: host sampling needs a toolchain image" >&2
      return 1
    fi
    if ! read -r iavail avail < <(sample_docker_headroom_via_host "$docker_root" "$image"); then
      return 1
    fi
    printf '%s %s\n' "$iavail" "$avail"
    return 0
  fi
  iavail="$(df --output=iavail "$sample_path" | tail -n1 | tr -d '[:space:]')"
  avail="$(df -B1 --output=avail "$sample_path" | tail -n1 | tr -d '[:space:]')"
  if [[ ! "$iavail" =~ ^[0-9]+$ || ! "$avail" =~ ^[0-9]+$ ]]; then
    echo "invalid Docker data root df sample for ${sample_path}" >&2
    exit 1
  fi
  printf '%s %s\n' "$iavail" "$avail"
}

sample_docker_headroom_via_host() {
  local docker_root="$1"
  local image="$2"
  docker run --rm --network=none -v /:/host:ro "$image" \
    sh -ec 'root="$1"; iavail=$(df --output=iavail "/host${root}" | tail -n1 | tr -d "[:space:]"); avail=$(df -B1 --output=avail "/host${root}" | tail -n1 | tr -d "[:space:]"); if [[ ! "$iavail" =~ ^[0-9]+$ || ! "$avail" =~ ^[0-9]+$ ]]; then exit 1; fi; printf "%s %s\n" "$iavail" "$avail"' \
    _ "$docker_root"
}

docker_data_root_device() {
  local docker_root="$1"
  local image="$2"
  if [[ -z "$docker_root" || -z "$image" ]]; then
    return 0
  fi
  if ! docker image inspect "$image" >/dev/null 2>&1; then
    return 0
  fi
  docker run --rm --network=none -v /:/host:ro "$image" \
    stat -c '%d' "/host${docker_root}" 2>/dev/null || true
}

resolve_deps_headroom_sample_path() {
  local docker_root="$1"
  local image="$2"
  if [[ -n "$docker_root" && -d "$docker_root" ]]; then
    printf '%s\n' "$docker_root"
    return 0
  fi
  local docker_dev candidate cand_dev
  docker_dev="$(docker_data_root_device "$docker_root" "$image")"
  local candidates=()
  if [[ -n "${HOBO_CI_HOST_JOB_DIRECTORY:-}" && -d "${HOBO_CI_HOST_JOB_DIRECTORY}" ]]; then
    candidates+=("${HOBO_CI_HOST_JOB_DIRECTORY}")
  fi
  if [[ -n "${GITHUB_WORKSPACE:-}" && -d "${GITHUB_WORKSPACE}" ]]; then
    candidates+=("${GITHUB_WORKSPACE}")
  fi
  if [[ -d /pnpm-store ]]; then
    candidates+=("/pnpm-store")
  fi
  candidates+=("/")
  if [[ -n "$docker_dev" ]]; then
    for candidate in "${candidates[@]}"; do
      cand_dev="$(stat -c '%d' "$candidate" 2>/dev/null || true)"
      if [[ -z "$cand_dev" || "$cand_dev" != "$docker_dev" ]]; then
        continue
      fi
      if sample_docker_headroom "$candidate" >/dev/null 2>&1; then
        printf '%s\n' "$candidate"
        return 0
      fi
    done
    echo "deps headroom: no device-matched bind mount for DockerRootDir=${docker_root} (dev=${docker_dev}); trying host-visible paths" >&2
  fi
  for candidate in "${candidates[@]}"; do
    if sample_docker_headroom "$candidate" >/dev/null 2>&1; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done
  if [[ -n "$docker_root" && -n "$image" ]] && sample_docker_headroom_via_host "$docker_root" "$image" >/dev/null 2>&1; then
    echo "deps headroom: sampling DockerRootDir via host mount (${docker_root})" >&2
    printf 'host:%s\n' "$docker_root"
    return 0
  fi
  echo "cannot sample Docker data root for deps build headroom (dockerRoot=${docker_root:-unknown})" >&2
  return 1
}

ensure_deps_build_headroom() {
  local docker_root sample_path iavail avail
  docker_root="$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)"
  sample_path="$(resolve_deps_headroom_sample_path "$docker_root" "$headroom_sample_image")" || exit 1
  read -r iavail avail < <(sample_docker_headroom "$sample_path" "$headroom_sample_image")
  if (( iavail >= inode_headroom && avail >= byte_headroom )); then
    return 0
  fi
  echo "deps rebuild headroom low (dockerRoot=${docker_root} samplePath=${sample_path} inodes=${iavail} need ${inode_headroom} bytes=${avail} need ${byte_headroom}); pruning BuildKit cache"
  docker builder prune -f --keep-storage "$cap"
  read -r iavail avail < <(sample_docker_headroom "$sample_path" "$headroom_sample_image")
  if (( iavail >= inode_headroom && avail >= byte_headroom )); then
    echo "deps rebuild headroom recovered after builder prune (inodes=${iavail} bytes=${avail})"
    return 0
  fi
  if [[ -f "$root/scripts/ci/runner-image-gc.mts" ]]; then
    keep_tag="${HOBO_CI_DEPS_GC_KEEP_TAG:-hobo-ci-deps:local}"
    echo "deps rebuild evicting unused hobo-ci-deps images (keep=${keep_tag})"
    node --experimental-strip-types --no-warnings --import "$root/scripts/lib/ts-source-resolve.mts" \
      "$root/scripts/ci/runner-image-gc.mts" "$keep_tag" || true
    read -r iavail avail < <(sample_docker_headroom "$sample_path" "$headroom_sample_image")
    if (( iavail >= inode_headroom && avail >= byte_headroom )); then
      echo "deps rebuild headroom recovered after deps image gc (inodes=${iavail} bytes=${avail})"
      return 0
    fi
  fi
  echo "refusing deps rebuild: Docker data root still below headroom after builder prune (inodes=${iavail} need ${inode_headroom}; bytes=${avail} need ${byte_headroom})" >&2
  exit 1
}
cleanup() {
  rm -rf "$context" "$verification" "$contract_log"
}
trap cleanup EXIT

toolchain="$(node --no-warnings scripts/ci/runner-image-version.mts)"
base="hobo-ci-worker:${toolchain}"
headroom_sample_image="$base"
if ! docker image inspect "$base" >/dev/null 2>&1; then
  export GITHUB_TOKEN="${GITHUB_TOKEN:-${GHCR_TOKEN:-}}"
  repository="${GITHUB_REPOSITORY:-}"
  used_remote=0
  if [ -n "$repository" ] && [ -n "${GITHUB_TOKEN:-}" ]; then
    if docker image inspect hobo-ci-worker:local >/dev/null 2>&1 \
      && remote_toolchain="$(timeout 90 node --no-warnings scripts/ci/ensure-ci-worker-image.mts --published-digest | tail -n 1)" \
      && [[ "$remote_toolchain" == "ghcr.io/${repository,,}/hobo-ci-worker@sha256:"* ]] \
      && [[ "$remote_toolchain" =~ @sha256:[a-f0-9]{64}$ ]]; then
      echo "Using remote toolchain ${remote_toolchain} for build (digest resolved; skipping full pull)"
      base="$remote_toolchain"
      used_remote=1
      headroom_sample_image="hobo-ci-worker:local"
    fi
  fi
  if [ "$used_remote" = 0 ]; then
    echo "Toolchain hobo-ci-worker:${toolchain} not in this Docker context; resolving via ensure-ci-worker-image"
    node --no-warnings scripts/ci/ensure-ci-worker-image.mts
    base="hobo-ci-worker:${toolchain}"
    headroom_sample_image="$base"
  fi
fi
if [[ "$base" != ghcr.io/* ]] && ! docker image inspect "$base" >/dev/null 2>&1; then
  computed_toolchain="$toolchain"
  toolchain=""
  if worker_tags="$(docker image inspect hobo-ci-worker:local --format '{{range .RepoTags}}{{println .}}{{end}}' 2>/dev/null)"; then
    while IFS= read -r tag; do
      if [[ "$tag" =~ ^hobo-ci-worker:(v[0-9a-f]{12})$ ]]; then
        toolchain="${BASH_REMATCH[1]}"
        break
      fi
    done <<< "$worker_tags"
  fi
  if [[ -z "$toolchain" ]]; then
    echo "missing toolchain image hobo-ci-worker:${computed_toolchain} and no versioned tag on hobo-ci-worker:local; run packages/internal/providers/ci/gh-actions/deploy/ci-runner/build.sh first" >&2
    exit 1
  fi
  echo "Computed toolchain image hobo-ci-worker:${computed_toolchain} is missing; using ${toolchain} from hobo-ci-worker:local"
  base="hobo-ci-worker:${toolchain}"
  headroom_sample_image="$base"
fi
echo "Using toolchain image $base"
key="$(node --no-warnings scripts/ci/deps-key.mts --toolchain "${toolchain}" --stage "$context")"
candidate="hobo-ci-deps:${key}"
epoch=0
docker_memory_args=()
if [[ -n "${HOBO_CI_DEPS_BUILD_MEMORY_MB:-}" ]]; then
  if [[ ! "${HOBO_CI_DEPS_BUILD_MEMORY_MB}" =~ ^[0-9]+$ ]] || (( HOBO_CI_DEPS_BUILD_MEMORY_MB < 512 )); then
    echo "invalid HOBO_CI_DEPS_BUILD_MEMORY_MB" >&2
    exit 2
  fi
  docker_memory_args=(--memory "${HOBO_CI_DEPS_BUILD_MEMORY_MB}m")
fi

local_key="$(docker image inspect hobo-ci-deps:local --format '{{ index .Config.Labels "hobo.ci.deps-key" }}' 2>/dev/null || true)"
if [ "$local_key" = "$key" ] && ! docker image inspect "$candidate" >/dev/null 2>&1; then
  docker tag hobo-ci-deps:local "$candidate"
fi

verify_mount_contract() {
  echo "Verifying $candidate under a real job-directory mount"
  HOBO_CI_DEPS_MOUNT_CONTRACT=1 \
    HOBO_CI_DEPS_IMAGE="$candidate" \
    HOBO_CI_DEPS_LAYER="$key" \
    node --experimental-strip-types --no-warnings --import ./scripts/lib/ts-source-resolve.mts \
      --test scripts/test/ci-deps-image-mount.test.ts
}

if docker image inspect "$candidate" >/dev/null 2>&1; then
  echo "Reusing local $candidate"
  if [ "$promote" = 1 ]; then
    verify_mount_contract
    docker tag "$candidate" hobo-ci-deps:local
    echo "Promoted $candidate to hobo-ci-deps:local"
  fi
  node --experimental-strip-types --no-warnings scripts/ci/runner-image-gc.mts "$candidate"
  docker builder prune -f --keep-storage "$cap"
  exit 0
fi

node --experimental-strip-types scripts/ci/deps-layer-buckets.mts --check
build_command=(docker build)
prune_command=(docker builder prune)
rewrite_args=()
if build_help="$(docker build --help 2>/dev/null)" && grep -q -- '--rewrite-timestamp' <<<"$build_help"; then
  rewrite_args=(--rewrite-timestamp=true)
fi
cache_args=()
cache_exported_file=""
deps_uses_containerd_image_store() {
  [[ "$(docker info --format '{{json .DriverStatus}}' 2>/dev/null)" == *io.containerd.snapshotter* ]]
}
deps_build_supports_registry_cache() {
  local help
  help="$(docker build --help 2>/dev/null || true)"
  grep -q -- '--cache-to' <<<"$help"
}
if deps_uses_containerd_image_store && deps_build_supports_registry_cache; then
  if [[ -n "${GITHUB_REPOSITORY:-}" ]]; then
    cache_args=(--cache-from "type=registry,ref=ghcr.io/${GITHUB_REPOSITORY,,}/hobo-ci-deps:buildcache")
    if [[ "${HOBO_CI_DEPS_EXPORT_BUILDCACHE:-0}" == "1" ]]; then
      cache_args+=(--cache-to "type=registry,ref=ghcr.io/${GITHUB_REPOSITORY,,}/hobo-ci-deps:buildcache,mode=min")
      cache_exported_file="${HOBO_CI_DEPS_BUILDCACHE_EXPORTED_FILE:-}"
    fi
  fi
elif ! deps_build_supports_registry_cache; then
  echo "deps registry cache import skipped: docker build lacks --cache-to"
else
  echo "deps registry cache import skipped: classic image store"
fi

output_args=(-t "$candidate")
if [ "$validate_only" = 1 ]; then
  output_args=(--output type=cacheonly)
fi
echo "Building $candidate (fetch network restricted to lockfile-verified downloads; install offline)"
node --experimental-strip-types --no-warnings scripts/ci/runner-image-gc.mts "$candidate" || true
before_iavail=0
before_avail=0
read -r before_iavail before_avail < <(sample_docker_headroom "$(resolve_deps_headroom_sample_path "$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)" "$headroom_sample_image")" "$headroom_sample_image" || echo "0 0")
ensure_deps_build_headroom
"${build_command[@]}" \
  "${docker_memory_args[@]}" \
  "${rewrite_args[@]}" \
  "${cache_args[@]}" \
  --build-arg "TOOLCHAIN_IMAGE=${base}" \
  --build-arg "DEPS_KEY=${key}" \
  --build-arg "TOOLCHAIN_VERSION=${toolchain}" \
  --build-arg "SOURCE_DATE_EPOCH=${epoch}" \
  -f packages/internal/providers/ci/gh-actions/deploy/ci-runner/deps/Dockerfile \
  "${output_args[@]}" "$context"
if [[ -n "$cache_exported_file" ]]; then
  printf 'exported\n' > "$cache_exported_file"
fi

if [ "$validate_only" = 1 ]; then
  echo "Built $candidate into the build cache only; the image is not exported on this runner"
  exit 0
fi

echo "Verifying the job's offline install is already up to date"
cp -a "$context/." "$verification/"
mkdir -p "$verification/scripts/ci" "$verification/scripts/lib"
cp scripts/ci/deps-layer.mts "$verification/scripts/ci/deps-layer.mts"
cp scripts/lib/workspace-packages.mts "$verification/scripts/lib/workspace-packages.mts"
tar -C "$verification" -cf - . \
  | docker run --rm -i --network=none \
    "${docker_memory_args[@]}" \
    --tmpfs /pnpm-store:rw,uid=1000,gid=1000,mode=0755 \
    -e npm_config_store_dir=/pnpm-store \
    -e npm_config_ignore_scripts=true \
    -e HOBO_CI_DEPS_LAYER="$key" \
    -e HOBO_CI_DEPS_EXPECTED_KEY="$key" \
    "$candidate" \
    sh -ec 'mkdir -p /opt/actions-runner/_hobo_work/HoBo/HoBo && cd /opt/actions-runner/_hobo_work/HoBo/HoBo && tar -xf - && node --experimental-strip-types scripts/ci/deps-layer.mts link && pnpm install --frozen-lockfile --offline --config.confirmModulesPurge=false' \
  | tee "$contract_log"
grep -q 'Already up to date' "$contract_log" || {
  echo "deps image contract failed: pnpm install was not already up to date" >&2
  exit 1
}

if [ "$promote" = 1 ]; then
  verify_mount_contract
  docker tag "$candidate" hobo-ci-deps:local
  echo "Promoted $candidate to hobo-ci-deps:local"
else
  echo "Built and verified $candidate without promotion"
fi
node --experimental-strip-types --no-warnings scripts/ci/runner-image-gc.mts "$candidate"
"${prune_command[@]}" -f --keep-storage "$cap"
sample_path="$(resolve_deps_headroom_sample_path "$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)" "$headroom_sample_image")" || sample_path="/"
if [[ "$sample_path" == host:* ]]; then
  echo "deps build telemetry: skipped (Docker data root sampled via host mount)"
elif [[ "$before_iavail" =~ ^[0-9]+$ && "$before_avail" =~ ^[0-9]+$ ]]; then
  node --experimental-strip-types --no-warnings --import "$root/scripts/lib/ts-source-resolve.mts" \
    "$root/scripts/lib/deps-build-headroom.mts" --record "$sample_path" "$before_iavail" "$before_avail" || true
fi
