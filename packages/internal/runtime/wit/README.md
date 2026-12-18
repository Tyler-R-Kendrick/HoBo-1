# @hobo/runtime-wit

`hobo:blobstore/store@0.1.0` defines asynchronous object reads, writes and
deletes with metadata and bytes. Reads distinguish missing objects from denial;
mutations report success, denial or an unknown outcome with an optional
reconciliation identity. Hosts must publish their own size limits and reconcile
unknown mutations before retrying. This interface does not imply streaming,
blob events, presigned URLs, or the synchronous WASI blobstore interface.

`hobo:keyvalue/store@0.1.0` defines asynchronous get, set and delete operations.
Reads distinguish a missing value from denial. Mutations distinguish success,
denial and an unknown outcome, which may include a provider reconciliation
identity. An unknown mutation must be reconciled before retrying; the interface
does not imply idempotency, compare-and-set, listing or a price model.

Production WIT toolchain package for HoBo. Vendors and pins reused `wasi:*` interfaces, publishes first-party `hobo:runtime` primitives plus capability ports (`hobo:queue`, `hobo:keyvalue`, `hobo:blobstore`, `hobo:durable-messaging`, `hobo:scheduler`, `hobo:blob-events`), and ships the import-only `hobo:sdk@0.1.0` aggregate world with deterministic jco bindings.

`hobo:durable-messaging/messaging@0.1.0` declares asynchronous operations with
explicit committed, rejected, unknown and expired outcomes. Its generated jco
types return Promises. A component host must implement asynchronous suspension,
authorization, durable receipts and the port's semantics before advertising it.
The provider's advertised `name-bytes` limit also
bounds lease identifiers, which must be nonempty control-free Unicode scalar
strings. Operation IDs use their separately bounded format.

`hobo:queue/queue@0.1.0` is asynchronous and scoped to a host-authorized queue.
Its limits report bounds on message size, attributes, delay, leases, batches,
operation windows and retained messages and receipts. The host must advertise
only semantics it actually implements, including replay and lease fencing.
A zero delay limit permits immediate enqueue only; zero attribute count and byte
limits mean that message attributes are unavailable. Positive attribute count
and byte limits must be supplied together.
Operation IDs use `v1.<expires-at-ms>.<nonce>`, where the nonce contains 16 to
64 ASCII letters, digits, underscores or hyphens. The expiry is a nonnegative
safe integer matching the encoded timestamp and must be within the host's
advertised operation window. The host authenticates the queue binding and uses
a trusted clock. The caller persists each operation identity and its exact
request before dispatch. Once accepted, the host durably binds the identity to
that request. An authorized reuse with different input is an operation conflict;
reusing an enqueue idempotency key with different message content is a message
conflict. A committed result is durable. A rejected result confirms that this exact request
had no effect, including on earlier attempts with the same identity. A conflict
may still mean that a different request using that identity committed. If the
host cannot establish the exact request's outcome, it reports unknown or expired;
either may have committed and must be reconciled. In particular, an unknown
dequeue may have leased messages even when none reached
the caller. A replay returns the original receipt; it does not refresh a lease
or extend the operation window. Retry the same operation only within its window;
after expiry, reconciliation must not assume the operation had no effect. The host
retains capacity for dispatched work until it actually settles, including after a
timeout. A `delivery-exhausted` rejection means at least one message reached its delivery-attempt limit and requires reconciliation; it must not be reported as an empty queue. Queue limits can report unavailable without inventing a capability profile. This interface
does not itself implement a queue or provision a provider resource.

Native async components can be built with `componentize-qjs@0.6.2` and
transpiled with `@bytecodealliance/jco-transpile@0.25.0`. JSPI supplies the
suspension mechanism for the JavaScript host; the component ABI remains native
async. A host must independently authorize its component and messaging binding.
The test components stub WASI imports; applications needing WASI must provide
those imports through their host.

## Layout

- `wit/hobo-sdk.wit` — canonical `hobo:sdk@0.1.0` aggregate (`world sdk` imports only; ADR-0072).
- `wit/deps/hobo-*` — first-party interface packages (`hobo:runtime`, queue, scheduler, blob-events).
- `wit/deps/wasi-*` — vendored `wasi:*` WIT sources with SHA-256 pins recorded in `wit-lock.json`.
- `wit-lock.json` — schema `hobo.wit-toolchain-lock/v1`; exact toolchain floor per ADR-0085.
- `src/generated/` — jco-emitted `.d.ts` bindings per world (never hand-edited; regenerate with `pnpm wit:gen`).
- A staged `local-services` world generates type-only package exports for the pinned
  `@hobo/runtime-wit/wasi-keyvalue-store` and `@hobo/runtime-wit/wasi-blobstore` subsets used by
  local test services. These are the vendored interfaces, not the full WASI APIs.
