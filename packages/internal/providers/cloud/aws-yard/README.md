# @hobo/yard-aws

The SDK release stages this package as `@hobo-labs/platform-sdk/providers/aws`. Examples use workspace imports; external consumers use the public name after a release is published.

Configure AWS as a HoBo deployment target. Import `Yard`, supply its HTTP entrypoint and source verification settings, and register the returned object in your Station. The Yard holds the provider's Alchemy Layer and resource mappings. Its `Catalog` export projects the adapter’s inventory for coverage reports.

[Configured AWS Yard](../../../../../examples/try-site/checkout/aws-yard.ts)

## Alchemy AWS mappings and runtime adapters

This package owns the AWS Alchemy mappers and runtime adapters that HoBo Yards use. Import them from the subpaths below; `@hobo/yard-aws/mappers` composes the default infrastructure mappers.

AWS mappings use `@alchemy.run/aws` beta.88, and the AWS runtime adapters use
`@distilled.cloud/aws` 1.0.0-rc.23; both are dependencies of this package.
`describeAwsPrimitiveSupport(catalog, mappers)` reports the operations and
limitations declared by the exact composed AWS mapper set; omitting `mappers`
reports the default infrastructure-only mappings. A partial report does not
establish that application bindings or provider authorization are configured.

The AWS mapper maps a secret declaration to an Alchemy
`AWS.SecretsManager.Secret`, with a 30-day deletion recovery window and no
secret value in IaC configuration. For bounded Node.js version operations,
select `withAwsVersionedSecret(bindle, { credentials: true })` and compose
`awsVersionedSecretBindleMappers()` from `@hobo/yard-aws/secret-mapper`.
Use `createAwsSecretStore` from `@hobo/yard-aws/secret` with the exact
mapped secret ARN, host-issued resource and grant epochs, explicit permissions,
a synchronous verifier and the AWS credentials and HTTP Effect layer.

`put(bytes, versionId)` requires a canonical UUID persisted by the host before
dispatch. An uncertain write reports that same ID; reconcile it or retry with
the same ID and bytes. The host must authenticate the secret incarnation,
enforce IAM, fence in-flight operations during ownership changes, and protect
secret bytes and version IDs appropriately. `access` also permits pinned reads
and version listing. Values are binary and limited to 64 KiB; listing rejects
more than 100 versions, versions without canonical UUIDs or timestamps, or
versions with equal timestamps whose newest-first order cannot be established.
The bounded `AwsSecretOrdering` model checks sorting and tie rejection for three
versions; it assumes the provider reports truthful timestamps.
The provider's creation timestamps are its only ordering evidence, so equal
timestamps cannot establish which version is newer.
An `AWSCURRENT` label does not establish the order of tied older versions.
String-valued secrets and WASI bindings are not supported. HTTP applications
may use scoped secret bindings as described below.
The `AwsSecretVersions` bounded model assumes persisted IDs, provider
idempotency, trusted host verification, timeout delivery and transport
completion; it does not prove AWS behavior.

AWS DynamoDB supports an explicitly selected, bounded Node.js KV subset. Keep
its provider choice outside the Bindle: pass the neutral Bindle through
`withAwsDynamoKv(bindle, { cache: true })` and use
`awsDynamoKvBindleMappers()` from `@hobo/yard-aws/kv-mapper`. Install the
optional `@distilled.cloud/aws` peer and use `createAwsDynamoKvStore` from
`@hobo/yard-aws/kv` with the mapped table's physical name, AWS partition, owner account and region,
host-issued resource and grant epochs, an explicit operation allow-list, a
per-key authorization verifier, and the AWS credentials and HTTP Effect layer.
The host must authenticate the actual table incarnation and each call, never reuse a
revoked epoch, fence outstanding requests during ownership changes, and enforce
matching IAM permissions. Requests use the full table ARN. Reads are strongly consistent; keys are limited to 2,048 UTF-8
bytes and values to 256 KiB. A failed or timed-out write or delete has an
unknown outcome and requires reconciliation. Each store retains capacity for a
timed-out request until the transport settles. The HTTP binding is described
below. WASI guests, transactions and prevention of out-of-band AWS access are
not implemented. The bounded `AwsKvRuntime` model assumes the host's
verifier and transport behave as specified; it does not prove those components.
It models one bounded store and permits transport to remain in flight after a
caller times out.

