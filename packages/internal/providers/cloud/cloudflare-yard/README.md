# @hobo/yard-cloudflare

The SDK release stages this package as `@hobo-labs/platform-sdk/providers/cloudflare`. Examples use workspace imports; external consumers use the public name after a release is published.

Configure Cloudflare as a HoBo deployment target. Import `Yard`, supply its Worker modules and source verification settings, and register the returned object in your Station. The Yard holds the provider's Alchemy Layer and resource mappings. Its `Catalog` export projects the adapter’s inventory for coverage reports.

[Configured Cloudflare Yard](../../../../../examples/try-site/checkout/cloudflare-yard.ts)

## Alchemy Cloudflare mappings and Worker runtime

This package owns the Cloudflare Alchemy mappers and Worker runtime that HoBo Yards use. `@hobo/yard-cloudflare/mappers` provides `cloudflareBindleMappers`; `@hobo/yard-cloudflare/runtime`, `/kv` and `/r2` provide the Worker runtime and the opt-in storage adapters.

Cloudflare mappings use `@alchemy.run/cloudflare` beta.88, a dependency of this package.

The Cloudflare Worker runtime binds a module-exported HoBo HTTP entrypoint to
its declared service dependencies. The default KV, R2 and queue mappings
provision infrastructure only. Opt-in adapters bind bounded KV and R2 subsets,
and D1-backed queues, topic buses and documents can be bound with an explicit
Worker host as described below. Enabled session replay remains unsupported.

The [eventual KV subset](CLOUDFLARE-KV.md) and [bounded R2 object subset](CLOUDFLARE-R2.md)
use private, permission-enforcing Workers. They do not claim the complete HoBo
KV or blobstore profiles. Their asynchronous component hosts require a separately
verified component runtime and operation scopes. The host must fence the grant
and resource identities; the Worker module and mapped Bindle must use matching
binding epochs. Native Cloudflare Queues do not implement the deduplication and
lease semantics of HoBo's durable queue.
It also rejects `continuity` annotations on these resources: provisioning the
native component alone does not establish failover, backup or spending guarantees.
`describeCloudflarePrimitiveSupport` reports partial or unsupported coverage
for each supplied HoBo catalog entry with the reason; HTTP UI kits are partial.

The optional `@hobo/yard-cloudflare/mappers` entry point maps supported HoBo
declarations to Alchemy Cloudflare components, including Workers, Vite websites,
KV namespaces, R2 buckets, queues, Secrets Store secrets, D1 databases and
Flagship flags. The support
report distinguishes infrastructure provisioning from implemented runtime
operations. Resource dependencies, consistency and identity must be validated
against the exact mapping and independently attested host environment.

For boolean flag evaluation, declare `eval` on the flag and make the web
application depend on it. Supply a `flagshipFlags` entry to
`cloudflareBindleMappers`, with the Bindle name, resource name, enabled state,
and boolean default. Optionally supply `rules`, for example
`[{ priority: 1, attribute: "region", equals: "west", value: true }]`. Up to
32 rules match one context attribute by string equality; priorities must be
distinct integers from 0 through 999, and the lowest matching priority wins.
Attribute names are single segments of up to 128 ASCII letters, digits,
underscores, or hyphens, beginning with a letter or underscore. The comparison
value may contain up to 256 UTF-8 bytes. A disabled flag or a flag with no
matching rule returns its configured default.
The mapper creates a Flagship App and Flag and binds the App to the Worker. The Worker must use `bindleCloudflareWorker` with
`createCloudflareFlagshipHost`, a concurrency limit, a timeout, and a synchronous
host verifier that attests the native binding and grant at dispatch and again
before disclosure. The verifier must be supplied by the deployment host; it is
not inferred from the resource declaration.

Inside the application, `cloudflareBindings(context).flag("checkout")` exposes
`await flag.evaluateBoolean({ fallback: false, context: { targetingKey: "user-1", attributes: [] } })`.
The result is `evaluated`, `fallback`, or `denied`; provider error codes and
available variation and reason metadata are preserved. An unavailable or missing
flag does not silently become a successful evaluation. Scopes expire at the end
of the request, and timed-out work retains capacity until it settles. Only
boolean evaluation is mapped: mutation and the full local flag-store contract
are unsupported. The bounded `BindleFlagScope` model checks the abstract grant,
fallback, revocation and capacity rules; it does not prove provider behavior.

