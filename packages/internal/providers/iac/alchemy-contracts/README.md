# Alchemy mapper contracts

Yard implementations and CD placement use these subpaths without importing the
Alchemy execution engine. The platform SDK exposes these contracts under
`@hobo-labs/platform-sdk/provisioning/alchemy`.

| Subpath | Responsibility |
| --- | --- |
| `/bindle-contract` | Primitive declarations, mapper types, support reporting and snapshots |
| `/errors` | Shared `AlchemyIacError` constructor and reconciliation flags |
| `/existing-connection` | Existing resource bindings and external connection checks |
| `/port` | Execution, financial and routing types |
| `/source-fence` | Source registration and verification shared by mappers and the engine |
| `/synchronous-result` | Safe handling of synchronous authority results |
| `/target-selection` | Validation of primitive selection |

Keep the dependency direction from the engine to these contracts. Importing
the engine from here would make a planner change affect CD placement again.
Use the same error constructor and source registry across all entry points.

Unit tests for source verification, mapper support and synchronous results live
here. Tests that deploy a mapping through the Alchemy harness belong to
`@hobo/iac-alchemy`. Provider-specific mappings and their tests belong to
their respective Yards.

Run `pnpm --filter @hobo/iac-alchemy-contracts test` and
`pnpm --filter @hobo/iac-alchemy-contracts typecheck` for this workspace.
