# `@hobo/cli-shell`

The application-independent shell of the `hobo` command line: argument
parsing, the canonical verb list and help text, project discovery, the JSON
result envelope, error classes and output rendering. It holds no command
implementations. `@hobo/commands` builds the CLI on it, `@hobo/app-loader`,
`@hobo/app-scaffold` and `@hobo/deployment-client` throw its errors, and
`apps/ci` and `apps/cd` use its prepare-contract types.

## Entry points

`@hobo/cli-shell`:

- `parseArgv(argv, options)` parses global flags, the verb and its arguments into a `CliRequest`; `parseCliRequest` wraps it and returns help text or a rendered error instead of throwing.
- `assertKnownVerb` rejects a verb outside the canonical list; `unknownVerbMessage` formats that error.
- `CANONICAL_VERBS`, `verbNames`, `projectScopedVerbs` and `GLOBAL_FLAGS` describe the verb surface; `helpText()` and `verbHelpText()` render help.
- `VERB_SUBCOMMANDS`, `DEPLOY_SUBCOMMANDS`, `INCIDENT_SUBCOMMANDS`, `SERVE_SUBCOMMANDS`, `resolveSubcommand` and `acceptedOptions` define per-verb subcommands and their accepted options.
- `defaultContextFactory(request)` builds a `CliContext`, locating the project directory from Bindle markers such as `hobo.bindle.json`, `app.ts` or `.hobo`, and throws `NoBindleError` when a project-scoped verb has none.
- `buildEnvelope` and `publicContext` produce the `CliEnvelope` (`ok`, `verb`, `status`, `code`, `message`, `remediation`, `context`, `data`); a failed result without a code gets `HOBO_CLI_ERROR`.
- `renderSuccess`, `renderError` and `envelopeToRunResult` turn results and errors into a `CliRunResult` (`exitCode`, `stdout`, `stderr`).
- Types `CommandRunInput`, `PrepareInput`, `PrepareOutcome` and `PreparedStep` describe the prepare-then-run contract for `up`.

`@hobo/cli-shell/errors`:

- `CliError` carries an exit code, a stable `code` and remediation lines; `UsageError`, `NoBindleError` and `BindleImportError` extend it.

The command outcome is modelled in `data-models/command_outcome.proto` and
`data-models/command_outcome.cue`. The envelope defaults are pinned by
`contracts/boundary.pact.json`.

## Scripts

- `build` and `typecheck` compile with `tsrs`.
- `test` runs Vitest; `pretest` ensures workspace dependencies are built.
- `lint` runs the repository Biome lint on this package.

## Related

- [`@hobo/commands`](../commands/README.md) implements the verbs.
- [`@hobo/app-scaffold`](../app-scaffold/README.md) and [`@hobo/deployment-client`](../deployment-client/README.md) use its errors.
- [`@hobo/app-loader`](../app-loader/README.md) reports Bindle load failures with its errors.
- [`apps/ci`](../../../../apps/ci) and [`apps/cd`](../../../../apps/cd) use its prepare-contract types.
