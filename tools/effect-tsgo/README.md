# `@hobo/effect-tsgo`

A private workspace that only installs the `@effect/tsgo` checker as a
dev dependency, so its `effect-tsgo` binary sits at
`tools/effect-tsgo/node_modules/.bin/effect-tsgo` without adding it to the
root manifest. It has no source, exports or scripts. The repository script
`scripts/checks/effect-tsgo.mts` runs that binary.

## Usage

Run the checker from the repository root:

```sh
pnpm run typecheck:effect -- --staged
pnpm run typecheck:effect -- --base=origin/main
pnpm run typecheck:effect -- --packages=<name-or-dir>
```

The script selects workspace packages under `packages`, `apps`, `examples` and
`tools` that have a `tsconfig.json` and depend on `effect`, `alchemy`, an
`@effect/*` package or an `@alchemy.run/*` package. With `--staged` or
`--base` it checks only packages with changed files. A change to this
`package.json`, to `scripts/checks/effect-tsgo.mts`, to `tsconfig.json` or to
`tsconfig.base.json` selects every such package. It builds the selected
packages' workspace dependencies with Turbo, then runs
`effect-tsgo tsc -p <tsconfig> --noEmit` for each. The `mise` task
`typecheck:effect` runs the same command, and the relevant-check policy in
`scripts/dev/relevant-check-policy.ts` adds it when Effect or Alchemy paths
change.

Run `pnpm install` before the first check; the script reports a missing
binary otherwise.

## Related

- [`scripts/checks/effect-tsgo.mts`](../../scripts/checks/effect-tsgo.mts) selects targets and runs the checker.
- [`scripts/test/check-effect-tsgo.test.ts`](../../scripts/test/check-effect-tsgo.test.ts) tests target selection.
- [`docs/development/agent-tooling.md`](../../docs/development/agent-tooling.md) describes the Effect and Alchemy workflow.
