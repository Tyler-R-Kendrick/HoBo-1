# @hobo/schema-tools

The production protobuf/CUE codegen orchestrator (ADR-0037). The `hobo-codegen`
CLI wraps `buf generate` (protoc-gen-es) and `cue vet` over every package that
opts in by giving its `data-models/` a `buf.yaml` module marker; generated
TypeScript lands in each package's checked-in `src/_generated/`, and
`hobo-codegen --check` is the drift gate CI runs. That directory belongs only
to protobuf codegen; other generators use a suffixed sibling such as
`src/_generated-assets/` or `src/_generated-art/`. See [Architecture record](https://linear.app/quickdeploy-ai/document/schema-tools-architecture-record-archived-e4f32f59466a).

Keep `@bufbuild/protobuf` and `@bufbuild/protoc-gen-es` at the same exact
version across the workspace. A second runtime version can make generated
messages incompatible at package boundaries. When upgrading, update the SDK
bundle dependency contract, regenerate with `pnpm run codegen`, and run
`pnpm run codegen:check` to check the generated bindings and CUE fixtures.

A package may declare `data-models/buf.gen.yaml` when its generated module format
requires package-specific options, such as `import_extension=js` for cross-file
Node ESM records. Generation and drift checking select the same local template;
packages without one continue using the root template.

## Honest scope

The generator discovers schema modules in `packages/`, `apps/`, `examples/`
and `tools/` using the workspace layout. It provides buf-based
generation, fixture vetting against `data-models/fixtures/{valid,invalid}/`,
drift detection, and the JSON `CodegenReport` envelope with its exit-code
mapping. The drift gate compares regenerated output with the checked-in tree.
Schema registries and runtime validation are outside its scope.

Packages with multiple independent CUE schemas can place a schema's corpus under
`data-models/fixtures/<schema-basename>/{valid,invalid}/`. For example,
`composition.cue` uses `fixtures/composition/valid/` and
`fixtures/composition/invalid/`; these records are checked only against
`#Composition`. Flat `fixtures/{valid,invalid}/` corpora keep their package-wide
meaning and are still checked against every schema, even when scoped corpora
exist. Every valid record must pass and every invalid record must fail. An
invalid record counts as rejected only when CUE reports a constraint violation:
if the schema lacks the definition derived from its filename, or the record is
not valid JSON, the record is reported as unchecked. Real-CUE regressions in
`test/cue-schema-scoped-fixtures.test.ts` pin both directions, cross-schema
mismatches, unchecked negative controls and legacy compatibility.

## Parsers generated from CUE

`hobo-codegen` also turns every CUE definition in a package's `data-models/`
into TypeScript, through [`tools/cue-ts`](../cue-ts/README.md) (a Go module,
so codegen needs the Go toolchain pinned in `mise.toml`). Output lands in
`src/_generated/cue/`, one folder per CUE `package` clause:

- `types.ts`: one type per definition (json-schema-to-typescript);
- `validate.ts`: Ajv standalone validators with the Ajv runtime inlined;
- `parse.ts`: `parse<Def>` and `check<Def>` over `@hobo/core/cue`, returning
  the deep-frozen value branded `Parsed<"Def", T>`. The package whose
  `package.json` names `@hobo/core` imports its own `src/cue.ts` by relative
  path; codegen finds it by that name, not by its directory. A package whose
  `dependencies` do not list `@hobo/core`, such as the separately published
  `@hobo/economics-pricing`, gets a generated copy of that runtime at
  `src/_generated/cue/cue.ts` and imports it instead;
- `schema.ts`: only when the package's `package.json` sets
  `"hobo": { "cueJsonSchema": true }`, the package's JSON Schema as
  `definitions`, for consumers such as a form or a generative UI library that
  read JSON Schema rather than TypeScript;
- `coverage.json`: every definition, and for each unsupported one the
  constructs that block it with `file:line`.

A definition `cue-ts` cannot lower gets no parser and no fallback. Take the
branded type at the boundary instead of re-checking a CUE rule in TypeScript;
to cover a blocked definition, extend `tools/cue-ts` (its coverage command
ranks blockers by how many definitions each one holds back). `--check` treats
the generated parsers like protobuf output: any drift fails.

Fixture and drift checks each run up to two packages at a time and report
results in package order. Generation that writes into the checkout stays
serial. Drift checks share a temporary Node compile cache across generator processes.
The codegen pass resolves CUE once for all packages. Valid JSON records for
one definition share a `cue vet` invocation when they fit the command line.
A failed batch is retried file by file for sorted diagnostics. Invalid records
always run individually so each must fail independently. Process errors and
unexpected exit codes fail the gate.

`pnpm run verify:full` runs the drift check through `test:schema`. Use
`pnpm run codegen:check` for the standalone check.

## Commands

```bash
pnpm --filter @hobo/schema-tools run build
pnpm --filter @hobo/schema-tools run typecheck
pnpm --filter @hobo/schema-tools run lint
pnpm --filter @hobo/schema-tools run test
```

Offline failure tests mock `fetch`; they never depend on a real CUE download
failing on the host. Toolchain selection requires a successful version probe
with the pinned CUE version.

## Parse, don't validate

CLI argv crosses one parser boundary and becomes the frozen derived type
`CodegenInvocation`; downstream code never sees raw argv. The report is itself
a derived type built by `createCodegenReport` (`CodegenReport`, with
`DriftEntry` and `CueViolation` members and `parseCodegenStatus` for the status
enum) — parse, don't validate. The report's wire form lives in
`data-models/hobo/schematools/codegen_report.proto` with CUE constraints in
`data-models/codegen_report.cue`.

## Position in the event architecture

This package is build-time tooling: it hosts no actor, appends nothing to an
event store, and serves no runtime read store. A codegen run is a deterministic
command; the checked-in `src/_generated/` trees are the snapshot the drift gate
compares against, `--check` folds tree-vs-regenerated output into a drift
projection, and CI consumes the report envelope as a pipeline fact.

Preflight checks the local buf template before resolving/downloading CUE, so a
missing template fails immediately without requiring network or toolchain setup.
The CUE lane needs the pinned v0.18.0 binary on PATH or in the documented local
cache. A missing binary is a setup failure, not a passing schema check.
`test/cli-error-paths.test.ts` and `test/cue-helpers-and-formatting.test.ts` pin
preflight diagnostics and JSON error envelopes; `test/codegen-pipeline.test.ts`
exercises real generation, drift checks, and valid/invalid CUE fixtures.
