# `@hobo/fleet-core`

One package for every fleet. A **fleet** is a named set of members
inside one tenant, with one policy and one coordination mode; a **member** is a
`DEVICE` (runs the agent and holds its own keys), a `BACKEND` or a `TARGET`
(declared and observed by a sponsor). This package owns member identity,
enrollment, the registry, health and capacity observation, and both ways of
coordinating members: `MANY_ACTIVE` (work is offered, claimed, ordered and
receipted) and `ONE_ACTIVE` (the assignment register decides which member is
active). It has no I/O beyond `node:crypto`: the bus, the key stores, the
sandboxes and the transports are ports, implemented in `@hobo/fleet-nats`,
`@hobo/fleet-agent`, `@hobo/fleet-p2p` and `@hobo/fleet-connectivity`.

It is used in two modes with one code path. In **authority mode** members cross
a trust boundary, records are signed and credentials issued. In **local mode**
(`createLocalFleet`) one process declares, observes and assigns its own fleet
with the same records and state machine and nothing signed; the hosted relay's
cache fleet uses it.

Operating it: [the fleet runbooks](../../../../docs/runbooks/fleet/index.md).

The package manifest lists `vitest`, `fast-check`, and `@types/node` under
`devDependencies`; `pnpm install --frozen-lockfile` at the repo root must stay
in sync with that list so Fabric can install on pull requests.

## Entry points

| Subpath | Holds |
|---|---|
| `@hobo/fleet-core` | Generated records, the ports of `src/ports.ts`, `FleetError` codes, the signing contexts, event and log-event names, branded ids and their `parse*` constructors |
| `@hobo/fleet-core/keys` | JWKs and thumbprints, member ids, signed and witnessed envelopes, trust acceptance, DPoP, sealing, session keys, fingerprint words, the in-memory key store and credential issuer |
| `@hobo/fleet-core/membership` | The enrollment authority, fleet commands, local mode, sign-in, the recorder and registry projection, governed decisions |
| `@hobo/fleet-core/observation` | Observations, fit, eligibility for active, ranking and claim turns, fleet views and verdicts, the reliability ledger |
| `@hobo/fleet-core/assignment` | The one-active assignment register (moved from `@hobo/economics-backend-routing`, names kept), membership epochs, the cache-key replica, the one-active loop |
| `@hobo/fleet-core/work` | Work digests, trust classes, sandbox tiers, order, claim and start-fence checks, the dispatcher and executor, the `oci-command` work kind |
| `@hobo/fleet-core/transport` | Session authorisation, AEAD framing, transport selection, serving sessions, verified blob fetch |
| `@hobo/fleet-core/audit` | The audit hash chain, its verification, the witness |
| `@hobo/fleet-core/agent` | The device agent |
| `@hobo/fleet-core/client` | The typed HTTP client of the authority |
| `@hobo/fleet-core/verdict-wire` | `parseFleetVerdict`, a file with no imports for the route job |
| `@hobo/fleet-core/testing` | The in-memory bus, event store and fake sandbox, `createTestAuthority`, and the conformance suites |

Each subpath is a barrel that only re-exports its directory under `src/`.

## Parts

Each part has its own README next to its code.

- **Keys** (`@hobo/fleet-core/keys`) —
  [`src/keys/README.md`](src/keys/README.md). JWK parsing and RFC 7638
  thumbprints, member ids (`dev_` + 32 hex of SHA-256 of the thumbprint text;
  `bkd_`/`tgt_` from tenant, kind, fleet and name), signed and witnessed
  envelopes, trust acceptance against the pinned record, RFC 9449 DPoP with
  `jti` claimed per `dpop:<jkt>`, sealing and session keys with the signed envelope
  parameters, BIP-39 fingerprint words, and the in-memory key store and
  credential issuer. `node:crypto` only. The memory key store also runs the
  shared `runKeyStoreConformance` suite.
