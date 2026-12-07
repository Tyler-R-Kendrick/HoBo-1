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

Tests in a package that opens databases through the port load
`@hobo/data-node-sqlite/install` as a Vitest setup file.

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
experimental flag. Its WASM build needs a browser (Web Worker and OPFS).
node-sqlite3-wasm has no WAL mode, so it cannot open a database another HoBo
process uses. sql.js and `@sqlite.org/sqlite-wasm` have no file storage in
Node, and sql.js returns 64-bit integers as lossy numbers. libsql 0.5.29 aborts
the process when a blob is bound. Any of them can be installed as a provider
once it passes `contracts/sqlite-provider-port.pact.json`.