For bounded Node.js S3 objects, use `withAwsS3(bindle, { assets: true })` and
`awsS3BindleMappers()` from `@hobo/yard-aws/s3-mapper`. To combine S3
and DynamoDB on the same target, apply both target choices and pass
`awsDynamoKvBindleMappers()` to `awsS3BindleMappers`. These target views retain
the original neutral Bindle unchanged. The separate
`createAwsS3Store` runtime requires a host-authenticated bucket, owner account
and grant, per-key authorization, IAM and the AWS credentials and HTTP Effect
layer. Each operation sends S3's expected-owner condition. It
supports objects up to 1 MiB, 1,024-byte keys, at most 1,024 body chunks and
SHA-256 content-digest metadata. Failed writes and deletes have unknown
outcomes; the host must fence ownership changes and reconcile them. The HTTP
binding is described below. WASI guests, blob events, version management and
digest authentication against a separate authority are not implemented.
The runtime reports a successful write only after transport completion, even if
application code replaces `Promise.race`.
The bounded `AwsS3Objects` model uses one key and a collision-free abstract
digest. It includes out-of-band objects with foreign metadata, oversized bodies
and corrupted digests; it does not prove the hash implementation or provider.

`inspectAwsDynamoKvStore` and `inspectAwsS3Store` expose the captured immutable
grant only for a store created by this runtime instance. The grant identifies
the store; the host must still authenticate it and authorize each operation.
The store captures its allowed operations at construction, so later changes to
application array prototypes do not change the captured grant.

A Node.js HTTP host can serve a `web`, `api`, `service` or `ui` kit and bind
the selected DynamoDB, S3 and versioned secret stores to a Bindle application with
`createAwsBindleApplication` and read them through `awsHttpBindings(context)`
from `@hobo/yard-aws/http-runtime`. UI kits support HTTP serving only;
the UI `render` and `drive` operations remain unsupported and cannot be granted.
Use `secret(name)` for a versioned
secret. The host supplies the selected Bindle, its application name, exactly
the declared stores, and a synchronous verifier that authenticates each exact
captured store grant. The runtime rejects forged stores, extra permissions and
unverified bindings, and retires scoped handles when the request ends. The
bounded `AwsHttpSecret` model checks the secret write outcome and retained
version ID across request retirement and grant revocation; it assumes one
request and write, a trusted host verifier, a captured token, provider
idempotency and transport completion. The runtime buffers responses up to 1 MiB,
1,024 chunks and 16 KiB of headers; a stalled handler keeps one of 32 capacity
slots until it settles.
The host captures one bounded, deterministic graph for runtime binding and
source registration; accessors, duplicate dependencies and missing edges fail
before application logic runs. The source resolver must synchronously create
branded stores for the exact provisioned identities. DynamoDB, SNS, KMS and Secrets Manager
bindings use their full ARNs; S3 uses its globally scoped bucket name. The host
verifies ownership epochs.
For an Alchemy AWS Web Function, create a source in the application's entry
module. The `host` below is your own authority: it creates the branded stores
for the provided physical names, verifies each grant, and supplies AWS clients.

```ts
import { defineAwsHttpSource } from "@hobo/yard-aws/http-source";
import { startAwsHttpServer } from "@hobo/yard-aws/http-server";

export const source = defineAwsHttpSource({
  bindle: selectedBindle, // apply the appropriate AWS target choices first
  applicationName: "web",
  environment: process.env,
  resolveStores: (bindings) => host.resolveStores(bindings),
  verifyBinding: (claim) => host.verifyBinding(claim),
});

if (process.env.AWS_LAMBDA_HTTP_ENDPOINT) {
  await startAwsHttpServer(source);
}
```

Use the same source when mapping the Bindle. `main` must be the existing
canonical absolute path to that entry module. The host must verify that the
reviewed module starts this exact source, and fence the source and its complete
dependency closure throughout planning and deployment.

```ts
import { awsDynamoKvBindleMappers } from "@hobo/yard-aws/kv-mapper";
import { awsS3BindleMappers } from "@hobo/yard-aws/s3-mapper";
import { awsHttpBindleMappers } from "@hobo/yard-aws/http-mapper";
import { awsVersionedSecretBindleMappers } from "@hobo/yard-aws/secret-mapper";

const mappers = awsHttpBindleMappers({
  source,
  main,
  authType: "IamAuth",
  maxEnvironments: 2,
  rateLimit: 100,
  sourceFence: host.sourceFence,
  verifySource: (claim) => host.verifySource(claim),
}, awsVersionedSecretBindleMappers(awsS3BindleMappers(awsDynamoKvBindleMappers())));
// Pass selectedBindle and mappers to mapBindleToAlchemy and the normal
// financial planning and admission flow.
```

The required endpoint limits bound the advertised execution environments and
request rate; they do not themselves enforce a monetary budget. A supplied
financial model must cover the Web Function and all provider-managed effects,
including its execution role, logs, code assets, requests and storage. The host
must verify the inventory and model; unknown or unbounded liability remains
subject to the policy plane's explicit unpriced decision.
The financial preview checks the mapped Web Function, DynamoDB table and S3
bucket together. Missing or incomplete pricing is rejected for budget-based
routing; a fully covered quote can be ranked before any budget reservation or
provider effect. The preview test uses stub providers.

