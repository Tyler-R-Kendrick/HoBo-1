---
name: verify-ci-budget-routing
description: Verify HoBo CI account-budget routing and same-timestamp usage accounting.
---

# CI account-budget routing

**Property:** CI may select a runner only if its new cost plus account spending, active holds, and locally completed usage not covered by an observation fit the account budget. Provider spending and holds count against the provider budget. Every offer must identify a unique provider account; duplicate payer inventories are refused.

**Why:** Overlooking a hold or completion can admit a runner using budget already committed elsewhere.

**Review baseline:** `172b5ab491c6d64dc2ba65c2763bdccb8e7abd26`, with the current unique-payer model and generated checks. PASS for the stated bounds, generated real-code scenarios, and deliberately weakened variants.

## Covered code

- `packages/internal/ci/core/src/routing.ts` (`route`, `shouldCountLocalUsage`)
- `packages/internal/ci/core/test/budget-routing.property.test.ts` and `routing.test.ts`
- `packages/internal/ci/core/test/sandbox-pricing.test.ts`
- `packages/internal/ci/core/src/decimal-allocation.ts` (allocation inputs)

## Run

From the repository root after installing workspace dependencies:

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-ci-budget-routing
```

The command runs tla-next (through `scripts/lib/model-check.mts`, with no JVM), a Z3 4.15.4 induction proof, and deliberately weakened models, proof, and scratch implementations. Set `HOBO_Z3` to a Z3 4.15.4 binary or let the runner use the mise-pinned `z3`. Node with the repo's TypeScript loader (`scripts/lib/ts-loader.mts`), Vitest and fast-check are required. Use `/statechart` to read the TLA+ result and draw its view. The fast-check properties against the actual CI route are package tests in `packages/internal/ci/core`, and workspace-tests runs them.

## Scope and evidence

The generated tests use seed 614436 and 400 examples per original property. They generate account caps, spending, runner prices, and active, completed, or released leases, and compare admission with independent integer-microcurrency arithmetic. They also generate completion times around an observation and require equality to remain counted. The router tests use seed 614513 and 500 fractional runtime-coverage pairs; exact financial time is modeled separately by `verify-ci-financial-time`. A provider-budget property varies reported spending, cost, and cap. Separate generated cases refuse duplicate payer offers in either order, including when another provider is present; concrete cases also cover repeated object references and sandbox allowances. Unknown observation timestamps retain completed local usage. These checks do not prove database concurrency or external billing.
The budget properties register two team-owned runners from the test fixtures. The scratch mutation runner copies the same contracts with the CI package, so both providers participate when it replays an accounting fault.

The generated tests use seed 614436 and 400 examples per original property. They generate account caps, spending, runner prices, and active, completed, or released leases, and compare admission with independent integer-microcurrency arithmetic. They also generate completion times around an observation and require equality to remain counted. The router tests use seed 614513 and 500 fractional runtime-coverage pairs; exact financial time is modeled separately by `verify-ci-financial-time`. The account-budget property exercises one non-sandbox offer. A second generated property uses seed 614451 and 400 examples to vary two observations, prices, provider budget limits, shared-policy limits, and offer order; it requires both budget guards to count the higher exposure. With seed 614452, 100 generated cases reject contradictory duplicate runner-minute reports in either order while allowing an unrelated provider; concrete cases also cover repeated object references and sandbox allowances. Unknown observation timestamps retain completed local usage. The configuration parser rejects duplicate provider-account offers, so these multi-offer checks protect direct router calls with unvalidated data rather than a valid parsed configuration. They do not prove database concurrency or external billing.

A Z3 proof checks that nonnegative observed spending and held funds are included in exposure and that admission covers each component. It assumes truthful observations and exact arithmetic; it is not a TypeScript refinement proof and does not establish provider bills or concurrency. Executable proof mutations omit observed spending or held funds and require counterexamples.

CiProviderSnapshots checks one uniquely identified provider account with reported spend 0–2, a one-unit cost, and a two-unit cap. Its independent invariant requires every admission to fit the provider's reported spending. It abstracts observation accuracy, usage and concurrency outside those reported values, and storage. Ignoring observed spending violates the model and generated implementation property.

CiProviderAllocation checks two duplicate reports, either choice, and one unit of a shared free allocation. No duplicate inventory may be admitted, including when both reports have no free allocation. The model abstracts other providers, billing, observation authenticity, and multidimensional sandbox pricing.

```mermaid
stateDiagram-v2
  s0: Job awaits routing
  s1: Duplicate inventory refused
  [*] --> s0
  s0 --> s1: two offers name one payer
```

The CiBudget model has a budget of two units, one new job, and existing unit holds. A completed hold becomes local unobserved spend; a strictly newer provider observation transfers it into observed spend. A same-time observation does not remove it. A route decision is atomic, and the model assumes provider observations are accurate; it does not prove that a later reservation is atomic or that providers obey the budget.

The mutation runner requires three model counterexamples, two proof counterexamples, and four real-code failures: allowing duplicate payer inventories, ignoring provider spending, dropping unknown observation times, and omitting active holds. It then restores the unmodified routing implementation and reruns all generated properties before passing.

## Keep in sync

Inspect changes to the covered files since the sync commit, including uncommitted changes. Update the model and generated checks for intentional behavior changes, replay model counterexamples against real code, rerun the check and a deliberately broken scratch variant, and advance the sync commit only after confirming correspondence. Use `/maintain-formal-verification-skill`.
