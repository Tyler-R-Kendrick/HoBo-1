# @hobo-labs/platform-sdk

Configure stations, providers, runtime targets and provisioning.

```ts
import { station } from "@hobo-labs/platform-sdk";
```

[Package exports](https://github.com/Hobo-Labs/HoBo/blob/main/packages/platform-sdk/package.json) define the public entry points. The [release build](https://github.com/Hobo-Labs/HoBo/blob/main/scripts/release/bundle-distribution.mts) bundles their private dependencies.

For server-side release operations, import `releaseOperator` from
`@hobo-labs/platform-sdk/operators`. Provide the application name, an
authenticated transport, a deadline and an abort signal. Inspect the release
and its plan before proposing a change. Follow accepted actions with
`operation(response.operationId)` and check the observed state.

The browser entry point exposes Station configuration. Keep authenticated
operator transports and their credentials on the server.

## Publish a stateful application

On a trusted server, bind one `ApplicationStackHost` per authenticated
session and release generation. Use a digest-pinned Compose source with
one published web endpoint, a private database on a retained named volume
and optional workers. The web service must depend on that database. The
Station registry owns placement, image roles and volume acceptance.

```ts
import {
  createApplicationStack,
  type ApplicationStackHost,
} from "@hobo-labs/platform-sdk/operators";

export function forOperator(host: ApplicationStackHost) {
  const stack = createApplicationStack(host);
  return {
    review: () => stack.review(),
    apply: (approved: string) => stack.apply(approved),
    status: () => stack.status(),
    backup: (approved: string) => stack.backup(approved),
    drill: (approved: string) => stack.drill(approved),
  };
}
```

Show the proposed service, published port, domain, fallback, TTL, database,
volumes and backup objectives before requesting approval. Accept only the
reviewed digest from the client. Check the authenticated principal, tenant,
environment, generation and action in `authorize` on every call. Keep actor,
placement, challenge proof, vault locations, key resolver and predecessor
grant on the server. Reuse the durable Station connection, event store and
actor journal across restarts. The `/storage/sqlite` entry point exports
`installNodeSqlite`, `SqliteJournal`, `createNodeSqliteDriver` and
`withSqliteLease`. Use a dedicated journal file and a separate application
database. Use `planCompose`, `openReleaseStation` and `openPrivateDatabase`
from `/operators` for the host's route and consumer session adapters.

Use transactional or owner-idempotent private resource preparation. Supply
the SQLite private binding profile and probe each consumer in `bind` using
its opaque reference. Keep binding changes in the Station transaction. For
an upgrade, supply the current attempt, plan hash and grant in `predecessor`.
The Station commits the route, grant transfer and receipt together after
all probes pass. A failed handoff preserves the preceding publication.

Point DNS only at a stable, dedicated Station ingress. The provider must
conditionally replace the reviewed record at its observed revision. Probe
the proposed revision privately and report ownership, certificate and HTTPS
evidence in `observe`. On an interrupted response, repeat the same approved
operation. An ambiguous write waits for authoritative readback. Check the
`hold` field of the review before choosing a fresh generation. Read `status()` for
current service health and the publication receipt.

Supply a consistent database and volume snapshot in `capture`. Resolve
the encryption key through the owner reference. Validate restored data
with application reads in an isolated scratch directory. The first backup
must be due at deployment time. Set the interval within the recovery point
objective. Call `backup(digest)` from the host scheduler on that interval
and `drill(digest)` to test the latest sealed point. Both return measured
age and restore time. They require the current route and grant and can run
during an ingress outage. Drills leave live data untouched.

## Discover prebuilt Yard products

Use the same trusted provider registration on the server and in the CLI
Station module. Keep the registered Yard objects intact when defining the
Station and Junctions. The following example assumes a configured Alchemy Yard
with durable state and a native Yard with its own provider scope.

```ts
import { defineStation } from "@hobo-labs/platform-sdk/orchestration";
import {
  discoverYardDeliveries,
  type YardProviderDiscovery,
} from "@hobo-labs/platform-sdk/providers/prebuilt";
import { cloud, host, state } from "./operator-config.js";

export const station = defineStation("shop", { yards: [cloud, host] });
export const providers = [
  { yard: cloud, alchemy: { state } },
  { yard: host, native: { credentialRef: "owner://DEPLOY" } },
] satisfies YardProviderDiscovery;

const available = discoverYardDeliveries(station, providers);
```

If the Station also defines explicit `deliveries`, use
`parseYardDeliveries(station, { providers, deliveries })` to check them
together. Each product must resolve to one binding on the registered Yard.
Keep the discovered list local to avoid registering a product twice.
The CD host checks Junction membership, grants, approvals and fencing before
executing any delivery.

Import `validateApplication` and `applicationServices` from
`@hobo-labs/platform-sdk/providers/prebuilt/application` to validate a
manifest and read retained services in dependency order. For each service,
`yardArtifact(app)` from `providers/prebuilt` derives the immutable image
reference or file digest. Record the chosen delivery's `bindingKey` and
`projectionDigest` with the approved release. Pass that release to
`prepare`, call `apply` and check `observe` for the resulting physical ID,
expected digest and readiness. Alchemy can report the previous artifact
before an update. Never infer successful delivery from an apply receipt alone.

Use the immutable `prebuiltNativeProducts` list to enumerate built-in provider
and product IDs. Only discovered deliveries are eligible on a given Yard.
For individual native resolver lookups, call
`prebuiltCatalog(yard)(resolveCredential, resolveFields)`
to look up a registered product with `get(productId)`. Both callbacks receive
a credential reference. Use the owner store session for the token or fields.
Discovery builds no resources and reads no credentials.

For an additional native product, share a catalog across the Station's Yards.
Pass `createPrebuiltCatalog([{ providerId, products, registry }])` as the
trusted module's `native.catalog`. Each product ID must be unique. The factory
`registry(yard)` returns a function taking the same two callbacks. Its resolver
must belong to that provider, reconcile immutable releases, and independently
read a physical ID, artifact digest and readiness. Supply plugin scope through
the registered Yard properties. A missing or mismatched resolver is ineligible.

Use `prebuiltAlchemyMapping(mapping, product)` to check the primitive and
prebuilt annotations before planning an Alchemy delivery. Resource reads,
artifact identity and health still require verification at deployment time.

Retain both the resource records and the stack output in the Alchemy state backend.
The Alchemy integration checks the saved owner and resource name before a
write. After a restart, reopen the same backend and call `observe()` to read
the live resource. If the receipt is missing or belongs to a different owner,
reconcile the state with the enrolled Yard before attempting another release.

## Enroll an existing host

Import `inspectLocalHost`, `assessHost` and `HostController` from
`@hobo-labs/platform-sdk/operators` on the server. Inspect the host's data
directory and pass the measured capacity to `assessHost`. Set private ingress
to false unless verified. Inspection leaves the host unchanged.

Construct the controller with the owner's SQLite connection and a callback
that verifies a current owner decision for the exact tenant, principal,
host, action, revision and digest. Present the enrollment review before
calling `change`. A lease enables automation only after an authenticated
heartbeat. Use separate in-memory client and server credentials on the
approved management network. Reconnect and revoke require fresh reviews.
Revoking a lease leaves existing workloads running.

## Run reviewed deliveries from an operator host

Import `createReviewedDelivery` and `ReviewedDeliveryPorts` from
`@hobo-labs/platform-sdk/operators`. Supply the reviewed graph, a reader
for the current inputs, target adapters, grant checks and verification
ports. Bind the result to the tenant's authenticated host and durable
journal with `delivery.bind(host)`. Admission validates and claims the
reviewed generation. The continuation worker checks current grants, price,
Camp leases and cutover policy before dispatch. Keep credentials in the host.
Read operation receipts to track completion after an interrupted request.

## Test a prebuilt provider

Use `assertPrebuiltConformance` from
`@hobo-labs/platform-sdk/testing/providers` with isolated, disposable
fixtures only. It applies releases and rolls back the target. Supply
`previous` and `promoted` for the same target Camp and `staging` for a
different Camp with the candidate Freight. Each fixture supplies a
`release`, an independently expected `physicalId` and an `open()` function
that reopens discovery against persistent fixture state. Instrument the
provider boundary so `measure()` returns cumulative `reads`, `writes`
and `builds`. Count logical mutations once regardless of polling.

Set `rollback` to `"reuse"` for retained revisions or `"restore"` for
an in-place update. The suite checks fresh readback after each simulated
lost response, immutable bytes, resource identity, readiness, mutation
count and zero builds. The returned receipts describe the fixtures only.
Live qualification still requires observations from the actual provider.
