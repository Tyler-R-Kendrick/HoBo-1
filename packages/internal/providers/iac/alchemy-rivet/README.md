# @hobo/iac-alchemy-rivet

The SDK release stages this extension as `@hobo-labs/platform-sdk/provisioning/alchemy/rivet` and its
runtime as `@hobo-labs/platform-sdk/runtimes/rivet`. Examples below use workspace imports;
external consumers use the corresponding public names after a release is published.

RivetKit runs the actors. The runtime package provides the actor implementations,
and this IaC package maps Bindle declarations to Alchemy resources. A
`Rivet.DurableObject` or `Rivet.Pool` declaration alone does not identify who
hosts the nodes or durable storage. Supply a pool host and inventory each
billable resource under the provider, account and product that actually cover
it. Select Rivet Cloud as a host only for an explicitly managed deployment.

`describeRivetPrimitiveSupport` reports `hosting.requiresHost` and
`hosting.builtInPricing` independently of each mapping's operations. There is
no built-in rate card. To use budget routing, [supply a model for the hosting
inventory](../alchemy/README.md) and inspect
`assessment.providerCoverage.providers` on the resulting target. Missing
pricing excludes the target from price ranking. Only explicit unpriced
authorization can bypass budget evaluation, with unbounded exposure recorded.

`createRivetSchedulerMapper` maps a standalone schedule declaration to an
attested Rivet durable actor. The host binds the scheduler client and reconciles
uncertain registrations before retrying. Recurring intervals must be at least
five seconds. Cron expressions use UTC and accept numeric, wildcard, or
wildcard-step minute, hour, and month fields. A day-of-month (`1`–`31`) or
weekday (`0`–`6`, Sunday through Saturday) can be numeric or use `*/N` when
the other day field is `*`. Weekdays also accept uppercase `SUN`, `MON`,
`TUE`, `WED`, `THU`, `FRI`, and `SAT`, plus ascending numeric or named ranges such as `1-5` or `MON-FRI`. Mixed and reversed ranges are denied. Steps range from 1 to 31 for the day-of-month
and 1 to 7 for the weekday, starting at 1 and 0 respectively; impossible
dates are denied. Explicit
start times, jitter, and other cron expressions are unsupported. Include
actor execution and storage in the pricing model: individual scheduling calls
do not perform budget admission.

The mapper follows parse, don't validate: `bindRivetDurableTopicSource`
captures a source fence and returns the checked `RivetStandaloneSource` as a
parsed domain type after authenticating the runtime's locally branded actor,
the registry, pool authority and host verifier. The TypeScript type is not a
nominal security proof; the resource constructor rechecks the source before
the provider effect and during deployment. The source-claim protobuf and CUE
model document the portable values passed to the host verifier; the live
function and actor identities are verified separately and are not serialized.

The declaration is a command to construct a single Alchemy resource. Topic
commands and events belong to the Rivet actor's retained log; this composition
owns no event store, materialized view, projection, snapshot, or read store.
The actor's durable storage and its recovery guarantees remain the host's
responsibility, as described in the runtime guide below.


`@hobo/iac-alchemy-rivet` maps the opt-in
`@hobo/runtime-rivet` retained topic-log actor to an Alchemy
`Rivet.DurableObject`. Its explicit
`RIVET_DURABLE_TOPIC_LOG_CAPABILITIES` profile supports topic creation,
publication, retained-log reads, audit and compaction. Consumer groups, leases,
acknowledgements and dead letters are unsupported. This partial asynchronous
profile does not implement the full HoBo Bindle topic or message bus contract;
their capability reporting remains unsupported for the retained-log actor.

`createRivetBindleMessagingApplication` in `@hobo/iac-alchemy-rivet/bindle-messaging`
composes the topic host with named remote queue transports for one HTTP handler.
The caller supplies and verifies each queue actor and transport, including limits;
queue operations remain subject to their declared grants. Revocation prevents
future queue operations, and an unknown result must be reconciled by operation ID.
`createRivetBindleMessagingMappers` from `@hobo/iac-alchemy-rivet/bindle-messaging-mapper`
maps the application and its captured topic and queue dependencies to one
Alchemy `Rivet.DurableObject` pool. It checks the complete graph, actor registry
and host-verified source and pool; the reporting lists the union of operations
available across the captured resources, with each resource's grants enforced
separately. The supplied transport must address the attested queue actor.
The bounded `BindleMessagingMapping` model covers one application, one topic,
one queue, grant matching, registry and graph checks, and single-resource
accounting. It assumes that the host's attestations are truthful; it does not
prove the mapper implementation or the provider's behavior. The bounded
`RivetMessagingBudget` model checks that this single physical resource is
accounted for before admission, a bounded budget requires a complete supplied
model, and unpriced admission requires an absent model and explicit policy. It
abstracts the mapper, financial authority and host attestations; it does not
prove their implementations.
The local Rivet engine integration test previews the Alchemy-selected pool,
starts the selected application source, and exercises topic publication and
queue enqueue from both web and UI handlers. It checks repeated calls and rejects
another tenant; the Alchemy provider itself is simulated in that test.

The KV and bucket probes use the same local registry lifecycle and exercise
HTTP authorization, component dispatch, revocation and journal correlation.
Each probe supplies its own graph, mapper validation and guest operations.
The bucket probe also checks that an undeclared delete never reaches storage.

The bucket and key-value adapters share graph validation, immutable grant
snapshots and DurableObject mapping. Each adapter keeps its own application
registry and compiles its own operations. A verified application for one
storage kind cannot authorize the other kind. The shared SQLite fixture exercises both directions of this rejection alongside each adapter’s operation checks.

## HTTP application with key-value storage

One application can bind one named asynchronous key-value dependency to a
Rivet actor in the same Alchemy `Rivet.DurableObject` pool:

```ts
import { bindle, sessionReplay } from "@hobo/bindles";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import { createRivetAsyncKvActor } from "@hobo/iac-alchemy-rivet/kv";
import { bindRivetBindleKvEntrypoint, createRivetBindleKvApplication } from "@hobo/iac-alchemy-rivet/bindle-kv";
import { createRivetBindleKvMappers } from "@hobo/iac-alchemy-rivet/bindle-kv-mapper";
import { setup } from "rivetkit";

const shop = bindle("shop", (b) => {
  const settings = b.kv().allow("get", "set");
  return { settings, web: b.web().with(sessionReplay({ enabled: false })).dependsOn(settings) };
});
const storage = createRivetAsyncKvActor(host.kvActorOptions);
const app = createRivetBindleKvApplication({
  actorName: "web",
  storage,
  transport: host.kvTransport,
  verifyScope: (claim) => host.verifyKvScope(claim),
  authorize: (claim) => host.authorizeHttp(claim),
  graph: { bindleName: shop.name, applicationName: "web", resources: shop.resources, edges: shop.edges },
  resourceName: "settings",
  maxInFlight: 8,
  timeoutMs: 5000,
  verifyKv: (claim) => host.authorizeKv(claim),
  application: (kv) => async () => {
    const result = await kv.get("greeting");
    return result.status === "ok"
      ? Response.json({ greeting: result.value && new TextDecoder().decode(result.value) })
      : Response.json(result, { status: 503 });
  },
});
const registry = setup({ use: { web: app.application.http.actor, [storage.actorName]: storage.actor } });
const mappers = createRivetBindleKvMappers({
  application: app,
  source: { ...host.httpSource, registry, binding: app.application.http },
  poolDigest: host.poolDigest,
  isolationDigest: host.isolationDigest,
  poolHost: host.poolHost,
  verifyPool: (claim) => host.verifyExclusivePool(claim),
});
const program = mapBindleToAlchemy(bindRivetBindleKvEntrypoint(shop, app), mappers, {
  assessRequirements: (requirements) => host.assessRequirements(requirements),
});
```

The application factory also receives the scoped `hobo:keyvalue/store@0.1.0`
async WIT host as its second argument. The shared messaging composition exposes
the same interface as `kv.wit("settings")`. A component runtime must connect
that host through an async-capable execution path.
The live Rivet composition test also runs a verified component with key-value,
bucket, queue and topic hosts together against the mapped actor resources.

The supplied `host` owns source, transport, storage, pool and authorization
attestations. The scoped store enforces the declared operations and reports
unknown mutations; reconcile those before retrying. The host must bound actor
instances and total storage. This mapping exposes the asynchronous JavaScript store and async WIT host. The
capability report describes the host requirement and any undeclared operations. The
single physical pool still needs a complete supplied price model for bounded
budget routing, or an explicit unpriced policy. The live test uses a real
local Rivet engine and runs a compiled component through the scoped async WIT
host against the actor; its source and pool attestations are test stubs.
The finite `RivetKvBinding` model checks one pool, grant, operation and
revocation under host-attestation assumptions; it does not prove the code,
Rivet, or the supplied authorities.

