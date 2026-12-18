---
name: verify-lifecycle-monotonic
description: Check that retired or ended lifecycle states never leave, that a republish never lowers a rail's status, and that each captured secret is delivered at most once and never after its capture ended, when changing Station rail folds or MCP secret capture; run bounded TLA+ models, weakened models and real-code checks.
---

# Monotonic lifecycles and exactly-once delivery

**Properties:**

- `TerminalAbsorbing`: a retired rail stays retired and never becomes the active rail; a closed Station stays closed; a stored, closed or expired capture keeps that state.
- `VersionMonotonic`: publishing a rail body again, or replaying its publication or approval, never lowers its status (draft < approved < active < retired).
- `AtMostOnceDelivery`: a capture writes its value at most once, and never after it was ended, replaced or expired.

**Why:** Rail catalog entries and capture tickets were treated as state that can be overwritten freely. A republished retired rail came back as a draft that could be activated (#4972), and racing submissions or a capture ended mid-delivery wrote or authorized a value twice or after the end (#5002). HOBO-1209 found three more paths of the same kind: a redelivered activation or late deactivation revived a retired rail, a redelivered `station.Created` reopened a closed Station, and a capture ended, replaced or expired during its store write became `stored`.

**Review baseline:** `9920792b`.

## Covered code

- `packages/internal/core/stations/src/station-service.ts`: `foldStationEvents` and `StationService` publish, approve, activate, retire and close.
- `apps/mcp/src/secret-capture/app.ts`: `deliver`, `deliverOnce`, `shut`, `sweep`, `failed` and `closeAll`.
- `packages/internal/core/stations/test/rail-lifecycle.model.test.ts` and `apps/mcp/test/secret-capture.model.test.ts`: fast-check `fc.commands` models that drive the real implementations.

## Run

From the repository root:

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-lifecycle-monotonic
```

The runner checks both models with `scripts/lib/model-check.mts` at `-workers 1`, replays each counterexample against the real code (`tests/implementation.mts`) and checks that each weakened model fails (`tests/model-mutations.mts`). The fast-check models run in the workspace tests; set `LIFECYCLE_STATIONS_PACKAGE_ROOT` or `LIFECYCLE_MCP_PACKAGE_ROOT` to run them from `tests/properties.mts` against a scratch copy.

## Models and evidence

`RailLifecycle` folds a Station log for two rail hashes. Publish, approve, activate, retire and close follow the service guards; a stale writer may activate or deactivate any hash it once saw, and any event already in the log may be delivered again. It finds 1,040 distinct states. Five guard constants each switch one fold rule off: keeping an existing entry on republish, approving only drafts, ignoring activation or deactivation of a retired hash, and applying `station.Created` once. Each weakened model yields a `VersionMonotonic` or `TerminalAbsorbing` counterexample.

`CaptureDelivery` covers two tickets (the second opened by `replace`), racing submissions, the store write as separate start, finish and failure steps, retries after a failed write, end and expiry. It finds 73 distinct states. Removing single-flight delivery or the recheck before the write breaks `AtMostOnceDelivery`; removing the recheck after the write breaks `TerminalAbsorbing`.

The fast-check models compare the real `StationService` with a model fold across publish, approve, activate, retire, close, late deactivation and redelivery of any logged event (300 runs, seed 4972), and the real secret-capture app across capture, replace, racing submissions, delayed store writes, end and expiry (150 runs, seed 5002).

The models abstract event payloads, timestamps, sequence numbers, the bootstrap rail's content and the store's own behaviour. A value written before its capture ended stays in the store; the capture keeps its ended state and refuses the submission. The writer target's authorization path, covered by the `#5002` tests, is the same shape as the store write and is not modelled separately.

## Keep in sync

Inspect changes to the covered code and tests since the baseline. Replay any new counterexample against the real code, rerun this skill and advance the baseline only when the models and implementation agree.
