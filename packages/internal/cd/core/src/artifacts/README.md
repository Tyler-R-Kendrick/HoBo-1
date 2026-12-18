# `@hobo/cd-core/artifacts`: artifact store and registry-digest verifier

The content-addressed artifact store (C14) and the verifier the Freight ledger
calls before it records a manifest (D3). This folder is work package WP3; the
provenance half lives in [`../provenance`](../provenance/README.md).

| Export | What it does |
|---|---|
| `createArtifactStore(config, d)` | The frozen `ArtifactStore` port over `filesystem`, `memory` or an imported `BlobBackend`. `d` may also carry a `telemetry: TelemetrySink`. |
| `createArtifactVerifier(d)` | The frozen `ArtifactVerifier` port: every manifest artifact is checked at its coordinate. `d` may also carry `telemetry`. |
| `ARTIFACT_REASON`, `ArtifactStoreError` | Refusal/error codes (wire contract) and the typed error the store throws. |
| `ARTIFACT_METRICS` | Metric names emitted through `TelemetrySink`. |
| `parsePurl`, `parseDigest` | Total parsers used at the verifier boundary. |

Pass `{backend: "provider", driver}` to `createArtifactStore` to use an imported backend. Its `name` forms the coordinate host in `store://<name>/sha256:…`. The driver implements the read, write, list and delete operations defined by `BlobBackend`. The wrapper verifies digests and journals successful transitions for every backend.

Use `readOfflinePackageClosure` with a local artifact store and an explicit
digest-pinned graph from the package resolver. The manifest includes every
reachable npm, WIT, Wasm, OCI, or bundle subject, including references with
missing dependency descriptions. The closure digest covers the graph and
Freight ID. Cache decisions remain separate from that digest and reflect
the current bytes and Freight journal. A yank, retirement, or distinct
same-Bindle replacement with a `hobo.cd/replaces-freight` label invalidates
reuse. `lookupOfflinePackageSubject` returns the support-facing decision
and provenance digests without exposing package coordinates or provider
responses. This view consumes the graph supplied by its caller.

## Design

- **Parse, don't validate.** Every untrusted input becomes a parsed type
  before it is used: digests become the `Digest` brand through `parseDigest`,
  coordinates become `Purl` / `OciReference` derived types (or nothing),
  provider adapters validate store configuration, and registry responses are read through
  JSON guards into `RegistryDigest` values. Records are the generated
  `cd_pb.ts` types; `data-models/artifacts.cue` carries the same constraints.
- **Commands and events.** `put` and `delete` are the commands; each folds
  the per-digest stream `cd-artifact-<digest>` (the actor's whole state) and
  appends at most one event with expected-seq CAS. The `DurableEventStore` is
  the only event store. No projection, materialized view or read store is
  kept: presence is the backend's, and `history` reads the stream directly; no
  snapshot is needed because a digest stream holds a handful of facts.
- **Content addressing.** The store computes the sha256 digest itself; a
  caller never names the digest of bytes it puts. The `ArtifactRef` it returns
  has coordinate `store://<backend>/sha256:<hex>` and ecosystem `store`.
- **Verify on read.** Every `get` re-hashes the bytes. A mismatch throws
  `ArtifactStoreError` with code `artifact-corrupt` and emits
  `hobo.cd.artifact.corrupt`. It is never reported as "absent" and the bad
  bytes are never returned. The next `put` of the true bytes repairs the blob.
- **Atomic writes.**
  - Filesystem: write to `<root>/tmp/<hex>.<pid>.<n>.partial`, `fsync`,
    `rename` to `<root>/blobs/sha256/<hh>/<hex>`, `fsync` the directory. A
    failed write removes its temp file; temp files are never listed or read.
- **Journal.** `artifact.Stored` and `artifact.Deleted` go to
  `cd-artifact-<digest>` with expected-seq CAS and idempotency keys, once per
  transition: re-putting a stored blob records nothing; a second delete
  records nothing. `delete` needs a reason (the retention sweep passes one).
  Golden v1 bodies live in `test/artifacts/golden-journal.test.ts`.
- **Verifier.** Fail-closed per artifact; the outcome is ok only when every
  artifact verified, and every failure is reported (one reason per artifact,
  `subject` = artifact name).

  The `registries` dependency maps ecosystem IDs to lookup functions. Each one returns the published digests for the requested artifact. CD compares them with the manifest and rejects missing or mismatched digests. For the bundled lookup implementations, see [registry verification](../../../../providers/cd/package-registries/src/artifacts/README.md).
- **Telemetry.** `hobo.cd.artifact.stored`, `.stored.bytes`, `.deleted`,
  `.corrupt` (attribute `backend`) and `hobo.cd.artifact.verify` (attributes
  `ecosystem`, `outcome`). A failing sink never fails a command.
- **Contracts.** CUE constraints in `data-models/artifacts.cue` are vetted against records from the store in `test/artifacts/cue.test.ts`. The optional [object storage adapter](../../../../providers/cd/s3/README.md) and registry package own their HTTP contracts.

## Runbook

| Symptom | Code / metric | Action |
|---|---|---|
| Promotion blocked, verifier reports a corrupt blob | `artifact-corrupt`, `hobo.cd.artifact.corrupt` | The blob no longer hashes to its digest. Delete it (`store.delete(digest, "corrupt at rest")`) and re-put the original build output; a re-put of the true bytes also repairs in place. Investigate the disk or bucket (bit rot, manual edits, a proxy rewriting bodies). |
| `artifact-missing` for a `store` artifact | `artifact-missing` | The build never uploaded it or retention deleted it. Re-put the bytes, then re-record the Freight. Check `artifact.Deleted` on `cd-artifact-<digest>` for who deleted it and why. |
| Writes fail on the filesystem backend | `artifact-backend-unavailable` (`ENOSPC`, `EACCES`, …) | Free space or fix permissions on `<root>`; retry (idempotent by digest). Stray `<root>/tmp/*.partial` files are safe to delete when no CD process is writing. |
| Verifier: `artifact-registry-unavailable` / `-not-found` / `-malformed` | `hobo.cd.artifact.verify{outcome=…}` | Check reachability of the registry host from the CD service, the exact pinned version, and that a `repository_url` speaks the standard API. Private registries need the artifact mirrored into the HoBo store (`ecosystem: store`). |
| Verifier: `artifact-digest-mismatch` | — | The registry serves different bytes than the build attested. Do not promote. Rebuild the manifest from the published artifact or investigate the registry. |
| Verifier: `artifact-registry-digest-incomparable` | — | The registry publishes only sha512/sha1. Put the exact artifact bytes in the store so the verifier can hash them with the registry's algorithm. |
| Verifier: `artifact-coordinate-mutable` | — | Pin the coordinate: `…@sha256:<hex>` for OCI, `pkg:<type>/<name>@<version>` for packages. |
