# @hobo/iac-alchemy

The SDK release stages this adapter as `@hobo-labs/platform-sdk/provisioning/alchemy`. Examples below
use the workspace name `@hobo/iac-alchemy`; external consumers use the
corresponding `@hobo-labs/platform-sdk/provisioning/alchemy` entrypoints after a release is published.

The [mapper contracts](../alchemy-contracts/README.md) own the primitive
interfaces, error constructor, source registry and existing connections.
The corresponding SDK entry points here forward to that implementation.
Use `/mapper-support` for Yard helpers and `/adapter-support` when inspecting
an execution plan.

Alchemy Domain models for identity, CI, CD, stations and financial routing, and their Alchemy-specific hosts, are exposed through this optional provider. The provider also owns the Alchemy SQLite domain platform. Core packages remain independent of Alchemy; the repository boundary test checks direct references and transitive workspace production dependencies.

This optional IaC adapter uses the external `alchemy` 2.0 beta.88 library. The
host supplies an Alchemy stack, runtime layer, runtime directory, target scope
and an injected financial port to `createAlchemyIacProvider`. It implements the
`IacProvider` preview, apply, destroy and refresh port. Financial policy uses
injected ports; this adapter owns the Alchemy stack integration.
Each configured stack supplies its own provider layers; `runtimeLayer` supplies
the Alchemist services. A conditional choice between stacks with different
provider requirements can use a union of those requirement types.
AWS mappings, runtime adapters and their Alchemy AWS dependencies live in
[`@hobo/yard-aws`](../../cloud/aws-yard/README.md). Rivet mappings, actor
runtimes and the Rivet CD, CI and identity hosts live in
[`@hobo/iac-alchemy-rivet`](../alchemy-rivet/README.md), which owns the
`@alchemy.run/rivet` and `rivetkit` dependencies.
Install the peers for the targets your application uses.

With Alchemy beta.88's AWS or Cloudflare packages, TypeScript consumers using
`moduleResolution: "NodeNext"` need `skipLibCheck: true`: those packages'
published declarations reference unavailable source files or cloud ambient
types. This skips checking declaration files from dependencies; your own source
is still typechecked. The staged SDK acceptance test checks a consumer under
this configuration.

Provider packages share three helper entry points. `@hobo/iac-alchemy/adapter-support`
serves deploy-time mappers. `@hobo/iac-alchemy/node-runtime-boundary` serves code that
runs in a Node runtime, such as AWS Lambda handlers, and imports only `node:util`.
`@hobo/iac-alchemy/worker-boundary` has no imports and serves Cloudflare Worker
modules. Import the narrowest one a module needs so that bundled runtimes do not
include the deploy-time adapter.
`describeCloudflarePrimitiveSupport(catalog, mappers)` reports the
selected Cloudflare mapper operations and limitations, including the opt-in
bounded Worker KV and R2 adapters. Unsupported operations remain explicit in
the selected report. Its default describes the base mappers.
Cloudflare mappings, the Worker runtime and their Alchemy Cloudflare dependency
live in [`@hobo/yard-cloudflare`](../../cloud/cloudflare-yard/README.md).
The Git integration's R2 blob store still needs the optional
`@alchemy.run/cloudflare` beta.88 peer.
The finite `model/IacGrant.tla` model checks grant epoch non-reuse, ownership,
route revocation and delayed provider effects across retirement, including
A→B→A permissions. It assumes a trusted host authenticates exclusive scope,
fences routes and any still-running provider effects, and verifies migration;
the model does not prove that the host, platform or provider enforces these
guarantees. It assumes a single durable atomic registry shared across processes
and credentials, with no resource aliases or alternate access paths; it does
not model registry crash or replay. Retirement intent alone does not close a
proxy route: old requests remain possible until its route is fenced. The
abstraction covers one resource, two
permission choices and two ownership incarnations. It checks three grant
epochs with one request for A→B→A and, separately, two epochs with two
concurrent requests for draining; it makes no liveness claim. From the
repository root, run the model runner, which checks the models with tla-next
through `scripts/lib/model-check.mts` and needs no JVM:

```sh
node --experimental-strip-types scripts/checks/iac-models.ts
```

Alchemy namespaces can separate multiple mapped Cloudflare Bindles in one
stack. Include their resulting FQNs in the admitted target and source
requirements, and migrate existing durable state before changing a namespace.
The host must also verify the actual Cloudflare account and physical namespace,
bucket and queue identities: generated names or different stack names alone do
not establish that a resource cannot be shared or adopted.
For a Vite web application, `b.web(cloudflareViteApp("apps/site"))` uses
Alchemy's Cloudflare Website.Vite component with that project-relative root.
Disable session replay explicitly; Vite resource dependencies and other web
frameworks are not currently supported. Every executable mapping requires a
host-owned `sourceFence`; its digest must match the target's source digest, and
its proof and environment digest must match the composite guard. The guard's
`sourceRequirements` must name every executable resource and source path.
The host must authenticate the complete transitive source graph, module cache,
build toolchain and exact upload, and keep them fenced from planning until the
provider completes. The callbacks attest a host-enforced guarantee; they do not
make a mutable filesystem or module cache immutable. The fence object must use
own data properties; accessor-backed or malformed authorities are rejected.
For source deletion, the host must compute `hashAlchemyPriorState` from its
independently authenticated durable record and compare it with the reported
prior-state digest. The state must be complete, stable, and inspectable without
unresolved references. Revocation after a provider effect retains the budget
hold as uncertain.
The root integration test builds its HoBo host dependencies before running, so
it can exercise the adapter from a clean checkout.
Tests that run the emitted Rivet adapters in a fresh Node realm
import this package's `dist/`, which the `test` task's `build` dependency (or
the `pretest` build check) produces; they never recompile `src/` themselves. One
`tsc -p tsconfig.json` of the whole package used about 2.4 GB of heap (measured
with `--extendedDiagnostics`) before the AWS mappers moved out, above the 2 GB
cap of the 2-vCPU CI test shards, and five test files each ran one. Run
`pnpm --filter @hobo/iac-alchemy build` before invoking these files directly with
`vitest run`.
Build, typecheck and the pretest type checks use the workspace-pinned
`tsrs`. The no-emit checks keep the separate domain, yard, capability, secret
and model projects and their negative type assertions. Recheck their file
lists and diagnostics when updating the compiler. The two production projects
retain the original partition and the historical tsc heap measurements below.
`tsconfig.build.json` (the non-domain modules, about 1.3 GB of heap) and
`tsconfig.domain-build.json` (`src/domain` and `src/host`, about 0.6 GB).
Together they emit the same `dist/` files as `tsconfig.json`. The AWS mappers
moved to `@hobo/yard-aws`, which builds them separately (about 1.3 GB). Keep
each project under roughly 1.8 GB (`tsc --extendedDiagnostics` reports
`Memory used`); split a project again before it approaches the 2.3 GB CI cap.
The build-partition test checks that the three project file sets cover every
adapter source in the full TypeScript project.
The root integration test also checks that a cloud resource actor's durable
apply and destroy generations reach the Rivet adapter's trusted route resolver
unchanged. The fixture supplies a host classification and a priced settlement
verifier that refuses every claim, so its budget holds never settle.
Its stub RunnerPool provider does not read, build or upload `main`, so the
fixture's empty source classification applies only to that stub. A production
RunnerPool that builds source must list its complete source requirements and
use an independently attested source claim; it cannot use the empty
classification.

`mapBindleToAlchemy` accepts a HoBo bindle structurally and a provider-owned
mapping for each declared primitive. The caller must also assess bindle-wide
requirements, including required and preferred capabilities, runtimes, and
labels; an unsupported, invalid, or failed assessment prevents mapping.
Mappings declare their Alchemy resource
types, supported operations and annotations, and whether they bind application
entrypoints. The adapter processes dependencies first, supplies their Alchemy
resources and the original entrypoint to the mapper, and rejects missing
mappings, unbound dependencies, unsupported permissions or annotations, and
cycles. The dependency kinds recorded on each declaration must agree with the
graph, including dependencies omitted from the returned bindle.
A provider may map a primitive to an Alchemy binding descriptor rather than a
standalone resource. Such a mapper declares its `bindingTypes`, returns the
descriptor and an attachment function, and names its bound dependencies. The
adapter supplies binding descriptors only to declared dependents and requires
each descriptor to attach exactly once to each chosen owner without creating
unreported resources or bindings. An unattached descriptor fails mapping.
`describeAlchemyPrimitiveSupport` reports binding types separately from resource
types. The host must still verify the native binding's financial coverage before
pricing or admission; a mapped descriptor is not a price.
The bounded `BindingOwnership` model covers two descriptors and two owners,
including missing, extra, shared and wrong-owner attachments under host-fenced
callback assumptions. It does not prove the implementation or callback behavior.
The attachment checks compare the identity and order of existing binding entries;
they do not detect mutation inside an existing entry or descriptor. Hosts must
trust and fence mapper callbacks and prevent concurrent mutation while mapping.

Mapping runs inside an Alchemy stack and rejects resource or action FQNs owned
outside the current Bindle with `BINDLE_IDENTITY_COLLISION`. Existing names stay
unchanged. Distinct Alchemy namespaces can separate supported mappings, but
changing one changes durable resource identity and requires a migration.
The trusted host must prevent later raw Alchemy declarations from reusing a
mapped FQN: Alchemy can silently return the registered object outside the
mapping scope. Across stacks the host must independently verify state ownership
and actual physical provider-resource isolation; distinct stack names alone do
not establish that resources cannot be shared or adopted.

Requirements, declarations, annotations and edges must be bounded, acyclic data;
the mapper copies and freezes them before invoking provider callbacks. Invalid,
accessor-backed or oversized data is rejected. The host remains responsible for
attesting callback code and captured state.
An optional `validateGraph` callback receives the complete immutable declaration
graph and dependency names before any mapper registers resources. It must return
synchronously; rejection or an asynchronous result stops the mapping. Graph
validators do not receive application entrypoints.
Only explicit registry entries count as mappings. Connector declarations are
rejected until their authorization and runtime bindings can be mapped.
`describeAlchemyPrimitiveSupport` reports supported, partial and
unsupported entries for a supplied primitive catalog, including the declared
entrypoint and annotation support.

