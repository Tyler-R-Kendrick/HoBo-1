---
name: verify-ci-impact-gate
description: Verify merge-group impact selection, tested PR tree reuse and shard coverage.
---

# CI impact gate

The gate retains merge-group-only checks. The workflow plans against the full
merge-group base and accepts checkpoints for complete shared lanes on the same
tested tree and base tree. A known empty merge-group diff skips diff-driven lanes
while retaining action-lock and required validation. An unreadable diff keeps the
full merge-group plan.
Shards cover the selected work exactly once.

Run the model and implementation checks from the repository root with the
pinned model-checker and Z3 tools. The model runner uses tla-next with the
repository's native checker helper. Use the repository's TLC mode to verify
with the JVM checker.

```sh
bash scripts/checks/state-machine.sh .agents/skills/verify-ci-impact-gate
```

- `scripts/ci/proven-tree.mts` validates the tree and the ancestry and rejects a
  delta that introduces paths outside the group diff.
- `scripts/ci/lane-checkpoints.mts` validates the same-tree, same-base and
  same-runtime binding before reusing workspace, scripts, or
  release-integration shards.
- `scripts/checks/all-state-machines.sh` assigns selected skills to shards.
- The regression suites check source resolution with and without generated
  outputs, artifact identity, and fallback cases.

The TLA+ model enumerates three representative inputs, proof and diff
availability, and one to three shards. It checks coverage, inclusion-minimal
work, and disjoint complete assignment. Four broken configurations make the
model checker report counterexamples. The implementation check enumerates the same path
subsets against the TypeScript verifier and compares shard lists from the
production shell entry point. The Z3 proof checks serial elapsed-time arithmetic
for arbitrary nonnegative work durations. Time saved must exceed added lookup
and runner wait. For a shared setup, two parallel branches and final reporting,
the strict 300-second path target holds exactly when both branches can finish
and report before the original deadline. Two serial 180-second jobs miss it.
GitHub availability and the completeness of each lane's input
graph require evidence outside this model.

The same trace took 19m 42s end to end. Its checkout, preflight, and install
alone took 67s. Z3 proves the 39.4s target for a 30× improvement is infeasible
while those setup costs stay on the critical path. A separate scope model
holds direct readers, changed tests, and conservative fallback. The planner
regression checks this contract on test-only, documentation, configuration,
source, unreadable, and deleted inputs. Promotion regressions preserve the
root typecheck and the product suite when root runtime inputs change.

`CacheReuse` checks maximal reuse of successful, trusted records with matching
identities. A tested-tree checkpoint covers only shared work. Missing, partial,
failed, mismatched, or untrusted results require execution. The model assumes
the runner discovers every available compatible record. It does not model cache
eviction, archive lookup, provider availability, or independent lane resumption.

The unchanged-tree path installs only the plugin build's workspace closure on
a dependency-layer miss. It builds that closure in one compiler pass when no
Turbo archive is present and no remote tier is configured. The runner image
contract, CI Fabric contract, generated relay source checks, non-publishing plugin bundle and action lock still
run. The duration proof includes dependency installation and the two concurrent
required lanes. Local replay measures registry fetch, compilation, bundle
verification and publication separately from hosted runner provisioning.

`ColdMergeGate` enumerates tree identity, both cache tiers, failed or incomplete
setup and validation stages, and outcomes on both sides of the local watchdog.
Its eight mutations remove the identity, cache, build, version tool, contract,
action lock, plugin and deadline requirements. Generated test cases also run
the production validation shell with individual step failures and verify that
the workspace compiler rejects omitted, reordered and non-checking generators.
The watchdog model specifies which finished replays qualify. Runtime measurements
establish whether the real workflow satisfies that budget.

`ValidationPool` checks the trusted PR join. Workers can assign equivalent suites
to another group, but validation requires all groups and evidence covering every
assignment for this revision. Only independent pricing groups can validate
receipts locally. The gate worker records its own runtime and results. A
mutation permits shared suites to bypass collection and must fail. The model
assumes GitHub runs each planned matrix index and reports aggregate success
only after all workers pass. Incompatible runtimes cannot produce reusable checkpoints.
The executable check covers both pricing lanes with and without live data,
missing receipts, and the 3916 MB and 15701 MB budgets observed on run
49175840545 and main run 49177458021. Use actual memory and worker counts
when estimating elapsed time for a CPU request.

`SkipPropagation` models how GitHub Actions settles the jobs before the PR
impact gate. Each job ends `success`, `failure`, `cancelled` or `skipped`. A
job whose `if` has no status function gets an implicit `success()`, which is
false when any job it needs, directly or through others, did not succeed. So a
skipped `stack-top` skips every such job below it, unless that job uses
`always()` or `!cancelled()`. `GateSound` requires the gate to report on every
merge group and every pull request it is required for, and to pass exactly when
every selected lane succeeded; groups that `validate` did not plan are
deselected, not missing. A merge group reports even when it is cancelled.
When `validate` passes on one runner it reports the gate's checks itself and
the gate job is skipped; `GateSound` then requires that every selected lane
succeeded.
Five mutations must fail: the split relay without a status function (the bug
that failed every merge group on 2026-12-17), the gate without a status
function, the gate with `!cancelled()` instead of `always()` for merge groups,
and the gate ignoring the plan or the groups.