- `data-models/` — protobuf + CUE records for lock, pins, surfaces, and parity reports.

The queue guest bindings are available as the type-only `@hobo/runtime-wit/queue` export.
The SDK world includes native asynchronous queue and durable messaging interfaces.
Hosts that do not implement their semantics must reject components requiring them.

## Commands

```bash
pnpm --filter @hobo/runtime-wit run wit:gen              # regenerate bindings
pnpm --filter @hobo/runtime-wit run wit:check            # fail on binding drift (ADR-0037)
pnpm --filter @hobo/runtime-wit run codegen              # alias for wit:gen
pnpm --filter @hobo/runtime-wit run roundtrip            # forward↔reverse surface parity
pnpm --filter @hobo/runtime-wit test
```

## Lock ceremony

1. Vendored WIT lives under `wit/deps/` and the aggregate under `wit/hobo-sdk.wit`.
2. `wit-lock.json` records each pin as `namespace:package/interface@semver@stability` plus `sha256:` digest.
3. `verifyVendoredWit` fails closed on digest mismatch before any pin can be used.
4. jco `@bytecodealliance/jco@1.43.0` is the canonical TS binding generator; `wit-bindgen-cli@0.58.0` is compatibility-smoke only.

## Parse, don't validate

`verifyVendoredWit` parses `wit-lock.json` into derived types (typed pin records with
`sha256:` digests) and fails closed on mismatch — consumers never see an unverified pin. The
roundtrip parity check likewise parses generated binding surfaces into derived comparison
records rather than validating raw text. Wire forms for the lock, pins, surfaces, and parity
reports live in `data-models/` as protobuf with CUE constraints. Compat-floor
versions are read as own properties of the lock, so an inherited name never
counts as a pinned version.

## Position in the event architecture

`@hobo/runtime-wit` is build-time tooling: it defines the WIT membrane that runtime actors' commands and
events cross, but it hosts no actor, appends nothing to an event store, and serves no runtime
read store. Its records are snapshots, not streams — `wit-lock.json` is a versioned snapshot of
the vendored toolchain, and parity reports are a derived projection (a materialized view of the
generated surface) recomputed by `wit:check`, never mutated in place.

## Upgrade rules

Preview stability bumps require ADR-0085 ceremony artifacts before merge:

- upcaster for the breaking preview change
- new Bindle version
- deprecation window

CI guard `preview-bump-declares-upcaster` rejects preview pin changes lacking those markers.

## References

- SDK is WIT-first (ADR-0072)
- wRPC + WIT baseline (ADR-0085)
- Exact upstream pins (ADR-0024)


## WebSocket component contract

The asynchronous `hobo:websocket/sockets` interface identifies a connection by
its host activation scope, ID and generation. A host must choose a distinct scope
for each activation and never reuse a generation for an ID within that scope, so
references from a closed connection or previous activation are rejected. The
`websocket-guest` world also exports asynchronous open, message and close
callbacks. A host without an outbound driver reports connect as unsupported, and a
send or close can return `unknown` when completion cannot be established.
Broadcast returns an outcome for each selected recipient. `accepted` means a
transport confirmed acceptance; it does not mean a peer received the frame.

The WIT contract and generated bindings define the component surface. A provider
must supply and verify the host and guest callback wiring before advertising the
corresponding operations as supported.

## Notification component contract

The asynchronous `hobo:notification/notification` interface sends a bounded
message with an attempt ID and optional subject. `accepted` includes the same
attempt ID and the provider's receipt; it confirms provider acceptance, not
subscriber delivery. A `rejected` outcome is a definite denial before any
provider effect. `unknown` retains the attempt ID when the send may have taken
effect. The ID is correlation data and does not itself prevent duplicates.

The host must authenticate the selected resource and application grant, fence
in-flight calls across revocation, and retain capacity until an uncertain call
settles. The bounded `NotificationWitHost` model assumes the provider reports
its outcomes truthfully; it includes a scenario in which retrying an unknown
attempt produces a second effect.
