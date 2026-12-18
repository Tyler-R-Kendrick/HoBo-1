# @hobo/commands

HoBo command-line **shell and command factories** — parser, verb registry,
renderer, dispatch seam, offline `hobo new` scaffolds, and un-injected stub
handlers for the local developer loop.

The **product** `hobo` / `hobo-mcp` binaries ship from **`@hobo/cli`**
(`apps/cli/`), which injects default runtimes so lifecycle verbs run end to
end. This package is the library surface (`dispatchCommand`, `CANONICAL_VERBS`,
command factories). Prefer `@hobo/cli` for end-user CLI use.

Use `createCommandShell` from `@hobo/commands/shell` to supply just the commands
a host needs. It shares dispatch, rendering and the canonical verb registry with
`createHoboCli`. Only `createHoboCli` installs the default command factories.

**Dual-bin / install story:** the composed product bin is `@hobo/cli`. Treat
this package as the shell/factories dependency, not as a second product CLI.

`hobo new my-app --template starter.cli.api` scaffolds the API starter from
the `@hobo/patterns` catalog. The other IDs are `starter.cli.todo`,
`starter.cli.agent` and `starter.cli.fullstack`. An omitted selector uses
`starter.cli.api`. A short name such as `api` resolves only when one catalog
manifest declares it. Scaffold metadata and receipts always record the full ID.
The scaffold validation tests run the generated project's own `node --test` and
`tsc --noEmit` with a 120-second bound, so a cold CI filesystem does not fail them.

The product `hobo build` produces executable Node bundles, real WASM components,
or complete OCI image archives. It checks codegen freshness first and atomically
replaces artifacts and their manifest after a successful build. Product WASM
builds require the real componentizer toolchain. Product container builds use a
service Dockerfile through Docker Buildx or self-hosted BuildKit
(`HOBO_CONTAINER_BUILDER=buildctl`). Library fixture callers retain the
componentizer seam and contract artifact lane for digest-parity tests.

## Yard deployment

A `YardRuntime` passed to `createYardClient`, `createUpCommand` or `createDownCommand`
selects its deployment authority explicitly. Use `deployment: { kind: "cloud" }`
for the gateway and orchestrator, or `deployment: { kind: "cd", cd, freightManifest }`
to promote Freight and reconcile a Camp. CD teardown checks for outstanding resources
in the original deployment journal before reporting success.

A budgeted hosting request stays with its hosting supervisor across retries and
teardown, including a restart between taking a financial hold and recording its
reservation. Reconnect that supervisor and use the original budget ID to retry.

## Surface

The [canonical verb list](../../../../docs/reference/cli-verbs.md) comes from
`@hobo/cli-shell`. The registry and [generated agent references](../../../../docs/agent-docs/llms.txt)
follow that list. To check local hosting, run `hobo doctor`. Run `hobo up`
from the Bindle directory to deploy.

Global flags: `--json`, `--camp <camp>`, `--cwd <path>`, `--verbose`, `-q`, `--help`.

An unwired command exits with status 1. Its `--json` response contains
`ok: false`, `status: "not_implemented"`, and `code: "HOBO_CLI_STUB"`.
The composed `hobo doctor --offline --json` command reports the selected local
backend and actionable setup guidance without contacting cloud providers. Use
`hobo --help` to discover the doctor command and other canonical verbs.

Yard desired-state delivery retains resources omitted from a declaration by
default; use `--mode complete` to remove them through the deployment gate.
Broker placement and budgeted hosting refuse an explicit `--mode` until their
execution paths can honor it. `hobo up
--what-if` and `hobo down --what-if` report changes without applying them and
require the current CD Set to have a converged observation. `--dry-run` and
`--preview` are aliases for `--what-if` on these two commands. Revision selectors
and rollback cannot be combined with `--what-if`; rollback restores the prior
Set exactly and cannot be combined with `--mode`.
An uncertain provider apply returns `needs-human` immediately and does not
route the resource to another provider while reconciliation is required.

Budgeted hosting plans require a trusted Yard binding before reading budget
evidence and reject target selectors that the hosting authority cannot verify.
`up --what-if` uses the same session selection as `up`, including an anonymous
session when `--anonymous` or `--temporary` is selected.

If a provider call may have changed infrastructure, `up` reports
`needs-human` and stops retries or routing to another provider until the
uncertain effect is reconciled. Any existing budget hold remains reserved.
`waiting` means the bounded convergence passes have not completed.