- **Assignment** (`@hobo/fleet-core/assignment`) —
  [`src/assignment/README.md`](src/assignment/README.md). The one-active
  register moved from `@hobo/economics-backend-routing` with its algorithm unchanged,
  log formats 1 and 2, the cache-key replica (stored key
  `hobo:fleet:assignment`), membership epochs (off by default) and
  `createOneActiveFleet`. The loop uses `eligibleForActive` from
  `@hobo/fleet-core/observation`.
- **Conformance suites** (`@hobo/fleet-core/testing`) —
  [`src/testing/conformance/README.md`](src/testing/conformance/README.md).
  The seven suites (bus, transport, sandbox logic, sandbox isolation probe,
  key store, replica, journal) every adapter of a fleet port runs against
  itself, and what each `make` must return.

- **Membership** (`@hobo/fleet-core/membership`) —
  [`src/membership/README.md`](src/membership/README.md). The enrollment
  authority: members and bootstrap tokens, approval (`SINGLE`, `DUAL`,
  `AUTO_OWNER`), sponsored members, credentials and session tickets,
  `authenticate`, clone detection by generation, and claim reports. It
  implements the member and token methods of `FleetApi` and routes the rest to
  `AuthorityParts`; after each record change it also publishes the signed
  record to the registry straight away.
- **Sign-in** (`@hobo/fleet-core/membership`) —
  [`src/signin/README.md`](src/signin/README.md). `createSignIn`: browser
  (PKCE, loopback redirect) and device-code flows that issue a 15-minute,
  DPoP-bound person token, refreshable for 12 hours.
- **Observation** (`@hobo/fleet-core/observation`) —
  [`src/observation/README.md`](src/observation/README.md). Signed
  observations and `acceptObservation`, `fitWork`, `eligibleForActive`,
  ranking and claim turns, fleet views and verdicts, `parseFleetVerdict`, and
  the reliability ledger. Moved from `packages/internal/ci/core/src/mesh/`.
- **Transport** (`@hobo/fleet-core/transport`) —
  [`src/transport/README.md`](src/transport/README.md). Session
  authorisation, ChaCha20-Poly1305 framing, transport selection (`p2p`, then
  `overlay`, then `bus-relay`), the session server with its private session
  protocol (shell and forward are batched, not interactive), and verified blob
  fetch.
- **Audit** (`@hobo/fleet-core/audit`) —
  [`src/audit/README.md`](src/audit/README.md). The authority's hash chain
  with checkpoints every 60 s or 1,000 entries, `verifyAuditChain`, and the
  witness that co-signs checkpoints and trust proposals. Only one replica may
  run the chain.
- **Work** (`@hobo/fleet-core/work`) —
  [`src/work/README.md`](src/work/README.md). Work digests, trust classes,
  sandbox tiers, the dispatcher's claim rules (`discard`, `not-entitled`,
  `early`, `valid`), the dispatcher and executor loops, order acceptance with
  receipts, the start fence, and the `oci-command` work kind (its work key is
  the submission id).
- **Recorder and registry projection** (`@hobo/fleet-core/membership`) — [`src/recorder/README.md`](src/recorder/README.md). The recorder
  verifies and journals offers, claims, orders, receipts and session-close
  facts with per-stream resume points, and is the only emitter of the four
  fleet usage types; the projection re-signs member and fleet records (fleet
  records first) and publishes fleet views.
- **Fleet commands** (`@hobo/fleet-core/membership`) —
  [`src/fleets/README.md`](src/fleets/README.md). `listFleets`, `getFleet`,
  `defineFleet`, `fleetView`, `fleetVerdict`, `grantSession` and
  `submitWork`, journalled on `fleet-fleet-*`, `fleet-session-*` and
  `fleet-work-*`; a fleet's coordination mode is immutable and `submitWork`
  is idempotent while the earlier submission is unexpired.
