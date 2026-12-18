# `@hobo/app-scaffold`

Creates a new project on disk from the HoBo starter catalog without network
access. `@hobo/commands` uses it to implement `hobo new`. Starter files come
from `renderCliStarterFiles` in `@hobo/patterns`; this package validates the
project name and starter ID, refuses a non-empty destination unless `force` is
set, writes the files, and merges required lines into an existing `.gitignore`
instead of replacing it.

## Exports

- `scaffoldHoboProject({ cwd, name, template, force })` writes the starter and returns a `ScaffoldResult` with `projectDir`, `createdFiles`, `offline: true` and `nextSteps`.
- `parseProjectName(raw)` returns a branded `ProjectName` or throws a `UsageError` for empty, padded, traversal, reserved-character or device names.
- `parseTemplateId(raw)` accepts an exact starter ID; `parseStarterSelector(raw)` also resolves a non-ambiguous selector.
- `VALID_TEMPLATES` lists the starter IDs (`CLI_STARTER_IDS` from `@hobo/patterns`).
- `DestinationExistsError` is the `UsageError` thrown for an occupied destination.
- `validateScaffoldProject` is re-exported from `@hobo/patterns`.
- `isNotFound(cause)` reports whether an error has code `ENOENT`.
- Types `ProjectName`, `ScaffoldRequest` and `ScaffoldResult`.

The request and result shapes are modelled in `data-models/scaffold.proto` and
`data-models/scaffold.cue`. The `hobo new` boundary is pinned by
`contracts/hobo-new-scaffold.pact.json`.

## Scripts

- `build` and `typecheck` compile with `tsrs`.
- `test` runs Vitest; `pretest` ensures workspace dependencies are built.
- `lint` runs the repository Biome lint on this package.

## Related

- [`@hobo/patterns`](../patterns/README.md) renders the starter files.
- [`@hobo/cli-shell`](../cli-shell/README.md) provides `UsageError`.
- [`@hobo/commands`](../commands/README.md) calls this package for `hobo new`.