These mappings are supplied by the provider or developer: the adapter does not
claim that every HoBo primitive has an equivalent in every Alchemy provider.
The mapper is responsible for actually implementing the declared operations,
application logic and bindings. The provider's requirement assessment and
mapping declarations are not a conformance proof.
Alchemy components that generate stack actions or executable plan values remain
subject to the plan-inspection restrictions below.

For a guardrail, product experiment or WASI component implemented by your
host, register a native Alchemy resource with a distinct type and a pinned
implementation digest. The host supplies the Alchemy provider lifecycle.

```ts
import { hostedAlchemyPrimitive } from "@hobo-labs/platform-sdk/provisioning/alchemy/hosted-primitive";
import * as Provider from "alchemy/Provider";

const trial = hostedAlchemyPrimitive("experiment", "Shop.Trial", {
  revision: host.experimentDigest,
  operations: ["assign", "expose"],
  verify: host.verifyTrial,
});
const providers = Provider.succeed(trial.resource, host.trialLifecycle);
const mapped = mapBindleToAlchemy(app, { experiment: trial.mapping }, {
  assessRequirements: host.assessRequirements,
});
```

Include `providers` in the stack. The example permits assignment and exposure.
Requests for analysis fail before registration. Use `guardrail` with `check`
or `wasm-component` with an empty operation list for the other resource types.
The component host verifies the source, WIT world, endpoints and any session
replay configuration. Each mapper is partial and accepts leaf resources only.
A consuming mapper can bind the Alchemy output returned by
`trial.endpoint(resource, bindleName, declaration)` to its application.

The host must synchronously verify the entire frozen claim against the pinned
implementation. Use `hostedPrimitiveDigest(claim)` to look up the exact verified
claim by the provider's `declarationDigest`. Recheck ownership and revision in
the lifecycle before applying changes. Source configuration stays out of the
resource props. Object key order is immaterial to the digest. Array order
is significant. The TypeScript lifecycle test in `test/hosted-primitive.test.ts`
checks the provider contract against the hosted primitive Protobuf and CUE
fixture. The provider returns a non-secret endpoint. Inventory the
resource under the actual hosting provider and supply pricing or an explicit
unpriced policy separately. Installing a mapping supplies no price.

An existing external service can be declared with `b.external(...)` and
represented by an Alchemy resource through `existingExternalConnection` from
`@hobo/iac-alchemy/existing-connection`:

```ts
const connection = existingExternalConnection("Partner.Connection", {
  check: host.checkConnection,
  timeoutMs: 5000,
  verify: (claim) => host.verifyExternalConnection(claim),
});
const mapped = mapBindleToAlchemy(app, { external: connection.mapping }, {
  assessRequirements: host.assessRequirements,
});
// Add connection.providers() to the Alchemy provider layer for the stack.
```

For multiple external declarations, use distinct Alchemy resource types and
compose their mappings by declaration name. Merge each provider layer into the
stack; an unlisted declaration or duplicate name or resource type is rejected.
The `ExternalComposition` model checks two mapper slots, three declaration
names, and two resource types. It covers duplicate names and types, mapping
provenance, missing declarations, and per-connection verification. Host
verification is abstracted as a Boolean; the model does not prove provider
behavior or the TypeScript implementation.

```ts
const external = composeExternalConnections([
  { name: "customers", mapping: customerConnection.mapping },
  { name: "payments", mapping: paymentConnection.mapping },
]);
const mapped = mapBindleToAlchemy(app, { external }, {
  assessRequirements: host.assessRequirements,
});
const providers = Layer.merge(customerConnection.providers(), paymentConnection.providers());
```

Create one mapper for each external declaration. The synchronous verifier
receives the exact Bindle name, resource name, Alchemy type and frozen connection
metadata; it must bind those values to the actual connection and be safe to call
before and after the bounded check. A rejected, asynchronous or throwing
verification and a failed or timed-out check report an unavailable connection.
Alchemy planning and refresh read cached state without probing the service. A
`reachable` output records the last successful reconciliation check; it does not
guarantee current availability. The resource persists only reachability, not connection metadata. The host
remains responsible for the connection, its runtime binding and a complete
pricing model; an absent pricing model requires explicit unpriced routing. A
synchronous verifier cannot be preempted while it blocks the event loop, and a
timeout requests interruption but cannot guarantee cancellation of external work.
Only one check
per mapper may run at a time; retries fail until an outstanding check finishes.
A check that never finishes therefore keeps that mapper unavailable.

The bounded `ExistingExternal` model checks two configurations and the mapping,
dispatch, disclosure and check decisions. It abstracts the host verifier and
provider behavior and does not prove the TypeScript implementation. The
`ExternalCheckCapacity` model separately checks the single outstanding check
slot across dispatch, timeout and completion; it abstracts the effect runtime.
`ExternalAdmission` checks a bounded budget or explicitly authorized unpriced
decision before a check, assuming the host and admission authority act as modeled.

Create a target with `alchemyTarget({ targetId, tenantId, stackName, stage,
programResourceId, sourceDigest, inventoryEvidenceRef, resources })`. Each
resource scope names its Alchemy FQN and resource type plus its underlying
provider, account and product. Every planned resource must be present exactly
once. Target construction rejects sparse or decorated resource arrays,
accessors, proxies, unknown fields and unknown protobuf wire fields before
protobuf conversion; at most 256 resource scopes are accepted. JavaScript
cannot bound the engine's own-key enumeration for an already oversized object,
so the host must bound serialized input before materializing it in-process.
The source digest and inventory evidence are host claims: the trusted
host must verify them and execute stack code with appropriately scoped
credentials in its sandbox. Planning runs the supplied stack program, so the
adapter cannot make untrusted program code safe by inspecting the resulting
plan.

Program identity and any desired `resource` declaration are snapshotted before
planning or admission. `captureAlchemyProgram` returns a frozen bounded copy
and a digest that distinguishes an absent declaration from a present one.
An own `resource` or `operationGeneration` field set to `undefined` is treated
as absent; null, accessors and malformed values are rejected.
Declarations are limited to 16,384 values, 32 nesting levels, 1,024 array
elements, 256 properties per object, 4,096 characters per string and 1 MiB of
total text; proxies, getters, sparse or decorated arrays and unknown program
fields are rejected. The host must enforce the serialized-size limit before
materializing a program as an in-process object. This layer refuses
programs with a desired declaration until a trusted host authority can bind that
declaration to the configured stack. A durable operation generation, when
present, is part of preview and execution identity.

Alchemy beta.88 encodes `/` as `__` in local and bucket state keys, so the
adapter accepts only portable alphanumeric, dot, hyphen and underscore FQN
segments whose complete FQN round-trips through that encoding. Stack and stage
must be single portable path segments. The host authenticates the mapping from
the logical program name, including names containing `/`, to the physical stack
and its exclusive state owner. Case-insensitive resource-key collisions in one
target are rejected. After a stack has been evaluated, the adapter checks its
compiled state service for plan, destroy and drift; a stored row whose own FQN
differs from its key,
an unsafe rename, or an unavailable/inconsistent scan stops execution. FQNs and scope segments
are limited to 200 ASCII characters; a scan accepts at most 1,024 stored rows,
each stored row may reference at most 1,024 downstream FQNs, and replacement
history is limited to 64 rows. Exceeding a bound fails closed. A
post-admission failure retains the reservation for reconciliation. Existing
unsafe state requires a host-controlled, independently verified migration;
state already overwritten by an earlier collision cannot be reconstructed by
this check.

Alchemy beta.88 evaluates the supplied stack program using its original state
layer before the adapter can wrap the compiled services. That program can use
`State` directly, including writing to another stack or deleting a stage during
preview, and it can perform arbitrary other effects. The host must run only
independently authenticated stack code in a sandbox that prevents any
pre-admission state mutation and isolates all credentials and resources. A
successful ownership callback alone does not provide that sandbox. The adapter
cannot enforce these requirements by wrapping the returned stack. For compiled
state operations it restricts access to the exact authorized stack and stage;
cross-stack `Output.stackRef`, unrestricted listings and state migration are
unsupported. Perform migrations separately under independently verified host
control. State identity fields are snapshotted for guarded writes, but provider
properties, attributes and other nonidentity values may still be shared by
reference. The host must fence those values, the plan and its capabilities
against concurrent mutation throughout the operation.

`assessBindingFinancialInventory` checks that each observed binding has one
verified financial-coverage declaration. A binding can be covered by its owner
or represented by a separate pricing subject. `coverage-complete` means only
that the declarations match; it does not mean the subjects are priced or that a
budget was evaluated. Provider plan inspection uses this check for every native
binding and adds verified separate subjects to the financial plan. Hosts must not
treat coverage as financial admission.
The `BindingFinancialCoverage` model uses two binding identities and abstracts
host verification and quote availability; it does not prove the TypeScript or
the host's pricing claims. `BindingFinancialRecheck` separately models bounded
admission and explicit unpriced admission, revocation before the final state
scan, changed plan and subject identities, and a retained hold after an uncertain
completion. It assumes the host fences authority and state between verification
and provider start; it does not prove the implementation or host evidence.

For a self-hosted Rivet application, use the provider, account and product
that cover the compute and storage. The Alchemy resource type identifies the
runtime declaration. It does not select a billing provider or a rate card.
The `host` values below are application-supplied configuration and verified
authorities, not services created by the adapter:

