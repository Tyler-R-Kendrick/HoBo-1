# Subscription drivers

One `SubscriptionDriver` per `SubscriptionKind`, built by
`createSubscriptionDrivers({ http, credentials, httpIndexResolution?, artifacts?, readCiEvents?, readCiArtifact?, readRailEvents? })`.
Each driver returns at most `discoveryLimit` artifacts strictly above its
cursor's high-water mark, oldest first. Rate limits carry
`retry-after-ms:<n>` in the `source-rate-limited` reason.

| Kind | Module | Reads | Digest |
| --- | --- | --- | --- |
| `OCI_REPOSITORY` | `oci.ts` | Distribution API: `tags/list` (Link pagination), `HEAD manifests/<tag>`, `GET manifests/<digest>` (revision/created annotations), `referrers/<digest>` with the `sha256-<hex>` tag fallback, blobs; `WWW-Authenticate` bearer flow | Manifest digest (`Docker-Content-Digest`, verified against the body) |
| `GIT_REPOSITORY` | `git.ts`, `git-pack.ts` | Smart HTTP protocol v2: capability advert, `ls-refs` (branch or `refs/tags/`, peeled), `fetch` with `deepen 1` and `filter tree:0` / `blob:none`; packfile parsed here (OFS/REF deltas, sha1/sha256) | `hobo.cd.git-tree/v1` (root tree) or `hobo.cd.git-paths/v1` (files kept by include/exclude paths) |
| `PACKAGE_REGISTRY` | `packages.ts` | npm packument, PyPI JSON, Maven `maven-metadata.xml`, NuGet flat container, crates.io sparse index, RubyGems versions | Registry sha256 where published, else sha256 of the package bytes (npm after its sha512 integrity) |
| `HTTP_INDEX` | `http-index.ts` | JSON list or `{items}` of `{version, url, digest}` | The entry's sha256 digest (https URLs without credentials only) |
| `HOBO_CI` | `hobo-ci.ts` | `ci.PipelineResultObserved` via `CiEventReader`, structural (no `@hobo/ci-core` import) | sha256 of the output from the configured CI reader, inline CI artifact or content store, checked against the recorded digest before ingestion |
| `HOBO_RAIL` | `hobo-rail.ts` | `RailEventReader` approvals | The Rail digest (D24) |

For an approved registry member, call `createRegistryTransport` with an
authorization callback scoped to that member, an abort signal and the response
encoding. Pass its `http` to the driver and `readTarball` to the npm content
reader. Use `utf-8` for npm metadata and `latin1` for OCI and Git. The
transport preserves ranged responses, pins DNS per connection and refuses
redirects. The only accepted POST is a Git upload-pack request. The caller
must authorize each exact path, method and origin, including any token realm.
An injected `RegistrySourceTransport` must honor the selected address and
abort signal.

For verified HTTP retention, pass `httpIndexResolution` to
`createHttpIndexDriver` or `createSubscriptionDrivers` and `resolution` to
`createFreightSources`. Include `size` and `mediaType` in each index entry.
Set `approvedPaths` to exact HTTPS URLs or directory URLs ending in `/`.
The host supplies `trustedDigest` from an independent source. A one-time
`resolveHttpsSelection(driver, selection, ctx, resolution)` uses the same
checks and store without polling an index.

Keep the index and artifact URLs free of queries. An optional `signedUrl`
callback may attach a temporary download query to the approved path. The
streaming transport pins the selected address for the TLS connection, rejects
redirects and rechecks the byte count and digest before storage. The host
can inject `HttpsSourceTransport` to supply its own approved egress.

Public DNS answers are required by default. For a private source, construct
`privateOrigins` from operator configuration and pass it to
`createRegistryTransport` or `httpIndexResolution` for that source.

```ts
import { PrivateSourceOrigins } from "@hobo/cd-core/sources"

const privateOrigins = new PrivateSourceOrigins([
  { origin: "https://registry.internal:5443", addresses: ["10.20.30.40"] },
  { origin: "https://login.internal", addresses: ["fd71::5"] },
])
```

Enroll up to two exact HTTPS origins, each with 1–16 RFC 1918 or locally
assigned IPv6 addresses outside the AWS metadata range. The private transport
requires every DNS answer to match the pins for that host and port.
TLS verifies the original hostname. Registry reads call `authorize` again
after private DNS resolution. Supply `privateAccessValid` for the equivalent
revocation check in `httpIndexResolution`. Keep path and credential checks
independent of address pins. For Git declarations, bind the external
artifact to the member key passed as the fourth argument to `external`,
along with the requested URL and digest. Never derive pins from an
upstream response.

The OCI driver also implements `attestations` (`AttestingDriver` in
`../types.ts`): the only kind that can satisfy `requireProvenance`.

Binary bodies (packfiles, blobs, packages) are read as latin1 from the
transport (one char per byte); a transport that returns wider characters is
refused with `source-transport-not-binary-safe`.

The Git fixtures in `test/sources/fixtures/git.json` are recorded from a real
`git upload-pack` by `test/sources/fixtures/generate-git.ts`.

## Resolve a pinned artifact

Call `resolveSourceArtifact(driver, input, ctx, bindings)` with the
discovered record, original subscription and an abort signal. The driver
supplies `resolution.lookup`, `resolution.stream` and optional
`resolution.evidence`. A discovery-only driver returns `SOURCE_UNSUPPORTED`.
Bindings provide the tenant, artifact store, authorization check and allowed
origin check. Keep credentials inside the driver.

The stream carries bytes and an origin. The resolver checks the expected
size up to 512 MiB, compares the SHA-256 digest and verifies the stored
content on readback. A cache hit still requires current authority and an
exact lookup. Read the resulting store handle by digest. The origin and
evidence digests travel separately from the content. The binary round trip
and refusal cases run in `test/sources/resolution.test.ts`.

## Runbook

- **Adding a registry host** requires authorizing it in the transport guard.
  Set `credentialRef` for authenticated reads and `privateOrigins` for
  private networking.
- **A driver keeps refusing with `source-upstream-invalid`**: the upstream
  answered a document the driver does not recognize (wrong locator, a proxy
  login page, a tampered blob). Fix the locator; investigate tampering when the
  message says a blob or CI output does not hash to its digest.
- **NEWEST_BUILD on OCI is slow**: it reads up to 100 manifests per poll for
  their `created` annotation. Prefer SemVer tags.

### Bindle outputs from HoBo CI

Publish the canonical declaration as a SOURCE_TREE output alongside the app
artifact. Give both outputs explicit paths and kinds in hoboCiSource. The
helper groups them by run ID so a retry of the same commit cannot mix two
builds. Other multi-output sources keep their existing commit grouping.

The default reader follows the active tenant's ci.PipelineResultObserved
events in the shared journal. An explicit reader takes precedence. For each
output, the driver uses the configured artifact reader when present. Otherwise
it checks the inline artifact (up to one MiB) or looks up the recorded digest
in the content store. The bytes must match the recorded SHA-256 before they
can supply a deployment. Source trust and provenance requirements still apply.
