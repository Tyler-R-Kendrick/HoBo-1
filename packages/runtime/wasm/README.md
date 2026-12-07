# `@hobo/runtime-wasm`

Camp **component host** backend for `componentHost=wasm`.

Private bindle components are componentized to wasi:http/proxy `.wasm` and run in
real **Wasmtime OS-process sandboxes**. Public web stays process-local (wired by
`@hobo/cli`).

```ts
import { createWasmRuntimeHost, ensureWasmRuntime } from "@hobo/runtime-wasm";

const host = createWasmRuntimeHost();
await host.ensure({ hoboHome: process.env.HOBO_HOME! });
const privateServe = await host.servePrivate({
  hoboHome,
  projectDir,
  privateComponents: [{ resourceName: "api", projectDir }],
});
```

Wired by the composition root (`hobo yard init --host wasm`). Generated guests
apply `x-hobo-bindle-env` and per-key mesh headers to `process.env` before the
application fetch handler runs.

## Toolchain resolution

`ensureWasmtimeBinary` resolves in order: explicit `binPath`, `HOBO_WASMTIME_BIN`,
`$HOBO_HOME/tools/wasmtime`, `PATH`, then downloads the pinned release into
`$HOBO_HOME/tools` (atomic temp-file + rename, so concurrent ensures never see a
partial binary). Tests share one warm cache: `test/wasmtime-global-setup.ts`
(vitest `globalSetup` in the root `vitest.config.ts`) pre-installs wasmtime once
into the default HOBO_HOME and exports `HOBO_WASMTIME_BIN`, so tests using
throwaway HOBO_HOME dirs don't re-download per test under parallel sweeps.

The JavaScript component toolchain (`jco` and its componentize-js, wasm-tools and
binaryen closure) is a HoBo plugin. `resolveJcoTool` uses
`$HOBO_HOME/plugins/wasm-toolchain/node_modules/@bytecodealliance/jco` when that
plugin is installed and otherwise `@hobo/cli`'s own `@bytecodealliance/jco`
dependency, and reports which (`source: "plugin" | "package"`). Release images
that leave the toolchain out read it from the plugin directory.

## Architecture rules

Parse, don't validate: WIT/component inputs cross one parser boundary at the
Wasm host and become derived types (parsed component refs, capability grants);
the host never passes raw descriptor DTOs into the runtime core.

## Guest environment regression gate

The generated WASI entry parses the `x-hobo-bindle-env` JSON object with
self-contained guards; it cannot reference TypeScript host-only helper names.
`apps/cli/test/wasm-guest-generic.test.ts` componentizes and executes a guest
in Wasmtime and checks tenant environment injection. This is an execution gate
beyond the runtime's TypeScript build: template contents are compiled separately
by esbuild and jco. No Protobuf, CUE, or WIT record changes are introduced.

This package keeps its own `src/json.ts` instead of importing `@hobo/core/json`: the shared Vitest setup loads `src/sandbox.ts` from source before turbo has rebuilt the kernel in CI lanes that do not depend on it, so a kernel subpath import would resolve against a stale `dist/`.