The mapper creates `AWS.Lambda.WebFunction`; the listener starts the attested
source on its supplied endpoint. The source resolves the exact mapped resource
names from the function environment and fails closed if names or grants change.
It rechecks resolved names around host verification before invoking a resource
operation and before returning its result. These checks are not atomic with
provider dispatch: a change between them can leave a charged operation with an
unknown outcome, even though the result is withheld.
`ApplicationManaged` is also available when the application itself
authenticates every request. The host must independently enforce IAM and fence
in-flight AWS operations across grant or resource ownership changes. The
listener buffers request bodies up to 1 MiB in at most 1,024 chunks before
dispatch, accepts at most 32 concurrent ingress operations, and returns 408 on
a 10-second deadline. A timed-out ingress read retains its slot until
cancellation settles; the application runtime independently retains its slot
until a timed-out handler settles. These limits do not bound the HTTP parser,
network connections or upstream services; the host must set its own ingress
and network limits. The bounded `AwsHttpIngress` model covers dispatch,
timeout and ingress slot retention with abstract body units. It treats the
application call as complete when its response promise settles and assumes the
parser, transport, timer, cancellation and application behave as modeled.
Streaming responses, connectors and session replay are not supported.
The bounded `AwsHttpBindings` model checks request retirement, grant
revalidation and timed-out capacity. It assumes host verification and transport
behavior; it does not prove AWS, HTTP parsing, byte limits or liveness.
The model explores one application and two requests sharing one capacity slot.

On Linux x64 with Docker, `pnpm --filter @hobo/yard-aws run test:aws-emulator`
runs the mapped AWS resources and budget-routing scenarios against both the
Vercel Labs AWS emulator and the official AWS Emulator. The runner verifies the pinned package
before starting Docker. On hosted pushes Actions caches the archive and the
runner verifies it again on every hit. Seven mapper suites run while the
isolated containers start. The remaining suites use the live endpoints.
Supplying Vitest arguments keeps one invocation with the complete file list.
By default the executable is staged in a temporary volume mounted read-only.
An existing copy of the same package may be supplied with
`HOBO_AWS_EMULATOR_PACKAGE`; its digest is still checked.
The runner includes the secret runtime and HTTP ingress, mapper, and financial
preview specifications alongside the storage and emulator tests.
The queue export scenario uses a fresh mapped queue identity for each run so
previous simulator messages cannot satisfy or obscure its delivery check.
The Vercel AWS emulator does not implement the SQS queue tag lookup required by
Alchemy. A test asserts that limitation after queue creation; the official AWS
Emulator checks mapped queue routing and reconciliation.
The pricing workflow uses HoBo's routed CI runner for the simulator job, with
the same hosted fallback as the other pricing checks and a 40-minute job limit.

### AWS infrastructure and financial routing

