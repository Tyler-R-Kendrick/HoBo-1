---
name: verify-yard-residency-validation
description: Verify residency tags before Yard matching, request admission and direct generation calls.
---

# Yard residency attestation validation

**Property:** A Yard is eligible for a residency requirement only if the requested jurisdiction and optional data classification are recognized, even when the Yard repeats the same tag. The deployment request is checked before quoting, a generation hold or a provider call. Generation planning, plans and the saga take a `RequestedYardLayout` whose residency entries are `YardResidencyTag`s, which only `parseRequestedYardLayout` can build, so an unchecked tag cannot reach a hold, a planner, an attempt or a connector. Otherwise a malformed restriction can reach host authorization or cause unnecessary Yard generation.

**Review baseline:** commit `b79a7d7ab3c7a048c88eba1ab9f2d806ad6a4c6b`. PASS for the models and executable checks below.

## Covered code

- `packages/internal/economics/broker/src/yard-placement/residency.ts` parses tags and validates a layout's residency list. `matching.ts` uses the parser before accepting an exact Yard attestation; otherwise it checks the Yard's declared regions through the core residency evaluator. `parseRequestedYardLayout` is the only way to build a `RequestedYardLayout`; `request-boundary.ts` uses it when capturing the request, before quote preparation or funded generation. `test/residency.type-tests.ts` proves that an unchecked layout or tag does not compile as a planner input, a plan layout or a branded tag.
- `packages/internal/economics/broker/test/yard-residency-validation.test.ts` exercises invalid jurisdictions and classifications that are repeated by the Yard, a valid explicit attestation, rejection before a quote, and the real placement path with no host authorization on invalid evidence. It generates 100 unknown jurisdiction names with seed 614583. `yard-event-store-folds.test.ts` supplies an old quote and a real SQLite budget authority and checks that invalid residency creates neither a hold nor a provider effect. `yard-generation-residency.test.ts` checks that the layout parser refuses invalid tags, valid planning and a valid provider call. Existing Yard placement and matcher tests run alongside them.
- `packages/internal/core/kernel/src/ports/jurisdiction.ts` defines recognized classifications and jurisdictions and the region evaluator; the finite model treats their result as an input rather than proving the dictionary or evaluator.

## Run

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-yard-residency-validation
```

The shared runner checks models with tla-next through `scripts/lib/model-check.mts`, with no JVM. Node, pnpm, Vitest, fast-check and workspace dependencies are required. The real-code check builds `@hobo/core` first so it exercises the current jurisdiction parser. Use `/statechart` on the model and view to inspect transitions and counterexamples.

## Scope and evidence

`YardResidency` explores 16 states for valid or invalid tags, an explicit matching attestation, and sufficient or insufficient region evidence. It checks that invalid tags are refused, evidence is required, and a valid explicit attestation is accepted. Its three-state projection has two arrows and hides eight same-label steps. One weakened model check produces a counterexample. Two source mutations can be run with `node .agents/skills/verify-yard-residency-validation/mutations/runtime.mts`; each passes a control and then fails an actual assertion.

The finite models abstract the core jurisdiction parser, the region evaluator, the Yard's attestation and financial admission. An explicit valid attestation is trusted and takes precedence over region-derived evidence; this check does not independently establish actual data location, prove that the attestation is honest, or prove TypeScript refinement. A valid residency tag does not authenticate or authorize a supplied plan or validate its other fields. Camp residency, remote execution and liveness are also outside this skill.

For the mandatory broken-code check, copy `packages/internal/economics/broker` to a scratch directory, link its `node_modules`, remove its copied `tsconfig.json`, set `BROKER_RESIDENCY_VERIFY_PACKAGE_ROOT`, and remove the `parseYardResidencyTag(entry);` check from `parseRequestedYardLayout` in the copied `residency.ts`. Run this skill: the request test must fail on an assertion because a quote was prepared. Restore the source and rerun the unmodified skill.

## Keep in sync

Review every change to covered code since the baseline. Update the model and tests from the code, preserve the property unless there is evidence of an intended policy change, replay counterexamples on the implementation, exercise a broken scratch implementation and rerun the unmodified skill before advancing the baseline. Use `/maintain-formal-verification-skill`.