```ts
import { createIacFinancialServices } from "@hobo/economics-broker";
import { alchemyTarget, createAlchemyIacProvider } from "@hobo/iac-alchemy";

const target = alchemyTarget({
  targetId: "rivet-prod",
  tenantId: host.tenantId,
  stackName: "App",
  stage: "prod",
  programResourceId: "app",
  sourceDigest: host.sourceDigest,
  inventoryEvidenceRef: host.inventoryEvidenceRef,
  resources: [{
    resourceId: "events",
    resourceType: "Rivet.DurableObject",
    providerId: host.computeProviderId,
    providerAccountRef: host.computeAccountRef,
    productId: host.computeProductId,
  }],
});

const financial = createIacFinancialServices({
  ...host.financialAuthorities,
  pricing: {
    modelId: "hosting-contract",
    revision: "1",
    scenario: host.hostingQuoteScenario,
    bindings: [{ resourceId: "events", candidateIndex: 0 }],
  },
  destroyPricing: host.hostingDestroyPricing,
});

const provider = createAlchemyIacProvider({
  ...host.providerOptions,
  stack: host.alchemyStack,
  target,
  financial,
});
await provider.preview(host.program);
const assessment = await provider.assessPricing(host.program);
const providerCoverage = assessment.providerCoverage.providers;
const budgetBeforeAdmission = assessment.budget;
if (assessment.admissionPath.kind !== "bounded-budget") {
  throw new Error(`No bounded budget route: ${assessment.admissionPath.kind}`);
}
const outcome = await provider.applyWithAdmission(host.program, host.persistedRequestId);
const budgetAtAdmission = outcome.admission.budget;
```

The coverage report identifies each provider as quoted, unavailable, incomplete,
or unverified, and identifies the source of a quoted model. In this example,
`budgetBeforeAdmission` says no budget was evaluated or reserved. The
`bounded-budget` path requires evaluation; `budgetAtAdmission` reports the
actual evaluation and held reservation after admission. The quote scenario
must cover the declared inventory and its candidate indexes.
The host must independently verify the scope and liability of its estimate.
The host persists the request ID and reuses it for retries of the same
operation. Reconcile an uncertain route and any issued admission before
attempting another provider effect.
When passing a reviewed selection to `applyWithAdmission`, set `kind: "priced"`
alongside its target, inventory, model, and quote hashes. An explicitly
unpriced selection uses `kind: "unpriced"` with its target and inventory hash.
An expectation without a kind is rejected before admission.
The bounded `IacFinancialExpectation` model checks the mode, reviewed identity,
and authorization invariants when the supplied selection or current pricing
changes. Its identity abstracts the target and digest fields together; it does
not prove the implementation or validate external policy evidence.
Destroy has its own price scenario; an apply quote is not assumed to cover it.
To use an unpriced target, omit the pricing models and configure the broker's
explicit unpriced policy and exposure authority. Admission otherwise refuses
the operation. An authorized unpriced admission bypasses budget evaluation and
holds unbounded exposure: on that ledger, bounded admissions are refused until
the exposure is reconciled, and unpriced admission is refused while a bounded
reservation is active. Multiple authorized unpriced operations may hold
exposure concurrently, subject to authority limits; bounded admission remains
closed until every active unpriced exposure on the ledger is reconciled. A
quoted assessment reports budget as not evaluated;
financial admission checks the budget and creates the appropriate hold.
An explicit zero quote remains priced: routing can rank it, and admission still
evaluates the budget and holds the host-attested maximum liability. That hold
may be zero when the verified maximum is zero; it is not unbounded exposure.
A zero estimate alone does not establish a zero maximum liability.

`mapBindleToAlchemy` accepts provider-owned primitive mappers and assesses the
Bindle's requirements, operations, annotations, dependencies and entrypoints.
It refuses missing mappings and unbound dependencies.
Mappers may supply `buildAfter` to order resource registration after other
declared primitives. This ordering does not add an application dependency or
an Alchemy plan edge: the mapper must bind every declared dependency and create
any required native resource dependency itself. Invalid names, duplicate names,
asynchronous results and cycles are rejected before resources are built.
The bounded `BuildPrecedence` model checks a three-resource ordering; it does
not prove the callback, mapper, or Alchemy implementation.
During each mapper build, the adapter rejects changes to existing stack
resources or actions and registrations that bypass its ownership accounting.
Bindings may only be added to inventoried resources, and previously registered
bindings cannot be removed or replaced during a build. The preservation check
compares binding identities, not mutable fields within them; the host must also
fence binding contents against mutation while planning and executing.
It also rejects concurrent changes by another stack writer during that build;
hosts must serialize stack mutation. These checks observe completed builds, so
the host must prevent deferred or transient out-of-band mutations as well.
The bounded `StackInventory` model checks rejected unreported registrations
and removal of existing resources, assuming completed changes remain visible;
it does not prove the mapper or host implementation.
`StackBindings` checks binding ownership and preservation in a bounded model.
When two declarations share one Alchemy resource, a mapper can set
`sharedDependency` to a declared dependency's name and return that dependency's
exact primary resource. It must return no additional resources, actions or
bindings. A mapper that validates the complete graph can instead use
`sharedPrimitive` to reuse an already mapped primitive without claiming a
dependency edge; it must return that primitive's exact primary resource and no
additional resources, actions or bindings. The shared resource appears once
in the mapped inventory; the mapper and host remain responsible for proving the
application binding and for accounting for all usage of that resource.
The bounded `SharedMapping` model treats graph validation as a trusted,
synchronous decision; it does not prove a provider's validator or code.
`describeAlchemyPrimitiveSupport` reports the supplied mappers' operational
coverage; it does not authenticate them, price their resources, or authorize
routing. Hosts must attest the mapping and its execution environment.

`target.stackName` is the physical Alchemy stack name and must match the
configured `Stack`; `program.stackName` is an opaque HoBo logical identifier
and may contain `/`. They need not be equal. The adapter requires
`stateOwnership` with a stable `backendRef`, an `ownershipEpoch` and a trusted
`verify` callback. Before planning, before provider effects and after provider
completion, the host must authenticate the exact tenant, logical program and
declared state backend, physical stack, stage and ownership epoch. It must also
authenticate the bounded desired resource declaration and its digest against
the target's actual stack and source, or explicitly authorize its absence for
a direct stack invocation. The plan digest binds these identities and the
declaration and operation generation; changing them cannot reuse an earlier
assessment or admission. An assessment without a generation is distinct from
every generated operation. Obtain a fresh pricing assessment and routing
expectation for each generation.
The host must verify that `backendRef` identifies the actual configured state
store; a caller-provided reference or a callback that merely returns `true` is
not evidence of ownership.

The host must isolate and authenticate the actual state store and its writers,
including a durable registry of stack and stage ownership. Use
`alchemyStateScopeKey(stackName, stage)` as the case-folded registry key: for
example, `Demo/Production` and `demo/production` are the same key. Two distinct
logical scopes must never share that key in the same physical store, even if
the current filesystem happens to be case-sensitive. The host must maintain the
store's lease or equivalent exclusive fencing before every public provider call,
including preview, pricing assessment and refresh. Hold it through the actual
completion of all work, including work that continues after a timeout, and
release it only then. Checking a registry at each callback alone cannot establish
continuous exclusivity. The adapter's checks do not repair a compromised or
concurrently modified store. Stable ownership identifies the logical scope;
the host must independently authorize each new declaration and operation
generation without treating an old declaration as permanent ownership.
The verifier must refuse an unrecognized existing scope or changed owner until
the host independently verifies and records a migration with a new ownership
epoch. Choosing a different physical name does not migrate existing state.
The scoped plan digest differs from pre-ownership adapter plans. Reconcile any
unfinished earlier admission or provider operation before switching to this
binding; the adapter does not silently reuse or migrate an older receipt.

The host can construct that port with `@hobo/economics-broker`'s
`createIacFinancialServices`. Pricing is optional in its options. Without it,
`assessPricing(program)` returns explicit unavailable pricing. The broker
refuses apply by default; a trusted policy may instead explicitly authorize an
unbounded exposure, reported as a budget bypass with a durable hold. An
unpriced target has no cost rank. To enable financial routing, pass
`pricing: { modelId, revision, scenario, bindings }` when constructing the
financial services. Pass the resulting port to the adapter as `financial`.
`scenario` is an `@hobo/economics-pricing` `QuoteScenario` with complete,
current financial state and explicit workload measurements; each binding is
`{ resourceId, candidateIndex }`. All resources are rated jointly. The model
is an estimate supplied by the developer, not proof of a maximum charge.

`assessPricing` returns the plan-bound inventory, pricing state and quote for
`@hobo/economics-dispatcher`'s `rankIacTargets`. Ranking reports that it has not checked
a budget. `executeRankedIacTargets` can invoke each adapter's
`applyWithAdmission(program, requestId, expected, permit)` in ranked order,
sharing one durable admission request across the route. It advances only after a
definitive denial without a reservation. Alternatively, call `apply` on a
chosen target directly.
For a policy-authorized unpriced target, `executeUnpricedIacTarget` takes the
explicitly selected inventory and unavailable pricing, then forwards its
reviewed expectation and permit to `applyWithAdmission` without a cost rank.
The adapter replans, refuses changes, obtains host-issued liability evidence,
and requests admission before applying the exact plan under Alchemy's state
lease. Financial services include a durable budget authority, a trusted clock,
`issueLiability`, `verifyLiability` and policy `authorize` callbacks. The
adapter only knows the injected port; the broker supplies its implementation.
Financial receipt parsing accepts the broker's explicit entitlement kinds,
compares claims by kind, bucket and unit, and refuses a claim without a kind.
Evidence must be independently verified and bound to every target account,
the operation (`deploy` or `destroy`) and the quote horizon. Liability callbacks
receive the operation in the inventory. A model or its author cannot supply its own trusted bound merely
by declaring a price.

For example, after constructing the stack, target, scenario and trusted host
callbacks:

