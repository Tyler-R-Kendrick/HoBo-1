# @hobo/iac-alchemy

The SDK release stages this adapter as `@hobo-labs/iac-alchemy`. Examples below
use the workspace name `@hobo/iac-alchemy`; external consumers use the
corresponding `@hobo-labs/iac-alchemy` entrypoints after a release is published.

Alchemy Domain models for identity, CI, CD, stations and financial routing, and their Alchemy-specific hosts, are exposed through this optional provider. The provider also owns the Alchemy SQLite domain platform. Core packages remain independent of Alchemy; the repository boundary test checks direct references and transitive workspace production dependencies.

This optional IaC adapter uses the external `alchemy` 2.0 beta.87 library. The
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
`@alchemy.run/cloudflare` beta.87 peer.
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
repository root, run the pinned model runner with `HOBO_TLA_TOOLS` set to the
path of the `tla2tools-1.7.4.jar` file:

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
The build and `typecheck` scripts compile two tsc projects:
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

Alchemy beta.87 encodes `/` as `__` in local and bucket state keys, so the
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

Alchemy beta.87 evaluates the supplied stack program using its original state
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

For example, a host can supply its own pricing terms for a Rivet resource.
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
    providerId: host.rivetProviderId,
    providerAccountRef: host.rivetAccountRef,
    productId: host.rivetProductId,
  }],
});

const financial = createIacFinancialServices({
  ...host.financialAuthorities,
  pricing: {
    modelId: "rivet-contract",
    revision: "1",
    scenario: host.rivetQuoteScenario,
    bindings: [{ resourceId: "events", candidateIndex: 0 }],
  },
  destroyPricing: host.rivetDestroyPricing,
});

const provider = createAlchemyIacProvider({
  ...host.providerOptions,
  stack: host.alchemyStack,
  target,
  financial,
});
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
adapter rechecks them after admission and after provider apply, and before and
after refresh scans. A failed or unavailable check stops execution. If a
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