## HTTP application with a bounded bucket

The standalone bucket mapper binds one named `b.bucket()` dependency to the
same Alchemy `Rivet.DurableObject` pool as an HTTP application. Create a
`createRivetBindleBucketApplication` using the same actor, transport, graph,
scope and pool authorities as the key-value example, with `resourceName` set
to the bucket name and `verifyBucket` authorizing the exact object operation,
storage key and isolated namespace. Its application factory receives a store
with asynchronous `read`, `write` and `delete` methods. A write supplies the
object name, content type, byte body, byte size and SHA-256 digest. Use
`bindRivetBindleBucketEntrypoint` and `createRivetBindleBucketMappers` to map
the Bindle; these exports are available from the `bindle-bucket` and
`bindle-bucket-mapper` package subpaths.
The factory's second argument is the scoped asynchronous
`hobo:blobstore/store@0.1.0` host; a composed application obtains it with
`buckets.wit("assets")`. `instantiateBindleBucketAsync` can connect one such
host after the caller verifies the component digest, import list and factory.
It requires asynchronous suspension and fences the scope after unresolved
startup. A component with additional imports requires verified composition.

This mapping limits a body to 20,480 bytes and requires the host to attest
exclusive access to the bucket's byte-store namespace and tenant isolation.
Rivet's actor storage bounds and the shared pool must be included in any
supplied pricing model. Unknown writes and deletes require reconciliation.
The mapper reports that blob events, presigned URLs and streaming are
unsupported. The live test uses a local Rivet engine;
its source, pool and transport attestations are test stubs.
`createRivetBucketRecordBinding` captures the same grant, actor and transport
for a host that composes multiple application dependencies. Its scope and
object authorities are rechecked during use; an unverified or revoked binding
cannot be used as a verified record.

Define the actor and its registry in a module that is safe for the IaC planner
to import:

```ts
// events.ts
import { setup } from "rivetkit";
import { createRivetDurableTopicActor } from "@hobo/runtime-rivet";
import { host } from "./host.js";

export const events = createRivetDurableTopicActor({
  actorName: "events",
  semanticDigest: host.topicSourceFence.environmentDigest,
  now: () => host.trustedClock.nowMs(),
  resolveScope: (input) => host.resolveTopicScope(input),
  authorize: (claim) => host.authorizeTopicOperation(claim),
  verifyIngress: (claim) => host.verifyBoundedTopicIngress(claim),
});
export const registry = setup({ use: { events: events.actor } });
```

Alchemy runs the separate, source-fenced pool entrypoint:

```ts
// events-main.ts
import { registry } from "./events.js";
registry.start();
```

The IaC declaration imports the inert definition and specifies the absolute
path to that exact entrypoint:

```ts
import { rivetDurableTopicResource } from "@hobo/iac-alchemy-rivet";
import { events, registry } from "./events.js";

const topicLog = rivetDurableTopicResource({
  main: absoluteEventsMainPath,
  resourceName: "events",
  bindleName: "events-app",
  sourceDigest,
  sourceFence: host.topicSourceFence,
  poolDigest,
  isolationDigest,
  poolHost,
  registry,
  binding: events,
  verifySource: (claim) => host.verifyTopicSourceAndExclusivePool(claim),
});
```

Pass the binding returned by the topic factory directly to the resource. TypeScript
rejects object spreads for both retained logs and buses. At runtime the host checks
the original registered object and the source fence. The claim sent to Alchemy
is checked against the generated protobuf fields, and CUE vets its data fixtures.

The actor's captured `semanticDigest` must equal the source fence's
`environmentDigest`, which appears in the authorized Alchemy plan. Equality
is only an identity check: the trusted host must independently attest that the
digest covers the complete executable and dependency closure, actor identity,
fixed profile, behavior-affecting configuration and build/upload environment.
The actor brand is local to one `@hobo/runtime-rivet` module instance. In the
IaC process, construct the actor using the same installed runtime instance that
the mapper resolves as its dependency; duplicate runtime copies fail closed as an
unrecognized binding. The separately bundled pool process constructs its own
actor, whose exact source and configuration the host must attest independently.
It must also verify that the main starts this exact registry and authorized
policies on the attested exclusive pool. The plan's complete
`composite.sourceRequirements` must include
`{ resourceId: "events", resourceType: "Rivet.DurableObject", bindleName:
"events-app", applicationName: "events", sourceKind: "rivet-async-topic",
sourcePath: absoluteEventsMainPath }`.

The host must authenticate tenant and instance scope, enforce ingress and
response limits, fence previous owners, and independently provide durable
storage and a monotonic clock. Deleting or recreating the actor can destroy
its retained log and idempotency records; state transfer, draining and verified
destruction authorization are host obligations. See the
[runtime actor guide](../../runtime/rivet/DURABLE-TOPIC-ACTOR.md)
for exact bounds and failure outcomes. The target is unpriced unless the host
supplies an authorized pricing model; unpriced execution requires its own
explicit policy decision.

## Durable topic bus

Use `createRivetDurableTopicBusActor` with an independently verified `authorizeInstanceScope` callback, then pass its branded binding to `rivetDurableTopicBusResource`. The bus profile supports subscriptions, consumer groups, delivery leases, acknowledgement, dead letters, compaction, and audit within its advertised limits. Its host must fence the complete instance, including all dead-letter destinations, and authenticate the same source and pool evidence as the retained log.

## HTTP application with a topic bus

`@hobo/iac-alchemy-rivet/http-topic-bus` composes one HTTP actor with a separately authorized durable bus actor in the same verified Rivet registry. The application factory receives the bound bus client:

```ts
import { setup } from "rivetkit";
import {
  createRivetHttpTopicBusApplication,
  createRivetHttpTopicBusMappers,
} from "@hobo/iac-alchemy-rivet/http-topic-bus";

// bus is a branded createRivetDurableTopicBusActor result.
// host supplies authenticated clientOptions and verifies the exact binding.
const app = createRivetHttpTopicBusApplication({
  actorName: "web",
  bus,
  clientOptions: host.busClientOptions,
  verifyScope: (claim) => host.verifyBusScope(claim),
  authorize: (claim) => host.authorizeHttp(claim),
  application: (messages) => async (request) => {
    const result = await messages.publish(host.messageFor(request));
    return Response.json({ status: result.status });
  },
});
const registry = setup({ use: { web: app.http.actor, events: bus.actor } });
const mappers = createRivetHttpTopicBusMappers({
  application: app,
  source: { ...host.httpSource, registry, binding: app.http },
  poolDigest: host.poolDigest,
  isolationDigest: host.isolationDigest,
  poolHost: host.poolHost,
  verifyPool: (claim) => host.verifyExclusivePool(claim),
});
```

The host must fence the complete source, registry, transport and pool through each request and response. An unknown publish result can have committed and must be reconciled. The raw bus composition above does not map a Bindle topic dependency. The finite model in `model/RivetHttpTopicBus.tla` checks a bounded authority and timeout abstraction; it does not prove the implementation or host.

For a Bindle that declares named topics, use the scoped composition instead:

```ts
import { bindle, sessionReplay } from "@hobo/bindles";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import {
  bindRivetBindleTopicEntrypoint,
  createRivetBindleTopicBusApplication,
  createRivetBindleTopicBusMappers,
} from "@hobo/iac-alchemy-rivet/http-topic-bus";
import { setup } from "rivetkit";

const shop = bindle("shop", (b) => {
  const orders = b.topic().allow("publish");
  return {
    orders,
    web: b.web().with(sessionReplay({ enabled: false })).dependsOn(orders),
  };
});

// The host supplies the branded bus, credentials, authorities and durable IDs.
const app = createRivetBindleTopicBusApplication({
  actorName: "web",
  bus,
  clientOptions: host.busClientOptions,
  verifyScope: (claim) => host.verifyBusScope(claim),
  authorize: (claim) => host.authorizeHttp(claim),
  bindle: {
    bindleName: shop.name,
    applicationName: "web",
    resources: shop.resources,
    edges: shop.edges,
    bindings: [{ resourceName: "orders", topic: "orders", subscriptions: [] }],
  },
  operations: host.persistedTopicOperations,
  hostOptions: (client) => host.topicHostOptions(client),
  application: (topics) => async (request) => {
    const outcome = await topics.topic("orders").publish(host.messageFor(request));
    return Response.json({ status: outcome.tag });
  },
});
const registry = setup({ use: { web: app.http.actor, [bus.actorName]: bus.actor } });
const mappers = createRivetBindleTopicBusMappers({
  application: app,
  source: { ...host.httpSource, registry, binding: app.http },
  poolDigest: host.poolDigest,
  isolationDigest: host.isolationDigest,
  poolHost: host.poolHost,
  verifyPool: (claim) => host.verifyExclusivePool(claim),
});
const program = mapBindleToAlchemy(
  bindRivetBindleTopicEntrypoint(shop, app),
  mappers,
  { assessRequirements: (requirements) => host.assessRequirements(requirements) },
);
```