- **Agent** (`@hobo/fleet-core/agent`) —
  [`src/agent/README.md`](src/agent/README.md). `createFleetAgent`:
  enrollment (a 24-hour key bundle, retried once as 1 hour when policy
  refuses), credential refresh with a persisted nonce (F19), bundle renewal at
  three quarters of its life, trust rotation through `acceptTrust`, one stable
  `FleetBus` link that resumes subscriptions on reconnect, self and sponsored
  observations every 10 s, the dispatcher and executor by role (the executor
  drains and restarts when memberships change), session serving, and control
  messages. It has no initiator API, and a newly joined fleet's offers are
  read from "new".
- **Client** (`@hobo/fleet-core/client`) —
  [`src/client/README.md`](src/client/README.md). `createFleetClient`: one
  method per `FleetApi` route except the four browser-only ones, protobuf
  JSON bodies, `FleetFailure` answers (nothing throws), and DPoP per route.
  Its PACT is `contracts/fleet-authority.pact.json`; the in-process authority
  stand-in and memory bus connector are in `examples/`.
- **Local mode** (`@hobo/fleet-core/membership`) —
  [`src/local/README.md`](src/local/README.md). `createLocalFleet` composes
  the real enrollment state machine and fleet commands in one process with
  an in-memory event store and registry, nothing signed and no bus. It
  rejects `SINGLE`/`DUAL` approval (`local-approval`) and duplicate member
  names (`duplicate-name`).

## Events

All events are in one family, `fleet.*`. Streams are on the core `EventStore` port. In local mode the store is in memory and nothing is exported.

