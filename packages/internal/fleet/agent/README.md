# `@hobo/fleet-agent`

What a HoBo Fleet device needs beyond the domain: key stores, sandbox
drivers, the per-order egress proxy, host capacity and service installers. A
library; it has no binary. `hobo fleet run` and the box worker compose it with
`createFleetAgent` from `@hobo/fleet-core/agent`.

Operating it: [the fleet runbooks](../../../../docs/runbooks/fleet/index.md).

## Entry points

| Entry point | Does |
|---|---|
| `createFileKeyStore`, `createExternalSignerKeyStore` | A `KeyStore` in a private directory, or behind an external signer command |
| `createHostCapacity` | A `CapacitySource` for this host's slots, memory and disk |
| `installService` | Installs `hobo fleet run` as a systemd unit, launchd agent or Windows service |
| `sandboxDrivers` | The sandbox drivers whose self-test passed, up to a tier cap |
| `createEgressProxyFactory` | One egress proxy per order, exact hosts only |

## Parts

Each part has its own README next to its code.

- **Key stores** — [`src/keystore/README.md`](src/keystore/README.md).
  `createFileKeyStore` (EC P-256 identity, Ed25519 `SIGN`, X25519 `SEAL`, tier
  `T0`) and `createExternalSignerKeyStore` (identity key behind a helper
  command speaking `public`, `sign` and `destroy`, tier `T1`). The key
  directory is refused inside a git checkout or when others can read it.
- **Host capacity** — [`src/capacity/README.md`](src/capacity/README.md).
  Slots, `MemAvailable` less the 2 GiB worker reserve, and `statfs` disk; an
  unreadable figure is left out, never zero.
- **Service installers** — [`src/install/README.md`](src/install/README.md).
  A systemd user unit, a launchd agent, or a Windows Task Scheduler task; the
  caller enables it.
- **Sandbox drivers** — [`src/sandbox/README.md`](src/sandbox/README.md).
  `S1` over `crun`/`runc` with bundles the driver writes, `S2` over gVisor
  `runsc`; the `S3` drivers (Kata, Apple `container`) fail their self-test
  closed until the vsock path is built (A11, A12).
- **Egress proxy** — [`src/egress/README.md`](src/egress/README.md).
  One proxy per order, exact hosts only, the fleet allowlist read on every
  request, loopback, link-local, metadata and multicast always refused.

## Gates

- **TypeScript:** `pnpm --filter @hobo/fleet-agent run build`.
- **Protobuf + CUE:** `data-models/fleet_agent.proto` holds the device's local
  settings and `fleet_agent.cue` constrains them. Parse, don't validate: the
  settings, keys read from disk and capacity readings are parsed derived types
  before the agent sees them.
- **PACT:** `contracts/` (a placeholder).
- **Conformance:** key stores pass `runKeyStoreConformance`; sandbox drivers pass
  `runSandboxConformance` and, where the runtime is provisioned,
  `runSandboxIsolationProbe`.
  The recording OCI runtime in the driver tests copies a recorded process into
  a null-prototype object when it strips the stdin relay prefix.
- **Sandbox runtime (D58):** the agent provisions gVisor `runsc` itself (pinned
  release, SHA-512 checked, cached), so no host `crun`, `runc` or `nsenter` is
  needed. `fleet-agent-sandbox-provision [--cache <dir>] [--probe]` runs the
  same provisioning and privilege probe for CI and operators, and prints the
  mode (`rootful`, `rootless` or `unavailable`). O10's fallback (A10) names this
  runtime in `scripts/ops/fleet-outcome.mts`.

## Architecture placement

A library at layer 3. It handles no command and emits no events: the agent
(`@hobo/fleet-core/agent`) is the actor and the authority's event store holds the
history. Its only state is the device's key store and agent state file, written
by atomic replace; it keeps no projection, materialized view, snapshot or read
store.

## Assemble a worker candidate

Release Engineering owns the builder, inventory review, signer policy,
patches and rollback artifacts. The fleet operator owns enrollment, service
identity and readiness. For a pilot, accept only a private, read-only
release export from Release Engineering identified by its full approved
manifest SHA-256. The approval record must name the immutable export
location, revision, target tuple and trusted issuer fingerprint. Until that
record exists, distribution stays disabled. Reject a checkout, mutable
tag, PR artifact or repository installer as an installation source.

1. Supply an already built, self-contained module of at most 64 MiB as a
   UTF-8 string. Record the exact merged commit, release version, platform,
   architecture, Node major, trusted builder ID and lowercase SHA-256 of the
   build recipe and frozen lockfile. Pin the toolchain in the recipe.
   Rebuild independently using those pins. Do not embed credentials or
   host paths. The assembler never imports the module or runs a build step.
2. List the worker and every included dependency under `components`. For
   each unique package name and exact version record the reviewed license
   expression and lowercase SHA-256 of its approved bytes. The worker row
   must match the module digest and release version. Limit the inventory to
   16,384 components. Review completeness, licenses and source provenance
   against the build graph before approving. Syntax checks alone cannot
   establish redistribution rights. Keep optional model providers outside
   the artifact and qualify any separate binary by version and digest.