The host must persist each provisioning operation ID across process restarts and reuse it when an outcome is unknown. The current mapping supports one captured HTTP application and its named topics; other application dependencies and topic dependents are rejected. It provisions journals before starting the handler and reports an unavailable response if provisioning is not confirmed.
Provisioning and scope failures return HTTP 503 even if application code changes
built-in array prototypes. The topic binding tests exercise those failure responses.
The mapper validates the complete graph and counts the shared
`Rivet.DurableObject` once in the financial inventory. The host must attest the
exact binding, source and exclusive pool before application startup.

The adapter derives its provisioning graph and mapper grant claims from the same
captured topic bindings, so later changes to caller-owned graph data cannot
change one independently of the other. The shared runtime uses its captured
array mapping intrinsic while compiling the graph.

The bounded `BindleTopicMapping` model checks a web or UI app and one UI
operation alongside the captured topic graph. It assumes authoritative verifier
claims, sequential provisioning and stable retry identities. It does not prove
the TypeScript implementation or the external provider.

The local Rivet engine test builds the selected pool source with Alchemy,
starts the mapped application and durable topic actor, and exercises retries and
tenant isolation. Its Alchemy provider is simulated; it does not verify hosted
Rivet deployment, networking or billing.

The topic actor source fence includes the shared runtime topic journal.

The local Rivet engine test uses a fixed test-only token instead of reading
user credentials.

The Rivet HTTP application binding also accepts UI kits as HTTP entrypoints; UI
`render` and `drive` operations remain unsupported.

## Asynchronous WIT queue resource

`rivetDurableQueueResource` maps a branded `createRivetDurableQueueActor`
binding to an Alchemy `Rivet.DurableObject`. The standalone registry must
contain exactly the named queue actor. The source fence's environment digest
must equal the binding's derived `semanticDigest`, which covers the supplied
implementation digest, queue key, allowed operations, limits and actor capacity
settings. Its allowed operations must match the Bindle queue declaration.

```ts
import { setup } from "rivetkit";
import {
  createRivetDurableQueueActor,
  rivetDurableQueueResource,
} from "@hobo/iac-alchemy-rivet";
import { host } from "./host.js";

const jobs = createRivetDurableQueueActor({
  actorName: "jobs",
  queueKey: "jobs",
  allow: ["enqueue", "dequeue"],
  semanticDigest: host.queueImplementationDigest,
  limits: host.queueLimits,
  now: () => host.clock.nowMs(),
  maxInFlight: 32,
  timeoutMs: 10_000,
  authorize: (claim) => host.authorizeQueueActor(claim),
});
const registry = setup({ use: { jobs: jobs.actor } });
const resource = rivetDurableQueueResource({
  ...host.queueSource({ registry, binding: jobs }),
  binding: jobs,
  registry,
});
```

The host supplies the immutable source fence, exclusive pool, trusted ingress,
physical ownership and epoch fencing, persistent storage, and storage quotas.
The fence's `environmentDigest` must be `jobs.semanticDigest`. To map a Bindle
queue declaration, pass `createRivetDurableQueueMapper(source)` as the `queue`
mapper to `mapBindleToAlchemy`. The mapper provisions the standalone queue; a
consuming application still needs a compatible dependency binding. The resource
does not attach a financial model. Supply one through the Alchemy target's
financial configuration when budget-aware routing is required.

`createRivetHttpWitQueueApplication` binds a Rivet HTTP actor's handler to a
scoped asynchronous queue host. The transport verifier must attest the exact
queue actor and tenant scope. The queue host checks the actor's permissions,
remote limits, and host authorization before dispatch and disclosure.

```ts
import { createRivetHttpWitQueueApplication } from "@hobo/iac-alchemy-rivet";

const application = createRivetHttpWitQueueApplication({
  actorName: "web",
  queue: jobs,
  transport: client.jobs.getOrCreate(["tenant-a", "jobs"]),
  verifyScope: (claim) => host.verifyQueueTransport(claim),
  authorizeHttp: (claim) => host.authorizeHttp(claim),
  authorizeQueue: (claim) => host.authorizeQueueCall(claim),
  now: Date.now,
  maxInFlight: 32,
  timeoutMs: 10_000,
  application: (queue) => async (request) => {
    const operation = host.queueOperationFromRequest(request);
    const outcome = await queue.enqueue({
      operation,
      message: { idempotencyKey: "job-1", body: new Uint8Array([1]), attributes: [] },
    });
    if (outcome.tag === "unknown" || outcome.tag === "expired") {
      return Response.json({
        tag: outcome.tag,
        operation: { id: outcome.val.id, expiresAtMs: outcome.val.expiresAtMs.toString() },
      }, { status: outcome.tag === "unknown" ? 503 : 409 });
    }
    return Response.json(outcome);
  },
});
```

The request operation must be stable across retries. Retry an `unknown` outcome
with the same operation; an `expired` operation requires reconciliation.

Map the application and its queue together with
`createRivetHttpWitQueueMappers`. Both declarations share the one verified
Rivet pool and the queue's declared permissions must match the actor binding:

```ts
import { bindle, sessionReplay } from "@hobo/bindles";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import { createRivetHttpWitQueueMappers } from "@hobo/iac-alchemy-rivet";

const definition = bindle("queue-app", (b) => {
  const jobsResource = b.queue().allow("enqueue", "dequeue");
  return {
    jobs: jobsResource,
    web: b.web(application.http.entrypoint)
      .with(sessionReplay({ enabled: false }))
      .dependsOn(jobsResource),
  };
});
const applicationRegistry = setup({
  use: { jobs: jobs.actor, web: application.http.actor },
});
const mappers = createRivetHttpWitQueueMappers({
  bindleName: "queue-app",
  application,
  ...host.applicationPoolSource({ application, registry: applicationRegistry }),
  verifyPool: (claim) => host.verifyPool(claim),
});
const deployment = mapBindleToAlchemy(definition, mappers, {
  assessRequirements: (requirements) => host.assessRequirements(requirements),
});
```

This composition maps one queue and one HTTP application to a shared
`Rivet.DurableObject`. The target's supplied pricing model must cover that
resource's storage and requests for budget-aware deployment routing. Individual
queue calls do not perform budget admission.

## Rivet document actor

`createRivetDocumentMapper` maps an explicitly supplied document actor to an
Alchemy `Rivet.DurableObject`. Its capability report supports reads and atomic
writes; query, administration and application dependency bindings remain
unsupported. The host retains dataset initialization and supplies an attested,
exclusive pool, source fence, storage quota and per-operation authority.

```ts
import { bindle } from "@hobo/bindles";
import { createRivetDocumentActor } from "@hobo/runtime-rivet";
import { createRivetDocumentMapper } from "@hobo/iac-alchemy-rivet/document-mapper";
import { setup } from "rivetkit";

const orders = createRivetDocumentActor({
  actorName: "orders",
  semanticDigest: host.documentImplementationDigest,
  maxInFlight: 16,
  timeoutMs: 10_000,
  authorize: (claim) => host.authorizeDocumentActor(claim),
});
const registry = setup({ use: { orders: orders.actor } });
const source = host.documentSource({ binding: orders, registry });
const app = bindle("shop", (b) => ({ orders: b.data().allow("read", "write") }));
const mappers = { data: createRivetDocumentMapper(source) };
```

Pass `app` and `mappers` to `mapBindleToAlchemy`. The source fence's
`environmentDigest` must equal `orders.semanticDigest`; the host independently
attests the actor, registry and executable closure. The resulting inventory
contains the actor once. Supply a pricing model covering that resource to use
budget ranking and admission, or explicitly authorize unpriced routing. A
partial model cannot take the unpriced path. Runtime calls are not independently
budget-routed. Construct `createRivetDocumentClient` around the verified actor
transport, then use `createAtomicDocumentEngine` and
`createBindleDocumentRecordScope` to hand applications only their record grants.
The standalone mapper does not attach that scope to an application automatically.