The optional AWS mapper registers Alchemy DynamoDB tables, S3 buckets, SQS queues,
SNS topics, Secrets Manager secrets, KMS keys and Cognito user pools for the corresponding
HoBo declarations. The user pool uses Alchemy's defaults; the host must configure
identity policy and clients before use. The auth mapping does not implement token
verification or session operations and rejects declarations that require them.
Official AWS Emulator tests cover priced, denied-unpriced and explicitly
authorized-unpriced admission before creating the mapped user pool.
The notification declaration maps to its own SNS topic; the base mapper does not
bind sends or subscriptions, so `notify().allow("send")` is rejected. `withAwsSnsNotification` and
`awsSnsNotificationMappers` opt a declaration into a bounded SNS send mapping.
The `@hobo/yard-aws/notification` entrypoint provides a scoped publisher
for the resulting topic. An AWS HTTP application can bind that publisher with
`awsHttpBindings(context).notify(name)` when its declaration depends on the
selected notification. The host supplies the exact topic grant, synchronous
verifier, AWS transport and binding authorization. The source compares the
full mapped topic ARN, including partition, account and region, with the grant.
A valid
submission returns `accepted` only after SNS returns a receipt and the grant is
still valid. Authorization or capacity rejection means no dispatch for that
attempt; `unknown` can mean SNS accepted the message, and retry can duplicate
it. Automatic AWS retries are disabled. SNS acceptance does not guarantee
subscriber delivery; subscribers and their permissions are host-managed.
For an async component in an AWS HTTP application, use
`awsHttpBindings(context).notifyWit("alerts")` to obtain a host scoped to the
declared resource and request. The host is revoked when that request ends.
Outside an HTTP binding, `createAwsNotificationWitHost` from
`@hobo/yard-aws/notification-wit` binds the exact publisher to the shared
notification interface. Supply bounded concurrency, a timeout, and a
synchronous verifier for the captured topic grant and each attempt. Start the
component with `instantiateNotificationAsync` from
`@hobo/runtime-core/notification-wit-host`, authenticating its digest, imports
and runtime binding. A standalone host must also verify the application's
declared notification grant. `unknown` retains the attempt ID and capacity remains held
until the provider call settles. The attempt ID is correlation data, not an SNS
deduplication key; reconcile an unknown result before any retry. The bounded
`NotificationWitHost` model checks these outcome and capacity rules under a
truthful provider and host verifier, and includes a repeated-delivery witness.
The official AWS Emulator also checks priced, denied-unpriced and authorized
unpriced admission before creating the selected notification topic, and sends
from an HTTP application through that admitted topic. Provisioning admission
does not perform a new budget check for each subsequent send.
The base crypto mapper creates a symmetric Alchemy `AWS.KMS.Key` and rejects
runtime operations. An explicit KMS selection enables bounded encryption and
decryption, including application bindings; signing and verification remain
unsupported. The host controls key policy and deletion and must reconcile an
unknown creation before retrying. The simulator suite exercises Alchemy key
reconciliation and the application binding against a pinned Moto image because
the official AWS Emulator does not currently implement KMS. It also checks
priced, denied-unpriced and authorized-unpriced admission before key creation;
the priced case uses the admitted key from a request-scoped HTTP handler.
The WebSocket mapper creates an Alchemy `AWS.ApiGatewayV2.Api` with the WebSocket
protocol and requires `sessionReplay({ enabled: false })`. It creates no routes,
integrations or application bindings and rejects all WebSocket operations.
Official AWS Emulator tests exercise priced, denied-unpriced and authorized
unpriced admission before creating that API.
Explicitly selected KV, S3, queue and secret runtimes support the bounded
operations and HTTP bindings described above; unsupported operations are
reported explicitly. Budget-based
routing requires a complete supplied pricing model. An explicitly authorized
unpriced admission instead bypasses budget evaluation and holds unbounded
exposure; uncertain partial applies retain exposure for reconciliation. The
mapping and budget outcomes are exercised against the Vercel Labs emulator and
the opt-in official AWS Emulator. That host declares the planned Alchemy
resource type in `mutableResourceTypes`, so destroy is inspected instead of
rejected as a retained lifecycle. These tests do not establish production
deployment or IAM behavior.

### AWS durable topic journals

Select a topic explicitly to map its journal to an Alchemy DynamoDB table:

```ts
import { bindle } from "@hobo/bindles";
import { awsDynamoDurableTopicMappers, withAwsDynamoDurableTopic } from "@hobo/yard-aws/topic-mapper";

const app = bindle("orders", (b) => ({ events: b.topic() }));
const selected = withAwsDynamoDurableTopic(app, { events: true });
const mappers = awsDynamoDurableTopicMappers();
```

The mapping provides a strongly consistent journal with a 256 KiB snapshot
bound. The host must fence and authorize the table and reconcile uncertain
results. An AWS HTTP application may bind a publisher via
`awsHttpBindings(context).topic("events").publish(...)`. Its host must verify the
exact table and topic identity in the binding claim. A retained binding returns
`unknown` after the request ends or authorization is withdrawn. Subscription
bindings require shared bus membership and are unsupported by this dedicated
mapping. To bind subscribers and dead-letter destinations, select the complete
shared bus explicitly:

```ts
import { awsDynamoDurableTopicBusMappers, withAwsDynamoDurableTopicBus } from "@hobo/yard-aws/topic-bus-mapper";

const bus = bindle("orders", (b) => ({
  events: b.topic().allow("publish", "subscribe"),
  dead: b.topic().allow("subscribe"),
}));
const selectedBus = withAwsDynamoDurableTopicBus(bus, ["events", "dead"]);
const busMappers = awsDynamoDurableTopicBusMappers(["events", "dead"]);
```

