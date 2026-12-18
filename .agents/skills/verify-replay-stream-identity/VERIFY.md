---
name: verify-replay-stream-identity
description: Verify primitive replay identifiers and workflow journal stream binding.
---

# Replay identity and workflow journal streams

**Property:** Accepted replay identities use primitive strings with required nonempty values, and workflow resume, terminal reuse, replay and journal reads use captured events only from the requested run's stream.

**Why:** Boxed strings can disguise duplicate stream names, and a reader returning another run's events can make work or a stored outcome appear to belong to the wrong run.

**Review baseline:** `e9c20aea41e67c779a47d169e25de38ce28552fa`.

## Covered code and checks

- `packages/internal/runtime/core/src/workflow-value.ts` classifies primitive strings. `replay/parse.ts` rejects nonprimitive evidence strings; `replay/equivalence.ts` validates report and stream identities, and `replay/divergence.ts` validates divergence run IDs.
- `packages/internal/runtime/core/src/replay/journal-stream.ts` captures journal events and checks their stream IDs. `workflow.ts` and `replay/replayer.ts` use that capture before resume, terminal reuse, replay or journal reads.
- `packages/internal/runtime/core/test/replay/stream-identity.test.ts` checks boxed and impostor strings, empty IDs, foreign start and terminal records, direct report construction and journal changes during replay and resume. Seed 614618 samples 100 special and Unicode stream names.

- The related [journal history skill](../verify-workflow-journal-history/VERIFY.md) checks visible sequence, start and terminal structure before resume and replay.

From the repository root with dependencies installed, run:

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-replay-stream-identity
```

The runner runs the TLA+ models with the pinned checker and uses Z3 4.15.4. Set `HOBO_Z3` to a pinned Z3 4.15.4 binary for offline runs. Node and the repository dependencies are required. This separate command checks twelve deliberately broken scratch implementations with the full skill, then reruns the restored code:

```sh
node .agents/skills/verify-replay-stream-identity/mutations/full.mts
```

## Model and evidence

`ReplayPrimitiveIdentity` explores 32 states and 32 steps for run, seed, stream and order fields with valid, empty, boxed and non-string values. It requires accepted values to be primitive and required identities to be nonempty; its three-state projection has two arrows and hides 16 same-label steps. Read each TLC result with `/statechart`; the maintained views supply the projections.

```mermaid
stateDiagram-v2
  s0: Identity received
  s1: Invalid identity refused
  s2: Identity accepted
  [*] --> s0
  s0 --> s1: check identity
  s0 --> s2: check identity
```

`WorkflowJournalStream` explores 28 states and 32 steps for resume, terminal reuse, replay or journal reads, one foreign or matching event, and a caller edit. It requires used events to match the requested stream; its four-state projection has three arrows and hides 16 same-label steps.

```mermaid
stateDiagram-v2
  s0: Journal received
  s1: Stream identity verified
  s2: Foreign stream refused
  s3: Journal used
  [*] --> s0
  s0 --> s1: verify stream identity
  s0 --> s2: verify stream identity
  s1 --> s3: use verified journal
```

A boxed stream name and its primitive equivalent previously evaded duplicate detection. A foreign start or terminal event could be accepted for another run. Without a detached journal capture, a caller can change a replay read set or a cached step result after it is read. Real-code tests reproduce these cases. Four weakened TLC configurations and four weakened Z3 assumptions produce counterexamples. Z3 proves abstract classification and captured-stream implications, not TypeScript refinement.

The models assume faithful primitive classification, cloning and event stream IDs, and bound each case to one modeled event or identity. `structuredClone` may invoke accessors in the supplied journal; the reader and JavaScript intrinsics remain trusted. These checks do not authenticate a journal, establish its completeness or order, prove callback purity, eliminate hash collisions, or guarantee cross-process fencing and liveness. Empty or nonprimitive report identities are refused.

## Keep in sync

Inspect changes to covered code and tests since the baseline, including uncommitted changes. Replay counterexamples against real code, rerun verification and mutations, and advance the baseline only after the model and implementation agree. Use `/maintain-formal-verification-skill` for that review.