To bind the document actor directly to an HTTP application, use the shared-pool
composition. The host provides the exact Bindle graph, verified actor transport,
source fence, and record authorization. Dataset administration remains with the
host; the application receives only its declared read and write port.

```ts
import { bindle, sessionReplay } from "@hobo/bindles";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import {
  createRivetHttpDocumentApplication,
  createRivetHttpDocumentMappers,
} from "@hobo/iac-alchemy-rivet";
import { setup } from "rivetkit";

const application = createRivetHttpDocumentApplication({
  actorName: "web",
  document: orders,
  graph: host.bindleDocumentGraph("shop", "web"),
  client: host.documentClientOptions(orders),
  verifyScope: (claim) => host.verifyDocumentTransport(claim),
  authorizeRecord: (claim) => host.authorizeDocumentRecords(claim),
  authorizeHttp: (claim) => host.authorizeRequest(claim),
  application: (records) => async () => Response.json(
    await records.read({ dataset: "orders", tenant: "tenant-a", key: host.encodedOrderKey("order-1") }),
  ),
});
const definition = bindle("shop", (b) => {
  const ordersResource = b.data().allow("read", "write");
  return {
    orders: ordersResource,
    web: b.web(application.http.entrypoint)
      .with(sessionReplay({ enabled: false }))
      .dependsOn(ordersResource),
  };
});
const registry = setup({ use: { orders: orders.actor, web: application.http.actor } });
const mappers = createRivetHttpDocumentMappers({
  bindleName: "shop",
  application,
  ...host.applicationPoolSource({ application, registry }),
  verifyPool: (claim) => host.verifyPool(claim),
});
const deployment = mapBindleToAlchemy(definition, mappers, {
  assessRequirements: (requirements) => host.assessRequirements(requirements),
});
```

The mapper checks the application, graph, grants, source and registry together,
then inventories the shared pool once. The host must provision the dataset and
ensure its pricing model covers the shared pool and its durable storage. The
local Rivet engine test exercises the mapped entrypoint; it does not establish
production availability or billing behavior.

The finite `RivetDocumentBinding` model checks mapping, deadlines, dispatch,
commit, revocation and disclosure. It includes denial or expiration before
dispatch, and an unknown result from a lost response that may precede a later
commit. Mutation and reachability checks exercise the guards and the late-commit
scenario. The model assumes the host's attestations and does not verify the
implementation or Rivet's production behavior.

Scope and record authority callbacks are synchronous. If either returns an
object or a promise, the decision is denied and that authority slot is
quarantined for the lifetime of the application; repeated invalid decisions
cannot create unbounded in-flight authority work. Recreate the application
with a corrected callback to restore the quarantined capacity.

`createRivetDocumentRecordBinding` also composes with
`createRivetBindleMessagingApplication`. Supply the same Bindle graph and the
host-verified document transport, then pass the binding in `documents`. The
application receives named, grant-scoped topic, queue, document, key-value and
bucket ports:

```ts
import { createRivetDocumentRecordBinding, createRivetKvRecordBinding, createRivetBucketRecordBinding } from "@hobo/iac-alchemy-rivet";
import { createRivetBindleMessagingApplication } from "@hobo/iac-alchemy-rivet/bindle-messaging";

const documentBinding = createRivetDocumentRecordBinding({
  actorName: "web",
  document: orders,
  graph: host.bindleDocumentGraph("shop", "web"),
  client: host.documentClientOptions(orders),
  verifyScope: (claim) => host.verifyDocumentTransport(claim),
  authorizeRecord: (claim) => host.authorizeDocumentRecords(claim),
});
const kvBinding = createRivetKvRecordBinding({
  actorName: "web",
  resourceName: "settings",
  graph: host.bindleDocumentGraph("shop", "web"),
  storage: host.settingsActor,
  transport: host.settingsTransport,
  maxInFlight: 8,
  timeoutMs: 5000,
  verifyScope: (claim) => host.verifyKvScope(claim),
  verifyKv: (claim) => host.authorizeKv(claim),
});
const bucketBinding = createRivetBucketRecordBinding({
  actorName: "web",
  resourceName: "assets",
  graph: host.bindleDocumentGraph("shop", "web"),
  storage: host.assetsActor,
  transport: host.assetsTransport,
  maxInFlight: 8,
  timeoutMs: 5000,
  verifyScope: (claim) => host.verifyBucketScope(claim),
  verifyBucket: (claim) => host.authorizeBucket(claim),
});
const composition = createRivetBindleMessagingApplication({
  ...host.topicAndQueueOptions,
  documents: [documentBinding],
  kv: [kvBinding],
  buckets: [bucketBinding],
  application: (topics, queues, documents, kv, buckets) => async () => {
    const record = await documents.document("orders").read({
      dataset: "orders", tenant: "tenant-a", key: host.encodedOrderKey("order-1"),
    });
    const settings = await kv.store("settings").get("greeting");
    const asset = await buckets.bucket("assets").read("logo");
    return Response.json({ record, settings, asset });
  },
});
```

The shared mapper validates each captured grant and the exact registry, then
emits one `Rivet.DurableObject` for the pool. Its `verifyPool` claim includes
`topicBus`, `topicBindings`, `queueBindings`, `documentBindings`, `kvBindings`,
`bucketBindings`, `jobBindings` and `scheduleBindings`, so the host can attest
each captured grant and actor. The source fence must cover the entire
executable closure, and the pricing model must cover the shared pool and all of
its storage and requests. The bounded `BindleComposedMapping` model checks
one-resource accounting, agreement of grants, registry, graph, bindings and
the captured resource claim, and the exclusion of topics in topicless mode;
it is an abstract model of those decisions, not a proof of the Rivet runtime.

The `queues` list may be empty when the Bindle has no queue dependency. The
mapper only exposes a queue mapper when a queue is captured, and only exposes a
data mapper when a document binding is captured. Key-value bindings are optional,
and their mapper reports the async-capable host requirement. The captured actor and transport must address the same isolated store.
Topics are optional as well. Use `mode: "topicless"` for an application without
topic dependencies: omit `bus`, `clientOptions`, `operations` and `hostOptions`,
and supply an empty `bindings` array, an `environmentDigest`, a `verifyScope`
callback and an HTTP `authorize` callback. The application factory receives
the queue, document, key-value, bucket, job, schedule and external access hosts
in that order.
Bind the entrypoint with `bindRivetBindleMessagingEntrypoint` and use the same
composed mapper. Its pool verification claim has an undefined `topicBus` and no
topic bindings. The registry, source fence and pricing must cover every actor
that is actually present. Topic declarations are rejected in topicless mode.
The composed mapper requires at least one captured dependency; use
`createRivetPrimitiveMappers` for a standalone app with no dependencies.

```ts
const application = createRivetBindleMessagingApplication({
  mode: "topicless",
  actorName: "web",
  environmentDigest: host.environmentDigest,
  verifyScope: (claim) => host.verifyScope(claim),
  authorize: (request) => host.authorize(request),
  bindle: { ...host.graph, bindings: [] },
  queues: host.queues,
  kv: host.kvBindings,
  now: Date.now,
  verifyQueue: (claim) => host.verifyQueue(claim),
  application: (queues, _documents, kv) => async (request) => {
    const settings = await kv.store("settings").get("greeting");
    const job = await queues.queue("jobs").enqueue({
      operation: host.operationFor(request),
      message: { idempotencyKey: host.jobKey(request), body: new Uint8Array(), attributes: [] },
    });
    return Response.json({ settings: settings.status, job: job.tag });
  },
});
const deployed = bindRivetBindleMessagingEntrypoint(bindle, application);
```

An `unknown` queue outcome requires reconciliation before retrying.

An application with declared external endpoints supplies `verifyExternal` to
attest each captured claim. Its external accessor checks the verifier on each
lookup; claims and revocation remain with the host. Revocation invalidates both
topic-backed and topicless application bindings. A provider mapper must attest
and account for those claims when constructing a shared pool. A request already
in flight may have produced effects before revocation and requires reconciliation. The
bounded `RivetExternalLifecycle` model checks admission and response decisions
for both modes, including revocation during verification or handling; it assumes
the host enforces those decisions and does not prove the runtime implementation.

## Rivet job submissions

`createRivetJobMapper` maps a HoBo job declaration to an Alchemy
`Rivet.DurableObject` using a verified actor and source. The mapper supports
`submit`; it does not report job completion or bind standalone clients to an
application. `createRivetHttpJobApplication` and `createRivetHttpJobMappers`
bind a job to a verified HTTP actor and its declared dependency.

