# `@hobo/data-wasm-sqlite`

A SQLite provider plugin over the official SQLite WebAssembly build
(`@sqlite.org/sqlite-wasm` 3.54.1). It implements the same `@hobo/core/sqlite`
port as the bundled `@hobo/data-node-sqlite`. Install it where `node:sqlite` does
not exist: in a browser, and above all in a dedicated browser worker, where it
stores databases durably in the origin private file system (OPFS).

```ts
import { installWasmSqlite } from "@hobo/data-wasm-sqlite";
import { createBrowserEventStore } from "@hobo/runtime-browser";

await installWasmSqlite();
const store = await createBrowserEventStore({ partitionId: "tenant-a" });
```

Or import `@hobo/data-wasm-sqlite/install` for its side effect.

- In a dedicated worker, `installWasmSqlite()` installs the OPFS SAHPool VFS and
  the provider reports `storage: "opfs"`. `@hobo/runtime-browser` opens a
  partition durably only through a provider that reports `"opfs"`.
- Anywhere else (a window, Node, Bun, Deno) the provider reports
  `storage: "memory"`: named databases live in WebAssembly memory and are gone
  when the process ends. It never claims durability it does not have.
- Like the node plugin, it installs only when no provider is installed yet, and
  `installModule` names `install.js` for workers.

## How it maps the port

- `open` uses the oo1 API. Durable files are opened with
  `locking_mode = EXCLUSIVE`: SAHPool already gives one worker the whole pool, so
  exclusive locking costs nothing and lets SQLite keep its page cache between
  statements (point selects ran 100 times faster) and run WAL without shared
  memory.
- `timeout` becomes `PRAGMA busy_timeout`; `readOnly` opens with flags `r`.
- INTEGER columns come back as `bigint` when the connection reads big integers.
  Without that, an integer beyond `Number.MAX_SAFE_INTEGER` throws a
  `RangeError`, as `node:sqlite` does.
- The oo1 API does not finalize statements for you, and HoBo's journal prepares
  a statement per operation. Each connection therefore keeps up to 256 prepared
  statements by SQL text and finalizes the least recently used.
- `backup` runs `VACUUM INTO` and returns the source's page count.
- Outside OPFS, named databases use the `unix-dotfile` VFS, so a second
  connection is still refused as busy while another holds the write lock.

## Conformance

`contracts/provider.test.ts` replays
[`contracts/sqlite-provider-port.pact.json`](contracts/sqlite-provider-port.pact.json),
the same interactions `@hobo/data-node-sqlite` passes, in Node. `test/opfs.browser.test.ts` replays it again in a Chromium worker on
OPFS SAHPool, and checks that a WAL write survives a worker that exits without
closing its database. That test is skipped without Playwright's Chromium, except
in CI or with `HOBO_REQUIRE_BROWSER=1`.

## Measurements

HoBo's SQLite journal (`SqliteJournal`), one partition, `synchronous = FULL`,
500 single-event appends then 20 stream reads, 2 CPUs. The browser is headless
Chromium 151 in a dedicated worker; `node:sqlite` ran on Node 24. Median of three
runs, except the rollback-journal row (one run):

| Storage | Journal appends | Events read |
|---|---|---|
| `node:sqlite`, file, WAL | 2.1k/s | 50k/s |
| sqlite-wasm, OPFS SAHPool, WAL + exclusive locking | 1.0k/s | 24k/s |
| sqlite-wasm, OPFS SAHPool, rollback journal | 0.57k/s | 21k/s |

Raw SQLite on OPFS SAHPool in the same worker (20k rows of 200 bytes; a CAS
commit is `BEGIN IMMEDIATE`, a conditional upsert and an insert). One or two runs
each, so read the rows as ratios:

| Settings | Bulk insert | Point select | CAS commit |
|---|---|---|---|
| shared locking, rollback journal | 46k/s | 2.3k/s | 94/s |
| exclusive locking, rollback journal | 47k/s | 222k/s | 150/s |
| exclusive locking, WAL, `synchronous = FULL` | 30k/s | 240k/s | 204/s |
| in wasm memory | 132k/s | 220k/s | 45k/s |

## Other WebAssembly and rewritten engines

Turso Database (the Rust rewrite of SQLite, 0.9.0-pre.8, published
2026-12-02) passes STRICT, upsert, `RETURNING`, 64-bit integers, blobs, JSON,
window functions, savepoints, `VACUUM INTO` and busy refusal between two
connections. It is not a provider here yet: a second process cannot open its
file, `VACUUM` still needs an experimental flag, and a connection opened
`readonly` accepted a write. Its WebAssembly build is promise-based, and the port
is synchronous. Run beside `node:sqlite` on Node 22, it matched its bulk inserts but managed
half its point selects and CAS commits. wa-sqlite has had no release since 2024, and
sql.js stores nothing durably.
