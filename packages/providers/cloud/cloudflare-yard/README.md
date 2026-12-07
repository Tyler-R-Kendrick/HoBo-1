# @hobo/yard-cloudflare

Configure Cloudflare as a HoBo deployment target. Import `Yard`, supply its Worker modules and source verification settings, and register the returned object in your Station. The Yard holds the provider's Alchemy Layer and resource mappings. Its `Catalog` export projects the adapter’s inventory for coverage reports.

[Configured Cloudflare Yard](../../../../examples/try-site/checkout/cloudflare-yard.ts)

## Alchemy Cloudflare mappings and Worker runtime

This package owns the Cloudflare Alchemy mappers and Worker runtime that HoBo Yards use. `@hobo/yard-cloudflare/mappers` provides `cloudflareBindleMappers`; `@hobo/yard-cloudflare/runtime`, `/kv` and `/r2` provide the Worker runtime and the opt-in storage adapters.

Cloudflare mappings use `@alchemy.run/cloudflare` beta.87, a dependency of this package.

The Cloudflare worker runtime binds a module-exported HoBo HTTP entrypoint to
declared Worker service dependencies. HoBo bucket, WASI KV and queue runtime
contracts, topics, and enabled session replay are not yet supported; the adapter
refuses those uses. An explicitly opted-in [eventual JavaScript KV subset](CLOUDFLARE-KV.md)
uses a private, permission-enforcing Worker and is not full KV profile support.
The optional KV guide describes host grant and namespace fencing requirements;
the Worker module and the mapped Bindle must use matching binding epochs.
The opt-in adapter also exposes asynchronous HoBo key-value component hosts
through `cloudflareBindings(context).kvWit(name)`; it preserves denied and
unknown outcomes and retains Workers KV's eventual consistency.
The opt-in [bounded R2 object subset](CLOUDFLARE-R2.md) similarly binds
JavaScript Worker applications through a private proxy. It does not claim the
complete HoBo blobstore or blob-events interfaces.
`cloudflareBindleMappers` can provision native R2, KV and queue infrastructure;
it rejects their HoBo runtime operations until blob metadata and events, WASI KV
semantics, and queue deduplication and leases are implemented.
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
are read-only or write-only and have eventual visibility; read-your-writes and
WASI guests are unsupported. R2 supports bounded object reads, writes and deletes;
blob events, presigned URLs, ranges and multipart uploads remain unsupported.
Source, resource and grant authorities must be synchronous and host-attested.
The finite [`model/CloudflareGrant.tla`](../../iac/alchemy/model/CloudflareGrant.tla) checks the abstract mapping decision under
those host assumptions; it does not prove the implementation or provider.

Cloudflare Worker runtime modules import only the dependency-free
`@hobo/iac-alchemy/worker-boundary` helpers, so a bundled Worker does not
pull in the deploy-time Alchemy adapter. Tests that run the emitted adapters in
a fresh Node realm import this package's `dist/`; the workerd tests load
`worker-boundary` from the built `@hobo/iac-alchemy` package.

`@hobo/yard-cloudflare/git` describes a self-hosted `@alchemy.run/git` host on
R2 (`describeAlchemyGitHostSpec`), rejecting the Git registry's reserved owners.
