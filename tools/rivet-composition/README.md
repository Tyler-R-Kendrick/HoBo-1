# `@hobo/rivet-composition`

Private, test-only workspace that bundles composed applications with Alchemy,
starts a local Rivet engine, and runs them as Rivet actors with real storage
and messaging bindings. It exports nothing and no workspace depends on it. CI
runs it in the `runtime` suite of `.github/workflows/pricing-ci.yml`, and
`scripts/ci/ci-lanes.mts` adds its manifest to that lane's dependency scope.

## Contents

- `src/contract.ts`: loads the single interaction from
  `contracts/boundary.pact.json` (a composed run exits with status 0 and prints
  `rivet-composed-live-ok`).
- `data-models/composition_run.{cue,proto}`: the composition run record.
- `test/rivet-composed-bundle.mts`: `buildComposedPool`, which bundles an entry
  file with `alchemy/Bundle/Bundle` into `node.mjs`.
- `test/rivet-engine.mts`: `startEngine`, which starts the `rivetkit` engine
  binary on free local ports.
- `test/alchemy-home.setup.ts`: points `ALCHEMY_HOME` at a temporary profile
  for the test run.
- `test/rivet-composed-live.test.ts`: a matrix of `web` and `ui` applications
  with queue, topic, key-value, data and bucket bindings switched on and off.
- `test/rivet-composed-storage-component.test.ts`: builds a WebAssembly
  component against the WIT packages in `packages/internal/runtime/wit/` with
  `componentize-qjs` and `@bytecodealliance/jco-transpile`, then runs it
  through Rivet actors.
- `test/fixtures/`: entry files the tests bundle.

## Scripts

- `pnpm --filter @hobo/rivet-composition typecheck`: `tsrs --noEmit`.
- `pnpm --filter @hobo/rivet-composition test`: builds dependencies and
  typechecks (`pretest`), then runs `vitest run`.
- `pnpm --filter @hobo/rivet-composition lint`: Biome lint of this package.

## Related

- [`@hobo/runtime-rivet`](../../packages/internal/providers/runtime/rivet)
- [`@hobo/iac-alchemy-rivet`](../../packages/internal/providers/iac/alchemy-rivet)
- [`@hobo/runtime-core`](../../packages/internal/runtime/core)
- [`@hobo/runtime-wit`](../../packages/internal/runtime/wit)
- [`@hobo/bindles`](../../packages/internal/core/bindles)
