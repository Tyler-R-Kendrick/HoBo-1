# @hobo/cloud-defaults

Inspect the provider catalogs shipped with HoBo and compare their declared coverage. Each namespace exports `Catalog(options?)` to return its product bindings, supported regions and resolver defaults.

```ts
import { azure, providerParity } from "@hobo/cloud-defaults";

const catalog = azure.Catalog({ regions: ["westeurope"] });
console.log(catalog.bindings, providerParity());
```

## Deploy with an optional provider

Import the configured Yard from a provider’s own package or your project module. The provider supplies an Alchemy Layer and mappings for the primitives it implements. A Station retains those executable objects through placement. [Two-provider checkout Station](../../../../../examples/try-site/checkout.station.ts) · [Custom provider](../../../../../examples/try-site/test/fixtures/team-yard.ts)

## Parity: how far each namespace is proven

`providerParity()` returns one row per namespace, derived — never typed by
hand — from two live sources: the product ids in the namespace's full
allocatable catalog (`PARITY_SOURCES`; the parsed `Catalog().bindings`), and the
provider package's exported `*_RESOLVED_PRODUCT_IDS` constant.
`providerProfileParity()` applies the same derivation per `(provider, profile)`,
ordered by provider then lexicographic profile. `formatParityClaim(row)`
re-derives a row before rendering it, so supplied level or denominator fields
cannot fabricate a claim.

| Level | Meaning | Who may claim it |
|---|---|---|
| `P0` | Catalog only — declarable, no resolver | this package |
| `L1-DECLARED` | At least one resolver id is declared; conformance is not asserted | this package's constants-only projection |
| `L1` | Simulated — a fake-transport resolver **plus** the six lifecycle conformance cases (create/update/replace/delete-idempotent/adopt/crash-resume) **plus** a PACT | conformance evidence (later layers) |
| `L2` | Local-live — the six lifecycle cases against real local processes, loopback only | executed evidence (later layers) |
| `L3` | Local-DX — timed offline script, minutes recorded | executed evidence (later layers) |
| `P2` | Cloud live — **fallback** claim only | cred-gated executed evidence |
| `P3` | Cloud DX — **fallback** claim only | cred-gated executed evidence |

This package can see only constants. It sees that a resolver is *declared*;
it cannot see a conformance run or a pact. It therefore emits `L1-DECLARED`,
not full `L1`, and every rendered claim says "conformance not asserted here".
It never emits `L2`/`L3`/`P2`/`P3`: a higher level printed from static data
would be an overclaim; it needs a run.

How to read a claim — example format, not a current claim:
`acme L1-DECLARED: 1/3 resolvers declared (conformance not asserted here)` means one of
the three product ids acme's catalog declares has a declared resolver, and
nothing here asserts that resolver passes conformance. The denominator is
always present — a level without one is not a claim. Blank provider or product
ids and empty catalogs are refused (`PARITY_PROVIDER_EMPTY`,
`PARITY_PRODUCT_ID_EMPTY`, `PARITY_CATALOG_EMPTY`). A resolved id the catalog
does not declare is refused (`PARITY_RESOLVED_NOT_IN_CATALOG`) rather than
dropped, because dropping it would tidy the denominator.

Grain: provider rows count each **product** once across the whole catalog, so
a product listed under two profiles counts once (AWS's DynamoDB backs both a
document and a key-value profile). Profile rows instead contain only that
profile's catalog ids and the resolved subset. One resolved product makes its
row `L1-DECLARED`; zero makes it `P0`, even when the provider overall is
`L1-DECLARED`. The denominator always says how much is covered.

Vercel is measured against its full allocatable catalog: the bare
`vercel.Catalog()` holds the default targets only and omits the opt-in
`project()` row, but `vercel.project/v1` has a shipped resolver, so measuring
against the bare default would refuse with `PARITY_RESOLVED_NOT_IN_CATALOG`.
Vercel's denominator is therefore the default *plus* `project()`. Every other
namespace is measured against its bare `Catalog()`.

The current projection, pinned to the code by `test/parity.test.ts` (the test
fails if this block and `providerParity()` disagree):

<!-- parity:begin -->
```text
aws L1-DECLARED: 8/21 resolvers declared (conformance not asserted here)
azure L1-DECLARED: 9/18 resolvers declared (conformance not asserted here)
cloudflare L1-DECLARED: 7/7 resolvers declared (conformance not asserted here)
digitalocean L1-DECLARED: 15/15 resolvers declared (conformance not asserted here)
gcp L1-DECLARED: 9/16 resolvers declared (conformance not asserted here)
hetzner L1-DECLARED: 5/5 resolvers declared (conformance not asserted here)
hostinger L1-DECLARED: 5/5 resolvers declared (conformance not asserted here)
kubernetes L1-DECLARED: 9/9 resolvers declared (conformance not asserted here)
vercel L1-DECLARED: 9/10 resolvers declared (conformance not asserted here)
```
<!-- parity:end -->

