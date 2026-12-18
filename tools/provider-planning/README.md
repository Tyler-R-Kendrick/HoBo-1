# `@hobo/provider-planning`

Private, test-only workspace that checks how `@hobo/control-plane` plans
Bindle SDK resource declarations against real Yard provider registries. Each
test declares a Bindle with `@hobo/bindles`, collects its manifest through
`@hobo/commands`, and calls `plan` with one or more provider packages. It
exports nothing and no workspace depends on it.

## Contents

- `src/contract.ts`: loads the single interaction from
  `contracts/boundary.pact.json` (a plan for deployment `kv-test` keeps the
  resource name `cache` and port `kv`).
- `data-models/planned_key_value_resource.{cue,proto}`: the planned key-value
  resource record.
- `test/sdk-kv-planning.test.ts`: key-value declarations plan on AWS,
  Cloudflare and GCP.
- `test/sdk-object-storage-planning.test.ts`: bucket declarations plan on
  Cloudflare and Vercel.
- `test/sdk-queue-planning.test.ts`: queue declarations plan on AWS, GCP and
  Vercel, and are not matched to key-value or object-storage providers.
- `test/sdk-topic-planning.test.ts`: Kafka publishes no Component-WIT topic or
  queue offer, and topic and queue declarations are refused against it.

## Scripts

- `pnpm --filter @hobo/provider-planning test`: builds dependencies
  (`pretest`), then runs `vitest run`.
- `pnpm --filter @hobo/provider-planning lint`: Biome lint of this package.

## Related

- [`@hobo/control-plane`](../../packages/internal/core/control-plane)
- [`@hobo/bindles`](../../packages/internal/core/bindles)
- [`@hobo/commands`](../../packages/internal/core/commands)
- [`@hobo/cloud-aws`](../../packages/internal/providers/cloud/aws)
- [`@hobo/cloud-cloudflare`](../../packages/internal/providers/cloud/cloudflare)
- [`@hobo/cloud-gcp`](../../packages/internal/providers/cloud/gcp)
- [`@hobo/cloud-kafka`](../../packages/internal/providers/cloud/kafka)
- [`@hobo/cloud-vercel`](../../packages/internal/providers/cloud/vercel)
