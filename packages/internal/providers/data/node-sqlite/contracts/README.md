# Contracts

One boundary crosses out of this package: the `@hobo/core/sqlite` provider
port, which core packages call through `openSqlite` instead of importing
`node:sqlite`.

## `sqlite-provider-port.pact.json`

The port is the **consumer**; this plugin, over the runtime's built-in
`node:sqlite`, is the **provider**. The interactions pin what the core packages
rely on: `exec` of several statements, 64-bit integers returned as `bigint`
when the connection reads big integers, blobs as bytes, STRICT tables, triggers,
JSON and window functions, and a second writer refused as busy while
`BEGIN IMMEDIATE` holds the lock.

`provider.test.ts` replays every interaction against a real database file
opened through `nodeSqliteProvider`. Another provider plugin passes the same
pact before it can be installed in this one's place.