Parity is an in-process pure read model: it crosses no integration or
persistence boundary, so it has no protobuf record or CUE wire schema. The
TypeScript row interface therefore duplicates no wire contract. Protobuf-first
applies to the provider-catalog boundary, whose records and constraints remain
in `data-models/`.

## PostgreSQL backend catalog

`POSTGRES_BACKEND_CATALOG` names every PostgreSQL backend HoBo can describe —
Neon, Prisma Postgres, Supabase, pgEdge Cloud, PlanetScale Postgres, Azure
Database for PostgreSQL flexible server, Azure HorizonDB (preview), Amazon RDS
for PostgreSQL, Aurora PostgreSQL, Cloud SQL for PostgreSQL, AlloyDB, and
self-hosted PostgreSQL — as `@hobo/core` `DataStoreCatalogEntry` records. Each
entry answers the same fourteen offering questions (point-in-time restore,
replicas, multi-region, multi-writer, failover, logical replication in and out,
transaction pooler, password and identity-token auth, public CA), and every
answer carries the vendor documentation URL it was read from and the date.

```ts
import { postgresBackendProfiles } from "@hobo/cloud-defaults";
import { resolveDataStore } from "@hobo/core";

const resolved = resolveDataStore(postgresBackendProfiles(), {
  features: ["sql.relational", "backup.pitr", "replicate.logical-subscribe"],
  negotiation: "require",
});
```

