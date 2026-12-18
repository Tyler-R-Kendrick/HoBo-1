# `@hobo/data-node-sqlite`

HoBo's bundled SQLite provider plugin. Core packages never import `node:sqlite`:
they open databases through the provider port in `@hobo/core/sqlite`, and this
plugin implements that port over the runtime's built-in `node:sqlite`, which
Node 24, Bun and Deno all ship.

```ts
import { openSqlite } from "@hobo/core/sqlite";
import { installNodeSqlite } from "@hobo/data-node-sqlite";

installNodeSqlite();
const db = openSqlite("/var/lib/hobo/state.sqlite", { readBigInts: true });
```

The default HoBo build installs it in each composition root, so the happy path
needs no configuration. It is still a plugin, not a requirement:

- `installNodeSqlite()` only installs when no provider is installed yet, so an
  embedder that calls `installSqliteProvider(otherProvider)` first keeps theirs.
- `openSqlite(location, options, provider)` takes a provider directly, for one
  call site or one test.
- With no provider installed, `openSqlite` throws `SqliteProviderMissingError`
  instead of reaching for `node:sqlite`.
- A worker thread or child process starts with no provider. A provider's
  `installModule` names a module whose import installs it there:
  `sqliteProviderInstallModule()` returns it for the installed provider, and
  throws `SqliteProviderNotTransferableError` when that provider names none.
  The `runtime-local` storage worker loads its provider this way, so it never
  imports this plugin.

The workspace Vitest setup, which the `.agents/skills` verification configs also
load, sets the provider slot to `nodeSqliteProvider` from this package's
`src/provider.ts`, which imports only types from `@hobo/core`. A package's
tests therefore never wait for `@hobo/core` to be built. The setup points
`installModule` at this plugin's built `dist/install.js`, so only a test that
starts a worker or a process needs this plugin built; turbo builds it first for
those packages. Pass that process `--import` with `sqliteProviderInstallModule()`.

## Why `node:sqlite` is the default

Each candidate was tested against the same 20 cases: file reopen, WAL, STRICT,
64-bit integers, blobs, JSON and window functions, upsert, `RETURNING`,
triggers, foreign keys, read-only connections, `BEGIN IMMEDIATE` busy handling
across connections and processes, file interop with `node:sqlite`,
`integrity_check`, `VACUUM` and backup. Each was also benchmarked on a
file-backed WAL event-store workload (2 CPUs, median of three runs).

| Provider | Cases | Bulk insert | Point select | CAS append | Added size |
|---|---|---|---|---|---|
| `node:sqlite` on Node 24 | 20/20 | 888k/s | 536k/s | 14.8k/s | none |
| `node:sqlite` on Bun 1.4 | 20/20 | 862k/s | 616k/s | 19.7k/s | none |
| `bun:sqlite` on Bun 1.4 | 20/20 | 841k/s | 639k/s | 18.2k/s | none |
| `node:sqlite` on Deno 2.9 | 20/20 | 686k/s | 432k/s | 17.3k/s | none |
| better-sqlite3 13.2 | 20/20 | 680k/s | 455k/s | 14.5k/s | native addon |
| Turso 0.8.4 (Rust rewrite) | 18/20 | 303k/s | 372k/s | 8.0k/s | 19 MB native |
| node-sqlite3-wasm 0.8.61 | 16/20 | 143k/s | 0.7k/s | 0.1k/s | 1.4 MB |

Turso locks the database file to one process and gates `VACUUM` behind an
experimental flag. Turso 0.9.0-pre.8 (2026-12-02) still does both, and also
lets a connection opened `readonly` write; run beside `node:sqlite` on Node 22,
it matched its bulk inserts but managed half its point selects and CAS appends. Its WASM build needs a browser (Web Worker and OPFS).
node-sqlite3-wasm has no WAL mode, so it cannot open a database another HoBo
process uses. sql.js has no file storage and returns 64-bit integers as lossy numbers.
`@sqlite.org/sqlite-wasm` has no file storage in Node either; in a browser worker
it stores databases in OPFS, through the `@hobo/data-wasm-sqlite` plugin. libsql 0.5.29 aborts
the process when a blob is bound. Any of them can be installed as a provider
once it passes `contracts/sqlite-provider-port.pact.json`.
