# Contracts

One boundary crosses out of this package: the `@hobo/core/sqlite` provider port.

## `sqlite-provider-port.pact.json`

The port is the **consumer**; this plugin is the **provider**. The interactions
are the ones `@hobo/data-node-sqlite` passes, word for word: `exec` of several
statements, 64-bit integers as `bigint`, blobs as bytes, STRICT tables, triggers,
JSON and window functions, and a second writer refused as busy while
`BEGIN IMMEDIATE` holds the lock.

`provider.test.ts` replays them against a named database the provider opens in
WebAssembly memory, where a second connection uses dot-file locking, so the busy
case still holds. `../test/opfs.browser.test.ts` replays them again on OPFS in a
browser worker.