```ts
const financial = createIacFinancialServices({
  authority, now, issueLiability, verifyLiability, authorize,
  pricing: {
    modelId: "contract-2026", revision: "1", scenario,
    bindings: [{ resourceId: "service", candidateIndex: 0 }],
  },
});
const route = createDirectRoutePort({
  authority: routeAuthority,
  hashInventory: (plan: IacFinancialPlan) => {
    const hash = financial.assess(plan).inventoryHash;
    if (!hash) throw new Error("invalid target inventory");
    return hash;
  },
});
// The trusted host authenticates these facts against its durable operation journal.
const resolveRoute = async (context: IacRouteContext) =>
  host.resolveIacOperation(context);
const stateOwnership = {
  backendRef: "state:production", ownershipEpoch: "ownership:epoch-1",
  verify: (context: AlchemyStateOwnershipCheck) =>
    host.verifyAndFenceAlchemyStateOwnership(context),
};
const provider = createAlchemyIacProvider({
  stack, target, runtimeLayer, runtimeDirectory, financial, route, resolveRoute,
  stateOwnership, composite,
});
const assessment = await provider.assessPricing(program);
// Each row is scoped to the declared inventory, not a provider-wide guarantee.
for (const providerPricing of assessment.providerCoverage.providers) {
  console.log(providerPricing.providerId, providerPricing.status);
}
// Here budget is { evaluation: "not-evaluated", reservation: "not-created" }.
// admissionPath.kind says whether the next step needs a bounded budget check,
// an explicit unpriced policy check, or cannot proceed with this configuration.
console.log(assessment.admissionPath);
const ranking = rankIacTargets({
  tenantId, workloadRef, action: scenario.action, at: scenario.at,
  horizon: scenario.horizon,
  candidates: [{ workloadRef, inventory: assessment.inventory, pricing: assessment.pricing }],
});
if (!program.operationGeneration) throw new Error("missing operation generation");
const resolved = await resolveRoute({
  tenantId, deploymentId: program.deploymentId, programId: program.programId,
  resourceId: program.resourceId, logicalStackName: program.stackName, operation: "deploy",
  declarationDigest: captureAlchemyProgram(program).declarationDigest,
  operationGeneration: program.operationGeneration,
  requestId: "deployment-attempt-1",
});
const result = await executeRankedIacTargets({
  authority: routeAuthority, tenantId, operation: resolved.operation,
  requestId: resolved.requestId, ranking,
  candidates: [{ targetId: target.targetId, run: (id, expected, permit) => provider.applyWithAdmission(program, id, expected, permit) }],
});
```

Omit `pricing` from the financial services to obtain an explicit unavailable
assessment. `describePricingSupport` in `@hobo/manifest-provider` separately
reports which manifest plans the pricing kernel supports.
In `providerCoverage`, `quoted` means the complete joint target model produced
a quote; `unavailable` means no model was supplied, `incomplete` identifies
missing or invalid bindings, and `unverified` means another joint-quote check
failed. These labels do not claim independent provider prices or validate the
host inventory. If the inventory cannot be inspected, its coverage basis is
`unavailable`. The admission receipt from execution gives the actual budget
decision; an unpriced policy bypass remains explicitly unbounded.
`admissionPath` is `bounded-budget`, `unpriced-policy`, or `unavailable`;
it describes the configured next step, not an authorization or reservation.

`applyWithAdmission(program, requestId)` returns bounded string-valued stack
outputs and the broker admission receipt, including its reservation identifier
and budget disclosure. The returned receipt types distinguish priced and
unpriced admission modes. A resource-property output is supported when it refers
to a resource in the reviewed plan. If a completed apply produces outputs that
cannot fit HoBo's output contract, `APPLY_OUTPUT_UNREPRESENTABLE` reports the
held reservation and requires reconciliation. The
standard `apply` method returns only IaC outputs. Admission errors expose their
decision; an unknown apply outcome exposes the reservation identifier.
`destroyWithAdmission` returns the corresponding receipt for a destroy.

Budget reservations remain held after successful apply until the host
reconciles final usage and source retirement with the authority. Lost
acknowledgements and failed applies retain exposure and report an uncertain
outcome. Replay cannot authorize another provider call. Destroy follows the
same preview and admission sequence. Refresh reports an error if Alchemy skips a
resource instead of calling the target in sync.

Before either a priced or an unpriced apply, the financial port must
revalidate the claimed reservation against the exact current plan, trusted
clock and policy identity. A missing, failed or unavailable revalidation
retains the hold and requires reconciliation. An unpriced receipt includes the
policy decision and a signed proof that every scoped provider account is
exclusively owned until settlement and has no shared entitlements. The trusted
host must fence policy, scope and credential revocation through provider start:
the authority's check and an external provider call cannot be one transaction.
Priced admissions cannot carry unpriced policy or scope evidence; contradictory
receipts retain their hold and require reconciliation. Changed model hashes or
unpriced policy identities are likewise rejected before provider execution.

All attempts use a shared durable route authority, including direct `apply` and
`destroy` calls. Configure `route` using `createDirectRoutePort` from
`@hobo/economics-dispatcher`, the same route authority used by the ranked dispatcher, and
a host-owned `hashInventory` that hashes the exact target inventory in the
format used by financial admission. The dispatcher supplies an attempt permit;
direct calls claim a route and attempt through the port. The adapter verifies
and atomically consumes that permit before financial admission, then verifies
the still-active attempt again immediately before provider start. Denial,
success and uncertainty are durably recorded by the route owner. A lost or
ambiguous acknowledgment requires reconciliation, not a second attempt.
The adapter captures the host's route and financial callbacks at construction;
revocation must be enforced by the host authority's durable state.
The trusted `resolveRoute` callback authenticates the actual tenant, deployment,
program, resource, operation and durable orchestrator-issued generation against
the host's operation journal. It returns a stable request ID and a signed
operation authorization shared across candidate targets. The route authority
independently verifies that authorization and pins its target-independent
SHA-256 operation ID across request IDs. The adapter refuses a permit for
another operation and resolves it again immediately before provider start;
revocation retains the financial hold for reconciliation. The host verifies
proof expiry and revocation and must not
expose the authorization to stack code. An absent generation or failed resolver
blocks execution before route or financial admission.
The generation uses the provider-neutral `IacProgram.operationGeneration` field.

One adapter instance refuses concurrent execution of the same operation and
keeps the resource fenced across later generations while its outcome is
unknown. The resolver must return the same request and operation IDs for the
same generation across targets, instances and restarts, and distinct IDs for
each new operation.
An explicit request ID passed to `applyWithAdmission` or `destroyWithAdmission`
must match the resolver's result. The trusted host issues a successor only
after verified recovery of any prior unresolved attempt. A malformed or
unreadable admission receipt requires reconciliation:
the authority may already have reserved funds even if the receipt is unusable.
An instance also blocks subsequent attempts after any outcome requiring
reconciliation; the host must resolve the previous attempt before replacing it.

Plan fingerprints are bounded and include inspectable resource inputs,
bindings, state and source identity. Pure Alchemy literal, property, named and
aggregate outputs are inspected recursively. Every target requires a trusted
`composite` host guard with an explicit, complete `sourceRequirements` array.
Use an empty array only when the host independently verifies that the whole
target has no source-bearing resources. Every
action must have its own target scope, using its Alchemy FQN as `resourceId`
and `alchemy:action:<action type>` as `resourceType`; its provider account and
product must cover the action's financial liability. The broker sees those
scopes alongside resources when assessing and admitting the target.

Resource types are retained by default. A retained type permits a fresh create
and an unchanged plan; destroy, updates, adoption, replacement, removal,
renames and uncertain create retries are rejected. The trusted host may supply
`composite.mutableResourceTypes`, a bounded list of exact Alchemy resource
types, only after verifying that each provider supports the complete mutable
lifecycle and that its state and recovery procedures are appropriate. Both the
environment and plan verifiers receive this list, and it is included in the
plan digest. A prior retained type also cannot change to a different type.
For example, a host that has verified all lifecycle operations for a test
provider can set `mutableResourceTypes: ["Spec.Widget"]`; omitting the field
leaves all types retained. This declaration is host authority, not a pricing
model or a claim inferred from the provider's name.
Every native binding also needs an explicit `bindingFinancialCoverage` host
authority. Its synchronous `declare` callback receives the owning resource FQN,
binding ID, planned action and fingerprint of the exact native binding. Return
`coverage: "included"` only when independently verified pricing for the owner
covers the binding. Otherwise return `coverage: "separate"` and a subject with
its own resource ID, provider, account and product. The target must contain
one exactly matching scope with `resourceType: "alchemy:binding"`. The host's
`verify` callback independently authenticates the declaration and remains valid
through provider completion. Unknown, duplicate, mismatched, denied and
unavailable coverage fail before provider execution with a
`BINDING_FINANCIAL_*` code. A separate subject without a complete developer
pricing model remains explicitly unpriced; a coverage declaration is not a
price or a budget decision.
Reinspection compares the plan against the previously verified declarations
without calling the host declaration or verification callbacks again. A changed
binding invalidates the inspected plan.

For example, the binding part of a trusted composite guard can declare a mail
binding separately, using host-owned evidence:

```ts
bindingFinancialCoverage: {
  declare(binding) {
    if (binding.ownerId !== "worker" || binding.bindingId !== "mail") {
      throw new Error("unrecognized binding");
    }
    return { ...binding, coverage: "separate", subject: mailSubject };
  },
  verify(coverage) {
    return host.verifyBindingCoverage(coverage);
  },
},
```

Here `mailSubject` is the exact `{ resourceId, providerId, providerAccountRef,
productId }` also supplied in the target scope. Supply a developer pricing
model covering that subject as well as every other target scope to use bounded
budget routing. The host must authenticate the fingerprint and coverage against
independent provider and accounting evidence; simply echoing the observed
fingerprint does not establish that a price covers it.

Resource types are retained by default. A retained type permits a fresh create
and an unchanged plan; destroy, updates, adoption, replacement, removal,
renames and uncertain create retries are rejected. The trusted host may supply
`composite.mutableResourceTypes`, a bounded list of exact Alchemy resource
types, only after verifying that each provider supports the complete mutable
lifecycle and that its state and recovery procedures are appropriate. Both the
environment and plan verifiers receive this list, and it is included in the
plan digest. A prior retained type also cannot change to a different type.
For example, a host that has verified all lifecycle operations for a test
provider can set `mutableResourceTypes: ["Spec.Widget"]`; omitting the field
leaves all types retained. This declaration is host authority, not a pricing
model or a claim inferred from the provider's name.

