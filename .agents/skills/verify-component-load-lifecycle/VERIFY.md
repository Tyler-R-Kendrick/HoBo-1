---
name: verify-component-load-lifecycle
description: Verify exclusive and identity-bound component loads in the local host.
---

# Local component loading

**Property:** A component ID already loaded or being instantiated cannot be loaded again until teardown or a failed instantiation releases its claim. A successfully installed instance has the requested ID and the leases captured before instantiation.

**Why:** Replacing tracked state during a second or reentrant load can lose the first instance's leases and retain state associated with a different instance.

**Review baseline:** `d877cf7fead4a68b2ccc45e755519615a60b4d66`.

## Covered code and checks

- `packages/internal/runtime/local/src/component-host.ts` claims IDs during instantiation, checks duplicate loads and returned IDs, and captures leases; `src/errors.ts` defines the named refusals.
- `packages/internal/runtime/local/test/component-load-lifecycle.test.ts` checks duplicate and reentrant loads, teardown and reload, failed instantiation followed by retry, identity mismatch and mutation of the input leases. Seed 614620 generates 60 component and lease identities.

- The related [host failure skill](../verify-component-host-failure/VERIFY.md) checks sink uncertainty, callback reentry and active-call teardown fencing.

The related [diagnostic snapshot skill](../verify-component-host-diagnostics/VERIFY.md) checks lifecycle and event mirror isolation.

From the repository root with dependencies installed, run:

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-component-load-lifecycle
```

The runner runs the TLA+ models with the pinned checker and uses Z3 4.15.4. Set `HOBO_Z3` to a pinned Z3 4.15.4 binary for offline runs. Node and the repository dependencies are required. This separate command runs six deliberately broken scratch implementations through the full skill and reruns the restored code:

```sh
node .agents/skills/verify-component-load-lifecycle/mutations/full.mts
```

## Model and evidence

`ComponentLoad` checks 78 states and 138 steps for one component identity, an optional reentrant load, a duplicate load, a changing lease list, a matching or mismatched engine result, a failure, retry and teardown. It checks exclusivity, installed identity, captured leases and claim release on modeled instantiation failure. The five-state projection has five arrows and hides 68 same-label steps. Read each TLC result with `/statechart`; the maintained view supplies the projection.

```mermaid
stateDiagram-v2
  s0: Component absent
  s1: Component loading
  s2: Load refused or failed
  s3: Component loaded
  s4: Component torn down
  [*] --> s0
  s0 --> s1: request load
  s1 --> s2: instantiation fails or finish instantiation
  s1 --> s3: finish instantiation
  s2 --> s1: retry load
  s3 --> s4: tear down component
```

Previously, a second load silently replaced the first component's tracked leases, a reentrant load could begin before the first completed, and a mismatched engine result was accepted. Real-code checks reproduce each case. Five weakened TLC configurations and two weakened Z3 assumptions yield counterexamples. Z3 proves boolean implications of the abstract guards and identity check, not TypeScript refinement.

The model covers one ID and abstracts engine allocation, links, invocations, callback behavior and teardown races. The engine, descriptor and returned instance remain trusted; mutable instance contents can change after installation. A sink failure after state mutation remains ambiguous; the host refuses further effectful operations pending reconciliation. Teardown refuses while tracked calls are active, but cannot cancel already-started effects. An engine that allocates resources before failing or returning a mismatched ID must clean them up itself. The claim is process-local, and refusing duplicate loads changes previous replacement behavior.

## Keep in sync

Inspect changes to covered code and tests since the baseline, including uncommitted changes. Replay counterexamples against real code, rerun verification and mutations, and advance the baseline only after the model and implementation agree. Use `/maintain-formal-verification-skill` for that review.