The application must declare both topics and its permitted operations. The host
verifies each subscription request, including its consumer group and dead-letter
destination. All bus members use one table, and the HTTP source refuses members whose
environment names different tables; pricing covers that table once.
For an asynchronous Wasm component, use
`awsHttpBindings(context).topicWit("events")` as its messaging host. Each host
is scoped to the request and the application's declared members of the selected
bus; calls for undeclared topics are denied. It checks the same publish and
subscription grants as `topic(...)`, including subscription details before
dispatch and disclosure. Provisioning and instance-wide administration remain
host responsibilities. The host is revoked when the HTTP request finishes.
Use `awsHttpBindings(context).topicsWit()` when a single component needs topics
from multiple buses. It routes each declared topic to its own bus and applies
that topic's grants; it does not permit subscriptions to use a dead-letter
topic from a different bus. The combined host shares the application's topic
lifecycle and is revoked at the end of the request.
The bounded `AwsTopicComponentRouting` model checks two topics on distinct
tables, including grant withdrawal, request closure, unknown outcomes, and a
wrong-table mutation. It abstracts the table mapping and does not prove the
provider implementation.
Looking up an unbound name or looking up a host after the request throws. A
retained host reports limits as unavailable; valid mutation requests return
unknown, and valid event reads are rejected with `unavailable` after revocation.
A priced infrastructure apply uses budget admission; an explicitly authorized
unpriced apply bypasses the budget and records unbounded exposure. Individual
topic calls are neither routed nor admitted against the budget; the supplied
pricing scenario must include the expected table and request usage.
An `unknown` operation outcome can include a committed journal mutation;
reconcile it with the same operation ID and request before issuing a new ID.
If an attempted component startup becomes unresolved, the application's shared
topic lifecycle is fenced. Resolve any possibly running component before
restarting the application to create a new lifecycle. An `unknown` result from
an already-revoked scope alone does not fence other scopes.
The bounded component-routing model checks topic selection, per-topic grants,
member revalidation, and request closure; it abstracts the implementation and
the provider's journal.
The bounded subscription model covers captured consumer groups, subscription
dead-letter destinations, all four subscriber operations, and authorization at
dispatch and disclosure. It assumes the host's verification faithfully
represents its policy; it does not prove provider or application code. The
bounded shared bus binding model checks that a publisher binds only when its
table, semantics, grant epochs, bus members and topic set all match. A complete supplied
pricing model must cover each mapped table. Otherwise, only explicitly
authorized unpriced routing may proceed, with unbounded exposure recorded.

### AWS document tables

Use `withAwsDynamoDocumentTable` and `awsDynamoDocumentTableMappers` from
`@hobo/yard-aws/document-mapper` to select a strongly consistent
DynamoDB table for a HoBo data resource. The corresponding
`createAwsDynamoDocumentExecutor` from `@hobo/yard-aws/document-executor`
supplies the transactional keyspace for `createAtomicDocumentEngine` from
`@hobo/data-core`. HTTP applications access explicitly declared read and write
operations with `awsHttpBindings(context).data(name)`. The host verifies the
mapped table and each request's dataset and tenant. Query, administration,
change capture and migrations remain unsupported by this mapping.

A complete supplied pricing model must cover the table before budget routing
can admit it. Authorized unpriced use bypasses budget evaluation and records
unbounded exposure. An uncertain write may have committed and requires
reconciliation. The bounded models check atomicity, grant and response behavior
under their stated executor and host-verifier assumptions; they do not prove
the implementation or AWS behavior.

### AWS Batch jobs

Select `withAwsBatchJobs` with `awsBoundBatchJobMappers` from the Batch job
provider exports to map a job entrypoint to an Alchemy compute environment,
job queue and job definition. The host supplies an immutable image and verifies
its source and runtime environment. An HTTP application can submit through
`awsHttpBindings(context).job(name)`. For a Bindle with multiple jobs, use
`awsBoundBatchJobsMappers([firstOptions, secondOptions])` with one separately
attested source and image for every job, up to 32. Duplicate, missing, or
mismatched sources are rejected. The submitter carries the attempt ID and
payload to the mapped definition; a caller must reconcile an unknown outcome
before retrying. An async component can obtain a request-scoped host with
`awsHttpBindings(context).jobWit(name)` and start through `instantiateJobAsync`
from `@hobo/runtime-core/job-wit-host`, with a verifier for its component and
host binding. The host is revoked at the end of the request. An accepted result
confirms Batch submission, not job execution or completion. The job entrypoint may bind selected dependencies; the host supplies and verifies
a same-account job role and the exact resource identities.

Financial assessment includes all three Batch resources and every mapped dependency. Complete supplied
pricing is evaluated for budget admission; missing pricing requires explicit
unpriced authorization and records unbounded exposure. Incomplete supplied
pricing is rejected. The official AWS emulator tests reconcile Alchemy Batch resources and their
DynamoDB dependency, verify their linked identities, and submit a job. A separate
test invokes the source with the simulator’s returned environment; these tests
do not establish that a real container starts or that IAM and network
configuration are correct.

### AWS Fargate containers

The bounded `ContainerPorts` model checks the shared abstract acceptance and
preservation rules for two names and two port numbers. It does not prove the
mapper implementation or AWS behavior.

