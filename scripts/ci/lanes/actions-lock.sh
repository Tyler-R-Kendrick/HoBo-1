#!/usr/bin/env bash
set -euo pipefail
GH_ACTIONS_LOCK_VERSION=v0.4.1
GH_VERSION=2.106.0
GH_LINUX_AMD64_SHA256=a476449fa9625413c54a3734eded62e9e480e49f421ff08e7f3b3879c059a033

if ! command -v gh >/dev/null 2>&1; then
  if [ "$(uname -m)" != "x86_64" ]; then
    echo "gh is missing and no pinned build exists for $(uname -m)" >&2
    exit 1
  fi
  dir="${LANE_TMP}/gh-cli"
  mkdir -p "$dir"
  archive="${dir}/gh.tar.gz"
  curl --fail --silent --show-error --location --retry 5 --retry-delay 3 --retry-all-errors \
    --output "$archive" "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.tar.gz"
  echo "${GH_LINUX_AMD64_SHA256}  ${archive}" | sha256sum --check --status
  tar -xzf "$archive" -C "$dir" --strip-components=1
  export PATH="${dir}/bin:${PATH}"
fi

installed=0
for wait in 20 40 80 120 0; do
  if out="$(gh extension install github/gh-actions-lock --pin "$GH_ACTIONS_LOCK_VERSION" 2>&1)"; then
    printf '%s\n' "$out"
    installed=1
    break
  fi
  printf '%s\n' "$out"
  if ! grep -Eqi 'rate limit|HTTP 5[0-9][0-9]' <<<"$out" || [ "$wait" -eq 0 ]; then exit 1; fi
  echo "::warning::gh extension install was throttled; retrying in ${wait}s"
  sleep "$wait"
done
[ "$installed" -eq 1 ]

status=0
for wait in 30 60 0; do
  status=0
  gh actions-lock --verify 2>&1 | tee "$LANE_TMP/verify.log" || status=$?
  [ "$status" -eq 0 ] && exit 0
  if ! grep -Eqi 'rate limit|HTTP 5[0-9][0-9]' "$LANE_TMP/verify.log" || [ "$wait" -eq 0 ]; then break; fi
  echo "::warning::gh actions-lock --verify was throttled; retrying in ${wait}s"
  sleep "$wait"
done

relock="$LANE_TMP/relock"
mkdir -p "$relock"
cp -a .github "$relock/.github"
git -C "$relock" init --quiet
git -C "$relock" remote add origin "$(git remote get-url origin)"
git -C "$relock" add -A
git -C "$relock" -c user.name=lane -c user.email=lane@localhost commit --quiet -m snapshot
(cd "$relock" && gh actions-lock --migrate-local-actions --no-interactive --no-narrow) || true
git -C "$relock" add --intent-to-add .github/workflows/actions.lock 2>/dev/null || true
git -C "$relock" diff --binary > "$LANE_ARTIFACTS/actions-lock.patch"
if [ -s "$LANE_ARTIFACTS/actions-lock.patch" ]; then
  echo "::error::actions.lock is out of date; apply actions-lock.patch from the lanes artifact (git apply actions-lock.patch) and commit it"
  exit 1
fi
rm -f "$LANE_ARTIFACTS/actions-lock.patch"
exit "$status"