**This is a catalog of cited claims, not a readiness claim.** Nothing in it has
been provisioned or connected to from this repository. A claim that could not
be confirmed from a primary source is `unknown`, says what is missing, and is
never matched; `postgresBackendEvidence()` reports cited-versus-unknown counts
per entry. No prices or free-tier allowances are recorded. Amazon Aurora DSQL
is recorded in `POSTGRES_BACKEND_EXCLUSIONS` rather than given a provider id,
because it is PostgreSQL-compatible rather than PostgreSQL. The full table, the
naming decision and the sources' date are in
[`docs/design/postgres-backend-catalog.md`](https://github.com/Hobo-Labs/HoBo/blob/3e96e0a51e5f0d286cd9639898913ae0d304c8ba/docs/design/postgres-backend-catalog.md).

Pass a `quoteMonthlyFee` source to `placePostgresFleet` to use commercial rates.
The CLI host provides `postgresCommercialFeeSource` for the pricing catalog.
The host binds each offer to a provider agreement and a fixed monthly
charge ID. The rate and evidence must cover the supplied quote window.
Placement ranks on the USD monthly fixed fee and records the agreement,
charge, rate card, and evidence. Storage and transfer usage charges are
separate. If the binding or rate is missing or stale, the fee remains
unknown. Explicit offer fees still take precedence.

## Self-hosted PostgreSQL: which registered providers could host it

`selfHostedPostgresHosts()` answers from what each provider package declares —
the `compute` classes of its `EQUIVALENCE_CLASSES` and the capability profiles
of its Yard catalog — through `assessSelfHostedDataStore` in `@hobo/core`,
which holds no list of provider names. It assesses the nine parity namespaces
plus Netlify and Railway (equivalence classes only; no Yard catalog here):

| Verdict | Providers | Why |
|---|---|---|
| `can` | `aws` (EC2 instance + EBS volume), `azure` (Virtual Machine + managed disk), `gcp` (Compute Engine VM + Persistent Disk), `digitalocean` (Droplet + Block Storage), `hetzner` (Cloud Server + Volume) | A VM with an attachable block-storage volume, both products in the provider's Yard catalog. Every facet established, no caveat. |
| `can` | `kubernetes` (StatefulSet + PersistentVolumeClaim) | A cited container form whose volume is a Yard `bucket.filesystem/v1` product. |
| `can`, with a caveat | `hostinger` (VPS), `railway` (persistent service) | Hostinger declares no volume, so data shares the VM's lifetime. Railway's volume is cited but is not a Yard product. |
| `cannot` | `cloudflare`, `vercel`, `netlify` | Nothing declared is a VM or a container (edge workers; static and HTTP compute). |

Per product, `SelfHostAssessment.forms` also shows the other forms. ECS on
Fargate and Azure Container Apps still qualify, still caveated: their volume
(EFS, Azure Files) is a network share that is not a Yard product. Cloud Run is
`undetermined`. `aws.app-runner/v1` (HTTP only) and
`digitalocean.app-platform-service/v1` (no persistent storage) are `cannot`.

The AWS, Azure and GCP VM and block-storage products are **catalog only**, like
those packages' other unresolved products: no resolver, nothing provisionable
from here, and each is listed in its package's `*_UNRESOLVED_PRODUCT_IDS`.

A verdict describes the declaration, not the vendor. Six provider packages
publish `*_HOST_FORMS`: cited, per-product statements about products
they already declare, read here unchanged. An `undetermined` is resolved by
citing the missing facets in that provider's host forms, never by
special-casing the provider here. Citations per facet are in
[`docs/design/postgres-backend-catalog.md`](https://github.com/Hobo-Labs/HoBo/blob/3e96e0a51e5f0d286cd9639898913ae0d304c8ba/docs/design/postgres-backend-catalog.md).

## HONEST SCOPE

Counts live in the parity block above; this table carries what a count cannot.

| Namespace | Resolver transport | What a deploy does today |
|---|---|---|
| `cloudflare` | Cloudflare API v4 drivers | Drivers are proven against an **injected fake transport**. No live deploy is proven in this repo: that additionally needs real credentials and network egress. |
| `vercel` | Vercel REST drivers | Same: fake-transport proof only. `vercel.blob/v1` and `vercel.edge-function/v1` have no driver — see `VERCEL_UNRESOLVED_PRODUCT_IDS`. |
| `gcp` | Google REST drivers | Same: fake-transport proof only. The rest fail closed. See `GCP_RESOLVED_PRODUCT_IDS` / `GCP_UNRESOLVED_PRODUCT_IDS`. |
| `azure` | ARM drivers | Same: fake-transport proof only. The rest fail closed. See `AZURE_RESOLVED_PRODUCT_IDS` / `AZURE_UNRESOLVED_PRODUCT_IDS`. |
| `aws` | SigV4-signed drivers | Same: fake-transport proof only. The rest fail closed. See `AWS_RESOLVED_PRODUCT_IDS` / `AWS_UNRESOLVED_PRODUCT_IDS`. |
| `digitalocean` | v2 bearer-token drivers, Spaces over SigV4, Functions over OpenWhisk | Same: fake-transport proof only. `queue`, `topic` and `secretRef` carry no rows at all, because DigitalOcean sells none of them. |
| `kubernetes` | apiserver drivers | Same: fake-transport proof only. The Secret's contents arrive through an injected `resolveSecretData` and never through `desired`. This namespace also has a placement driver (`provisionWorkload`), not a resolver, written to place onto a real cluster through an injected transport (opt-in `kubectl proxy`); no live apply is proven here, and the resolvers above remain fake-transport only. Catalog is built-ins only: databases, caches and queues arrive through operators. |
| `hetzner` | Cloud API drivers, Object Storage over SigV4, Storage Box on `api.hetzner.com` | Same: fake-transport proof only. Robot stays unreachable. Five slots carry no rows: Hetzner sells no managed database, cache, queue, topic or secret store. |
| `hostinger` | adopt-and-converge drivers | The odd one out. On Hostinger allocation is a **billing order**, so these resolvers converge an instance you already bought and refuse to purchase one — a refusal the transport guard enforces by not allowlisting `/api/billing/v1/`. Fake-transport proof only. |

Two limits apply to every row above, including namespaces whose whole catalog resolves:

1. **No provider's product ids are registered in the definition catalog.** So even a product with a working resolver refuses at resolution
   today. That is a deliberate fail-closed gap, not a silent one: a deploy
   refuses rather than half-applying.
2. **"Has a resolver" is not "deploys."** Every resolver in this repo is proven
   against an injected fake transport modelling the provider's API. No live
   call has been made against any provider. Pinned API versions and request
   body field names are documentation-derived and have not been verified
   against a running service.

An unresolved product is not always a coverage gap. Some are design limits the
provider's own API imposes — neither `azure.postgres-flexible/v1` nor
`aws.rds-postgres/v1` can ship a resolver, because each one's create call
requires an administrator password in the request body, and a `desired` record
may not carry credential-shaped keys. Others are identity limits:
`aws.api-gateway/v1` mints a fresh random id per call with no name uniqueness,
so a retry after a lost response would create a second API rather than
converge. And some are refusals this repo chose on purpose:
`hostinger.vps/v1` is adopt-only and will not place the billing order that
would allocate one. The
`*_UNRESOLVED_PRODUCT_IDS` declarations carry the reason per id, and distinguish
the two cases.

No catalog enumerates all of its provider. Each declares the offerings that have
typed factories; a missing alternative is a gap in the factory set, not a
selection the Yard made.

## Optional deployment catalogs

The `./deployment-recipes`, `./broker-connectors` and `./connectivity` entry points export provider declarations. Import the catalogs you want when composing the recipe compiler or broker. The storage catalog also exports the engine and family for each shipped data-store product.
