# `@hobo/runtime-browser`

Browser-hosted SQLite EventStore / runtime journal adapter.

## Design

- SQLite WASM runs in a **dedicated module Worker** (never on the UI thread).
- Default durable mode uses **OPFS + `opfs-sahpool`** for single-owner partitions.
- OPFS absence: explicit `PersistenceUnavailableError` when durable mode is
  required; optional transient in-memory mode when the caller opts in.
- WAL runs only because OPFS files are opened with exclusive locking, which the
  `opfs-sahpool` VFS needs for WAL (it has no shared memory).
- Shared schema/migration/commit semantics live in `@hobo/data-eventstore-sqlite`.

## Dependency

None on a SQLite engine. The store opens its partition through the
`@hobo/core/sqlite` provider port, at `/hobo/<partitionId>.sqlite`, and only when
the installed provider reports `storage: "opfs"`. Install
`@hobo/data-wasm-sqlite` in the worker first:

```ts
import { installWasmSqlite } from "@hobo/data-wasm-sqlite";
import { createBrowserEventStore } from "@hobo/runtime-browser";

await installWasmSqlite();
const store = await createBrowserEventStore({ partitionId: "tenant-a" });
```

The journal uses WAL with `synchronous=FULL`, which SQLite runs without shared
memory because the provider opens OPFS files with exclusive locking. One worker
owns a partition: a second open of the same partition is refused as busy. The
store and the journal import only browser-safe entry points
(`@hobo/core/eventstore`, `@hobo/core/envelope`, `@hobo/core/sqlite` and
`@hobo/data-eventstore-sqlite/connection`), so a worker bundle needs no Node
built-ins.

**Honesty rule:** `persistenceMode: "opfs-sahpool"` is only returned after a real
OPFS-backed journal open through a provider that stores databases in OPFS. When OPFS/WASM cannot open and `allowTransient` is
false, the factory throws `PersistenceUnavailableError` — it never pretends
memory is durable. Unit tests use `allowTransient: true` for semantic coverage.

## Support matrix

| Capability | Behavior |
|---|---|
| OPFS + Worker | Durable default (`opfs-sahpool`) |
| No OPFS, `allowTransient` | In-memory partition (lost on reload) |
| No OPFS, durable required | `PERSISTENCE_UNAVAILABLE` |
| Multi-tab concurrent writers | Not default; explicit multi-tab mode only |
| SharedArrayBuffer / COOP/COEP | Not required for default sahpool path |

## Architecture rules

Parse, don't validate: storage RPC frames from the OPFS worker are parsed once
into derived types (`BrowserStorageRpcRequest`/`Response`, persistence status)
before the event store consumes them; invalid frames are unrepresentable past
the boundary.

Event architecture: the browser event store accepts append commands, emits
events through the storage actor, and serves reads from projections over
materialized views; current state is cached in snapshots and historical
snapshots persist in the OPFS read store when a real OPFS backend is
available (the runtime fails closed otherwise).

## Browser examples

The browser actor adapter replays its journal on startup. A stored revision keeps a stale tab from overwriting a newer write.
