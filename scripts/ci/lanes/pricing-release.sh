#!/usr/bin/env bash
set -euo pipefail
pnpm exec vitest run scripts/test/npm-publish-scope.test.ts
pnpm exec turbo run build test --filter=@hobo/economics-pricing --concurrency=1
pnpm exec vitest run scripts/test/pricing-release.test.ts

RELEASE_REF="${GITHUB_REF:-}"
staging="$LANE_TMP/hobo-pricing-release-staging"
artifact="$LANE_TMP/hobo-pricing-release"
consumer="$LANE_TMP/pricing-consumer"
rm -rf "$staging" "$artifact" "$consumer"
mkdir -p "$staging" "$artifact" "$consumer"
cp -a packages/economics/pricing/. "$staging/"
node --no-warnings scripts/release/pricing-release.mts stage "$RELEASE_REF" packages/economics/pricing/package.json "$staging/package.json"
npm pack "$staging" --ignore-scripts --pack-destination "$artifact"
mv "$artifact"/*.tgz "$artifact/pricing.tgz"
if [[ "$RELEASE_REF" == refs/tags/pricing-v* ]]; then
  node --no-warnings scripts/release/pricing-release.mts verify "$RELEASE_REF" "$artifact/pricing.tgz"
fi
(
  cd "$consumer"
  printf '{"private":true}\n' > package.json
  pnpm add --ignore-scripts "$artifact/pricing.tgz"
  node --input-type=module -e 'await import("@hobo-labs/economics-pricing")'
)
echo "pricing.tgz sha256=$(sha256sum "$artifact/pricing.tgz" | cut -d " " -f 1)"