`tests/skip-propagation.mts` parses the gate job of every workflow in
`REQUIRED_CHECK_GATES` (`scripts/checks/lint-actions.ts`), builds its `needs`
graph and settles it with `scripts/ci/job-results.mts`, which evaluates each
real `if` with GitHub's status-function semantics. It enumerates events, stack
position, attempts, groups, whether `validate` reported, run cancellation, each lane's result and both
recovery probes, and compares the gate's own `GATE` expression with GateSound in
every case. The copy of `hobo-ci.yml` from before the fix in
`scripts/test/fixtures/skip-propagation-hobo-ci.yml` must fail a clean split
merge group. `pnpm run actions:lint` holds every workflow to the same rule
statically.

`SuiteReuse` checks that the pricing and affected lanes can credit only
completed whole suites in this PR batch. It models different commands,
unit lifecycle hooks, browser contexts and integration checks as distinct.
Run the lane and planner tests to verify the implementation against those cases.

`WorkspaceCheckpoints` checks that tests start after one successful shared
build, use scratch outside a checkout or `.git` marker, and cannot pass through
a stale `--only` cache hit. A successful gate includes all required shards and
merge-only validation. Production conformance compares every combination of
tree, base, runner identity, trusted policy, workspace scope and passing shard
subsets. It rejects failed, cancelled, skipped, missing and duplicate results.
The native Turbo regression first demonstrates the stale cache hit, then
requires the scheduler to execute both shards concurrently against updated
build outputs. A second run injects a failed build and checks that neither
shard starts. GitHub run metadata and runner behavior are external inputs.

The duration proof also replays the fixed shard timings from merge-group run
48349349963. Its four-worker optimum is 778 seconds after the shared build.
Unlimited workers still need at least 524 seconds including that build when
shard durations are fixed. The bound isolates what scheduling alone can save.

`FabricRunLifecycle` distinguishes a verified checkpoint from missing,
expired, duplicate, unreadable, and mismatched evidence. It models a bounded
lookup and validation deadline, required merge-group validation, and the first
attempt to report the result. A failed, cancelled, or timed-out validation
cannot publish success or contribute reusable checkpoint evidence. A PR may
upload an artifact before the producer run finishes. The consumer still
requires a successful producer run. The time units describe ordering. Z3 checks
elapsed-time lower bounds separately using the recorded task and shard durations.

The AWS emulator package download partitions the pinned archive into bounded
byte ranges. Z3 checks byte coverage and disjointness. Generated tests exercise
the downloader with reordered completions, ignored ranges, incorrect range or
size headers, truncated bytes and request failures. The runner still checks the
assembled SHA-256 before extracting or starting containers.

The lifecycle model has seven deliberate mutations for unsafe evidence, timeout
fallback, early success, and successful publication after failure. The
`scripts/test/pr-fabric-reuse.test.ts` CLI regression replays representative
Actions API responses through the production output writer.
`scripts/test/pr-batch-route.test.ts` runs the workflow shell and checks that
a verifier timeout discards even its partial output and that a failed or
cancelled validation produces only failed check reports. Report delivery
during a GitHub outage is outside the model.

`ReleaseStage` requires affected source contracts in integration and makes
ceremony, workflow fixtures, models, and mutation sweeps manual. An automatic
production run requires a successful scheduled qualification, and publication
requires passing candidate evidence for the selected revision. The model
checks all orders and delivery outcomes of the five legacy success reports after validation passes. Failure publication is covered by `FabricRunLifecycle`.
Explicit authorized releases are modeled as a separate trigger. The
workflow conformance check enumerates event and conclusion combinations
against the actual release relay predicate.

`McpReleaseHandoff` models the OCI release job consuming the CLI handoff.
Missing, stale, and corrupt handoffs cannot lead to a build. A verified handoff
can build regardless of SDK availability, with both the image config and live
probe required before the layout can advance to publication. A local image is
reused when its identity matches the verified layout. A loaded image with a
different identity cannot be accepted. Hosted runner fallback requires the
installer pin and lock sidecars within the sparse checkout. The duration proof
accounts for the two Pages channels keeping independent rollout evidence, the removed
qualification windows when evidence can be reused, and the measured OCI setup.
The Pages window now lasts twelve seconds per channel after GitHub completes
the build. The timing bound assumes a two-second drive cadence and healthy
probes. Provider requests, time to converge, and runner wait are extra.

`StableReleaseFanout` models three stable release journals and two workers.
Every journal must finish successfully before the tag can advance. An
explicit shared journal or artifact store keeps the worker count at one.
The production limit for independent journals is four. The offline release
test overlaps two real promotions and exercises a missing journal.

## Local runner parity

Run this suite manually before publishing CI changes. RunnerParity explores
all subsets of missing tree, base, frozen install, clean build, owner tests
and full promotion evidence. A change of base or tree invalidates acceptance.
Dispatch is independent of local acceptance. A broad queue route also requires independent evidence for the wide checks,
even with a passing PR. Nine weakened rules must produce
counterexamples. The model concerns the sufficiency of reported evidence.
It cannot attest that a command ran, predict a live runner or certify a VM.

The executable checks inspect both runner image inputs, traverse the daemon
workspace graph through the pinned submodule, compare peer-qualified lockfile
versions, load both CLI Vitest configurations and exercise the test planner
and promotion policy. They also exercise strict test dependency validation from the
wide queue path to catch runtime paths assembled across workspaces. Run the self-update owner tests to check install order.
The Z3 bounds use [run 49048197088](https://github.com/Hobo-Labs/HoBo/actions/runs/49048197088).
Its 218 commands reported 1,823 worker-seconds on four workers. With at most
one second of rounding per command the same work needs at least 401.25 seconds.
Even accelerating the entire 486-second workspace phase sevenfold leaves
876 seconds of other lane time plus 69.43 seconds, rounded up to 946 seconds
for the whole-second model. These are conditional bounds on that trace.
