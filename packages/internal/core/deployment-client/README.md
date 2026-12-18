# `@hobo/deployment-client`

The client side of a deployment: it keeps the local Yard session, plans a
Bindle, and runs `up`, `down`, delivery and teardown against a Yard runtime
built from `@hobo/control-plane` and, for continuous delivery, `@hobo/cd-core`.
`@hobo/commands` uses it for `hobo plan`, `hobo up`, `hobo down`, `hobo build`
and `hobo login`.

## Exports

- `createYardClient(runtime)` returns a `YardClient` with `plan`, `planAuthoritatively`, `up`, `down`, `deliver` and `teardown`. A `YardRuntime` supplies the event store, actor host, executor, broker, planner registry and a `YardDeployment` of kind `cloud` or `cd`, plus optional hosting budget and plan-binding authorities.
- `planHostingAuthoritatively(runtime, bindle, options)` plans with the same budget and binding authorities used for admission, without running provider effects.
- `createFixtureSession`, `persistSession(dir, session)` and `loadSession(dir)` create and store a `YardSession` in the project session file named by `SESSION_FILE`; `DEFAULT_TENANT` and `ANONYMOUS_SUBJECT` are the defaults for a session opened without them.
- `hasHostingCustody(history)` reports whether a deployment journal holds a hosting budget reservation or a budgeted request, and throws `HOBO_HOSTING_EVIDENCE_INVALID` when the original request config is missing.
- `DELIVERY_REFUSAL` lists the typed delivery refusal codes; `DELIVERY_METRIC` names the metrics `up` and `down` emit.
- `FREIGHT_FILE`, `DECLARATION_MEDIA_TYPE`, `DECLARATION_ARTIFACT`, `ANONYMOUS_LABEL` and `DELIVERY_MAX_PASSES` are the delivery constants.
- `campIdOf(value)` brands a string as a `CampId`.
- Types for sessions, plans (`PlanRendered`), results (`UpResult`, `DownResult`), progress events, delivery options and receipts.

The fixture session request is modelled in
`data-models/fixture_session_request.proto` and
`data-models/fixture_session_request.cue`, and pinned by
`contracts/boundary.pact.json`.

## Scripts

- `build` compiles with `tsrs`; `typecheck` uses `tsconfig.oracles.json`.
- `test` runs Vitest; `pretest` ensures workspace dependencies are built.
- `test:oracles` runs the oracle check for `src/hosting-custody.ts` with `vitest.oracle.config.ts`.
- `lint` runs the repository Biome lint on this package.

## Related

- [`@hobo/control-plane`](../control-plane/README.md) provides the gateway, planner and orchestrator.
- [`@hobo/cd-core`](../../cd/core/README.md) provides the delivery ports.
- [`@hobo/bindles`](../bindles/README.md) defines the manifest being deployed.
- [`@hobo/cli-shell`](../cli-shell/README.md) provides `CliError`.
- [`@hobo/commands`](../commands/README.md) calls this client.