The guard is a trusted host boundary, separate from developer pricing models.
Its `verifyEnvironment` callback must independently authenticate the named
sandbox, source and environment digest, tenant and complete provider-account
scope. During planning it must enforce that stack code and expression
evaluation cannot mutate infrastructure or incur unaccounted charges. During
apply it must enforce that only admitted, scoped effects can execute. Its
`verifyPlan` callback must authorize the exact structural digest, operation,
scope, source classification and effect fingerprints against independently issued evidence.
The immutable `historicalResources` observation lists every resource whose plan
node has prior state, including unchanged resources, updates, replacements,
deletes, resumed creates and provider-adopted state. Each entry names the
resource FQN, current and prior types, planned action, `renamedFrom` identities
and the SHA-256 digest of the exact prior state captured in that plan. Before
allowing an effect, the host must independently authenticate the physical
resource, ownership and complete state, calculate `hashAlchemyPriorState` over
its trusted record, and compare it to the observation. A digest presented by
the plan is not independent evidence. For adoption, the host must authenticate
the observed remote resource; for a rename, Alchemy can project the old state
to the new FQN in memory, so the host must independently verify that exact
projection and all former identities or reject it. A changed prior type is
accepted only when declared as a provider alias and separately authorized by
the host. Unhashable, cyclic, oversized, incomplete or inconsistent prior state
fails closed. Existing `historicalSources` remains available for source-specific
checks and reports the same prior-state digest for a source deletion.
The host must independently classify every provider resource and verify that
the source requirements are complete, including for raw Alchemy resources;
absence of a registered source claim is not evidence that a resource has no
source. Both callbacks must remain valid through provider completion; the
adapter rechecks them after ownership verification and financial assessment,
after admission and after provider apply, and before and after refresh scans.
A failed or unavailable check stops execution. If a
provider already completed, its reservation remains held and the result
explicitly requires reconciliation. The adapter performs a final asynchronous
state scan followed by a synchronous reinspection of the identical plan before
provider start, with no host-verifier callbacks between that scan and start.
The host must keep the previously verified source, credentials and state-store
fences valid throughout that interval and through provider completion. The
host must also prevent asynchronous or concurrent mutation of the in-memory
native plan, its resource objects, provider definitions and captured closures
until provider completion. A callback or a synchronous reinspection alone
cannot enforce those guarantees after it returns.
For a raw source-backed Alchemy component, register its exact resource with
`registerAlchemySource(resource, { claim, verify })`; the claim must match the
host's source requirement, target source digest and guard proof. The host's
verifier must authenticate the entire source and dependency closure, build
environment and uploaded artifact and keep them fenced through completion.

The host must ensure the sandbox and captured closure state remain immutable
for the attested environment digest: a JavaScript function's source text alone
does not reveal its captures. These callbacks verify a host-provided guarantee;
they do not themselves create an operating-system sandbox. Partial selection,
unscoped references, unknown output expressions, exotic values, missing scopes
and plans exceeding 256 nodes remain refused. Action state is not included in
Alchemy's resource drift scan, so refresh of an action-bearing target reports
incomplete drift rather than claiming it is in sync. The caller owns final
usage reconciliation and can use the budget authority's settlement APIs.
These restrictions can exclude valid Alchemy programs; there is no automatic
fallback to an unbudgeted apply.

Cloudflare Workers can serve HTTP UI kits with selected HTTP dependencies. UI
`render` and `drive` operations remain unsupported and cannot be granted. The
bounded `HttpUiMapping` model checks source attestation, disabled replay and one
requested UI operation for AWS, Rivet and Cloudflare. It assumes the mapper's
admission predicates and does not prove the implementations or providers.

## Runner Provider Layers (`@hobo/iac-alchemy/runners`)

`@hobo/iac-alchemy/runners` provides Alchemy v2 `Resource` definitions and `Provider` Layers for HoBo's self-hosted and burst CI runner targets:

- `Hobo.HostingerRunner` (`HostingerRunnerProvider`): enforces HoBo's fleet-only Hostinger API route guard (`GET /api/vps/v1/virtual-machines`, `POST /api/vps/v1/virtual-machines/<id>/(start|restart)`), resolves credentials exclusively through `owner://<NAME>` locators, and never persists secrets into Alchemy state.
- `Hobo.Agent37Runner` (`Agent37RunnerProvider`): manages Agent37 sandbox creation and teardown through `owner://<NAME>` credentials with zero secret persistence.
- `Hobo.LocalRunner` (`LocalRunnerProvider`): manages local machine runner slot registrations without network or secret requirements.
- `createAlchemyRunnerBackend`: adapts `LocalRunner`, `HostingerRunner`, `Agent37Runner`, and GitHub-hosted runner dispatch into a unified multi-tier backend matching `@hobo/iac-alchemy/domain/ci`'s `RunnerBackend` contract.

## Environments, Integrations & Test Harness

- `@hobo/iac-alchemy/environments`: registers HoBo's Alchemy v2 `AuthProvider` (`HoboAuthProviderLayer`, `HOBO_AUTH_PROVIDER_NAME = "HoboAuth"`, `HoboAuthCredentialsFromProviderLayer` with `lazyCredentials` caching and fail-closed `NeedsReauth`), builds `OwnerStoreSecretProvider` entries through `createHoboSecretProviders` (unconditionally disabling ambient shell secrets via `Secrets.ProcessEnv({ disabled: true })` and isolating reads with `ConfigProvider.layer`), and validates Alchemy stages (with `isYardStage` from `@hobo/yards`) and profiles with redacted `ProviderDetails`. `owner://` credential parsing comes from `@hobo/secrets-locators/owner-credentials`.
- `@hobo/iac-alchemy/test-harness`: provides a Vitest-compatible `createAlchemyTestHarness` following Alchemy's `Test.make` one-deploy-per-suite (`beforeAll(deploy)` / `afterAll(destroy)`) and provider-lifecycle session patterns.
- Integrations that use an Alchemy provider package live with the HoBo package for that vendor, and the core declares none of those providers:
  - `@alchemy.run/better-auth`: [`@hobo/identity-better-auth/alchemy`](../../identity/better-auth/README.md), with `readHoboBetterAuthConfig`.
  - `@alchemy.run/infisical`: [`@hobo/secrets-infisical/alchemy`](../../secrets/infisical/README.md); `@alchemy.run/doppler`: [`@hobo/secrets-doppler`](../../secrets/doppler/README.md).
  - `@alchemy.run/drizzle` and `@alchemy.run/sql` migrations: [`@hobo/data-drizzle/alchemy`](../../data/drizzle/README.md); `@alchemy.run/neon`: [`@hobo/data-neon/alchemy`](../../data/neon/README.md); `@alchemy.run/prisma`: [`@hobo/data-prisma-postgres/alchemy`](../../data/prisma-postgres/README.md); `@alchemy.run/turso`: [`@hobo/data-turso/alchemy`](../../data/turso/README.md); `@alchemy.run/planetscale`: [`@hobo/data-planetscale`](../../data/planetscale/README.md).
  - `@alchemy.run/github`: [`@hobo/cloud-github/alchemy`](../../cloud/github/README.md); `@alchemy.run/git` on R2: [`@hobo/yard-cloudflare/git`](../../cloud/cloudflare-yard/README.md).
  - The Agent37 sandbox provider: [`@hobo/runners-agent37/alchemy`](../../runners/agent37/README.md); `@alchemy.run/boat`: [`@hobo/runners-boat`](../../runners/boat/README.md).
  - `@alchemy.run/effect-cluster`: [`@hobo/runtime-effect-cluster`](../../runtime/effect-cluster/README.md).
- HoBo's custom Alchemy Vercel provider (`declareVercelServiceStack`, `VercelCloudProviders`) lives in [`@hobo/yard-vercel/provider`](../../cloud/vercel-yard/README.md).
- Redundant `@hobo/iac-terraform` and `@hobo/iac-crossplane` packages and tests were removed as `@hobo/iac-alchemy` became the primary IaC substrate.

The optional `@hobo/iac-alchemy/domain/broker` and
`@hobo/iac-alchemy/domain/backend-routing` and
`@hobo/iac-alchemy/domain/dispatcher` exports contain the corresponding
Alchemy Domain models. The core broker uses its own financial ports and does not
import this adapter.

## Better Auth workspace onboarding

Import the onboarding model from `@hobo/iac-alchemy/domain/identity`. `AuthWorkspace` records the owner’s signing-key locator, verifies its fingerprint through `OwnerVaultPort`, and asks `BetterAuthIssuerPort` to apply issuer migrations. The bootstrap saga invalidates cached vault access if provisioning fails.

`AuthSession` records expiry and revocation and checks the signing-key fingerprint before another box can resume a session. `CurrentAuthActor` and `AuthSessionMiddleware` enforce owner isolation.

Import `createAuthOnboardingSqliteLayer` from `@hobo/iac-alchemy/host/identity/sqlite` for durable local state. The `/host/identity` entry point also supplies the in-memory host and the signed session middleware; the Rivet host is `@hobo/iac-alchemy-rivet/host/identity`. Existing onboarding stores use the same event and saga identifiers.

The consumer Pact in `contracts/pacts/issuer-bootstrap.pact.json` records the persisted bootstrap event. The adapter tests decode that payload, reject a malformed fingerprint and exercise session recovery after a process restart.


## Domain commands and SQLite

Each command names its aggregate in the branded `aggregateId` field. Pass the
command to `send` or `Story.when` and pass the same input shape to API clients.
SQLite persists the command fingerprint with its event range. Replaying an
identical command ID returns the original events. Changing the input under
that ID returns `CommandIdReused`. A vault requires a separate `keyStore` in
`createSqliteDomainPlatform(driver, { keyStore })`. Without one, vault key
operations fail with `VaultError`.

## Yard preview tests

AWS and Cloudflare plan tests use `test/yard-plan.ts` to collect the real Alchemy inventory and check missing, partial and complete pricing without admission. Each case names its expected resources, quote order and amounts. Binding coverage, source fences and provider-specific operations stay in the scenario. Vercel uses the isolated Alchemy profile with its own deploy and destroy checks.

### Network routing signals