3. Run `prepareWorkerRelease(input)` in both build environments. Compare
   `manifestDigest` and inspect the sorted inventory and provenance. The
   digest covers the domain-separated Protobuf manifest including each
   content hash. Approve the matching digest through the release authority.
   Save the approval separately from the artifact. Supply that digest to
   the signing step from the approved record, never from the build itself.

```ts
const bundle = await assembleWorkerRelease(input, {
  manifestDigest: approval.manifestDigest,
  issuer: trustedReleaseKey,
  sign: bytes => releaseSigner.signEd25519(bytes),
})
```

The signing adapter gets only a copy of the canonical bytes. The assembler
checks the returned signature against the independently pinned public key.
Transfer the manifest, signature, module, inventory and provenance without
re-encoding text or changing line endings. Before staging, compare the
SHA-256 of `workerReleaseBytes(bundle.release)` to the approved digest and
verify the issuer remains trusted. Reject a validly signed older release
unless it is the explicitly approved rollback target.

For patches, issue a new version and repeat build, review and approval.
Keep both approved exports and compatible public keys until the rollback
window closes. Rotate the issuer through the independent trust channel.
After revocation stop distribution, fence affected hosts and require a new
approval and signature from a trusted key before reactivation.

The `worker_release.proto` and `worker_release.cue` contracts pin the
manifest and build metadata. `test/install/candidate.test.ts` exercises
the TypeScript signer and staging contract with an ephemeral key.
An external signing service still needs its own provider contract replay.

## Offline worker promotion and recovery

The fleet release owner supplies a self-contained UTF-8 Node ES module, a
dependency and license inventory, provenance with source revision, and a
`WorkerRelease` manifest signed over `workerReleaseBytes` by an Ed25519 release
key. Obtain the public key independently from the release channel. The operator
must approve the revision and verify the inventory, provenance and absence of
undeclared provider dependencies. The signed manifest pins the SHA-256 digest
of each input. Current host support covers Node 22, 24 and 26 on x64 and arm64
Linux, macOS and Windows with state schema 1. The local rehearsal covers the
running host only. No optional inference provider is required to stage a release.

1. Enroll the service user with the minimum fleet and destination grants.
   Keep the release directory outside all checkouts and separate from the key
   store. Pass its absolute private path, the approved bundle and pinned public
   key to `stageWorkerRelease`. Keep the previous verified bundle for rollback.
2. Use the returned `install()` to write a user service definition. Enable it
   through the [platform installer procedure](src/install/README.md). Start
   read-only. Validate the signed enrollment, relay connection, worker version,
   journal compatibility, health and spare capacity before accepting work.
3. Serialize changes under a host maintenance lease. To patch or roll back,
   stage both versions and call `replaceFleetWorker` with a supervisor that
   fences claims, drains the agent and stops the service, starts the selected
   definition read-only and checks readiness under a deadline. An unsuccessful
   candidate restores the old definition. If either stop is uncertain, leave
   the host fenced. The function never enables writes.
4. For a backup, drain the worker. Call `snapshotFleetWorker` with the enrolled
   key store, trusted scope, monotonic lease epoch, capture time in Unix ms and
   an independent AES-256 backup key. Preserve the recovery point in the
   authority catalog separately from the encrypted blob. The 8 MiB limit
   applies to the serialized sequence cursors, order IDs and pending receipts.
   Recover the authority journal and deletion records separately.
5. For recovery revoke the old worker and rotate operational credentials
   through a fresh enrollment. Keep monitoring independent. Supply the latest
   catalog point, encrypted blob, backup key and approved maximum age to
   `restoreFleetWorker`. The reconciliation callback must verify each receipt
   against the destination without resending an action. The installation
   callback must atomically check the source epoch, tenant, worker, deletion
   history and current high-water marks before committing the projection to
   the new enrollment. Preserve the new trust and credential generation.
   Unknown outcomes, unavailable coordination and stale backups block recovery.
6. Record snapshot age and elapsed restore time against approved recovery
   objectives. Reconcile destination and authority histories before explicitly
   enabling writes. On decommission revoke enrollment and destination access,
   stop the service and retire local keys according to retention policy.

### Admission and sizing rehearsal

Use `createWorkerAdmission` for bounded, host-local admission after verifying
the delivery. Supply the authenticated tenant and immutable task ID. Store the
payload in the durable queue. Reject saturation before fetching context. Call
`next` only for spare capacity, with the fleet refusal and a synchronous,
side-effect-free availability check covering provider cooldown, storage and
budget. Eligible tenants rotate in FIFO order. Blocked tenants retain their
place. Handle expired tickets without invoking a model. Keep the authoritative
lease, quota reservation and terminal acknowledgement in the host adapter.

The fixed-seed test in `test/capacity/admission.test.ts` offers one or two
tickets per tick for 1,000 ticks. It limits each tenant to 32 pending tickets
and the host to 80, throttles batch work for 200 ticks and pauses storage for
20. At one ticket per tick 978 completed with p95/p99 wait of 74/146 ticks.
At two, 1,017 completed with p95/p99 wait of 92/189 ticks. Both runs retained
all 100 alerts. These synthetic ticks have no production latency conversion.
Measure actual provider and platform durations separately before sizing.
Alarm on oldest eligible ticket age, saturation, missing heartbeats, disk,
inodes and unreported usage. Pause batch inference first, preserve deterministic
checks and alerts, and add capacity only after checking provider quota.
