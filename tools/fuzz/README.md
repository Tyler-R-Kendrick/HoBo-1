# @hobo/fuzz

OSS-Fuzz-style **property oracles** and **serialized-input harnesses** for HoBo
control-plane invariants. The package drives in-memory adapters and provider
simulators. It never calls Azure, AWS, GCP, or paid SaaS.

Wire shapes live in [`data-models/fuzz.proto`](./data-models/fuzz.proto)
(documentation-only; no `buf.yaml`) and the Bindle hash boundary is fixtured in
[`contracts/pacts/fuzz-bindles-canonical.pact.json`](./contracts/pacts/fuzz-bindles-canonical.pact.json).
The in-process API surface is described by
[`contracts/openapi/control-sim.v1.yaml`](./contracts/openapi/control-sim.v1.yaml).

## Lanes

The extended gate runs both categories in one Vitest process. The simulator
suites keep test-home isolation and omit the Wasmtime download. The manifest
hash check covers all six orders of its three resource IDs.

[HoBo fuzz nightly](../../.github/workflows/fuzz-nightly.yml) runs the bounded
property tests and serialized-input/API harnesses every day at 04:41 UTC.
Use GitHub Actions to run the same simulator suites on demand. The workflow
needs no cloud credentials and uses the fleet’s routed runner. The Actions
policy checks the workflow’s routing and action pins.

| Script | What it is | Default `agent:check` |
|---|---|---|
| `pnpm --filter @hobo/fuzz test` | fast-check properties + harness/API smoke | yes, via Turbo when this package changes |
| `pnpm run test:property` | bounded fast-check command traces | yes, also when Bindle manifest code changes |
| `pnpm run test:fuzz` | Jazzer-shaped serialized-input smoke | yes, as part of the package `test` script |
| `pnpm run test:fuzz:nightly` | prints the docker-gated nightly plan | no |

The reference model rejects unknown capability verbs and sparse verb arrays during
creation and attenuation before changing its clock, state, or event history.
Replay also refuses capability events with a missing verb list; an explicitly
empty list remains valid.

Trainable gold/silver: `fuzzTrainable(fn, seeds)` runs seed-holds,
determinism, fail-closed, pollution, and bound checks against a live
`"use training"` function. Outputs may be circular, bigint, `Date`, or
`NaN` — the harness serializes them instead of crashing. Corpus-only
`silverEvidenceFromCorpus` does not claim `seedHolds` (no live function
ran). `@hobo/training-evals` scores that as the silver suite; the evals sidecar
runs gold + silver on every `/run`.

Jazzer.js is the coverage-guided entry
[`src/jazzer-entry.ts`](./src/jazzer-entry.ts). PR smoke calls the same
functions with generated buffers. A long campaign is
`npx --package=@jazzer.js/core jazzer tools/fuzz/src/jazzer-entry.ts`
and is reserved for nightly.

Schemathesis runs only when the binary is on `PATH` **and**
`HOBO_FUZZ_API_URL` points at an ephemeral local control plane
(`@hobo/ui-control-api` serves `GET /v1/openapi.json`). Missing tools skip.
`HOBO_FUZZ_DOCKER=0` disables Toxiproxy / Testcontainers / RESTler.

## Invariants

The `ControlModel` command set is create bindle, add capability, attenuate,
resolve provider, plan, apply, retry apply, interrupt apply, reconcile,
migrate provider, change tenant (refused), rotate secret reference, rollback,
destroy, and replay. Oracles include:

- `apply(apply(x)) == apply(x)`
- `replay(history(x)) == state(x)`
- `destroy(create(x))` leaves no owned resources
- retry of a failed apply never duplicates resources
- `attenuate(capability)` never increases authority
- equivalent manifests share a canonical hash
- tenant A operations never mutate tenant B
- rollback restores that tenant's snapshot slice (not the whole world, not just the clock)
- retry and rollback advance the model clock, so snapshots taken after them do
  not replace earlier checkpoints at the same clock
- the model refuses to advance an invalid or exhausted clock without changing
  its state
- direct ticks and forward clock assignments are recorded for replay, and
  invalid or backward clock assignments are refused
- restoring a serialized state establishes a replay baseline for a fresh model;
  on an existing model it records a new revision and preserves earlier snapshots
- malformed snapshots and inconsistent fingerprints are refused before restore
- capability commands reject unsupported verbs and capture caller-supplied lists
  so later caller edits do not change the oracle or its replay history
- public event appends advance the clock, replay-owned event kinds cannot be
  emitted as free-form notes, and event history reads return detached snapshots
- resource, capability, bindle and checkpoint reads return detached views;
  editing them does not change the oracle's live state
- rollback metadata is read-only, and the replay baseline is internal
- interrupt after destroy does not revive a resource
- apply after destroy recreates instead of leaving a destroyed hole