Use the backend-routing export's RoutingSignals model with Domain.InMemory
for local runs or the existing SQLite Domain platform for durable receipts.
Provide RoutingSignals.layer(Layer.empty) for the lifetime of the client. Yield
routingJournal in that scope and bind the returned factory to one fleet ID.
Only trusted engine code should have access to the command port. A reservation
is permission to attempt a specific action. It does not confirm delivery.
An ambiguous provider outcome stays pending until its revision and evidence
are reconciled. Never release it on timeout alone. A hold consumes a revision.

The command schemas use branded fields and disjoint states. Commands are
internal to this domain and reuse Alchemy event persistence. Network payloads
retain their routing package CUE, Protobuf and Pact contracts.
Run the backend-routing Domain Story, tsconfig.domain-tests.json and scoped
Effect checks. Manually run the following commands in this package with the
repository's TLC 1.7.4 jar. The first checks induction over actual command
code with exact safe integers and atomic commits. The second checks a finite
model of concurrency, including abandoned reservations. Neither assumes
eventual receipt delivery.

```sh
pnpm build
node model/check-routing-signals.mts
java -cp "$TLA2TOOLS" tlc2.TLC -metadir "$(mktemp -d)" model/RoutingSignals.tla
```

### Routing an observed signal to a station

Host StationRouting.layer(StationRoutingHandlers) with the existing Domain
platform and a TrafficRoutingBackend implementation for the deployed
resources. StationRouting includes the RoutingSignal aggregate. Obtain both
clients from this host in the same Effect scope. Merging two independent
model layers can shadow one command router.

```ts
const journal = yield* routingJournal
const station = yield* stationRoutingPort
const now = () => Math.floor(Date.now() / 1000)
const checkout = routingActor("checkout", "USD", {
  journal, now, apply: station("checkout", targets, now),
})
```

Bind each terminal resource ID to a trusted CloudBackendTarget from the
deployment outputs. This adapter submits a change for one stateless demand
with a known incumbent. The station compares the proposed incumbent with
its actual assignment during admission and enforces its cooldown and
window limits. An unchanged target requires no migration and the proposal
is refused. Writer moves require a separate fenced backend. The station
saga controls TTL, traffic weights, health observations and rollback.
Submission alone leaves the reservation pending. Settle against the
matching provider operation after confirming the final target or rollback.
Supply idempotent external operations and durable storage in production.

Run the station Domain Stories and scoped Effect diagnostics. Build and run
`node model/check-routing-migration.mts` to check the emitted station
aggregate with Alchemy Prove. The new optional expected incumbent uses the
existing CloudBackendTarget schema on the in-process command. The engine
routing Pact exercises the network and pricing payloads. The proof covers
target provenance, admission, TTL evidence, monotonic ramps, completion
and rollback. Schema decoding still enforces provider string trimming.

The station command accepts measured TTL values. The strict evidence decoder
remains available to callers. The aggregate proves that successful admission
requires a matching prior TTL, a strict decrease and the full wait. Its
rejection paths can now be replayed as well as its successful paths.
Both routing proof commands require zero skipped or disagreeing paths.

Alchemy overapproximates the trimmed provider schema with nonempty strings.
The compiled incumbent and challenger origin rules prove exact identifier
preservation from a schema-checked command or the prior state. With no names
in the initial state, ProviderOrigin.smt2 lifts these equalities to any
unary predicate, including the existing trim check. Dropping either origin
premise must yield a counterexample. Run the migration proof with Z3 on PATH.

The signal checker also binds the emitted in-process journal, initial
state, stamp schemas, decisions and event reducers to the engine journal
proof. JournalAdmission.smt2 checks both acceptance and refusal, including
evidence equality on settlement, before running unbounded history induction
with the emitted guards. The TLA+ exploration checks the finite instance
separately. These results require ordered, durable per-key event storage
and a client that delivers the command to the intended aggregate.

StationPort.smt2 checks both refusal guards and the conversion of seconds
to milliseconds in the emitted station adapter. For a priced observation,
the expiry is bounded by every resource sample plus its maximum age plus
one. The network requires a resource, and both fields are unsigned 32-bit
integers. Thus an admitted clock reading converts exactly even at the
last allowed second. The checker binds the last-hop lookups, proposal
payload and submission receipt to the same action. External target
bindings and provider state still require an authoritative source.

The provider proof translates the emitted origin branches into SMT.
Prior provider validity is required only for occupied fields, and command
validity only for registration or proposal. Each of the five copy paths
has a mutation control. Registration, proposal and promotion must each
have a satisfiable witness.

StationArithmetic.smt2 checks the cooldown and swap-window computations
in the compiled proposal and completion handlers. A cooldown beyond
the largest safe epoch refuses the proposal before addition. At an
exactly representable deadline the cooldown has elapsed. The proposal
reducer records the same decayed window used at admission, including on
replay. This prevents an earlier completion timestamp from restoring an
expired count. The swapCapacity invariant keeps room for one completed
swap during TTL lowering and ramping. The clock supplied by the caller
still determines when an observation occurred.

TicketHistory.smt2 tracks the evidence and observation time issued at each revision. An accepted settlement must refer to that original pair. No subsequent reservation can overwrite an issued entry. The same translated command guards drive the unbounded journal cardinality proof. Ordered durable storage per aggregate remains an external requirement.

StationEndpoints.smt2 proves that the first matching path supplies the last hop used for each target binding. Both the expected incumbent and proposed target must resolve before a proposal. Zero denotes an absent or empty key or missing binding. External bindings determine which provider resource a hop names.

JournalReplay.smt2 compares each emitted event with its expected journal entry across arbitrary histories. Refusals preserve state. After acceptance, a repeat observation or repeat settlement for the same revision stays inadmissible. Independent fleet writes commute. These guarantees assume ordered atomic delivery within a fleet and preservation of event data by storage.

StationWindow.smt2 compares the emitted proposal and completion counters against independent replay from the stored timestamp and prior window. The view agrees for command-generated events, including the exact window boundary. An altered event count can corrupt the view while the aggregate still recomputes its own count. Replay assumes the event store preserves committed fields.

BudgetMigrationProposed now carries the admitted swapsInWindow value. The view exposes that current window count as swapsCompleted, including when the proposal resets it to zero. The station proof checks both initial states and compares guards and projected fields for all eight compiled reducers. Replay assumes the same ordered command events reach both reducers. Earlier proposal records lacking the new field need regeneration.

The cutover workflow requires a strict TTL reduction, the full prior TTL wait and the exact requested weight before advancing. Rollback requires confirmation of the incumbent and the original TTL. Contradictory receipts trigger reconciliation. StationReceipts.smt2 checks the emitted guards for each provider response. The proof assumes schema-valid responses and truthful observations of external state.

The cutover policy passes proposedAtMs into the saga. Health responses must provide observedAtMs and TTL restoration responses must provide restoredAtMs. StationClock.smt2 checks the exact wait using bigint milliseconds, monotone health times, completion on the final healthy weight and rollback at confirmed restoration. Early or regressing evidence requires reconciliation. Provider clock accuracy and a common epoch are external assumptions.

Proposals at the five-second schema minimum are refused before starting DNS work. Otherwise the policy requests the largest valid TTL below the incumbent value and at most 30 seconds. StationTtl.smt2 checks the emitted proposal guard, schema floor and policy expression over the full safe integer range, including repeated cutovers from 30 seconds.

The station aggregate retains the proposal timestamp through TTL lowering and every ramp step. Alchemy verifies the proposalClock transition and requires completion and rollback to occur at or after that timestamp, including direct commands that bypass the saga. The rollback command now declares precondition refusal. Rebuild in-progress state from the event stream before resuming a cutover.

The ramp validator starts at zero, as the aggregate does. Every step must increase the weight, including the first. StationRamp.smt2 compares the emitted validator with the command guard and proves the prefix bound and strict decrease of the remaining weight. Every accepted sequence ends at 100 in at most 100 steps. Zero remains valid as an initial weight.

Resolution must not predate a proposal, completion or rollback. Repeated flags preserve those timestamps. A resolved route keeps the rollback deadline even when the ordinary cooldown is shorter. The aggregate and view share the replay guard. Rebuild station snapshots and views from their event streams for the added fields. Reconciliation.smt2 checks all safe timestamps and both cooldowns, including deadlines beyond the maximum epoch. The Alchemy resolutionClock rule and the eight compiled view transitions check the state updates.

A lower DNS TTL must match the request exactly. A provider reporting 200 seconds after a 300 to 30 second request now triggers reconciliation before traffic changes. StationReceipts.smt2 combines the emitted receipt and health gates with the ordered activity arguments. After successful command recording, each step either increases traffic with a smaller remaining distance to 100, promotes, rolls back on confirmed restoration, or flags reconciliation. This proof covers returned activity results. Workflow defects use a separate compensation path.

Register compensation before lowering DNS. A workflow failure requests reconciliation first, then attempts to restore the prior TTL only if the aggregate recorded the change. StationAbort.smt2 checks registration, ordering, the recorded marker and TTL origin at each suspension boundary. The proof uses Effect workflow finalizer delivery and durable activity replay semantics. Provider restoration can fail and leaves reconciliation pending. Stories exercise defects before and after the record and a late response after rollback.

Workflow identity now includes the event sequence and the full route ID. The saga still sends the original route ID to the backend and aggregate. SagaKey.smt2 checks injectivity across routes and proposal sequences, including IDs with slashes. This relies on Alchemy assigning stable positive safe integer sequences per stream and using the saga key for idempotency. Drain any old route-keyed runs before switching. The station story requires a second DNS call after a completed cutover and flip window decay.

The proposal envelope seeds the expected route version. Every TTL, ramp, completion and rollback command now checks the current stream version. An intervening event invalidates an old response even during the same phase of a new migration. StationVersion.smt2 checks the four emitted gates, single-event advances and sequence headroom for a proposal, TTL record, 100 ramp events and termination. Direct callers must supply expectedVersion. Drain previous workflows before replacing the saga input schema.

SQLite workflow recovery now joins the full model-scoped workflow name and execution ID at registration. The initial insert atomically schedules recovery and a duplicate preserves the first payload. An unregistered asynchronous start remains pending until registration. Synchronous starts require a handler. An interrupted or suspended run keeps its pending row and a completed asynchronous start replay returns its ID. Ambiguous concatenated addresses fail the unique index. SqliteRestart checks registration, insertion, duplicate delivery and recovery against the built adapter. Assumes atomic SQLite statements, a single active host, schema-valid JSON round trips and the installed workflow engine. Recovery can repeat external work interrupted before completion.