| Stream id | Events | Written by |
|---|---|---|
| `fleet-token-<sha256>` | `fleet.TokenIssued`, `fleet.TokenConsumed`, `fleet.TokenRevoked` | Enrollment commands. Single use is a compare-and-set on this stream |
| `fleet-thumbprint-<thumbprint>` | `fleet.ThumbprintBound` | Enrollment and rotation. A second bind to a different member is refused |
| `fleet-member-<MemberId>` | `fleet.EnrollmentRequested`, `fleet.MemberDeclared`, `fleet.KeyApproved`, `fleet.EnrollmentAccepted`, `fleet.EnrollmentRejected`, `fleet.MemberActivated`, `fleet.MembershipAssigned`, `fleet.CredentialsIssued`, `fleet.KeysRotated`, `fleet.IdentityKeyRotated`, `fleet.MemberSuspended`, `fleet.MemberResumed`, `fleet.MemberLocked`, `fleet.MemberUnlocked`, `fleet.MemberRevoked`, `fleet.ViolationReported` | Enrollment commands. `fleet.CredentialsIssued` carries the ticket id, generation and nonce digest, never a token |
| `fleet-fleet-<FleetId>` | `fleet.FleetDefined`, `fleet.FleetPolicyChanged` | Fleet commands. One-active assignments are not events: they live in the members' own logs, in local mode (One-active fleets: the assignment register) |
| `fleet-signin-<state>` | `fleet.SignInStarted`, `fleet.SignInAuthenticated`, `fleet.SignInApproved`, `fleet.SignInCompleted` | Sign-in (start, provider callback, the person's confirmation, the code or poll exchange); shared by replicas, each step single use by compare-and-set |
| `fleet-person-<principal digest>` | `fleet.PersonSignedIn` | Sign-in |
| `fleet-session-<sessionId>` | `fleet.SessionGranted`, `fleet.SessionClosed` | Grant command; the recorder |
| `fleet-work-<WorkDigest>` | `fleet.WorkSubmitted`, `fleet.WorkOffered`, `fleet.WorkClaimed`, `fleet.WorkOrdered`, `fleet.WorkStarted`, `fleet.WorkSucceeded`, `fleet.WorkFailed`, `fleet.WorkCancelled`, `fleet.WorkAbandoned`, `fleet.WorkRefused` | The submit command; the recorder, from verified envelopes on the bus. Each recorded event's `meta` carries the bus stream and sequence it came from; on start the recorder resumes each subscription from `{ after: <highest recorded> }` (`BusStart`) |
| `fleet-trust` | `fleet.TrustRotated` | Key rotation |
| `fleet-audit` | `fleet.AuditCheckpointed` | The audit chain |
| policy decisions | `policy.Decided` | Through the injected recorder; never retried |

Commands are the methods of `EnrollmentAuthority`. Each reads its stream, decides, and appends with `expectedSeq`, retrying on conflict up to 8 times. Each command is idempotent on its natural key (a token, a `(generation, nonce)` pair, an order id), so two authority replicas interleaving on one store agree. Projections: the registry (per member and per fleet, published to `fleet-registry`), fleet views and verdicts, reliability per device, work status, and the audit chain. Every projection is rebuilt by replay; snapshots are caches. Projections and the JWK parser read event and JWK fields from parsed JSON as own properties only, so a field named `constructor` or `__proto__` is never an inherited member. The read stores are the `fleet-registry` and `fleet-views` buckets and, for work logs, `FLEET_EVENTS`.

## Gates

- **TypeScript:** `pnpm --filter @hobo/fleet-core run build`.
- **Protobuf + CUE:** `data-models/fleet.proto` holds every record and
  `data-models/fleet.cue` constrains every message, with valid and invalid
  fixtures under `data-models/fixtures/`; `src/_generated/fleet_pb.ts` is
  generated by `pnpm codegen --filter packages/internal/fleet/core`. Parse, don't validate:
  ids are branded derived types built only by `parseMemberId`, `parseFleetId`,
  `parseMemberName`, `parseWorkDigest` and `parseKeyId`, and every signed record
  is a parsed type reached only through envelope verification.
- **PACT:** `contracts/fleet-authority.pact.json` (the authority client,
  written by `test/client/client.pact.test.ts`); the cache-key replica pact
  is still to land.
- **Contract snapshot:** `contracts/api.snapshot.d.ts`, checked by
  `node scripts/dev/emit-fleet-contracts.mts --check`.
- **Tests:** `test/<area>/` per subpath; `pnpm exec turbo run test --filter @hobo/fleet-core`.
- **Integration lane:** `.github/workflows/fleet-integration.yml` runs
  `fleet:verify` and every fleet integration test on `hobo` (pull requests) or
  `hobo-trunk` (trunk events). No `vars.HOBO_CI_*` variable picks the runner:
  routing is the relay's routing slip (ADR-0181). It provisions every binary
  the integration tests need, and those tests fail when a binary is absent and
  `CI` is set, so a missing tool is a red job, never a skip: `nats-server`
  2.15.3 through `mise.toml`; iroh-relay 1.4.1, the release the pinned
  `@number0/iroh` binding is built against, as a pinned checksum-verified
  download; and gVisor `runsc` through the agent's own `sandbox-provision.ts`,
  exactly as a device provisions it. The S1 sandbox driver writes its own OCI
  bundles and pulls the probe image by digest, so nothing sandbox-related has
  to be on the runner image. The job needs only a kernel that lets it run as
  root or create unprivileged user namespaces; the provision step probes that,
  lifts the user-namespace restriction once when passwordless sudo allows,
  and otherwise fails naming the missing capability. Kata and macOS are not
  provisioned (A11 and A12 in `fleet-fallbacks.json`). It runs on `fleet/**`
  branches and on demand.

## Architecture placement

A contract-layer package (it imports only `@hobo/core` and
`@bufbuild/protobuf`), so data, routing, runtime and adapter packages may
depend on it. State is event-sourced: every command of the enrollment
authority reads its stream on the core event store (`FleetEventStore`), decides,
and appends `fleet.*` events with `expectedSeq`; commands are idempotent on
their natural key. Each device's agent is an actor with its own mailbox on the
bus. Projections (materialized views) build the registry, fleet views and
verdicts, reliability, work status and the audit chain by replay; snapshots are
caches only, and the read stores are the `fleet-registry` and `fleet-views`
buckets and the event stream for work logs. One-active assignments are not
events: they live in the members' own logs.