A submission with an unknown outcome may have been accepted. Reconcile the
receipt before retrying. Native delivery may execute a handler more than once,
so the handler must tolerate repeated execution. A supplied pricing model must
cover the actor, execution, and storage; individual job submissions do not run
budget admission.

## Rivet mappings, actor runtimes and hosts

This package owns the Alchemy Rivet mappers (`@hobo/iac-alchemy-rivet/mappers`, `/namespace`, `/queue`, `/kv`, `/http-kv`, `/http-queue`, `/multi`, `/standalone`, `/composition`), the actor runtimes (`/runtime`, `/queue/runtime`, `/kv/runtime`) and the Rivet hosts for the CD, CI and identity Alchemy Domain models (`/host/cd`, `/host/ci`, `/host/identity`). The provider-neutral in-memory, HTTP and SQLite hosts remain in `@hobo/iac-alchemy/host/*`. The bounded TLA+ models referenced below live in `@hobo/iac-alchemy`.

The `@hobo/iac-alchemy-rivet/mappers` entry point binds HoBo HTTP applications, including
HTTP-served UI kits, to Alchemy Rivet DurableObjects. UI `render` and `drive`
operations remain unsupported and cannot be granted. `@hobo/iac-alchemy-rivet/runtime` provides the
actor runtime without importing the IaC provider, and `@hobo/iac-alchemy-rivet/multi`
maps multiple applications to separately attested pool and runner domains.
The host must verify each source and dependency closure, authenticate requests,
and attest exclusive canonical pool and runner isolation domains across all
active stacks, maintaining ownership through deletion and reconciliation. It
must include every pool and its infrastructure in the financial inventory. The
Rivet HTTP mapper requires each resource FQN to equal its actor name, so use
distinct actor names or independently isolated stacks and pools; placing these
actors inside an Alchemy namespace is rejected. Rivet Bindle storage, queues,
topics, resource dependencies and enabled replay are rejected explicitly when
they are not supported by the mapping.
`describeAlchemyPrimitiveSupport` reports only the HTTP kinds represented by
the supplied Rivet source or sources. Those mappings are partial because they
require a matching attested source, exclusive pool, disabled replay and no
resource dependencies. A source for one HTTP kind does not authorize another.
`describeRivetPrimitiveSupport(catalog, mappers)` also explains every missing
primitive, including why a Rivet DurableStream is not a HoBo topic and why the
standalone JSON queue does not satisfy the byte-and-attribute queue port. When a
verified WIT queue mapping is supplied by `@hobo/iac-alchemy-rivet`, pass that exact
mapper set to the report to see its operations and limitations.

```ts
import { CATALOG } from "@hobo/bindles";
import {
  createRivetPrimitiveMappers,
  describeRivetPrimitiveSupport,
} from "@hobo/iac-alchemy-rivet/mappers";

const mappers = createRivetPrimitiveMappers(source); // host-attested Rivet source
const coverage = describeRivetPrimitiveSupport(CATALOG, mappers);
const topic = coverage.find((entry) => entry.kind === "topic");
// topic.status is "unsupported"; topic.reason explains the missing semantics.
```

The Rivet HTTP binding authorizes a snapshot of the actor key, HTTP method,
URL and headers before starting application code. It transfers the request
body stream to the application without buffering it; callers must not consume
the original stream after handoff. The authorization callback does not inspect
or authenticate the body.
Each Rivet source also needs an `AlchemySourceFence` and a matching entry in
the composite guard's `sourceRequirements`. The trusted host must keep the
reviewed source, complete dependency closure, module cache, build toolchain and
uploaded artifact immutable through provider completion. Its verifier checks
the exact source claim and whether that fence remains active. The adapter
rechecks the claim before pool declaration, during planning and before provider
apply; a failed check after admission retains the reservation for reconciliation.
For a reconstructed deletion, the host must independently authenticate the
prior resource state and compare its `hashAlchemyPriorState` digest with the
historical source observation before approving the plan.
Alchemy does not run the multi-pool mapper while reconstructing a deletion;
the host's plan verifier must also authenticate the affected pool and runner
ownership and maintain its fencing until deletion completes.

The optional `@hobo/iac-alchemy-rivet/mappers` entry point maps one attested API, web,
or service entrypoint to an Alchemy Rivet `DurableObject`. The accompanying
`rivet/runtime` entry point binds the application handler to a Rivet actor. The
host must verify and fence the source, artifact and exclusive pool. This mapping
does not bind resource dependencies or enabled session replay. Other primitive
kinds require additional mappers; `describeRivetPrimitiveSupport` reports their gaps.
The package tests exercise an isolated local Rivet engine and Alchemy providers
with test doubles; a live cloud deployment has not been verified.

`@hobo/iac-alchemy-rivet/namespace` maps an infrastructure-only `project`
declaration to an Alchemy `Rivet.Namespace`:

```ts
import * as Redacted from "effect/Redacted";
import {
  rivetNamespaceBindleMappers,
  rivetNamespaceResourceId,
} from "@hobo/iac-alchemy-rivet/namespace";

const mappers = rivetNamespaceBindleMappers([{
  bindleName: "shop",
  resourceName: "project",
  endpoint: host.rivetEndpoint,
  namespaceName: "shop-prod",
  token: Redacted.make(host.rivetAdminToken),
}]);
const resourceId = rivetNamespaceResourceId("shop", "project");
// Include resourceId and resourceType "Rivet.Namespace" in the authenticated target inventory.
```

This mapping does not bind the project's resource ownership or dependencies.
The host must independently authenticate the control plane, namespace ownership,
inventory and pricing. Alchemy's Rivet provider cannot delete namespaces, so
HoBo refuses uncertain creation retries and namespace update, replacement,
rename, removal and destroy plans before admission. Reconcile an interrupted
creation independently; a retained namespace may continue to incur costs. Credentials
and provider state are sensitive; use a protected Alchemy state backend.
Do not include `Rivet.Namespace` in the host's `composite.mutableResourceTypes`:
that host declaration is reserved for resource types with a verified full
lifecycle, which this namespace does not have.
[`model/RivetNamespace.tla`](../alchemy/model/RivetNamespace.tla) checks a finite abstraction of these decisions and
does not prove the TypeScript implementation or the Rivet provider.

The namespace integration test runs Alchemy's actual `NamespaceProvider`
against an isolated local Rivet control plane. It checks that denied admission
creates nothing, creation follows an allowed test admission, a later preview is
unchanged, and HoBo rejects a destroy plan while the namespace remains present.
One namespace scenario uses routing and admission fixtures. The same local
engine test also uses HoBo's SQLite route and budget authorities:
missing pricing and an exhausted provider budget stop namespace creation, while
supplied pricing reserves the bounded liability before the Rivet API receives
the creation request. Ranking reports partial coverage for an unpriced target
and states that budget admission has not yet run. A separately authorized
unpriced namespace records unbounded exposure before its creation request and
reports budget bypass.
While that exposure is held, the test verifies that a later bounded deployment
is denied before reaching Rivet; it also verifies that an authorized unpriced
deployment is denied while a bounded reservation is held.
Policy proofs and pricing terms are test fixtures; this does not establish
production policy, pricing or Rivet Cloud behavior.

`@hobo/iac-alchemy-rivet/queue` additionally provides an opt-in asynchronous
JSON queue backed by a Rivet actor and an Alchemy `DurableObject`. Its runtime
uses durable transactions, idempotent enqueue keys and fenced delivery leases.
The host supplies authorization, a trusted clock, source fencing and exclusive
pool verification. The actor retains at most 10,000 messages and rejects new
ones at capacity. A timeout or lost response leaves the outcome unknown;
consumers must reconcile leases and fence their own effects. This queue does not
map HoBo's WIT queue or asynchronous durable topic ABI.
The finite [`model/RivetQueue.tla`](../alchemy/model/RivetQueue.tla) checks queue retry, lease and completion
decisions for one key, two payloads, at most two leases and three clock values.
It assumes atomic transactions and a trusted clock; it does not prove the
TypeScript implementation, host callbacks or provider behavior.

`@hobo/iac-alchemy-rivet/kv` provides an opt-in asynchronous byte-preserving
key-value actor mapped to Alchemy's Rivet `DurableObject`. It supports get, set,
delete and exists, with bounded keys, values and storage. Its exported
`RIVET_ASYNC_KV_CAPABILITIES` reports missing operations, including listing,
compare-and-set, TTL and watches. It has no durable idempotency or automatic
retries; an uncertain write requires reconciliation. The host supplies the
source, pool and ingress authorities and enforces single dispatch. This
standalone client does not itself bind a Bindle dependency; the scoped Bindle
KV mapper and async WIT host are described above.
The finite [`model/RivetKv.tla`](../alchemy/model/RivetKv.tla) checks one set or delete, a lost reply, late
commit and fenced retirement. It assumes an independently effective host fence
and does not prove the implementation, host callbacks or provider behavior.

