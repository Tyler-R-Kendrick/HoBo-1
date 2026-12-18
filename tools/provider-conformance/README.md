# `@hobo/provider-conformance`

Private, test-only workspace that runs cross-provider conformance suites
against the shipped Yard provider packages. It exports nothing and no
workspace depends on it; the Railway provider README points to its
deployment-journal suite, and `turbo.json` adds the connectivity pacts to its
test inputs.

## Contents

- `src/contract.ts`: loads the single interaction from
  `contracts/boundary.pact.json` (a plaintext `http://` request is refused with
  `TRANSPORT_SCHEME_FORBIDDEN` before dispatch).
- `data-models/transport_refusal.{cue,proto}`: the refusal record that
  interaction returns.
- `test/transport-guard-conformance.test.ts`: the same refusal matrix against
  the guarded transports of the AWS, Azure, Cloudflare, DigitalOcean, GCP,
  Hetzner, Hostinger and Kubernetes packages.
- `test/chaos-resolver.test.ts`: injected faults against the Cloudflare R2
  resolver; retries must not duplicate resources or leak credentials.
- `test/chaos-conformance.test.ts`: the same fault suite against one resolver
  per provider (Azure, GCP, DigitalOcean, Hetzner, Kubernetes).
- `test/pact-chaos-conformance.test.ts`: failure matrix driven from the
  connectivity pacts in
  `packages/internal/providers/runtime/connectivity/contracts/pacts/`.
- `test/provider-cloudflare-iac-conformance.test.ts`: Cloudflare realized
  programs pass `@hobo/iac-pulumi` validation and backend conformance.
- `test/railway-deployment-journal.test.ts`: Railway single-dispatch
  deployments over a SQLite event store.
- `test/upstash-blob-budget.test.ts`: Upstash Blob credential minting reserves
  and claims budget through `@hobo/economics-broker` before the provider call.

## Scripts

- `pnpm --filter @hobo/provider-conformance test`: builds dependencies
  (`pretest`), then runs `vitest run`.
- `pnpm --filter @hobo/provider-conformance lint`: Biome lint of this package.

## Related

- [`@hobo/core`](../../packages/internal/core/kernel)
- [`@hobo/testing-core`](../../packages/internal/testing/core)
- [`@hobo/testing-contract-harness`](../../packages/internal/testing/contract-harness)
- [`@hobo/cloud-cloudflare`](../../packages/internal/providers/cloud/cloudflare)
- [`@hobo/cloud-railway`](../../packages/internal/providers/cloud/railway)
- [`@hobo/iac-pulumi`](../../packages/internal/providers/iac/pulumi)
- [`@hobo/economics-broker`](../../packages/internal/economics/broker)
