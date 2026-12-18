# @hobo/patterns

Canonical HoBo **pattern catalog**. SQLite/index files and VS Code snippets are
generated projections. Reference applications under `examples/` stay runnable
apps; they are not the catalog. Starters are pattern renderings. Transforms
are structural effects. Fixtures live beside patterns and prove parse/render
behavior only.

Zero LLM tokens on every search, render and apply. Receipts record
`llmCalls = 0`. See [architecture record](https://linear.app/quickdeploy-ai/document/patterns-architecture-record-archived-c5cbd79bec11).

A pattern manifest records only the current pattern: there is no legacy or deprecated maturity, replacement id or alias list.

## Terms

| Term | Meaning |
|---|---|
| Reference application | Full `examples/*` app / CI fixture |
| Pattern | Versioned semantic concept with renderings |
| Starter | Pattern backed by project template inputs (`starter.cli.*`) |
| Rendering | Snippet, file, project, markdown, VS Code, or effects |
| Catalog | Parsed patterns + content digest; rendering reads share one manifest-path lookup per loaded catalog |
| Index | Generated retrieval projection |
| Fixture | Parse/render proof only. Starter Gherkin under `patterns/**/features/` is catalog data, not the repo behavior lane. |

## Commands

```sh
pnpm --filter @hobo/patterns test
pnpm --filter @hobo/patterns run eval
pnpm --filter @hobo/patterns run build:index
pnpm --filter @hobo/patterns run generate:vscode
```

The trainable greeting and yard merge tests link the built `@hobo/runtime-core`,
`@hobo/camps` and `@hobo/yards` into a rendered project, then type-check and
run it, so those packages must be built first; `turbo run test` builds them
through the package's workspace devDependencies.

Programmatic use goes through `loadPatternCatalog`, `searchPatterns`,
`renderPattern` and `applyPatternPlan`; `hobo new` reaches the CLI starters
through `renderCliStarterFiles`. Pass a provider’s directory of atoms in
`loadPatternCatalog({ providerAtomRoots: [directory] })` to search and render
its patterns alongside the built-in catalog.

Zero-token means **0 LLM calls / input / output tokens**, not zero CPU. Vectors
are one ranking channel beside exact ID/alias/symbol and FTS5. Default search
is offline. Application writes only inside a caller-supplied isolation root;
promotion out of it is the caller's job (`promotionRef: "caller-promotes"`).

CLI starter bodies live under `patterns/starter/cli/<name>/project/`.
`hobo new my-app -t starter.cli.api` selects a starter by its catalog ID.
A unique alias declared by the manifest also selects it. An ambiguous alias
requires the full ID. CLI starter ignore files exclude the local codegen/build lock database, its
SQLite sidecars and interrupted staging trees so recovery state stays local.

Atomic snippets live in [`atoms/`](./atoms/README.md) and load with the rest of
the catalog.

## What the loaders refuse

- An atom's `meta.json` must be a plain JSON object — what `JSON.parse` can
  produce, so a `Date`, `Map`, class instance, or boxed primitive is not one.
  An array or a scalar is refused with `atom meta must be an object`, and a
  `files` entry that is not an object with `<id>: invalid file entry`. Only
  primitive strings count as strings: a boxed `String`, or an object that sets
  `Symbol.toStringTag` to `"String"`, is not an atom id. If `params.properties`
  is an array (or any non-plain object), it yields no parameters rather than
  parameters named by array indexes. Kind and tag feature
  lookup goes through `Map`s, so prototype keys (`"constructor"`, `"__proto__"`)
  resolve to no feature instead of an inherited value.
- `planPatternApplication` and `applyPatternPlan` take params of any JSON value
  type. A string, number or boolean is coerced with `String()`, as
  `parseApplicationRequest` does; anything else is refused with
  `param <name> must be a scalar`.
- `parseParams` and `fillTemplate` read supplied values by own property only,
  so a parameter or token named `constructor` or `__proto__` resolves to its
  supplied value or default, never an inherited member.

This workspace is internal to HoBo.

CLI starters render the common files in `patterns/starter/cli/shared` first. A project file at the same destination overrides the common file. Seed files become `src/_generated/` in the rendered application.