Subcommand flags: `deploy`, `incident` and `serve` subcommands declare their
own flags in `src/shell/subcommands.ts` (`DEPLOY_SUBCOMMANDS`,
`INCIDENT_SUBCOMMANDS`, `SERVE_SUBCOMMANDS`). Each is a typed value or switch;
the shell resolves the subcommand from the positional words (two words, then
one, then the verb's default) and accepts exactly the flags it declares,
parsed into `flags.subcommandOptions`. Any other flag is refused with the usual
`Unknown option` usage error; `deploy` and `incident` accept no other shell
flag beside the global ones. These verbs run without a Bindle in the working
directory. `@hobo/cli`'s `test/cd-cli-parity.test.ts` keeps the deploy table
equal to its CD subcommands, and `test/cd-md-examples.test.ts` runs every
`apps/cli/CD.md` example against the built binary.

`hobo ci` shows setup help. `hobo ci enable` (alias `connect`) connects a GitHub
repository; `list`/`ls`, `inspect`, `logs`, `grep`, and `rerun` operate on its
GitHub Actions runs through the GitHub REST API with installation tokens of
HoBo's GitHub App, minted from the owner's store session. `status` inspects
the relay connection. A sole Git remote is selected automatically; pass
`--remote <name>` to select among several. After connection, use `runs-on: hobo`
in an Actions workflow and push a commit. `hobo ci --help` also lists `hobo ci deploy` and its options: the composed product's verb for deploying the hosted relay to Vercel from a git ref (preview by default, `--dry-run` sends nothing); this package only owns its help text and passes its options through to the `ci` command untouched.

CI works in ordinary Git repositories without a Bindle. The shell handles output,
cwd and help flags;
the composed CI handler strictly parses its own setup options. TypeScript and
the shell dispatch contract tests pin this boundary; the existing envelope
protobuf/CUE contracts continue to describe the command output.

This package exposes `dispatchCommand` for MCP parity; the composed MCP binary
ships from `@hobo/cli` (`hobo-mcp`).

When a Yard uses continuous delivery, `hobo down` checks the deployment journal
against the Camp's physical resource inventory. An active resource recorded by a
direct deployment can share its name with a resource created by a different
Set. If the Camp lacks the original resource's physical ID, teardown exits with
`HOBO_TEARDOWN_UNVERIFIED` and lists the affected names in
`data.unverifiedResources`. The same result applies if the deployment journal
still records active resources after the Camp reports convergence. The owning
Yard can complete teardown and record each destruction. A repeated `down` on
an empty estate succeeds.

## Usage

Library consumers import from `@hobo/commands`. A caller that only needs the verb
catalogue and the argv parser imports `@hobo/commands/argv` (`CANONICAL_VERBS`,
`parseArgv`), which loads neither the commands nor the compiler.

For a local shell binary without the
composition root, run the built entry with Node (factories may return stubs
until runtimes are injected):

```bash
pnpm exec turbo run build --filter @hobo/commands
node packages/internal/core/commands/dist/bin/hobo.js --help
node packages/internal/core/commands/dist/bin/hobo.js new my-app -t starter.cli.api
```

Product composition (recommended for end-to-end local lane):

```bash
pnpm hobo --help          # root script: builds @hobo/cli on first use
# or: node apps/cli/dist/bin/hobo.js --help
```

**Pre-release:** `@hobo/*` is **not published to npm** as a stable external
install story yet. Prefer the monorepo workspace until publish hygiene lands.
The composed product provides persistent self-hosted local deployments and
explicitly selected live provider paths; see [`apps/cli/README.md`](../../../../apps/cli/README.md).

JSON helpers come from `@hobo/core/json`; the `JsonObject` and `JsonValue` types are imported from the `@hobo/core` root so the bundled CLI SDK declarations name each type once.

## Contracts

- `contracts/cli-command-path.pact.json` — shell ↔ command registry boundary
- `contracts/hobo-new-scaffold.pact.json` — scaffold boundary
- `../app-build/contracts/cli-componentize-boundary.pact.json` — build ↔ componentize boundary

[The application build engine](../app-build/README.md) owns build manifests,
artifact packaging and componentization. Its Protobuf and CUE contracts live
in `../app-build/data-models/`. The CLI parses arguments, renders errors and
hands the resulting artifacts to deployment. The patterns package validates
the generated starter files.

## Executable application generation

The command delegates generation, tree ownership and compiler work to
[@hobo/codegen](../codegen/README.md). The commands SDK keeps the same public
exports and bundles this private workspace.

`hobo codegen` selects the app's source of truth. Explicit
`.hobo/sources/zod/resources.json` metadata uses the recursive schema engine;
ordinary TypeScript applications use their `tsconfig.json` and compiler-resolved
module graph. Canonical `hobo new` projects combine catalog seed regeneration
with the compiler-backed app imprint. Customized starter metadata follows the
actual TypeScript app rather than requiring a fixture-shaped JSON migration.
`hobo stub` and the build freshness gate select the same engine.
The compiler itself loads on first use: modules import TypeScript's types only and reach the API through `typescript` from `../codegen/src/lazy-typescript.ts`, the shared declaration cache is created on first compile, and esbuild is imported only when a build or bundle runs, so commands that never compile anything (including `--help`) do not pay for loading either. The SDK bundle points `ts-autocode-grounding`'s own TypeScript import at the same lazy module.

### TypeScript app imprints and native builds

Compiler-backed imprints preserve imported and nested types, generics,
overloads, class constructors/methods, namespaces and reexports through
`typeof import` bindings. Runtime modules are bundled with the original
TypeScript configuration, including `paths`/`baseUrl` and workspace-local
imports. Generation checks source diagnostics and bundles code without
executing application modules.

The imprint manifest hashes raw bytes for compiler and bundler inputs, including
JSON, binary assets, authored declarations, package metadata and extended
TypeScript configuration. Packaged HTTP deployment checks every remaining input,
including workspace sources, before loading the build. Removing source files
for distribution is supported; changing an available input requires rebuilding.
External input verification stays within the workspace declared by authored
package or pnpm metadata and rejects paths or symlinks escaping that boundary.

Entrypoints come from explicit engine options, package entry/export metadata,
conventional app/index files, or compiler dependency graph roots (including
cycles). Dependencies stay behind their authored exports and lazy imports;
importing the generated client does not eagerly initialize dynamic-only modules.

Generated `app.ts`, `bindings.ts`, trainable registrations and runtime assets
live under `src/_generated/app-imprint`; their manifest lives under
`.hobo/generated/app-imprint`. These narrow ownership boundaries preserve
neighboring generated models. Ambient trainables compose the existing grounding
registrations; `trainableMappings` links erased source declarations to actual
async calls in `app.trainables`. An exported local runtime declaration with no
implementation or executable registration fails generation rather than
producing a missing runtime export.

```bash
hobo codegen
hobo codegen --check
hobo stub --check
hobo build
```

For an app imprint without explicit service declarations, the auto build target
packages a real Node app at `.hobo/build/node-app/app.mjs`, together with its
runtime chunks and assets. Its manifest records hashes for every packaged
file. Standard Node can import `createAppClient()` / `getAppModule(path)` and
call the original application exports; no TypeScript loader or original source
tree is required. Explicit service declarations retain their component/container
build path. An explicit wasm/container request never silently returns Node
output. Build refuses stale codegen and preserves previous output on that
refusal. `packageTypeScriptAppArtifacts` also packages runtime assets beside a
separately compiled imprint client.

The product loader adapts a declared app's exported `api.run` or fetch handler
to the existing Bindle HTTP port. When source is unavailable, it can load the
packaged app after verifying the manifest's artifact hashes and any remaining
source hashes. `hobo up` serves that application persistently; `hobo down`
closes it.

### Nested schema APIs

The metadata engine reads the configured WIT/resource/scope/Bindle sources
(`../codegen/src/types.ts`). Resource schemas support nested objects and arrays,
optional and nullable values, literal/enum values, tuples, records, unions,
intersections, exclusive variants, and references including recursive resource
and named definition graphs. Parsing produces the recursive generated
`CodegenFieldSchema` Protobuf record. Sparse arrays and tuples are rejected before
durable writes, so JSON serialization cannot turn missing elements into invalid
stored values. Unknown schema kinds fail with a source
error instead of becoming an untyped field. WIT marker checks in this metadata
path identify its package/world; the componentizer owns actual WIT/component
compilation.

The generated `api-tree.ts`, `hooks.ts`, `steps.ts`, `workflows.ts` and
`resource-runtime.ts` are implementations. Bindings and provider-option types
represent the same parsed model. The generated runtime accepts the application's
existing core EventStore, writes version-checked resource facts, rebuilds
projections, maintains snapshots, and delivers real subscriptions. Its workflow
adapter uses the existing runtime workflow engine, claims a fresh run before
execution, and resumes committed steps after reopening the durable store.
Retrying a terminal run returns its recorded result without executing it again.

```ts
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import {
  api, createGeneratedRuntime, configureGeneratedRuntime,
} from "./src/_generated/api-tree.js";

const store = createRuntimeLocalEventStore({ dataDir: ".hobo/data" });
const runtime = createGeneratedRuntime({ store, tenant: "local", project: "shop" });
const unconfigure = configureGeneratedRuntime(runtime);
// Use api.resources.<declared-name>.query/get/put/remove/subscribe.
// The host owns its EventStore and authenticated actor/tenant context.
unconfigure();
runtime.close();
store.close();
```

Generated apps using this runtime install `@hobo/core`, the configured runtime
package (default `@hobo/runtime-core`, including its `/replay` export), and the store
adapter they instantiate (for the example, `@hobo/runtime-local`). No hosted
broker or relay is needed. Query/subscription hooks call the configured API;
`registerStep` installs executable implementations with schema-checked inputs
and outputs; `registerWorkflow` accepts an implementation or an ordered step
pipeline. Missing implementations throw before producing a successful result.

### Verification and contracts

The CLI and HOBO Vitest configurations load the installed TypeScript compiler
through Node. Native compilation, packaged-app execution and existing test
deadlines remain enforced without transforming the compiler's internals in Vite.
Compiler/process acceptance runs one isolated test file at a time to fit bounded
runners; concurrent-writer and provider race checks still run inside their owning
tests.

The tests execute the product paths, not only emitted string comparisons:

- `../codegen/test/typescript-project-codegen.test.ts`: imported/nested/generic types,
  classes, overloaded functions, native packaged aliases and assets, virtual
  seed repair, and real grounding artifact application.
- `typescript-cli-integration.test.ts`: a plain tsconfig project through
  codegen, check, stub and build freshness selection.
- `starter-end-to-end.test.ts`: all four starters through scaffold, codegen,
  build and actual handler execution in plain Node.
- `dev-verb.test.ts`: `hobo dev` boot and serve. HoBo CI's cold dev loop runs
  it offline through `pnpm --filter @hobo/commands` after building this
  package's dependencies.
- `apps/cli/test/starter-deployment-end-to-end.test.ts`: all four starters
  through actual product deployment, HTTP requests and teardown after source
  removal.
- `../codegen/test/generated-runtime-execution.test.ts`: strict compilation of all generated
  code, nested CRUD, subscriptions, typed steps, durable workflow resume and
  tenant isolation against a real SQLite store.
- `../codegen/test/nested-schema-execution.test.ts` / `../codegen/test/codegen-schema-contract.test.ts`:
  executable recursive validation, positive/negative Protobuf/CUE fixtures,
  exclusive variants, literals and closed objects.
- `../codegen/test/codegen-tree-safety.test.ts`: path/ownership/symlink refusal, transactional
  rollback, concurrent-writer exclusion, SIGKILL recovery and exact binary-byte
  preservation. The persistent `.hobo-codegen.lock` SQLite file uses an OS-released
  transaction lock; interrupted filesystem swaps are restored from the staged
  recovery journal before a later codegen, build or freshness check proceeds.

`../codegen/data-models/project_codegen.proto` and CUE define schema, artifact and generated
resource event payloads. `../app-build/data-models/build_manifest.proto` / CUE include actual Node app
artifacts. The event-family registry names generated mutations. CLI boundary
contracts, compiler tests and real execution tests protect these paths together.

## Teardown handoff

When `hobo down --json` cannot verify completion, the result includes a
`data.handoff` for the deployment operator with the limitation, missing
evidence, and next action. Support can share that object without exporting
the raw deployment progress. A verified teardown has no handoff.

## Review a source before building

`runSourceInspection` from `@hobo/commands/inspect-source` renders the same CLI envelope
as other commands. It accepts `inspect source` for a local checkout without
requiring an existing project, login or Yard. Its help is generated with the
same example the shell test loads as `hobo.import.json`. Run
`hobo inspect source --help` to see the import precedence and how to correct
an invalid port. Use `--json` for setting origins, missing fields and plan
digests. An incomplete result has a nonzero exit code and no build request.

The command passes settings through the app-loader CUE parser and uses the
existing CLI result contract. It does not add a wire verb or a remote PACT.
Only allowlisted settings are supported. The source pin covers detected
build inputs. Folder reviews withhold the build request until a trusted builder verifies and pins the full source revision.