The opt-in container mapper creates an Alchemy ECS cluster, task definition,
and service for a digest-pinned container with one to sixteen named internal
TCP endpoints with distinct ports. It uses an existing VPC, subnet, security
group, and execution role supplied by
the host. The service has one Fargate task and no public IP.

```ts
import { bindle } from "@hobo/bindles";
import { awsFargateContainerMappers } from "@hobo/yard-aws/container";

const app = bindle("worker", (b) => ({
	worker: b.container({
		image: `public.ecr.aws/example/worker@sha256:${"a".repeat(64)}`,
		endpoints: { metrics: { port: 8080 } },
		env: { MODE: "worker" },
	}),
}));
const mappers = awsFargateContainerMappers({
	executionRoleArn: "arn:aws:iam::123456789012:role/container-execution",
	vpcId: "vpc-0123456789abcdef0",
	subnets: ["subnet-0123456789abcdef0"],
	securityGroups: ["sg-0123456789abcdef0"],
});
```

Pass the app and mappers to `mapBindleToAlchemy`. Public endpoints, service
discovery, and application bindings are rejected or unsupported; the port
declaration does not create a reachable endpoint. The host must
provide network access for image pulls and authenticate the existing network
resources and role. A supplied pricing model must cover all three mapped
resources and external Fargate, networking, and image retrieval charges.
Without complete pricing, normal budget routing refuses the deployment;
explicitly authorized unpriced routing records unbounded exposure.
The official AWS emulator scenario checks the ECS configuration and confirms
that an image that does not start does not produce a successful service
reconciliation. It does not demonstrate a running container or network route.

### AWS static queue schedules

The opt-in static schedule mapper creates an Alchemy `AWS.Scheduler.Schedule`
for a schedule that depends on exactly one SQS queue. Its cadence is UTC and
supports numeric, wildcard or step minute, hour and month fields. The day of
month accepts a number, wildcard or wildcard step; the weekday accepts 0–6
(Sunday–Saturday), SUN–SAT, ascending ranges, wildcard steps or a wildcard.
Weekday steps start on Sunday. At most one day field may be restricted.
Impossible dates and other cron forms are rejected before registering resources.
February 29 is accepted because it occurs in leap years. Supply a nonempty,
valid Unicode SQS message body and an existing Scheduler execution role for
each declared schedule.
Message bodies containing Scheduler's `<aws.scheduler.` substitution prefix are
rejected so a configured body remains literal.
The mapper composes with an AWS mapper set whose entries are own data properties
and which does not already define a schedule mapper.

```ts
import { bindle, cadence } from "@hobo/bindles";
import { awsBindleMappers } from "@hobo/yard-aws/mappers";
import { awsStaticScheduleMappers } from "@hobo/yard-aws/schedule";

const app = bindle("repair", (b) => {
	const queue = b.queue();
	return { queue, tick: b.schedule().dependsOn(queue).with(cadence("*/15 * * * *")) };
});
const mappers = awsStaticScheduleMappers(awsBindleMappers(), {
	tick: { roleArn: "arn:aws:iam::123456789012:role/scheduler-send", input: '{"kind":"repair"}' },
});
```

Pass `app` and `mappers` to `mapBindleToAlchemy` with the normal requirement,
source and financial checks. The inventory includes both the schedule and its
queue; bounded-budget routing requires supplied pricing that covers both.
Authorized unpriced routing bypasses budget evaluation as described above. An
incomplete supplied model does not fall back to unpriced routing. The role is
an existing external resource, so the trusted host must authenticate its
account, trust policy and permission to send to the exact queue. AWS may deliver
more than once or after the scheduled minute. The mapping does not implement the
dynamic HoBo scheduler port, queue consumption, or application bindings. The
official emulator test checks resource reconciliation and message delivery; it
does not establish production timing or IAM behavior.
The bounded `AwsStaticSchedule` model covers invalid targets and configuration,
complete budget coverage, missing versus supplied models, and explicit unpriced
admission. A supplied model with incomplete coverage cannot take the unpriced
path even when policy permits unpriced execution. It treats the host's
role authentication and the financial engine's admission decision as trusted
inputs; it does not prove provider delivery or the implementation itself.

### AWS Vite websites

The AWS Vite mapper maps an assets-only web application to Alchemy's
`AWS.Website.Vite` composite. Its financial inventory includes the complete
nine-resource graph, and its source and plan fences must verify before apply.
Application dependencies and server-side rendering are not supported by this
mapping. The emulator test exercises the mapped CloudFront key-value store;
it does not deploy the complete site.

### Bounded AWS key-value runtime

