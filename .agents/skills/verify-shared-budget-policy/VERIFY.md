---
name: verify-shared-budget-policy
description: Verify the shared policy feasibility boundary used by HoBo CI and hosting.
---

# Shared budget-policy evaluation

**Property:** A feasible policy decision must match the bound scope and funded window, fit the monetary and metric ceilings, and require native provenance before strict admission. An explicit non-array constraint list must be rejected rather than treated as omitted. Malformed evaluation contexts and measurements are refused instead of being accepted or causing a type error. Malformed scope objects raise the policy error, and scope identifiers and metric targets reject unpaired surrogates before protobuf encoding can alter their identity.

**Why:** A policy that accepts foreign scope, stale windows, excess exposure, or unauthenticated strict bounds can authorize work outside its budget.

**Result at sync commit `06cc606cf1234ffbe8304614c5221a935fda7476`:** PASS for the stated model and generated real-code scenarios.
**Review baseline:** `b2df563cab9d3dc1b59bd1ab7c979c1e8b60614b` plus the Unicode-boundary changes in this skill's commit.

## Covered code

- `packages/internal/core/kernel/src/ports/budget-policy.ts` (`parseBudgetPolicy`, `evaluateBudgetPolicy`)
- `packages/internal/core/kernel/test/budget-policy.property.test.ts` and `budget-policy-schema.test.ts`
- `packages/internal/core/kernel/data-models/budget_policy.proto` and related CUE contracts
- Consumers include `packages/internal/ci/core/src/routing.ts`, `packages/internal/ci/core/src/shared-budget.ts`, and `packages/internal/core/control-plane/src/planner/hosting-budget.ts`. The CI bridge window checks are covered separately by `verify-ci-budget-window`.

## Run

From the repository root after installing workspace dependencies:

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-shared-budget-policy
node .agents/skills/verify-shared-budget-policy/mutations/implementation.mts
```

The first command runs tla-next (through `scripts/lib/model-check.mts`, with no JVM), model mutations, and Z3 4.15.4 with deliberately weakened variants. The second runs nine broken implementations in scratch copies and reruns the restored tests. Set `HOBO_Z3` to a Z3 4.15.4 binary or let the runner use the mise-pinned `z3`. CUE 0.18.0, Node with the repo's TypeScript loader (`scripts/lib/ts-loader.mts`), Vitest and fast-check are required. Set `HOBO_CUE_BIN` to the pinned executable, put it on `PATH`, or populate the repository CUE cache. Use `/statechart` to read the model result and chart. The fast-check properties and the CUE contract against the actual policy boundary are package tests in `packages/internal/core/kernel`, and workspace-tests runs them.

## Scope and evidence

The generated checks use seed 614438 and 500 cases per property, including nonnegative safe-integer edge values through `Number.MAX_SAFE_INTEGER`. They reject null and other non-array constraint lists, compare BigInt-projected costs to an independent arithmetic oracle, distinguish feasible strict planning from admission, check scope/metric refusal and generate fixed-window boundaries. The model abstracts an individual synchronous evaluation into one step with booleans for scope, window, budget and metrics. TLC checks every combination of those booleans and strict/native/planning flags; it does not establish that the booleans were derived correctly or model actor concurrency. PolicyShape checks eight states covering omitted, array, null, and other constraint shapes; a mutation that treats null as omitted violates its invalid-shape invariant. The executable CUE contract test separately checks that both the parser and CUE reject null. The evaluator receives the `boundKind` label from its caller; it does not authenticate provider evidence itself. Z3 proves the admission and fixed-window arithmetic obligations over unbounded nonnegative integers and checks the strict/native gate, assuming trusted measurements and atomic evaluation. It is not a proof that TypeScript refines the abstraction or that providers enforce the claimed bound. `SHARED_POLICY_PROOF_MUTATION=omit-cost` and `omit-native` produce counterexamples. Removing the cost or native gate in the finite model violates its independently stated invariants. Mutating the implementation's projected-cost guard and strict-native admission guard separately in scratch copies must make the corresponding generated tests fail. The dispatcher and CI routing skills cover separate behavior.

BudgetContext explores 12 states and 18 steps for valid or invalid context objects and measurement collections or entries. It checks that malformed inputs neither produce an accepted decision nor crash. The three-state projection hides 12 same-label steps. Removing either validation guard yields a TLC counterexample; generated real-code cases and isolated implementation mutations exercise the matching boundaries. The model assumes an otherwise valid authored policy and abstracts the remaining feasibility checks; it does not establish TypeScript refinement, authenticate measurement provenance, or cover hostile getters and proxies.

BudgetText explores 20 states for scope and target text, using representative valid characters and isolated surrogate code units. Its finite wire abstraction maps malformed characters to the Unicode replacement character; accepting either malformed scope or target produces a counterexample when its guard is removed. Generated tests exercise surrogate code units from both ranges, protobuf binary round trips of valid text, and rejection by both the parser and CUE. The tests also check that the 200-character target limit counts Unicode code points, as CUE does. These checks do not prove Unicode handling in every provider or recover distinctions already lost before this boundary.

```mermaid
stateDiagram-v2
  s0: Budget evaluation requested
  s1: Malformed context refused
  s2: Valid context evaluated
  [*] --> s0
  s0 --> s1: validate context and measurements
  s0 --> s2: validate context and measurements
```

## Keep in sync

Inspect changes to the covered files since the sync commit, including uncommitted changes. Update the model and generated checks for intended behavior, replay model counterexamples against real code, rerun the check and deliberately broken scratch variants, then advance the sync commit only after confirming correspondence. Use `/maintain-formal-verification-skill`.