A `notify` primitive can opt into Cloudflare email with
`withCloudflareEmailNotification` from `@hobo/yard-cloudflare/notification-mapper`.
Give it the selected notification names and a host-issued grant containing the
sender, recipient, default subject, grant epoch and resource epoch. The
standard mapper creates Alchemy `Email.SendEmail` and attaches it through
`Email.SendBinding` to each dependent Worker; it does not create a separate
Cloudflare resource. The Worker module must provide `verifyNotification` to
`bindleCloudflareWorker`, authenticating the grant and native binding against
independent host evidence. Application logic can call
`cloudflareBindings(context).notification(name).send(...)`, or use the async
`notificationWit(name)` interface for a component. A rejected call is known not
to have been dispatched. A failed, timed-out or revoked call after dispatch is
`unknown`; reconcile it before retrying. There is no automatic retry or
per-send budget admission.

The host must also declare whether the Worker's financial scope covers email
or supply a separate scope and developer pricing model covering it. An unknown
or incomplete price remains explicit and does not produce a bounded quote.
The workerd test sends through the actual local `send_email` simulator and
exercises the HoBo async binding; it does not claim delivery to a real mailbox.
`model/NotificationDispatch.tla` checks bounded dispatch outcomes assuming the
host provides the modeled authorization decisions and the native call begins
only at the modeled dispatch point. It does not prove the implementation or
the email service's behavior.

For an infrastructure-only `secret` declaration, pass `secrets` to
`cloudflareBindleMappers` with the Bindle and resource names, the existing
Cloudflare account and store IDs, the secret name, and an Effect `Redacted`
string value. `cloudflareSecretResourceId` gives the Alchemy resource ID for
the target inventory. The host must verify the store, account, secret ownership
and plan scope, and provide the authenticated secret fingerprint authority.
Alchemy's local state persists secret values, so use a state backend that protects
them. This mapping does not bind HoBo's runtime `put` or `access` operations.
[`model/CloudflareSecret.tla`](../../iac/alchemy/model/CloudflareSecret.tla) checks a bounded mapping and preview decision under
host-attested store, inventory and fingerprint assumptions; it does not prove
the implementation or Cloudflare's behavior.

The opt-in `@hobo/yard-cloudflare/kv` and `@hobo/yard-cloudflare/r2` mappers bind
Worker JavaScript to separately authorized KV and R2 proxy resources. KV grants
are read-only or write-only and have eventual visibility; read-your-writes is
unsupported. Scoped asynchronous component hosts expose those KV and R2
operations to a verified component and revoke access when its request ends.
R2 supports bounded object reads, writes and deletes;
blob events, presigned URLs, ranges and multipart uploads remain unsupported.
Source, resource and grant authorities must be synchronous and host-attested.
The finite [`model/CloudflareGrant.tla`](../../iac/alchemy/model/CloudflareGrant.tla) checks the abstract mapping decision under
those host assumptions; it does not prove the implementation or provider.

Cloudflare Worker runtime modules import only the dependency-free
`@hobo/iac-alchemy/worker-boundary` helpers, so a bundled Worker does not
pull in the deploy-time Alchemy adapter. Tests that run the emitted adapters in
a fresh Node realm import this package's `dist/`. Package tests let Node load the
installed Alchemy modules directly. The workerd tests load
`worker-boundary` from the built `@hobo/iac-alchemy` package.
The root `package.json` overrides the `workerd` that `miniflare` and `wrangler`
would pin to the one `@alchemy.run/cloudflare` resolves, so the miniflare tests
run on the same workerd build as Alchemy and the install keeps one copy.

`@hobo/yard-cloudflare/git` describes a self-hosted `@alchemy.run/git` host on
R2 (`describeAlchemyGitHostSpec`), rejecting the Git registry's reserved owners.
For a bounded durable queue backed by D1, select the queue target explicitly:

```ts
import { bindle } from "@hobo/bindles";
import { cloudflareBindleMappers } from "@hobo/yard-cloudflare/mappers";
import {
  cloudflareD1DurableQueueMapper,
  withCloudflareD1DurableQueue,
} from "@hobo/yard-cloudflare/d1-queue-mapper";

const app = bindle("shop", (b) => ({
  jobs: b.queue().allow("enqueue", "dequeue"),
}));
const targetApp = withCloudflareD1DurableQueue(app, { jobs: true });
const mappers = {
  ...cloudflareBindleMappers({ workerModules: {} }),
  queue: cloudflareD1DurableQueueMapper(),
};
```