`@hobo/iac-alchemy-rivet/http-kv` binds an HTTP application and its asynchronous
key-value actor in one Rivet program. The host must attest the exact registry,
source, transport, pool and isolation domain. HTTP authorization, storage
authorization and response disclosure remain distinct decisions, and an
uncertain write must be reconciled before retrying. This standalone binding
does not itself bind a Bindle storage dependency; use the scoped Bindle KV
mapper and async WIT host described above for that integration.
The bounded [`model/RivetHttpKv.tla`](../alchemy/model/RivetHttpKv.tla) checks one HTTP request and one write under
the host authority, fencing and draining assumptions described in the model;
it does not prove those assumptions or the implementation.

`@hobo/iac-alchemy-rivet/http-queue` binds an HTTP application and its asynchronous
JSON queue actor in one Rivet program. The host must attest the registry, source,
transport, pool and isolation domain. Admission and response authorization are
separate decisions; an uncertain queue operation requires reconciliation. This
does not implement the HoBo WIT queue or Bindle queue dependencies.
The bounded [`model/RivetHttpQueue.tla`](../alchemy/model/RivetHttpQueue.tla) checks one HTTP request and one enqueue
under its stated host authority, fencing and draining assumptions; it does not
prove those assumptions, the implementation or the provider.

The separate optional `@hobo/iac-alchemy-rivet` composition package maps the
Rivet retained-log and asynchronous topic-bus actors to Alchemy
`Rivet.DurableObject` resources. Its capability profiles distinguish the two.
The scoped topic composition can bind one HTTP application and its named
asynchronous topics to a shared resource. Host-owned source, pool, storage and
authorization evidence is required.

The isolation test scans selected shared runtime, Bindle, financial and policy
packages for literal Alchemy references, including escaped spellings. It does
not prove the absence of computed references or transitive dependencies.
The financial integration test builds broker, dispatcher and pricing as test
prerequisites; they are not dependencies of the adapter package.
The repository-level `test/iac-alchemy-integration.test.ts` exercise adds
ranked dispatcher execution, durable route SQLite, Rivet Alchemy resources, and
the RivetKit 3 runtime package in one host-shaped fixture. It imports the
Alchemy, Effect, Rivet and protobuf pins directly under their root-manifest
declarations (the same peer-aligned instances the adapter resolves) and builds
its pricing scenarios from `test/iac-alchemy-pricing-fixture.ts` beside it.
`test/better-auth-session-durability.test.ts` simulates sign-in, a process
restart (SQLite file reopen), and brokered signing-secret re-resolution so
session rows and cookie integrity survive host recycle. The session file is
the harness `sessionStorePath`. `openBetterAuthSessionStore` applies the pack
migration plan's `create-table` steps from `planBetterAuthRelationalMigrations`
to that file; there is no hand-written session DDL.
`test/better-auth-cross-box-session.test.ts` shares one file-backed session
database across two Alchemy host harness instances (two boxes, one relational
URL). `test/better-auth-onboarding-steps.test.ts` chains the executable onboarding
evidence steps (construction config → bundle plan → migrations → broker wire →
first session).
`test/better-auth-secret-providers.test.ts` models Alchemy-style secret-provider
**ordering** for auth-stack CI (construction-key merge only; **no** committed
`.env` files or live Infisical — synthetic fixtures and memory `SecretsPort`
only). `test/better-auth-host-harness.test.ts` exercises a minimal Better Auth host
fixture: construction-time `HOBO_AUTH_*` dotenv-shaped keys, in-memory Alchemy
state, a file-backed `sqlite` path (the same session file, not an in-memory
database), and `@hobo/packs-better-auth` bundle planning with camp `SecretsPort`
broker wire (synthetic signing material only; no live Worker/D1 deploy).
The bounded-model job has a 60-minute overall limit; individual model-checking
processes retain their own limits, and the CI timeout guard enforces this cap.
The bounded [`model/IacGrant.tla`](../alchemy/model/IacGrant.tla) checks grant and fencing decisions under stated
host assumptions; it does not prove the implementation or external provider.

### Standalone Rivet asynchronous queue

`@hobo/iac-alchemy-rivet/queue` provides a separate, asynchronous JSON queue
capability built on a real RivetKit actor and Alchemy `Rivet.DurableObject`.
It does not implement the byte-and-attribute WIT queue port or change Bindle
queue support reporting. Applications must explicitly use this client. The
separate asynchronous WIT queue mapping is described above; this JSON queue is
not a publish/subscribe topic.

The host supplies an independently authenticated authorizer for each actor
key and operation, and a trusted clock that remains monotonic across actor
migrations and does not jump ahead of real time. The actor stores messages,
idempotency keys, delivery attempts and lease state in one transactional Rivet
SQLite database per actor key. Identical enqueue retries return the original
message ID; a changed canonical JSON body or availability schedule under the
same key returns `idempotency-conflict`. HoBo's local queue currently deduplicates
by key even when a payload differs, so this opt-in capability is stricter.
Leases expire and receive a new fenced lease ID; complete, release and extend
check that ID. Completed deduplication records are retained. Each actor is
bounded to 10,000 retained messages, 100 messages per dequeue, a 24-hour lease,
and a 64-KiB JSON request. Once capacity is reached, enqueue fails explicitly;
records are never silently discarded to make space.

A lost or malformed response is `RivetAsyncQueueError` with
`code: "outcome-unknown"`. Retrying enqueue with the same key and completion
with the same message/lease are idempotent. A lost dequeue, release, or extend
response does not prove whether it committed: wait for or reconcile the lease
before issuing conflicting work. The queue only controls message delivery;
consumers must make their own external side effects idempotent or fenced.

The client bounds each call, including the complete response body, to ten
seconds. A timeout is `outcome-unknown`: it does not prove the actor stopped or
that a mutation failed. The actor also stops reading an incomplete request after
ten seconds and bounds asynchronous authorization to ten seconds before opening
its transaction. A definite policy denial is a 403; unavailable policy,
unverified ingress and request timeouts are explicit 503s. These deadlines do
not cancel a database transaction once opened; the host must operate and bound
the backing database independently. BYOB byte streams are consumed in
bounded reads; unsupported streams are refused and cancelled unless the host
independently verifies an enforced upstream bound. Rivet 3 currently constructs
a non-BYOB request stream, so a production host must provide `verifyIngress`
and enforce its supplied total and per-chunk limits across every path before
the actor receives data. For non-BYOB client response streams, the transport
must likewise supply `verifyResponseBounds` and enforce those bounds on the
entire response path. The verifiers must authenticate the deployed ingress and
transport configuration for the exact actor, operation and key; caller-supplied
headers or a configuration declaration alone are not proof. The host must bound
provider-side buffering and concurrency even for BYOB streams, and keep those
limits in force through each request and any in-flight response.

`setup()` constructs a registry; it does not start one. Keep the actor
definition, the standalone pool program, and the IaC declaration separate so
planning does not start an envoy. For example, define the actor and registry
in `jobs.ts`:

```ts
import { setup } from "rivetkit";
import { createRivetQueueActor } from "@hobo/iac-alchemy-rivet/queue";
import { host } from "./host.js";

export const jobs = createRivetQueueActor({
  actorName: "jobs",
  now: () => host.trustedClock.nowMs(),
  authorize: (request) => host.queuePolicy.authorize(request),
  verifyIngress: (claim) => host.verifyBoundedQueueIngress(claim),
});
export const registry = setup({ use: { jobs: jobs.actor } });
```

The pool's `jobs-main.ts` imports the definition and starts the envoy:

```ts
import { registry } from "./jobs.js";

registry.start();
```

The IaC declaration imports only the inert definition and gives Alchemy the
absolute path to that exact standalone main:

```ts
import { rivetAsyncQueueResource } from "@hobo/iac-alchemy-rivet/queue";
import { jobs, registry } from "./jobs.js";

// The host verifies the reviewed main starts this actor and authorizer, and
// verifies the entire source graph, physical pool and runner isolation.
const jobsResource = rivetAsyncQueueResource({
  main: absoluteJobsMainPath,
  resourceName: "jobs",
  bindleName: "queue-app",
  sourceDigest,
  sourceFence: host.immutableSourceFence,
  poolDigest,
  isolationDigest,
  poolHost,
  registry,
  binding: jobs,
  verifySource: (source) => host.verifyQueueSourceAndExclusivePool(source),
});
```

