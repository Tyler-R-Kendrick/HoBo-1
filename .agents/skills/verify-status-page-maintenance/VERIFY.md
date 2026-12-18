---
name: verify-status-page-maintenance
description: Verify terminal maintenance outcomes and updates arriving before schedules.
---

# Status-page maintenance lifecycle

**Property:** The first completed or canceled update is terminal. A valid update received before its maintenance schedule is retained by ID and applied when that schedule arrives.

**Why:** Discarding an early completion can make finished maintenance appear active, and switching between completed and canceled changes the reported outcome after the fact.

**Review baseline:** `95a7be1f89efb73e0062ab7df71d80dc8283d029`.

## Covered code and checks

- `packages/internal/observability/status-page/src/types.ts` implements the terminal guard; `src/projection.ts` retains and consumes pending maintenance states and rejects malformed updates. `src/model.ts` uses the resulting lifecycle when applying a maintenance overlay.
- `packages/internal/observability/status-page/test/maintenance-lifecycle.test.ts` checks all transition pairs and 256 combinations of three updates with the schedule at each position, two independent pending IDs, invalid updates and the rendered result of a late schedule.
- The related [freshness skill](../verify-status-page-freshness/VERIFY.md) covers signal age and budget validation.

The related [incident skill](../verify-status-page-incident/VERIFY.md) covers incident lifecycle and late-open backfill.

The related [signal-order skill](../verify-status-page-signal-order/VERIFY.md) checks SLO measurement ordering and label validation.

From the repository root with dependencies installed, run:

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-status-page-maintenance
```

The runner runs the TLA+ models with the pinned checker and uses Z3 4.15.4. Set `HOBO_Z3` to a pinned Z3 4.15.4 binary for offline runs. Node and the repository dependencies are required. This separate command runs six deliberately broken scratch implementations through the full skill and reruns the restored code:

```sh
node .agents/skills/verify-status-page-maintenance/mutations/full.mts
```

## Model and evidence

`StatusMaintenance` checks nine states and 36 steps for one maintenance ID, arbitrary sequences of the four valid update states and one schedule. Its expected transition table is separate from the rank-based implementation abstraction. The projection has nine states and 19 arrows and hides 17 same-label steps, including duplicate and regressive updates. Read every TLC result with `/statechart`; the maintained view supplies the projection.

```mermaid
stateDiagram-v2
  s0: No schedule or update
  s1: Update received before schedule: canceled
  s2: Update received before schedule: completed
  s3: Update received before schedule: in-progress
  s4: Maintenance scheduled
  s5: Update received before schedule: scheduled
  s6: Maintenance canceled
  s7: Maintenance completed
  s8: Maintenance in-progress
  [*] --> s0
  s0 --> s1: receive canceled update
  s0 --> s2: receive completed update
  s0 --> s3: receive in-progress update
  s0 --> s4: receive schedule
  s0 --> s5: receive scheduled update
  s1 --> s6: receive schedule
  s2 --> s7: receive schedule
  s3 --> s1: receive canceled update
  s3 --> s2: receive completed update
  s3 --> s8: receive schedule
  s4 --> s6: receive canceled update
  s4 --> s7: receive completed update
  s4 --> s8: receive in-progress update
  s5 --> s1: receive canceled update
  s5 --> s2: receive completed update
  s5 --> s3: receive in-progress update
  s5 --> s4: receive schedule
  s8 --> s6: receive canceled update
  s8 --> s7: receive completed update
```

Previously, completion before scheduling was discarded and a late schedule appeared scheduled; after a completion, a canceled update could replace the outcome. Real-code tests replay both paths. Two weakened TLC configurations yield counterexamples. Six real-code mutations exercise terminal guards, pending storage and application, ID isolation, consumption and invalid-update refusal. Z3 checks abstract terminal and pending-state implications, not TypeScript refinement.

The model covers one ID, valid update values and one schedule; the implementation tests also check two IDs and malformed updates. The first terminal outcome is determined by fold order, not event timestamps. The model does not verify event delivery, duplicate scheduling metadata, persistence, distributed ordering or every status-page overlay. Older projection snapshots that discarded pre-schedule updates must be rebuilt from the event log to recover them.

## Keep in sync

Inspect changes to covered code, event contracts and tests since the baseline, including uncommitted changes. Replay counterexamples against real code, rerun verification and mutations, and advance the baseline only after the model and implementation agree. Use `/maintain-formal-verification-skill` for that review.
