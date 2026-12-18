# Inspect a project before loading code

Call `inspectSource(checkout, {root:".", environment:"staging", settings:{port:4500}})` from `@hobo/app-loader/inspection`. Supply a local checkout or use `{image:"registry.example/team/web@sha256:…", settings:{port:8080}}` with a full SHA-256. This operation runs no project code, install scripts, builds or network requests.

Use [the staging example](data-models/fixtures/project_import/valid/staging.json) as `hobo.import.json` at the checkout root. Select a project within four directories by discovery or set the root explicitly. A mismatch with a declared root needs review. A native `hobo.bindle.json` takes priority. Use HoBo's native planner where a declaration cannot translate. Explicitly select `kind` when an app contains both a Dockerfile and package metadata. A digest-pinned image has no project root.

HoBo applies detected settings, declaration defaults, the selected environment and invocation settings in that order. Each field reports its winning source. For the fixture, port 4000 becomes 4100 in staging and 4500 with the invocation above. [Port 70000](data-models/fixtures/project_import/invalid/port.json) is rejected. Choose 1–65535. Keep credentials outside the declaration. The schema accepts only kind, package manager, output path and port settings.

Check `ok`, then `missing`. A missing input withholds the build request. Source digests cover the selected metadata and workspace locks, while the plan digest includes effective settings and environment. Pin `sourceDigest` in the declaration after review to reject stale inputs. These are import decisions. Delivery must additionally bind the immutable content revision before executing any build.

Run the package tests, typecheck and `pnpm run codegen:check --filter packages/internal/core/app-loader` for the generated protobuf/CUE boundary and valid and invalid fixtures. The existing loader Pact still covers native exports. Run `z3 proofs/import.smt2` here. An unsatisfiable result excludes a wrong precedence winner or invalid effective port for all modeled valid layers. The executable tests connect the example to the generated validators and real filesystem behavior. The model assumes valid input layers and makes no claim about the filesystem or script safety at build time.

A folder review returns `requiresSnapshot: true` and no executable request.
A trusted builder can supply a third argument implementing `SnapshotAuthority`.
Measure the entire immutable checkout independently, recompute the selected
metadata digest on it, and return both `snapshotDigest` and `metadataDigest`.
The request is issued only for matching metadata with a SHA-256 snapshot pin.
Use that immutable snapshot at execution. A changed file outside the metadata
set changes the bound plan when the snapshot changes. Pinned OCI images
already carry their immutable content identity. Existing output ancestors
must be real directories under the selected root.
