---
name: verify-recovery-safety
description: Check local volume leases, controller updates, verified snapshot retention, migration charges, cutover routing, export bindings and durable controller reattachment with executable evidence, symbolic counterexamples and bounded interleavings.
---

# Recovery safety

Use this when changing the recovery modules in `packages/internal/core/control-plane/src/recovery`, `packages/internal/core/trails/src/recovery` or `packages/internal/core/management/src/control-recovery.ts`.

## Run the checks

With the workspace dependencies built and the repository's pinned Z3 installed, run `FORMAL_MODEL_JOBS=1 pnpm run verify:state-machines -- verify-recovery-safety`. To compare with pinned TLC, set `TLA2TOOLS` to its jar and run `FORMAL_MODEL_JOBS=1 pnpm run verify:state-machines:tlc -- verify-recovery-safety`. Inspect any solver disagreement, missing counterexample, assertion error, timeout or model trace before relying on a result.

## Read the results

- `tests/refinement.mts` checks the implementation against integer price bounds, rejects incomplete frames and unsafe paths, then repeats real SQLite attach, detach and stale owner requests. It also rejects deletion after the approved volume revision has changed.
- `proof/recovery.mts` proves arithmetic and guard implications over mathematical integers and Booleans. Each premise has a witness. Each negated conclusion must be unsatisfiable. `tests/proof.mts` requires the named counterexample for each of thirteen deliberately weakened variants.
- The obligations cover lease invalidation, adopted volume protection, prevention of repeated migration, schema compatibility for rollback, retention with a verified replacement, both unit conversions, no reverse routing after activation, denied bindings before probe, old epoch exclusion duplicate commit rejection, single local lease admission and preservation of the previous point during interrupted verification.
- `models/Recovery.tla` checks arbitrary interleavings of three committed IDs, one pending occurrence and three controller epochs across a frozen copy, activation, return and blocked reconciliation. It tracks writers and schedulers independently. It checks preservation of committed IDs on the authoritative route, single ownership, refusal to return from a target-only write and one fenced dispatch. Stuttering represents an interrupted process. These are safety properties with no progress guarantee.

- `models/RecoveryLease.tla` independently models two processes acquiring, failing or exiting a nonblocking SQLite transaction. An exit can occur at any step. Check that a competing callback cannot enter, the durable migration marker excludes a second attempt and startup discards incomplete work without making it visible or retiring the last verified copy. `packages/internal/data/sqlite/test/lease.test.ts` checks the local transaction adapter and `packages/internal/core/trails/test/restart.test.ts` exits a child during verification and after a controller switch.

## Trust boundary

The model assumes all clients use the same fencing authority. A successful local marker is durable, the destination is verified before publication, the journal atomically applies a revision check and queue effect, and each occurrence has a stable ID. A failed credential or binding blocks its operation. Pricing assumes validated nonnegative integer inputs and known rates. Retention assumes a single scheduler per vault and a readable verified replacement.

These checks cover the modeled transitions and sampled implementation behavior. They do not prove cryptographic security, provider behavior, storage durability after hardware failure, traffic latency, application correctness or exactly-once side effects outside the queue. Verify those with a separate authorized deployment drill. The focused package tests cover the interrupted update, SQLite backup drill, staged local switch, signed app recovery and replacement host journal replay.