Registered handlers now use the SQLite activity journal. Each completed attempt persists its Effect exit through the activity schema. A competing insert reloads the first result. Tuple keys distinguish workflow, execution, activity and safe attempt even with embedded separators. A suspended activity remains retryable. SqliteActivity checks replay, preservation of other entries and failed publication. Assumes atomic SQLite writes and faithful Effect codecs. Side effects interrupted before the durable write still require provider idempotency.

The station endpoint proof carries the first matching row for every path identifier through each prefix, then binds that row to the last hop and the exact provider binding. A later duplicate cannot mask a missing hop on the first match. The empty index, row zero, duplicates, exhausted paths and both proposal directions are checked with 19 endpoint mutations.

Journal replay also checks equality of the entire fleet map from an idle journal through arbitrary command sequences. The selected row retains the exact revision, clock and live evidence used by the next settlement. Rejection preserves both maps and a failed settlement clears its ticket. Eight additional mutations check these obligations.

The signal checker enumerates every command registered in the standalone Alchemy model and API. Each public RPC must resolve to the same command object with the declared events and rejection. Removing a command or redirecting it to either other handler must fail verification.

The receipt checker matches each of the twelve provider failure guards in execution order to its compiled reconciliation activity, including the weight suffix, reason, and early return. The separate abort check covers the command sent by the shared helper.

StationClock.smt2 binds the health branch to terminal timestamps. Given successful provider receipts, exactly one clock decision applies at each step. A healthy terminal probe permits promotion. An unhealthy probe can only roll back after restoration, even at full weight. A stale restoration timestamp matters only on that recovery path.

A proposal must leave enough representable time to wait out the registered TTL. StationTtl.smt2 verifies the duration bound before multiplication and checks the inclusive last possible proposal timestamp. A provider that waits longer can still trigger reconciliation.

StationArithmetic.smt2 composes each cooldown with TTL feasibility and the completion and rollback timestamp checks. Under the other command preconditions a window that expired at proposal time remains expired at either terminal timestamp. The completion count therefore depends only on the original count and whether that window is still active at completion.

StationRamp.smt2 follows the command weight through the event into replay. The first TTL receipt starts at zero, repeated TTL receipts preserve any current weight, and each admitted advance leaves at most 100 minus the new weight further steps.

After reconciliation the proposal checks the completion clock before the rollback clock. Reconciliation.smt2 checks both compiled overflow and cooling guards and the timestamp returned with each cooldown refusal. It covers simultaneous blocks, exact expiry, an absent rollback and a deadline beyond the safe epoch.

The activity checker reads all 23 emitted cutover sites. It compares the five external method input fields and schemas with the calls and checks result field types against the persisted success schemas, including result wrappers and rejection types. Fourteen name templates over weights 1 through 100 and nine fixed names yield 1,409 distinct keys within a workflow. The ramp proof excludes repeated weights and the completion branch returns. Durable storage and isolation between workflow instances rely on the workflow runtime.

An aborted cutover first records uncertainty. Its compensating DNS write requires a successful flag receipt immediately following the version owned by that run. A refusal or intervening event leaves the route pending reconciliation and suppresses restoration. StationAbort.smt2 checks older, matching and newer versions against the emitted compensation guard. Atomic stream commits and the provider honoring ordered writes are external requirements.

The saga key proof matches the compiled policy subscription, unconditional start, all seven input fields and the receiving workflow bindings. Nine mutations exercise wrong event sources, conditional or duplicate starts and changed or overwritten fields. The check assumes the domain runtime delivers the committed proposal envelope.

ResolveTrafficCutoverReconciliation now requires expectedVersion from the flag receipt or the reviewed event sequence. An intervening event requires a new inspection even when the resolution timestamp is current. StationVersion checks the compiled guard for arbitrary stream interference and safe sequence bounds. The repeated-flag story requires rejection of stale clearance before clearing the latest flag.

Reserve the last safe stream version for an emergency reconciliation flag. A proposal requires room for 104 events, covering the proposal, TTL, 100 steps, termination and that flag. At exhaustion a stream produced by these handlers is already pending reconciliation and rejects further appends, including resolution. StationVersion checks induction over command kinds, StationAbort covers exhausted streams, and all eight reducers preserve registration.

StationAcknowledgement composes the emitted TTL and ramp version checks, saga cursor increments and compensation guard. A committed but unacknowledged write or any intervening append prevents a repair request at the flag receipt. A refused TTL record leaves the marker unset. A refused ramp without interference retains the previously acknowledged TTL. The statement covers the compensation decision at the flag, assuming a contiguous stream and truthful receipts. Later provider behavior is external.

StationRoom composes the emitted version guards and saga increments with the ramp invariant. Every accepted step leaves room for the remaining weight increases, a terminal event and an emergency flag without intervening writes. Any intervening append invalidates the expected version. Each guard passed nine mutation checks. A ramp increase of k percentage points spends one version and frees exactly k minus one positions beyond the worst-case requirement. At the capacity boundary only one-point advances keep that margin at zero.

Station policy, evidence decoding, command admission and the loweredBeforeRamp rule now share the exact requested TTL. StationTtl binds the compiled request, schema filter and handler to prove agreement for every valid previous TTL, applied TTL and wait. For a previous TTL of 300 seconds, evidence of a new TTL of 200 seconds is rejected because the requested value is 30 seconds.

RoutingSignals now parameterizes the observation bound as well as the revision bound. JournalInterference reads the TLA+ actions and checks compiled Alchemy admission, replay and engine journal sets against them for arbitrary bounds covering each finite prefix. Refusals stutter. Only a matching settlement can change a pending reservation. The caller still owns provider confirmation and eventual receipt delivery. Eight mutations and TLC over 373 distinct states passed alongside the Alchemy signal checks.

Reserve the last safe stream version for an emergency reconciliation flag. A proposal requires room for 104 events, covering the proposal, TTL, 100 steps, termination and that flag. At exhaustion a stream produced by these handlers is already pending reconciliation and rejects further appends, including resolution. StationVersion checks induction over command kinds, StationAbort covers exhausted streams, and all eight reducers preserve registration. A refusal leaves the version and reconciliation state unchanged. At the penultimate version only a flag passing the other guards can append.

The routing journal accepts a reservation only with room for two events. A hold or settlement needs one. JournalCapacity proves that each accepted command adds exactly one entry, refusals preserve the counts and the pending reservation retains a settlement slot through interference. This relies on atomic commits and a stream version equal to its event count.

StreamVersion checks both installed Alchemy kernel implementations. It reads the context version, commit argument, event sequence expression and accepted version from the command path. Z3 compares them for every safe batch, including a singleton ending at the exact integer limit. Persistence, atomicity and delivery remain storage requirements.


FleetCapacityExceeded refuses a switch without room for its terminal event, a promotion on a full stream or a preference deadline beyond the safe integer range. The previous deadline calculation could throw while constructing a rejection. FleetCapacity checks all five command paths under the reachable epoch and stream invariant against the emitted decision handlers.

Completion and promotion could change the fleet view in phases where the aggregate ignored those events. Initialization could also reset an assigned fleet. Both reducers now leave state unchanged in the wrong phase. The replay check matches both compiled tables against a common transition specification, including every projected field and both initial states. Mutation controls, backend-routing stories and the routing signal suite passed. This assumes ordered delivery of the same events to each reducer.

FleetPolicy translates the five compiled command handlers into ordered decisions and checks them against the roster, utilization thresholds, dwell and failover policy. The checks bind the numeric and hysteresis schemas and distinguish each domain refusal. Boundary witnesses cover exact dwell and failure duration, inclusive exhaustion and exclusive switch-back. Eight policy mutations produced counterexamples. The strict type check and routing signal verification passed.

Projection equality could miss a field omitted from both the aggregate and the view. The checker now binds both compiled tagged unions, keys and complete record shapes to six independent phase contracts. It verifies 75 field assignments across eight reducers, including the private policy and flip window. Removing any output field must fail. The station and signal proofs and 28 domain tests passed.

A duplicate registration could reset a live route, early ramp events could bypass TTL lowering, and later TTL receipts could change an active ramp. Both compiled reducers now preserve state for those wrong-phase events. The phase proof failed before the fix and passed after it. Alchemy reported agreement on 447 command paths. All 21 station stories, routing signal checks, domain boundaries and Effect type checks passed.

The routing checks require an accepted input for every command and full command coverage for each rule. They bind 24 command, event, state and view fields to one compiled CloudBackendTarget schema. The Z3 origin proof covers its trimmed provider predicate for both writes that Alchemy cannot discharge directly. Unknown diagnostics, missing commands and unknown acceptance now fail. The routing signal and station migration proofs and strict model type checking passed.

JournalProgress checks every revision against compiled command admission and replay. A new reservation keeps a settlement slot. Interference preserves its evidence and slot until a matching response settles it, including on provider failure. Settlement is permanent. Eventual settlement assumes atomic persistence and fair processing of matching responses. Five mutations produced counterexamples. TLC checked FairSettlement across 373 states and found a stuttering counterexample without fairness.

The installed prover compared at most 256 paths per command before the verification hook lifted that limit. The verification process loads the command loop with the same ceiling used for symbolic paths. It rejects incomplete agreement, uncovered events and new opaque assumptions. After integration, all 1,131 station paths and 43 journal paths agreed. Each comparison uses a witness, alongside symbolic checks over the path conditions.

The verifier checks the seven proposal fields at the saga call and receiver. Across 23 activity sites, nine fixed names and fourteen weight templates produce 1,409 distinct names over the complete range of legal ramp steps. Strict progress excludes repeating a weight, and completion runs only at 100. Four conflicting or unstable naming mutations were rejected. Durable execution still relies on storage scoping each name to its saga run.

The activity verifier checks the five backend response records, ambiguity errors, station command rejection unions and compensation result types against compiled declarations. Seven negative controls cover weakened numeric constraints, changed error types, missing rejections and redirected imports.

