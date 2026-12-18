---
name: verify-yard-request-wire
description: Verify the complete Yard placement request codec and its request-digest checks when changing the broker wire contract.
---

# Yard request wire binding

**Property:** A decoded placement request is accepted only after its required inputs, amount, selection, identity, canonical representation and embedded digest agree; unknown fields retained by protobuf in ordinary messages are refused. The validator generated from the CUE contract refuses a missing exact Yard or Camp ID, a blank supplied ID, and a blank Camp environment type or requirement entry; no TypeScript restates those rules. A loss or alteration of resource, Camp or Yard requirements could otherwise make the request being authorized differ from the work the sender described.

**Review baseline:** commit `af93cb6e6bdc6f8d06ccc78d45624dbf96da24d8` with the request version marker removed. PASS for the models and executable checks below. Broker authorization for exact Camp selection is checked separately by `verify-yard-camp-binding`.

## Covered code

- `packages/internal/economics/broker/data-models/yard_placement.proto` defines the request snapshot, presence for the estimate and Yard ID, Bindle requirements, resources, Camp layout and the remaining Yard constraints. It carries labels as entries and properties as JSON object text to preserve special keys. `yard_placement.cue` requires the property text and syntactic request fields; its Yard and Camp ID constraints use the ECMAScript trim whitespace set and require IDs for exact selection. It does not check the JSON text or digest against the request.
- `packages/internal/economics/broker/src/yard-placement/wire.ts` encodes the snapshot, verifies that the encoded form can be decoded, and rejects incomplete, unknown, ambiguous, invalid or internally inconsistent inputs. Its decoder runs the generated `parseBindleDeploymentRequest` from `src/_generated/cue/broker/parse.ts` on the protobuf JSON, then checks what CUE cannot: unknown fields, canonical property text, sorted lists, residency tags, duplicate labels and the digest (`request-boundary.ts`). The protobuf JSON key `requestedShape` is retained for compatibility. Generated protobuf output is maintained by the schema generator.
- `packages/internal/economics/broker/test/yard-request-wire.test.ts` checks a full binary and CUE round trip, local placement and quoted-work digest, 100 generated combinations (seed 614578), malformed and missing fields, changed content, unknown ordinary-message fields, a recomputed digest with a negative amount, invalid residency, missing exact Yard or Camp ID or noncanonical fields, and the distinction between zero and missing. The CUE contract cases run the generated validator in process. It also demonstrates that changing a tenant and recomputing the embedded digest succeeds: separately authenticated authorization is still required.

## Run

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-yard-request-wire
```

The shared runner checks models with tla-next through `scripts/lib/model-check.mts`, with no JVM. Node, Vitest, fast-check and workspace dependencies are required. The CUE checks need CUE 0.18.0 at the repository's `.tools/cue/v0.18.0/cue` path or in `HOBO_CUE_BIN`. Use `/statechart` on the model and view to inspect transitions and counterexamples.

## Scope and evidence

`YardRequestWire` explores 111 states for 15 request classes, including a complete request, unreadable bytes, unknown fields, incomplete envelopes, missing property text, invalid amount, mode, identity or residency, duplicate labels, invalid property text, a malformed or mismatched digest, noncanonical content, and a changed request with a recomputed matching digest. It checks that only suitable internally consistent inputs pass, and that valid or recomputed-digest inputs are not rejected merely for being those cases. The six-state projection has eight arrows. `CampWirePresence` explores 108 states for three selection modes, absent/blank/nonblank IDs, valid/blank/slashed environment inputs and the two validation boundaries. Its four-state projection has four arrows and hides 54 same-label steps. `YardWirePresence` explores 36 states for those selection modes, Yard ID states and validation boundaries; its four-state projection hides 18 same-label steps. Four weakened Yard-boundary checks, four weakened Camp-boundary checks and eight earlier weakened model cases produce counterexamples. Six real-source mutants of the TypeScript-only checks can be run with `node .agents/skills/verify-yard-request-wire/mutations/runtime.mts`; each must pass its control first and then fail an actual assertion.

The finite models abstract parsing, Unicode classification and hashing as predicates, check one request at a time, and do not prove that TypeScript or CUE refines the models or that SHA-256 is collision-free. The generated validator is compared with CUE by `go test` in `tools/cue-ts`, on sampled documents rather than all strings. The checks do not prove authorization, transport authenticity, receipt transport, provider effects, or execution by a receiver. A malicious producer can still recompute the embedded digest. The codec is public but is not wired to a deployed remote receiver. Unknown-field checking covers unknown fields retained in ordinary protobuf messages; special `google.protobuf.Struct` handling and protobuf map-entry internals are outside that check.

For the mandatory broken-code check, copy `packages/internal/economics/broker` to a scratch directory, link its `node_modules`, remove its copied `tsconfig.json`, set `BROKER_WIRE_VERIFY_PACKAGE_ROOT`, and remove the duplicate-label check in `readLabels`. Run this skill: the real-code test must fail on an assertion, not on loading. Also remove the exact-Camp and exact-Yard conditionals from `yard_placement.cue` in a scratch copy and rerun `hobo-codegen` there; each must fail the corresponding real-code assertion. Restore the source and rerun the unmodified skill.

## Keep in sync

Review every change to covered code since the baseline. Update the model and tests from the code, preserve the property unless there is evidence of an intended policy change, replay counterexamples on the implementation, exercise a broken scratch implementation and rerun the unmodified skill before advancing the baseline. Use `/maintain-formal-verification-skill`.
