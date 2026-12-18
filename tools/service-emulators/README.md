# `@hobo/service-emulators`

Private, test-only workspace that runs application services against the
emulated ports of the `@hobo/testing-core` test harness. It exports nothing
and no workspace depends on it.

## Contents

- `src/contract.ts`: loads the single interaction from
  `contracts/boundary.pact.json` (a signed `workflow_job` webhook is accepted
  with HTTP 202).
- `data-models/relay_acceptance.{cue,proto}`: the relay acceptance record.
- `test/service-emulators.test.ts`:
  - runs the CI relay handler from `@hobo/ci-gh-actions` against a
    queue-backed test application built with `createTestHarness`;
  - runs `runMessagingConformance` from `@hobo/testing-conformance` against
    ports supplied by the harness, with `createTopicEmulator` as the topic
    emulator.

## Scripts

- `pnpm --filter @hobo/service-emulators test`: builds dependencies
  (`pretest`), then runs `vitest run`.
- `pnpm --filter @hobo/service-emulators lint`: Biome lint of this package.

## Related

- [`@hobo/testing-core`](../../packages/internal/testing/core)
- [`@hobo/testing-conformance`](../../packages/internal/testing/conformance)
- [`@hobo/ci-gh-actions`](../../packages/internal/providers/ci/gh-actions)
- [`@hobo/bindles`](../../packages/internal/core/bindles)
- [`@hobo/core`](../../packages/internal/core/kernel)