ActivityCache.smt2 checks suffix separation for slash-free activity names and numeric attempts within a workflow. It proves completed exits are reused, suspended results remain retryable and unrelated cache slots are preserved across sequential calls in the Alchemy in-memory engine. Both installed entry points are checked. External side effects can still repeat on interruption.

SagaRun.smt2 checks execution ID extraction for arbitrary route strings and first-write preservation under repeated starts. The verifier binds the client payload and the in-memory registration before scheduling in both Alchemy entry points. Keys are scoped to a fixed workflow and stored payloads use the original immutable event values.

StationRollback.smt2 connects the compiled rollback decision to the event and reducer. The version guard takes precedence over the phase guard and timestamp check. Accepted rollbacks restore the incumbent and registered TTL, retain the reason and record the submitted timestamp. Refusals leave the route unchanged.

StationTtlHistory.smt2 checks all eight emitted reducers against a common invariant. A route starting at t seconds can complete at most min(t, 31) minus 5 migrations. Completion keeps the lowered TTL. A rollback restores the saved TTL and reconciliation cannot increase the allowance. A five-second route cannot start another migration under this policy.

StationDecisions.smt2 checks all eight compiled command handlers over the six declared phases. The verifier checks the first rejection, event constructor, field sources and absence of fallthrough. All 38 inverted guards and 42 altered payload fields fail verification. The decision proof composes with the existing target identity, time, cooldown, TTL and swap arithmetic checks.

StationTargets.smt2 binds the compiled target comparison, phase schema and migrationBinding rule to the emitted proposal handler. Provider and backend identity must both match the expected incumbent, and at least one must change for the challenger. A missing expectation skips only the incumbent comparison. Six negative controls guard these distinctions.

The station verifier checks all 48 command and phase combinations for event reachability. It matches 62 field assignments against the declared command inputs, state phases, event and refusal schemas. The emitted event and rejection sets must equal each command declaration. Seven schema mutations must fail. Computed cooldown and count fields rely on the companion arithmetic proof.

JournalRules.smt2 translates the compiled signal invariant and six transition rules over the engine journal update. It checks that short circuit evaluation reads only fields available on each accepted state and command and that refusals preserve the stored row. Seven mutation controls include an idle state field read and corrupted receipt data.

The journal proof now matches the complete compiled RoutingSignal module and verifies FleetId and EpochNumber at their definitions. It reads decision, evolution, key and rule bodies directly from the registered aggregate. Eight mutation controls exercise schema drift, missing events, model and API registration and import redirection.

JournalAccess.smt2 verifies the compiled short circuit decisions for accepted and refused reserve, hold and settle commands. Type and scope checks separate phase tags, command tags, evidence and numbers before translation. Mutation controls cover unavailable reads, illegal comparisons, unsafe arithmetic and missing command bindings.

The station verifier walks the compiled handlers and derives 65 reachability obligations from command and phase schemas. It checks nullable timestamps, optional incumbent evidence, exact deadline arithmetic, decoder inputs and local window bindings. Five path mutations and two missing local bindings exercise the checks.

StationStep.smt2 links compiled decisions to their replay reducers and the registered swap invariant and nine transition rules. All eight commands have acceptance witnesses, reject a skipped reducer and expose a corrupted post-state field. The proof checks short circuit access to fields of the resulting phase.

ViewPosition.smt2 binds the installed Kernel and Model entry points to the view snapshot. For a single source, use position.seq on the inspected stream. A null position provides no version. Cursor counts emitted view events. The proof assumes atomic storage and contiguous same-generation delivery of ordinary events with a single matching reducer and no rollups. It exhibits a displaced state if a delivery skips an event.

ViewQueue.smt2 checks automatic and manual selection against the installed scheduler. Neither scheduling mode can select a later view entry before an earlier queued one. Queue positions decrease as work is removed. This assumes contiguous enqueue order, successful serial delivery and enough storage for the pending queue.

ViewLive.smt2 checks the installed in-memory send lock, event sequence, live cursor update and delivery filter. A fresh single-event commit to a current single-source view queues the successor. Lagging targets wait for catch-up. Storage capacity is external. The in-memory event, commit and pending arrays must each fit 4294967295 entries, and the host must accept each spread argument list. The proof exhibits storage exhaustion below the stream version ceiling.

ViewHandoff.smt2 checks the installed scanner and exclusive handoff. Successful page delivery precedes checkpoint advancement. Failed deliveries, concurrent readers and source writes cannot advance a stale page into a live cursor. This assumes contiguous single-source log pages, durable acknowledged pushes, stable routing and atomic storage operations.

FleetChronology.smt2 exposed backdated switches, completion and failover and a delayed abort that could affect a newer seal. Proposals, promotions, completion and abort now require expectedVersion from the inspected event stream. Completion must follow or coincide with the seal. Proposals and promotions must not predate the active decision. Use the stream version from the command receipt or the matching FleetAssignmentView snapshot position.seq. The assignment epoch can stay unchanged across an abort. The proof checks rejection precedence, dwell preservation and all seven guard removals.

The compiled fleet checker follows early returns through all three phases. It checks the five command contracts, all 53 event and rejection field assignments, model registration and the aggregate and view variants. Mutation controls cover unavailable fields, changed types, wrong tags and dropped API or rejection entries.

ViewPage.smt2 derives contiguous page bounds from the installed event log filter and slice. It checks target isolation through Kernel.history and replay at every sequence including the safe integer limit. The check follows both distribution and source through per-key grouping. This uses retained, command-produced event streams and standard ordered Effect traversal. For ordered subsets of retained events, a short page behind the locked source version has either a skipped sequence or a missing tail. An empty page behind the head requires more history. Recovery depends on redelivery of missing rows.

ViewBuffer.smt2 checks the installed single-source feed when a live row arrives before its history. It derives decimal order for stored in-memory sequences under nondecreasing host milliseconds from 0 through 999999999999999. A decreasing host clock admits the reverse order even at sequences one and two. The checker matches feed initialization, per-source updates, page consumption and the write of the resulting counts in both installed entry points. For any single-source prefix within the in-memory event limit, held rows contribute only when released. A successful application removes one row, including when other held rows remain.

Both FleetId and TrafficRouteId admitted isolated surrogates that fail during backfill encoding. The compiled Unicode filters now require nonempty scalar sequences. RoutingKey.smt2 checks the UTF-16 step including paired surrogates and both range boundaries. The journal and migration checks bind every identifier condition reported by Alchemy to the verified schema.

Z3 found that backfill after a host clock rollback could present event two before event one. Fleet and station views now check the next source sequence before every reducer and rebuild at view generation one. ViewGap.smt2 proves that a gap cannot yield a new snapshot, even at the safe integer boundary. Resuming after a gap requires the host to redeliver the missing prefix in order. For ordinary single-source command deliveries under the per-key lock, tentative batch steps remain private. A gap or newer generation after a valid prefix leaves the original snapshot and cursor visible. This checks snapshot publication, excluding side effects on other stores.

StationSubmission.smt2 links station port admission, the compiled proposal decision and the journal step for one reserved action. A submitted proposal remains pending. A refusal can close only its own reservation. A lost acknowledgement after station acceptance cannot become a refusal or a success. External delivery and acknowledgement are independent inputs. Within the same journal, a delayed refusal can change only a matching pending revision and token with space to settle. Once retired, the receipt stays retired across intervening holds, reservations and settlements. Repeating a refusal has no further effect.

ViewRead.smt2 checks generation reset, empty snapshots and atLeast polling against Alchemy source and distribution. For positive versions a successful pinned read includes the requested version of that stream. Unpinned reads may be stale. A minimum version is a lower bound and does not prevent a newer snapshot. For a fixed request and finite retry budget, the poll uses the original key and only succeeds on a matching checkpoint at or above the requested version. A stale attempt consumes one retry or ends in a consistency timeout. This assumes standard Effect retry and RunWait behavior, without a wall-clock guarantee.

BackfillKeys checks source references, feed keys and scanner rows against the installed Alchemy source and distribution. Induction over the encoded first component recovers both fields and proves that a matching prefix belongs to that target. Removing the scanner prefix returns the complete encoded key. Scanner and feed namespaces are disjoint. This uses the native URI codec round trip on admitted Unicode strings, escaping of colons and successful host allocation.

ViewDelivery combines the thirteen reducer sequence guards with both installed Alchemy implementations of checkpoint publication, generation reset and pinned reads. For ordinary single-source command events with one matching reducer and atomic snapshot storage, duplicates, generation mismatches and gaps cannot publish a displaced prefix. A pinned read at the stream head returns its complete fold. Progress after a gap still requires redelivery.

The installed source and distribution checks follow command event tags through subscription, identity routing, fan-out and handler selection. Both compiled routing views use a single aggregate source as their key. Each declared event has exactly one direct reducer. Removing any reducer or substituting a route table fails the coverage check. This applies to ordinary deliveries to registered views.

ActorSubmission joins the compiled solver and mailbox predicates to the station adapter, proposal command and shared journal at the same reservation position. An acknowledged submission and an acceptance with a lost acknowledgement both preserve pending evidence. A refusal can settle only the reserved revision and never records provider success. This checks one exchange without a competing writer. Build the engine and routing packages before running the migration proof.

EndpointSubmission checks the station port for arbitrary incoming assignments, including missing paths. ActorSubmission separately checks solver optimality and journal settlement. The cloned binding map may associate distinct hops with equal provider and backend pairs. An accepted migration requires the actual incumbent at the prior endpoint and a different identity at the selected endpoint even when the reply is lost.

The actor and station use the same winning rank, path identifiers and network membership. BaselineRank recovers the first choice from the mixed-radix suffix. BaselineSubmission checks the endpoint at that index, including nonzero later digits, against the migration proposal. The missing-path witness belongs to the independent port check.

BaselineSubmission instantiates the routing projection at the final path of the single demand accepted by the station adapter. Native find cannot miss the selected identifier at its own index. The station receives the original demand and chosen path, refuses an unbound destination and cannot accept the prior path again. Lost acknowledgements retain the reservation.