The optional Node.js DynamoDB runtime supports bounded get, set and delete
operations with explicit grants. A timed-out request retains capacity until
its transport settles; uncertain mutations require reconciliation. The host
must authenticate the table incarnation and each operation, enforce AWS permissions
and fence in-flight work. Values are limited to 256 KiB to leave room for keys and
attributes within DynamoDB's item limit. If completion observation cannot be
established after an effect may have started, its capacity remains occupied.
The shared transport boundary permits at most 32 concurrent operations per
store and uses a ten-second deadline. A deadline does not stop the provider.

The optional Node.js S3 runtime supports bounded object reads, writes and
deletes with per-key grants and a one MiB object limit. The host authenticates
the bucket incarnation and IAM scope on each operation. Responses with invalid
metadata or ranges consume at most one chunk so the stream scope closes;
uncertain mutations require reconciliation.

The internal AWS queue atomic store uses a strongly consistent read and a
conditional DynamoDB write for one bounded state document. A failed conditional
write, denied disclosure, timeout, or service error reports `unknown`: an
underlying request may have committed before its response was lost. A caller
must reconcile durable operation receipts before retrying; an `unknown` result
is not proof of a conflict or of no effect. Each queue requires a dedicated,
exclusively owned table and host-verified resource epoch; deleting or recreating
that table without fencing can lose receipts or permit an ABA revision. Factory
inspection exposes the captured grant for host binding; it does not verify IAM or
the table's actual incarnation. This
storage layer does not yet implement queue messages, leases, the SQS mapping, or
component bindings. The official AWS Emulator test resets its test record and
checks conditional writes, reopening, and concurrent writers against an
Alchemy-created table.

`@hobo/yard-aws/queue-store` exports the DynamoDB atomic store for use
with `@hobo/runtime-core/atomic-durable-queue` and its asynchronous component host.
The official AWS Emulator test runs a host through this store, including a lost
write response, provider reopening, redelivery and stale-lease rejection. The
store requires a dedicated table with a string `pk` partition key and exclusive,
epoch-fenced ownership. `withAwsDynamoDurableQueue` and
`awsDynamoDurableQueueMappers` from `@hobo/yard-aws/queue-mapper` select
an Alchemy `AWS.DynamoDB.Table` for a HoBo queue. The mapper reports its 512-event
segment and 256-KiB record bounds. Financial preview must cover that table or use
an explicitly authorized unpriced path. A supplied model must account for
the expected table storage, reads and writes; individual queue calls do not run
budget admission or enforce the estimate. This is a DynamoDB queue, with no SQS
integration or automatic dead-lettering. An AWS HTTP application can declare the queue as
a dependency and access it with `awsHttpBindings(context).queue("jobs")`.
For an asynchronous component, `awsHttpBindings(context).queueWit("jobs")`
provides the request-scoped host for `instantiateBindleQueueAsync` from
`@hobo/runtime-core/bindle-queue-component`. The host uses the same declared
permissions and is revoked when the request ends.
Compose `awsHttpBindleMappers` with `awsDynamoDurableQueueMappers` and configure
`defineAwsHttpSource` to resolve the mapped table ARN to a queue constructed
with `createAwsQueueAtomicStore` and `createAtomicDurableQueue`. The source
checks the factory identities and full table ARN; the host must independently verify
the account, table incarnation, IAM permissions, queue limits, application grant
and pricing. The binding exposes only declared enqueue/dequeue operations and
expires with the HTTP request. A denied or revoked operation returns `unknown`
with its operation identity because an earlier attempt may have committed.
The official AWS Emulator test exercises this binding against the Alchemy-created
table, including changed table ARNs and authorization. A trusted owner
must authorize and call the provider's `compact()` and `reclaimCompleted()`
operations when needed. Reclaiming a completed message ends its message-key
deduplication after live receipts expire. These storage reads and writes must be
included in the supplied pricing model; the owner can explicitly redrive exhausted messages after their live receipts
and final lease expire. The owner can confirm an independently verified durable
dead-letter export using the observed queue revision and destination receipt;
HoBo does not send or authenticate that export automatically.

The trusted queue owner can inspect a bounded batch of exhausted messages and
then redrive them. The observation can become stale and does not prove that an
external dead-letter export committed; the owner must fence and reconcile it.

Dead-letter confirmation is an owner operation. The host must provide a durable,
idempotent destination and verify its receipt; an unknown destination or queue
outcome requires reconciliation. Price the destination and the additional queue
reads and writes when supplying the financial model.

Official AWS Emulator tests exercise queue deployment through financial
admission: a supplied model reserves budget before table creation, missing
pricing blocks creation unless an unpriced policy explicitly authorizes it, and
an authorized unpriced deployment records unbounded exposure. This admission
applies to deployment, not individual queue calls. The priced scenario also
enqueues and receives a message through the admitted table and HoBo's
asynchronous queue host.

