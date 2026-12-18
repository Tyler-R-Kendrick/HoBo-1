# @hobo/runtime-componentize

The default `hobo build` WebAssembly lane uses `createRealComponentize` and the
pinned `componentize-js` 0.25.0 runtime dependency. It strips TypeScript syntax
from the service entry, validates the component-model envelope, and returns the
OCI descriptor and digest of the compiled bytes. The splicer needs
`@bytecodealliance/preview2-shim` 0.17, pinned by the workspace's
`packageExtensions`.

`componentizeHelloBindle` produces a deterministic contract fixture with a
`hobo.componentize.contract` custom section. Explicitly selected library
fixtures and the S0 determinism and signing scripts still use that fixture.
Source paths are normalized to `/` separators before they are sorted, so the
source list and the contract digest are the same on Windows and POSIX hosts.
The current real toolchain embeds temporary paths and produces different
digests for two builds of the same input. [HOBO-853](https://linear.app/quickdeploy-ai/issue/HOBO-853/make-real-component-builds-the-default-instead-of-synthetic-contract-bytes)
tracks reproducible real components for the stage evidence.

## Parse, don't validate

`componentizeHelloBindle` takes a `SourceDateEpoch`, which only `parseSourceDateEpoch` builds, and parses its pinned-toolchain input up front (failing closed on
skew or nondeterminism) and returns parsed, derived types — `WasmComponentArtifact` and
`ComponentizeResult` — so raw DTOs never cross the build seam. `validateWasmComponentArtifact`
re-parses artifact bytes and contract metadata before any consumer uses them. Wire forms live in
`data-models/componentize.proto` with CUE constraints alongside.

`parseSourceDateEpoch` accepts a nonnegative whole
number of Unix seconds up to `8640000000000`, a four-digit-year ISO calendar
date, or an ISO date and time with an explicit `Z` or numeric offset. The time
may include seconds with up to three fractional digits. Fractional seconds are
rounded down when passed to the toolchain. Ambiguous local times, impossible
calendar dates, pre-epoch times and larger values are rejected by the parser, so
no builder can receive them; `hobo build` parses `SOURCE_DATE_EPOCH` when it reads
the request.
Existing configurations using those previously accepted forms need an explicit,
valid timestamp.

## Position in the event architecture

This package is a pure, deterministic build function: it hosts no actor, appends nothing to an
event store, and maintains no projection or materialized view of its own. Its artifacts enter the
control plane downstream — the build/deploy lanes that consume `@hobo/runtime-componentize` record
component digests as events, and the artifact itself is a content-addressed snapshot (digest +
contract metadata) that those read stores reference. Commands and events describing builds are
owned by the consuming packages (`@hobo/commands`, `@hobo/stage-gate`, `@hobo/cli`), not declared here.

## Pre-release

`@hobo/runtime-componentize` is monorepo-internal at `0.0.1` and **not published to npm**
as a supported external toolchain.

This workspace is internal to HoBo.