An authorized application uses a transport bound to its exact actor key:

```ts
import { createRivetAsyncQueueClient } from "@hobo/iac-alchemy-rivet/queue";

const actor = rivetClient.jobs.getOrCreate([tenantId, "jobs"]);
const queue = createRivetAsyncQueueClient({
  fetch: (path, init) => actor.fetch(path, host.attachQueueCredential(init)),
  verifyResponseBounds: (claim) => host.verifyBoundedQueueResponse(claim),
});
const accepted = await queue.enqueue("order-123", { orderId: "123" });
const [message] = await queue.dequeue(1, 30_000);
if (message) {
  await processIdempotently(message.body, message.idempotencyKey);
  await queue.complete(message.messageId, message.leaseId);
}
```

The adapter's composite plan guard must include the exact source requirement
`{ resourceId: "jobs", resourceType: "Rivet.DurableObject", bindleName:
"queue-app", applicationName: "jobs", sourceKind: "rivet-async-queue",
sourcePath: absoluteJobsMainPath }` and independently verify that inventory.
The source fence must cover the complete program, transitive dependencies,
build environment and upload through provider completion. The host's
`verifySource` must independently authenticate that the main actually starts
the same registered actor and its intended host policies in the target pool;
the registry object supplied to the IaC declaration alone cannot prove this.
The external program is restricted to one queue actor and requires a
host-verified exclusive pool. This capability does not yet wire queue
dependencies into a Bindle application. A host must fence old writers and consumers, drain
or otherwise reconcile messages, and authorize destruction before deleting or
recreating the actor: destroying its database destroys messages and deduplication
history. Provider credentials, pool isolation, source identity, durable storage,
and clock correctness remain independently verified host responsibilities.

A named job can also share the verified messaging pool. Declare it as a Bindle
dependency and opt out of session replay until a replay implementation is
available:

```ts
const shop = bindle("shop", (b) => {
  const events = b.topic().allow("publish");
  const worker = b.job().with(sessionReplay({ enabled: false })).allow("submit");
  return {
    events,
    worker,
    web: b.web().with(sessionReplay({ enabled: false })).dependsOn(events, worker),
  };
});

const application = createRivetBindleMessagingApplication({
  ...host.messagingOptionsFor(shop),
  jobs: [{
    resourceName: "worker", job: host.workerActor,
    transport: host.workerTransport, maxInFlight: 8, timeoutMs: 5000,
  }],
  verifyJob: (claim) => host.authorizeJob(claim),
  application: (_topics, _queues, _documents, _kv, _buckets, jobs) => async () =>
    Response.json(await jobs.job("worker").submit({
      attemptId: "attempt_1234567890123456", payload: new Uint8Array([7]),
    })),
});
const deployed = bindRivetBindleTopicEntrypoint(shop, application.application);
const mappers = createRivetBindleMessagingMappers({
  ...host.mapperOptionsFor(application),
  application,
});
const resources = mapBindleToAlchemy(deployed, mappers, {
  assessRequirements: host.assessRequirements,
});
```

The host supplies the Rivet actor, transport, messaging options and synchronous
job authority. The mapper checks the declared grants and actor registry and
inventories the shared `Rivet.DurableObject` once. A supplied pricing model
must cover the pool, its storage and job activity; individual submissions do not
perform budget admission. Submission returns `accepted`, `rejected`, or
`unknown`. Verified native delivery can recover a lost receipt, but a pending
attempt with no verified delivery stays unknown. Job completion is not reported;
handlers must tolerate native delivery retries. The bounded models describe
these decisions under their stated assumptions and do not prove Rivet itself.

An application whose dependencies are external connections can bind them to a
native Rivet pool. The connection mapper verifies reachability; the pool binding
creates an Alchemy dependency on that verification. The node environment carries
reachability and a digest covering the Bindle, application, connection, named
endpoints and marketplace owner. A missing, inherited or stale value denies
access. The application uses its captured endpoints only after verification.
The external environment Protobuf and CUE contract is checked against the
TypeScript producer and consumer in `test/rivet-external-pool-mapper.test.ts`.
Deploy the pool binding and application together when the contract changes.

Import `verifyRivetExternalEnvironment` in the application from
`@hobo-labs/platform-sdk/provisioning/alchemy/rivet/external-environment` (workspace:
`@hobo/iac-alchemy-rivet/external-environment`).

```ts
const shop = bindle("shop", (b) => {
  const catalog = b.external({ endpoints: { api: "https://catalog.example/v1" } });
  return {
    catalog,
    web: b.web().with(sessionReplay({ enabled: false })).dependsOn(catalog),
  };
});
const catalogConnection = existingExternalConnection("Partner.Catalog", {
  check: host.checkCatalog,
  timeoutMs: 5000,
  verify: host.verifyCatalog,
});
const application = createRivetBindleMessagingApplication({
  ...host.topiclessOptionsFor(shop),
  verifyExternal: (claim) =>
    host.authorizeExternal(claim) && verifyRivetExternalEnvironment(claim, process.env),
  application: (_queues, _documents, _kv, _buckets, _jobs, _schedules, externals) =>
    async () => Response.json(externals.external("catalog")),
});
const mappers = createRivetExternalPoolMappers({
  application,
  source: host.sourceFor(application),
  resourceTypes: host.poolResourceTypes,
  createPoolHost: host.createPoolHost,
  verifyPool: host.verifyPool,
});
const resources = mapBindleToAlchemy(
  bindRivetBindleMessagingEntrypoint(shop, application),
  { ...mappers, external: catalogConnection.mapping },
  { assessRequirements: host.assessRequirements },
);
```

Provide the connection's provider layer and the services required by the pool
host when planning and deploying. Create the pool host inside the mapping's
Alchemy stack context so its resources can be inventoried. The host must verify
that those resources run the attested application and carry the pool environment.
Pricing must cover the external service and every pool and hosting resource;
external access does not perform a separate budget admission. The external-only
mapper rejects mixed local resource dependencies and unsupported endpoint forms.
For an application that also uses the Rivet messaging pool, pass `externalPool`
to `createRivetBindleMessagingMappers` with the same `resourceTypes`,
`createPoolHost`, and `verifyPool` fields. Supply the external connection mapper
alongside the resulting mappers. The host must verify both the messaging pool's
actor bindings and the native pool's registered hosting resources. A failed
reachability check or missing, changed, or unverified runtime environment denies
external access.
For a mixed pool, the messaging `verifyPool` checks both the configured host
and the host produced by `createPoolHost`; the external pool verifier receives
that produced host and the registered resource list.
For the live example, the host verifies that the three native bindings
(`web/Pool`, `nodes/web` and `nodes/hobo-external-dependencies`) are included in
their owners’ financial scopes. Missing binding coverage stops preview even
when the host permits unpriced execution. If a binding has an independent
charge, declare a separate financial subject for it.
With a supplied model covering all three resources, the target participates in
price ranking and admission holds the verified maximum liability. Without a
model, price ranking excludes it and admission denies it by default. An
explicitly authorized unpriced policy can instead admit it with an unbounded
exposure hold; that decision bypasses the priced budget evaluation. The live
Rivet test exercises both decisions and an unavailable external connection.
The bounded `RivetExternalPool` model checks activation with verification,
binding, inventory, matching declarations and an unchanged pool host; it assumes
those decisions are faithful and does not prove the provider or application
implementation.
`RivetMixedPool` checks the bounded order of an external connection, pool owner,
shared resource and application under the same assumption.

Recurring schedules can share the same application pool. Add `clock: b.schedule()`
to the Bindle and make the application depend on it, then supply its actor and
transport as another captured dependency:

```ts
const application = createRivetBindleMessagingApplication({
  ...host.messagingOptionsFor(shop),
  schedules: [{
    resourceName: "clock", scheduler: host.clockActor,
    transport: host.clockTransport, maxInFlight: 8, timeoutMs: 5000,
  }],
  verifySchedule: (claim) => host.authorizeSchedule(claim),
  application: (_topics, _queues, _documents, _kv, _buckets, _jobs, schedules) =>
    async () => Response.json(await schedules.scheduler("clock").every({
      scheduleId: "nightly", everyMs: 5000n,
    })),
});
```