Owner inspection supports snapshot-bound pagination for advancing past blocked
exhausted messages. A changed queue returns `changed` and requires a restart.

The optional `@hobo/yard-aws/cryptography` runtime implements bounded
asynchronous encrypt and decrypt calls against a scoped symmetric KMS key. The
host supplies an exact key, grant epochs, allowed operations and a synchronous
verifier. Encrypt accepts at most 4,096 plaintext bytes and decrypt accepts at
most 6,144 ciphertext bytes. Results are disclosed only while the grant remains
valid. KMS calls are not retried automatically; an unknown outcome may have
incurred a provider charge. The runtime does not admit each operation against
a HoBo budget or implement signing and verification. The HTTP binding below
connects the scoped runtime to an application.

Select the symmetric runtime for declared crypto resources with
`withAwsKmsCryptography(bindle, { key: true })` and map them with
`awsKmsCryptographyMappers()`. The selected resource is an Alchemy `AWS.KMS.Key`;
the support report lists encrypt and decrypt while rejecting sign and verify.
Without this explicit choice, the base mapping remains infrastructure only.
An AWS HTTP handler obtains its request-scoped port using
`awsHttpBindings(context).crypto("key")`. The source compares the full mapped
key ARN with the grant, including partition, account and region; the host must
also verify the grant and its ownership epoch. Access is revoked when the request
ends. Deployment admission does not budget each later KMS operation.

The bounded `AwsCryptoOperation` model checks authorization at dispatch and
result disclosure, rejection before dispatch, and retention of capacity after a
timeout until the transport settles. Mutation checks exercise each guard, and
reachability witnesses cover unknown outcomes before and after processing,
capacity rejection and subsequent recovery. The model abstracts two calls and a
single capacity slot; it assumes a truthful transport and verifier, and does not
prove the TypeScript implementation, AWS behavior or budget admission.

The bounded `AwsSourceRevalidation` model checks the source identity and grant
at invocation and disclosure, and distinguishes rejection before dispatch from
an unknown result that can occur before or after provider dispatch. A
reachability witness shows that the source can change between the scoped check
and provider dispatch. The model uses one
operation, one irreversible source change and one revocation; it assumes the
host verifier and transport behave as modeled and does not prove the code.

AWS HTTP graph capture uses saved array and object operations to preserve the
validated dependency and permission snapshot when application callbacks alter
mutable JavaScript prototypes. Provider-side ownership and fencing checks remain
necessary at dispatch.

The bounded `AwsGraphCapture` model checks that accepted bindings match a
captured graph despite later input or method changes, and rejects duplicate
dependency names and mismatched declarations. It also checks that HTTP-served UI
applications cannot grant `render` or `drive`. It considers two resource names
with arbitrary kinds, a web or UI app, and one requested UI operation; it assumes
snapshots and saved operations are faithful, and
does not prove the TypeScript implementation or host fencing.

The S3 component host exposes asynchronous blobstore operations and reports pre-dispatch denials separately from unknown mutation outcomes. The `ObjectWitOutcome` model checks those outcomes under its bounded assumptions.

DynamoDB-backed applications can also use the asynchronous key-value component host, which preserves denied and unknown outcomes across the component boundary.

Request-scoped S3 bucket hosts can start verified asynchronous components and revoke access when the request completes. The host must reconcile mutations with unknown outcomes.

The official AWS simulator test also starts one verified component with both
the scoped DynamoDB key-value host and S3 bucket host, then checks each resource.
The Vercel Labs bucket component test uses the contract harness TypeScript source
loader in its subprocess, as do the official simulator component tests.

The bounded `AwsCalendarSchedule` model checks date admission and weekday translation, including ranges and steps, with mutation witnesses. It abstracts the mapper and does not establish the behavior of AWS Scheduler.

`withAwsRolloutStrategies` and `awsRolloutStrategyMappers` from
`@hobo/yard-aws/rollout-strategy` map selected rollout declarations to Alchemy
`AWS.AppConfig.DeploymentStrategy` resources. The mapper supports a bounded
linear strategy; the host owns the AppConfig application, configuration,
environment, alarms and deployment. Start, step, promote and rollback operations
are unsupported and declarations granting them are rejected. The capability
report marks this mapping partial. Include the strategy and host-managed
resources in the supplied pricing model; an absent model requires an explicit
unpriced policy. Emulator tests cover strategy reconciliation and budget
admission, while the bounded model checks selection and accounting under its
stated assumptions.
The pricing-model lane runs that model and its mutation and witness checks
through the shared bounded model checker.
