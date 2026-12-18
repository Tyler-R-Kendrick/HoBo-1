---
name: verify-ci-budget-window
description: Verify CI shared-budget reservation and claim timing at fixed-window boundaries.
---

# CI shared-budget window

**Property:** A committed reservation or execution claim may return successfully only if the full approved work duration still fits the funded window at return. If a post-commit recheck fails, the financial hold remains and the result is not a pre-commit denial that permits offer fallback.

**Why:** A store lock can consume the remaining window after a valid pre-commit decision, leaving insufficient funded time even though the window itself has not expired.

**Result at sync commit `06cc606cf1234ffbe8304614c5221a935fda7476`:** PASS for the stated generated and database-backed checks, bounded models, and arithmetic obligation.

## Covered code

- `packages/internal/ci/core/src/shared-budget.ts` (`createCiSharedBudgetHooks` and `createCiAsyncSharedBudgetHooks`).
- `packages/internal/ci/core/test/shared-budget.test.ts`.
- The shared evaluator is checked separately by `verify-shared-budget-policy`; parent ledger invariants are checked by `verify-broker-budget-authority`.

## Run

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-ci-budget-window
```

The command runs tla-next (through `scripts/lib/model-check.mts`, with no JVM), the race counterexamples, and Z3 4.15.4. The CI shared-budget tests and the pre-job hook tests are package tests, and workspace-tests runs them. To exercise their PostgreSQL cases, set `HOBO_TEST_POSTGRES_URL` to an isolated test database. Set `HOBO_Z3` to a pinned Z3 4.15.4 binary for offline runs. Node, Vitest, fast-check, and workspace dependencies are required. Use `/statechart` with `models/view.mts` or `models/reserve-view.mts` to regenerate the projections.

## Scope and evidence

Generated checks use seeds 614454 and 614455 and 40 slack/delay examples for each synchronous and asynchronous claim and reservation interface, including exact-fit and one-millisecond-overrun boundaries. They exercise SQLite directly and through an async adapter. Separate claim and reservation tests passed against a PostgreSQL 17 container, with the parent operation committed before the clock advances. The post-commit failure preserves the hold and is not reported as a pre-commit admission denial; a claimed hold retains its execution identity. Both interfaces also recheck quote validity, native liability evidence, and allocation coverage after a reservation, and recheck allocation coverage after a claim. Tests invalidate those inputs across the commit boundary and exercise typed denials thrown by callbacks after each kind of commit; the time models do not model their verification.

`ClaimWindow` and `ReserveWindow` each explore 16 states of a bounded window, an operation that can wait, a committed hold, and allow/refuse outcomes. They check the full duration at return and hold retention; the reservation model also forbids fallback while the hold exists. Replacing the return-time duration guard with a mere not-yet-expired test violates the relevant window invariant. Permitting fallback with a committed hold violates `NoFallbackWithHold`. Mutating the implementation to omit post-commit financial validation makes the generated duration checks fail; omitting post-claim coverage revalidation fails both coverage tests. Removing the conversion of typed callback denials makes all four synchronous and asynchronous reservation and claim regression tests fail.

Z3 proves the stated return-time arithmetic obligation over unbounded nonnegative integer times and durations; `CI_BUDGET_WINDOW_MUTATION=omit-return-check` yields a counterexample. The models assume an accurate clock, atomic durable parent operations, trustworthy measurements, and validated quote/native-bound evidence. They assume the authority itself reports a typed admission denial only before any admission write; the model does not cover an authority that commits and then falsely throws that denial. They do not prove TypeScript refinement, live-provider billing behavior, liveness of reconciliation, or that execution starts immediately after a claim returns. Later delays require current authorization at the execution boundary.

## Keep in sync

Review covered changes, update both interfaces' implementation checks and models, replay counterexamples against real code, run both database adapters and deliberate scratch mutations, regenerate the charts, and advance the sync commit after confirming correspondence. Use `/maintain-formal-verification-skill`.