Schedule registration returns `ok`, `denied`, or `unknown`. The Rivet adapter
requires an interval of at least five seconds and explicitly denies jitter and
an explicit start time. The pool pricing model must cover scheduled activity;
individual schedule registrations do not perform budget admission.
For a verified async component, pass a scheduler WIT host to
`instantiateSchedulerAsync` from `@hobo/runtime-core/scheduler-wit-host`, or
compose it with other selected hosts using `instantiateBindleAsync`. The host
rejects an unsupported cron request explicitly and returns unavailable after
revocation. Startup failure retires every host in the composition.

### Native WebSocket session adapter

`createRivetWebSocketSessions(limits)` connects the provider-neutral session
registry to Alchemy's Rivet `WebSocket`. Call `accept(id, options)` from a Rivet
Durable Object `fetch` handling an upgrade and return its `response`. Admission
reserves capacity before upgrading; an invalid ID, duplicate ID or full registry
returns an HTTP error without accepting the socket. A successful result includes
the native socket and its HoBo connection handle. If the host retires after the
native upgrade, the result is `unknown` and includes the socket for cleanup. Use
`connectionFor(socket)` in `webSocketMessage` and call `closed(socket)` in both
`webSocketClose` and `webSocketError`. `send`, `close`, `subscribe`, `unsubscribe` and
`broadcast` operate on the returned handles. Rivet's send effect does not
confirm that an open socket accepted the frame, so the adapter reports its
outcome as `unknown`, including when the effect completes successfully.

Include `"close"` in the WebSocket declaration's `.allow(...)` to let a
component request a close. Rivet's close
effect does not confirm the peer outcome, so HoBo returns `unknown`. After the
local close effect completes, the component adapter delivers one local close
callback with `clean: false` and releases the session after active guest
callbacks finish. A later native close event is ignored for that
connection. If the native close effect fails or times out, its outcome remains
unknown and the session stays occupied until the effect later completes, an
observed close, or retirement. Pending local close callbacks are bounded by
the connection limit; attempting to exceed it retires the host and requires
cleanup of its native sockets.

This session adapter does not provide outbound connections or session replay.

Use `bindRivetWebSocketSessions(host)` with a `createWebSocketWitHost` registry
to share the same connections with a component. The caller supplies a unique
activation scope and starts the component. `createWebSocketComponentCallbacks`
dispatches its exported callbacks with bounded concurrency and deadlines. An
uncertain callback retires the host: it can no longer admit connections or
perform host operations, and the caller must clean up any native sockets. A
callback may have produced side effects before its outcome became uncertain.

`bindRivetWebSocketComponent(host, handler, callbackLimits)` connects the
started component's handler to the native Rivet lifecycle. Use its `accept`
in `fetch`, `message` in `webSocketMessage`, and `close` in both
`webSocketClose` and `webSocketError`. `accept` returns the native admission
and, when attached, the component callback outcome. An attached or unknown
admission has already upgraded the socket; the caller must handle rejected or
uncertain callbacks and clean up that socket. `close` dispatches at most one
close callback and releases the session after the callback settles or times out.
When using `instantiateBindleWebSocketApplication`, pass its callbacks to
`bindRivetWebSocketCallbacks(host, callbacks)`. Each host has one callback
dispatcher, so all events share the same concurrency limit.

`createRivetWebSocketDurableHandlers(host, callbacks, options)` builds the
native Durable Object lifecycle from that dispatcher. Supply a unique ID and
open metadata through `nextConnection`, and record the admission and callback
outcomes through `observe`. Rejected callbacks close the affected socket with
code 1008; unknown outcomes close it with code 1011. Retirement fences the
other connections in that activation, which are closed when they next dispatch
an event. The observations describe callback outcomes, not confirmation that
the peer received the close frame. A request without a WebSocket upgrade
returns HTTP 426 and reports `not-upgrade` before allocating a connection.

`createRivetWebSocketDurableObject` constructs an Alchemy Rivet Durable Object
for a WebSocket-only component. It captures the declared Bindle grants and
component metadata, creates a separate bounded host for each activation, and
starts the component before serving connections. Set the Bindle's session
replay annotation to `enabled: false`; additional ports are rejected by this
factory. The caller supplies the
artifact verifier and must include pool activity in its pricing model. Composed
components with additional ports use the explicit host and dispatcher APIs.
Supply the Alchemy pool layer and export the class from `main` under the
specified `handler` (default `default`); the layer is built during the class
phase. `createRivetWebSocketBindleMapper` binds the matching SDK declaration and
entrypoint to that class. Its source fence and binding verifier must attest the
source, component, entrypoint, pool and outbound configuration. Supply every resource type the pool
declares; the mapper rejects undisclosed types and reports the generated
resources for inventory and pricing. The mapper supports the WebSocket-only
case and rejects additional ports and replay.

To allow a component to open an outbound connection, include `"connect"` in
its WebSocket `.allow(...)` and supply `outbound` to either Durable Object
factory or the composed activation:

```ts
const outbound = {
  verify: (endpoint: string) => endpoint === "wss://example.test/socket",
  pendingFrames: 4,
};
```

The synchronous verifier must authenticate each endpoint. The host checks it
before dispatch and again before returning the connection handle; a connection
already issued is not automatically revoked when the verifier changes. Retire
the activation to fence existing handles. URLs must use `ws:` or `wss:` and
cannot contain credentials or fragments. Without `outbound`, a connect grant
is rejected and the mapper reports that connect is unavailable. The mapper's
binding verifier receives the captured outbound configuration for attestation.

Outbound sends report `accepted` when the local socket queues the frame, not
when the peer receives it. A timeout or uncertain open returns `unknown` and
keeps capacity reserved until closure is observed; a late open is closed and
never receives a handle. The per-socket pending frame count and the activation's
callback queue are bounded. An oversized frame or queue overflow retires the
host and requests closure of its outbound sockets. The caller must also clean
up accepted native sockets; remote closure remains unconfirmed until observed.
The `connected` result is the outbound open notification; `on-open` is used for
inbound admissions. Outbound message and close callbacks are dispatched after
active guest callbacks finish.
Both WebSocket mappers also require `runtimeProgram`, a host attestation for
Alchemy's executable program effect. Its `fingerprint` is a SHA-256 digest of
the program and captured environment, and its synchronous `verify` callback
must authenticate that digest and the exact `effect`, source claim, and path
each time it is called. The plan exposes this as a
`host-attested-runtime-effect` to `verifyPlan`; the provider rechecks the
attestation before use. Returning `true` without authenticating the program
does not establish this proof. The host must keep the program and authorization
fenced during the final state scan and through provider completion, as required
by the Alchemy adapter's composite guard.

For a WebSocket component with one key-value dependency,
`startRivetWebSocketKvActivation` creates both scoped ports over the same native
Durable Object and starts them as one lifecycle. It returns the host and
callbacks for `createRivetWebSocketDurableHandlers`. Supply a stable exclusive
storage namespace, bounded concurrency and timeouts, and verifiers for the
component and key-value operations. A failed or uncertain start retires both
ports.
`createRivetWebSocketKvDurableObject` uses that activation to construct an
Alchemy class and attach the supplied pool layer. It requires the same explicit
replay opt-out as the WebSocket-only class.
`createRivetWebSocketKvBindleMappers` maps the WebSocket and its single scoped
key-value dependency to that shared class. The binding verifier receives the
storage namespace, operation grants and bounds, and the pool's resources must
all be included in the pricing inventory.
The shared Durable Object is one inventory resource, not a separate charge for
each declaration. A supplied model must cover its pool and storage activity.
Without a supplied model its price is unavailable, and budget routing cannot
rank it as a free resource. Any use under an unpriced policy is an explicit
budget bypass; individual WebSocket and storage operations are not separately
admitted by the budget engine.

`createRivetDurableObjectKvPort(state.storage, options)` adapts a native Rivet
Durable Object's storage to the asynchronous HoBo key-value port. Assign each
Bindle resource and tenant an exclusive, stable namespace, then pass the port
to `createBindleKvScope` to enforce that Bindle's declared operations. Reads
that cannot be confirmed return `unavailable`; writes and deletes that might
have run return `unknown` and must be reconciled before a retry. A timed-out
native operation retains its concurrency slot until it settles. The pool's
pricing model must cover this activity: individual storage operations do not
perform budget admission.

## Local Rivet scenarios

`test/live-fixture.ts` isolates each child process, caps its output and stops its process group on timeout or exit. `test/support/rivet-test-engine.ts` reserves loopback ports, starts the engine with local storage and bounds shutdown. Each scenario still supplies its loader, environment, resource assertions, success marker and domain-specific cleanup. The live suites run locally and exercise actual engine processes.