The mapper provisions a dedicated Alchemy D1 database with read replication
disabled. `createCloudflareD1QueueStore` from `@hobo/yard-cloudflare/d1-queue`
supplies the atomic store for the provider-neutral durable queue and its
asynchronous WIT host. The host must bind and authorize the database, fence
its physical identity, reconcile unknown results, and compact the bounded
journal. This mapper does not provision a Cloudflare Queues queue or bind the
application automatically. Include D1 storage and requests in supplied pricing;
individual queue calls do not perform budget admission. Workerd tests cover
competing writes, lost responses, queue replay, delivery, and component calls.

For documents, `withCloudflareD1Document` and `cloudflareD1DocumentMapper`
from `@hobo/yard-cloudflare/d1-document-mapper` explicitly select a HoBo data
resource and map it to an Alchemy D1 database with read replicas disabled.
`createCloudflareD1DocumentExecutor` from `@hobo/yard-cloudflare/d1-document`
provides atomic document operations. Call `initialize()` with host authorization
before use. Verify the physical database, operation, keys, and dispatch and
disclosure phases; reconcile writes whose outcome is unknown. Query and
administration are unsupported. Include D1 storage and requests in supplied
pricing; individual calls do not perform budget admission.

Verifiers return synchronous booleans. An unexpected asynchronous result
quarantines initialization or the affected record scope; resolve the verifier
before creating a new executor or scope. A write whose disclosure fails after
dispatch reports an unknown outcome. `createCloudflareD1DocumentScope` compiles
application grants and provides revocation; the host retains dataset
administration and gives the application only the scoped records port. Workerd
tests cover the document contract, batch rollback, lost responses and
initialization. The bounded initialization, batch and verifier models assume D1
batch atomicity and do not prove the behavior of Cloudflare's service.

A Worker can use an existing external service declared as a dependency:

```ts
import { bindle, sessionReplay } from "@hobo/bindles";
import {
  bindleCloudflareWorker,
  cloudflareBindings,
} from "@hobo/yard-cloudflare/runtime";

export const application = bindle("shop", (b) => {
  const catalog = b.external({ endpoints: { api: "https://catalog.example/v1" } });
  return {
    catalog,
    web: b.web((context) => () => {
      const { api } = cloudflareBindings(context).external("catalog");
      return fetch(`${api}/items`);
    }).with(sessionReplay({ enabled: false })).dependsOn(catalog),
  };
});
export default bindleCloudflareWorker(application, "web");
```

The deployment host maps the same Bindle with `cloudflareBindleMappers` and
an `existingExternalConnection` mapper from `@hobo/iac-alchemy/existing-connection`.
It supplies that mapper's provider layer, verifies the service identity and
checks reachability. The Worker source and the Alchemy plan and environment
must also be independently attested by the host. The Worker environment
contains an Alchemy expression, so plan verification must account for that
expression and its captured environment.

This binding accepts one to sixteen named HTTPS endpoint URLs. They are
deployed as plaintext configuration: do not put secrets in them. Credentials,
query strings, fragments and connection strings are rejected; application
authentication is the host's responsibility. Reachability is the result of
the most recent successful reconciliation, not a continuous health or
authorization guarantee, and may change immediately afterwards. Supply a
pricing model covering both the Worker and external service, or explicitly
authorize an unpriced deployment. A partial pricing model is rejected.
Individual requests do not perform HoBo budget admission.

The bounded `ExternalEndpointBinding` model checks admission, identity and
reachability ordering under its stated host assumptions. Its revocation
witness makes the limit of a reconciliation-time check explicit; it does not
prove the implementation or continuous availability of the service.

`cloudflareStaticScheduleMapper` from `@hobo/yard-cloudflare/static-schedule`
maps a static schedule to an Alchemy Worker cron. The schedule declares a
cadence and depends on exactly one HTTP Worker. Supply the scheduled module
path, a source fence and a synchronous target verifier. Alchemy binds the
selected Worker as `HOBO_SCHEDULE_TARGET` for the scheduled module. The host
must attest and fence the module and target through deployment and handle
repeated or missed events. Cron uses UTC, with numeric, wildcard or step values
for minute, hour and month and wildcard day and weekday fields. Dynamic
registration and the scheduler runtime port remain unsupported. A
supplied pricing model must cover both Workers and scheduled invocations.

