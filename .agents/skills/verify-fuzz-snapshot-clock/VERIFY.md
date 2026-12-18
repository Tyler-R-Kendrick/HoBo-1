---
name: verify-fuzz-snapshot-clock
description: Verify fuzz-oracle checkpoint revisions across retries and rollbacks.
---

# Fuzz oracle snapshot clock

**Property:** Each retry and successful rollback gets a new exact clock before changing resources. Snapshots taken after these operations do not overwrite earlier checkpoints. An invalid or exhausted clock refuses the operation before resource state changes.

**Why:** A reused clock can replace a saved checkpoint and make the fuzz oracle report a successful rollback to the wrong historical state.

**Review baseline:** `67ce51ab28e9263259f5e8f5e40f5997f2fa43ff`.

## Covered code and checks

- `tools/fuzz/src/model.ts` advances and validates the clock, records snapshots by clock, retries resource applications, restores tenant snapshots and replays events.
- `tools/fuzz/test/property/control-model.test.ts` generates retry histories, revisits each checkpoint and checks resource status, apply count and replay. It also tests post-rollback checkpoints and fail-closed clock exhaustion. `test/property/model-replay.test.ts` checks replay and restore examples.

From the repository root with dependencies installed, run:

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-fuzz-snapshot-clock
```

The runner runs the TLA+ models with the pinned checker and uses Z3 4.15.4. Set `HOBO_Z3` to a pinned Z3 4.15.4 binary for offline runs. Node and repository dependencies are required. This separate command tests seven deliberately broken scratch implementations and reruns the restored skill:

```sh
node .agents/skills/verify-fuzz-snapshot-clock/mutations/full.mts
```

## Model and evidence

`FuzzSnapshotClock` checks 29 states and 75 generated steps with clock values 0 through 2, two abstract resource values, snapshots, retries, rollback to any saved clock and saturation at the bound. It checks that saved values stay unchanged, mutations advance the clock, and rollback restores the selected value. The bound represents the production safe-integer limit; blocked transitions abstract the thrown exception. Read every TLC result with `/statechart`; the maintained view supplies the projection. The chart merges resource values and clock positions and hides 57 same-label steps.

```mermaid
stateDiagram-v2
  s0: No checkpoint recorded
  s1: Checkpoint recorded
  s2: Checkpoint restored
  s3: Checkpoint recorded at revision limit
  [*] --> s0
  s0 --> s1: record checkpoint
  s1 --> s2: restore checkpoint
  s1 --> s3: retry changes resource or restore checkpoint
  s2 --> s1: record checkpoint
  s2 --> s3: retry changes resource or restore checkpoint
  s0 --> s3: record checkpoint
```

With the retry tick removed, a checkpoint, retry and second checkpoint replace the first value. With the rollback tick removed, two checkpoints followed by rollback and another checkpoint replace the later value. With the limit guard removed, a mutation can reuse the maximum clock. Regression tests reproduce both historical overwrites and the exhaustion failure on real code. Seven scratch mutations exercise missing or delayed ticks and the clock guards; the restored full skill passes. Z3 proves the abstract integer bounds and finds a witness without the limit guard.

The model covers one resource and one tenant, treats stored payloads as a single bit, assumes API-managed snapshots and does not model all event kinds, arbitrary clock changes, arbitrary `restore()` calls, concurrency or persistence. The separate [restore model](../verify-fuzz-restore/VERIFY.md) covers the replay baseline and clock advancement for restoring serialized state. The proof is over mathematical integers, not TypeScript refinement or every JavaScript floating-point behavior. Replay and multi-tenant examples are executable tests rather than model-checked claims. This is a testing oracle, not the production control plane.

The related [capability input model](../verify-fuzz-capability-input/VERIFY.md) checks verb capture and replay.

The related [event history model](../verify-fuzz-event-history/VERIFY.md) checks event ownership and ordered public appends.

The related [state-view model](../verify-fuzz-state-views/VERIFY.md) checks detached read results and checkpoints.

The related [public clock model](../verify-fuzz-clock-replay/VERIFY.md) checks direct clock changes and replay.

The [restore metadata model](../verify-fuzz-restore/VERIFY.md) checks that callers cannot change the rollback target or replay baseline used by restoration.

## Keep in sync

Inspect changes to the covered code, snapshot format, replay and tests since the baseline, including uncommitted changes. Replay counterexamples against real code, rerun verification and mutations, and advance the baseline only after the model and implementation agree. Use `/maintain-formal-verification-skill` for that review.