For a shared durable topic bus, `withCloudflareD1TopicBus` and
`cloudflareD1TopicBusMapper` from `@hobo/yard-cloudflare/d1-topic-bus` select two
or more declared topics and map them to one Alchemy D1 database.
`createCloudflareD1TopicBusPort` and `createCloudflareD1TopicBusScope` from
`@hobo/yard-cloudflare/d1-topic-bus/runtime` provide asynchronous messaging and
scope it to an application graph. Supply the complete topic set and a stable
bus key. The host must authenticate the physical database, bus key, topic
membership, grants and operation authority; provision journals; reconcile
unknown outcomes; and bind the application host. Include the shared database
and its requests once in the supplied pricing model. Workerd tests exercise
publishing, lost responses, replay, scoped application calls, revocation,
subscription, dead-letter delivery, and asynchronous component calls. The
bounded topic-routing and D1 conditional-write models cover their stated
abstractions; they do not prove the behavior of Cloudflare's production service.
For multiple independent buses, `withCloudflareD1TopicBuses` accepts disjoint
topic groups; each group maps to its own database and must be priced separately.

A JavaScript Worker can bind these D1 resources to declared application
dependencies. Supply `createCloudflareD1QueueWorkerHost`,
`createCloudflareD1TopicWorkerHost`, or `createCloudflareD1DocumentWorkerHost`
to `bindleCloudflareWorker`; application code accesses them with
`cloudflareBindings(context).queue(name)`, `.topic(name)`, or `.data(name)`.
For an asynchronous component, `.topicWit(name)` exposes the scoped topic bus
host for `instantiateDurableMessagingAsync` from
`@hobo/runtime-core/durable-messaging-host`. Its operations remain limited to
the application's declared topic grants and expire with the request.
Use `.topicsWit()` to provide one component access to all of the application's
declared topic buses. Each operation is routed through its bus's existing grant
and database checks. The source hosts must share one messaging lifecycle; if a
source is revoked, the combined host becomes unavailable. Instance-wide event
reads and administration are unavailable on the combined host.
The bounded `AwsTopicComponentRouting` and `TopicHostComposition` models
exercise two-source routing, invalidation and disclosure checks. They abstract
the implementation and do not prove the TypeScript host.
Looking up an unbound name or looking up a host after the request throws. A
retained host reports limits as unavailable; valid mutation requests return
unknown, and valid event reads are rejected with `unavailable` after revocation.
A priced infrastructure apply uses budget admission; an explicitly authorized
unpriced apply bypasses the budget and records unbounded exposure. Individual
topic calls are neither routed nor admitted against the budget; the supplied
pricing scenario must include the expected database and request usage.
An `unknown` operation may have committed; reconcile it with the same operation
ID and request before issuing a new ID. If an attempted component startup
becomes unresolved, it fences the supplied messaging lifecycle. Resolve any
possibly running component before creating a new lifecycle. An `unknown` result
from an already-revoked scope alone does not fence other scopes.
The document binding must be initialized before use, and dataset schemas are
provisioned separately. The host verifies physical database identity and grants;
request scopes are revoked when the handler settles. Shared capacity remains
reserved until in-flight work settles, including after timeouts. The composed
workerd tests exercise queue, topic, document and pricing behavior together.

The sharded pricing CI lane runs the D1 queue, document, topic partition, schedule, and container models and their mutation checks.

`cloudflareContainerMapper` from `@hobo/yard-cloudflare/container-mapper` maps a standalone container dependency to Alchemy's `Cloudflare.Container` application. It requires an immutable image digest, one to sixteen named private TCP endpoints with distinct ports, bounded environment variables, and no dependencies. The host manages execution, service discovery, and ingress; those operations are not supplied by this mapper. Pricing must cover compute, image preparation and transfer, and any external services. An absent pricing model requires an explicit unpriced policy.

The container emulator test uses a test-only Durable Object host to start the mapped image and route its mapped private ports through workerd. It requires Docker and a host kernel supporting the Cloudflare proxy container's network rules; this fixture does not implement production application binding.

The bounded `ContainerPorts` model checks that a mapping preserves two named endpoints and rejects empty, public, or duplicate port selections; it is an abstraction, not a proof of Cloudflare or the implementation.
