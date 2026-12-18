---
type: Maintenance Note
title: "CI lanes"
description: "How Fabric plans and runs pull-request and merge-group checks."
tags: [hobo, ci, lanes, performance]
---

# CI lanes

Every CI path has one end-to-end target of **under five minutes**. Start the
clock at creation of the triggering run. Stop when its last required result
is available, including any required downstream workflow. This covers PRs,
merge groups, main, dispatches and scheduled promotions. Runner waits, setup,
retries and reporting consume that same budget. Parallel jobs overlap on the
clock. For example, two consecutive three-minute jobs take six minutes even
if both succeed. Job timeouts bound failures, and lane estimates size buckets.

Edit the shared AWS, Cloudflare and pricing path lists in
`scripts/ci/provider-paths.mts`. Run `node scripts/ci/provider-paths.mts --write`
and commit the changed lane JSON and workflow YAML together. `pnpm actions:lint`
checks for drift. Keep pricing's push-only composition input, its different lane
script patterns and the final model exclusions in their original order.

CI scope and local builds read package directories and dependency fields through
`readWorkspaceInventory` in `scripts/lib/workspace-packages.mts`. The build
planner adds Turbo build edges and filters external and self dependencies.
Keep test fixtures that refer to package directories as literal current paths
so dependent-test selection can discover those references before installation.
Scoped installs for CLI tests also include the `hello-bindle` example and
`@hobo/cd-vercel` Yard workspaces, whose package links are needed when those
tests copy the Bindle or load the Yard source. The `hobo-mcp` TypeScript
Bindle test reaches the same example only through a path it assembles, so it
declares `@hobo/example-hello-bindle#build` in
`scripts/checks/test-deps-runtime-reaches.json` for `lint:test-deps`.

For changes to the acceptance, hosting evidence and Vercel credential
workflows, review each workflow diff before updating the matching SHA-256
digest in `scripts/checks/lint-actions.ts`. For action pin updates, keep the acceptance
workflow and its installable `hobo-ci-smoke.yml` template in sync.
Update `.github/action-pins.env` and `scripts/checks/action-pin-allowlist.json`
after verifying the release tag against the upstream commit. Run `pnpm actions:lint`
to check the recipes and `scripts/test/action-pin-allowlist.test.ts` for offline coverage.

The GitHub Actions provider shares the file partitioner used by the CLI.
Refresh `scripts/ci/actions-shard-seconds.json` from successful provider runs
when its slow files change. The full suite weight comes from job 151403363836.
Each slice uses the provider's normal isolated and shared projects.

Aim for under three minutes of workspace tests. For a CI/CD path with captured delivery
evidence, `scripts/ci/measure-cicd-gauntlet.mts` checks the full interval.
Report before-and-after wall times on comparable inputs and cache states.

Workflow tests that exercise one recipe use `lintActionsRepository` on a
temporary workflow directory. The full `actions:lint` command also checks
generated paths from the repository root.

`actions:lint` also settles each workflow's `needs` graph with
`scripts/ci/job-results.mts`. It reports a job that needs a skippable job
without `!cancelled()` or `always()`, a job that reads `needs.X.outputs`
without `needs.X.result`, and a required-checks gate that does not run with
`always()` or misses a `needs` result.

The scheduled and manual Examples E2E workflow simulates the fixture with
the TypeScript loader and its platform binding. It uses the root lockfile
through `scripts/ci/locked-tools.mts` and skips publishing a pnpm store.
Run the workflow manually to verify the contract, assertion and cleanup.

On main pushes, the hosted lint publisher selects Biome, Oxlint and its
plugin API from the root lockfile. The temporary project in `.tmp/lint-tools`
keeps the locked package integrity hashes and dependency snapshots intact.
A frozen pnpm install puts those tools and their platform binaries in the
root `node_modules` for the existing lint command and cache fingerprints.
Fleet runners keep using the mounted layer.

The AWS and Cloudflare checks compare the push base with the first parent
before applying the PR planner's scope rules. The provider suites do not
consume the root typecheck build dependencies in `turbo.json` or the bodies of
the existing `actions:lint`, `test:root`, `test:scripts`, `typecheck:root`
and `typecheck:skills` commands. Changes confined to those inputs can skip
provider setup and tests. Adding or removing a script, changing other manifest
fields, unreadable inputs or another matching path keeps the affected suite.
Root validation and release checks still see the full diff.
AWS and Cloudflare yard Vitest settings run the full owning suite and
any direct readers. Changes confined to those settings, yard READMEs,
private provider tests and known AWS test helpers do not exercise pricing.
A companion AWS emulator workflow edit keeps AWS validation. Production,
shared, missing or unknown inputs retain normal routing.

Keep an existing scoped install, including the narrower Rivet test graph.
When the planner would install the full workspace for an isolated pricing
PR worker, use its Turbo targets to select the required packages. Changes
to IaC, package manifests, dependency locks and Turbo configuration disable
this fallback. Multi-lane workers plan for all their checks together.

The three provider lanes share the setup, cache and scope inputs. Their
frozen installs select the lane's build roots, their transitive dependencies,
the root tools and prepare prerequisites. The workerd type check also
reads dispatcher source through its external routing test, so it includes
the dispatcher dependencies even without a Turbo build filter. Hosted jobs skip the full pnpm
store archive. A matching mounted layer still wins on the fleet.
Successful hosted pushes to main publish new Turbo results under Fabric's
main-build prefix, separated by platform, architecture and lock hash.
The provider job name keeps concurrent writes distinct. PRs can read these
seeds without publishing to the main cache.
The action alone does not select the separate live database checks.
Manual dispatches and failed probes run the full lane. So does any push
whose base cannot be verified as the first parent of the checked-out head.

Every check a pull request or merge group needs is a **lane**: `scripts/ci/lanes/<id>.sh`
plus `scripts/ci/lanes/<id>.json`. `scripts/ci/ci-lanes.mts` plans, runs and gates them.

- **Plan** (`ci-lanes.mts plan`) selects lanes by event, changed paths, reusable evidence when
  supplied, and optional scope scripts. With an unknown base, it plans every eligible lane.
  The PR coordinator uses the same native Node as range materialization to
  plan before tool setup. A split plan checks runner binding and delegates
  tool setup to the workers. Local PRs, retries and every matrix worker keep
  full preflight. Merge groups preflight before checking runtime-bound receipts.
  The evidence job loads preflight and its pinned sjq installer from the sparse
  checkout of the tested merge so it can avoid a second repository download.
  The planner still packs lanes into buckets, which the jobs below run in
  order. The reusable `lane-bucket.yml` workflow is no longer called by any
  workflow; only its tests and `actions:lint` read it.
  Release integration follows the runner fleet's delivery module and hosts file
  through the two CLI loaders used by the release candidates. Missing fixtures,
  new computed imports and other entry points keep the conservative fallback.
- **Jobs** in `hobo-ci.yml`:
  - `validate` ("Validate planned checks", or "Main integration" on `main`)
    plans with `scripts/ci/workflow.mts distribute`. It runs a focused plan
    itself, or outputs `groups` and `indexes` and stops.
  - `validate-parts` ("Validate group N") is a matrix with one worker per
    group on a 4-CPU relay. Each worker uploads `validation-part-N`. Its relay
    runs whenever `validate` succeeds with groups, even when `stack-top` was
    skipped, as it is for every pull request into `main`, merge group and push.
  - `validation-probe`, `validate-direct`, `direct-probe` and `validate-retry`
    form the recovery chain described under **Gate**.
  - `required-checks` is `PR impact gate`. When `validate` passed a focused
    plan on its own runner for a merge group or a same-repository PR, its
    last step has already posted the five required check names plus
    `PR impact gate` itself and set the `reported` output, so this job is
    skipped instead of waiting for a second hosted runner to do four
    seconds of work; GitHub counts a job skipped by its `if` as passing.
    That saves a hosted-runner wait of about 55 seconds at the median and
    up to 3 minutes, measured on 2026-12-17. The reporting step is
    `continue-on-error`, so a failed post leaves `reported` unset and this
    job still runs. In every other case it runs: for split
    same-repository PRs whose workers did not record their own evidence,
    it first checks every `validation-part-*` result against the plan and
    records the tested tree, and it reports failure whenever validation
    failed.
  - `lint-cache-seed` ("Main build cache") runs on pushes to `main` only.

  The four validation jobs share one step list, so a step change reaches all
  of them.
- **Fabric** routes the `Validate planned checks` job through RelayRunner.
  The job checks out full history, plans lanes from the tested tree, and runs focused plans
  in that checkout. Only the planner looks up queue evidence. When the work left
  after verification is still broad, it distributes the original plan. Each
  worker installs for its full assignment, then independently verifies partial
  evidence against its own runtime and the whole plan before taking credit.
  A worker without matching evidence executes its full assignment. A focused
  remainder stays local. When the two pricing shards run independently of
  one PR gate worker, each worker checks its revision and its exact results.
  The gate worker records only its own checkpoint. The required gate waits
  for all matrix entries. A failed or cancelled collector still fails the gate.
  The queue accepts artifacts only from successful runs. Shared assignments, additional groups and unknown lanes keep the
  collector. On those same-repository PRs the evidence relay runs alongside
  the workers. The read-only collector waits for every group to
  succeed before downloading and checking receipts. Its sparse checkout includes
  the mise lock sidecars and the CI provider source used to size job memory.
  For pricing plans without workspace tests and plans with six workspace
  shards, compare the local and distributed estimates. The estimate runs two
  workspace shards at a time at 115 seconds each. On 2026-12-17 one runner
  took 102 seconds for two shards and 356–529 seconds for five to seven.
  Budget 75 seconds for local setup and reporting and 156 seconds for
  distributed execution. For independent workers the forecast deducts 34
  seconds for the avoided join based on runs 49323167688 and 49329518428.
  Require at least 20 seconds of projected savings. Plans without workspace
  tests claim no shared workspace coverage.
  Before it splits any plan, the planner reads its own queue wait from the
  run's jobs API. It adds 120 seconds plus four times that wait, up to 900
  seconds, to the distributed estimate. It runs the plan itself unless the
  split still saves 20 seconds. Across 36 split runs on 2026-12-17 the slowest
  group waited 2–863 seconds, and this forecast missed by a median of 126
  seconds. If the planner cannot read its wait, it keeps the split.
  A pull-request planner first counts queued and running merge-group runs
  (`actions/runs?event=merge_group`). While any exist, or the count cannot be
  read, it runs the plan itself and leaves `validate-parts` empty, so a pull
  request holds one runner and merge groups do not queue behind its groups.
  Merge-group plans split as before. Over the 24 hours to 2026-12-17 19:45Z
  every Fabric validation job ran on `ubuntu-latest`, capped at 20
  concurrent jobs; pull requests held 107 of 152 runner-hours, 90 of them in
  `validate-parts`. Merge-group jobs waited a median 2 seconds while fewer
  than five pull-request jobs ran and 197 seconds (maximum 1,129) once 15 or
  more did.
  For four, six or eight workspace shards distributed across RelayRunner
  workers, each worker builds and tests a pair. CLI subsets use the same
  per-file weights for shard count and balancing. For expensive CLI suites
  on paired runners, the planner compares four, six and eight slices using
  four test slots per runner, eight seconds per extra process and a minimum
  improvement of ten seconds. The estimate includes competing commands.
  A single local batch retains the original cap. Other lanes run in
  independent groups. With both pricing shards selected, the emulators share
  the affected-package worker on four- and six-shard plans that have one. Two such
  runs spent 222 seconds on pricing and emulators together and 17–23 seconds
  on affected checks. On eight-shard plans with both pricing shards, AWS
  uses the affected-package worker and Cloudflare stays with pricing.
  If no affected-package worker exists, AWS gets its own group, joined
  by Cloudflare on four- and six-shard plans. Each group uses an isolated checkout.
  In four eight-shard
  runs the emulator and pricing checks together took 102–120 seconds, while
  live databases, validation and the remaining checks took 159–213 seconds.
  With both heavy checks present, the pricing worker takes the production
  build and single release integration shard (21–25 seconds combined).
  On six- and eight-shard plans without pricing lanes, the affected-package
  worker and the live-database worker are packed by measured lane time
  (`measuredLaneSeconds` in `scripts/ci/validation-pool.mts`): live databases
  run alone, and validation, builds, release integration and the lock and
  secret checks join the affected checks. In 39 six-shard runs the shared
  live-database worker was the slowest group every time (median 291 seconds
  against 186 for the slowest workspace pair). A residual lane with no
  measured time leaves both groups as planned.
  Plans with affected checks keep the same worker count. Rivet retains its own worker. When both pricing lanes accompany a smaller workspace
  batch, the batch stays together and each pricing lane runs independently.
  A single workspace shard with AWS and no pricing pair can run alongside
  emulators and other checks when the estimated saving after dispatch is at
  least 20 seconds. With live data, the workspace also handles the affected
  checks, production build and one release integration shard.
  Otherwise a single workspace shard shares the checks runner unless live databases
  are needed. Keep workspace work first so dependent checks can reuse its results.
  A change to the release-only dependency recovery action alone does not
  select live databases. Shared dependency setup and data changes still do.
  Root type checking follows test imports into the CLI and CI applications.
  Its Turbo dependencies build the public core and SDK declarations so a
  fresh checkout checks the same imports as a previously built checkout.
  An isolated change to that task's build dependencies does not select
  AWS or Cloudflare emulators on a PR. Other Turbo edits and any matching
  provider inputs still select those lanes.
  A trusted PR with shared assignments joins results from all groups and
  requires proof for every suite assigned elsewhere. Its required gate checks
  both worker success and the combined evidence. A runtime mismatch disables checkpoint reuse.
  Workspace suites count from any group, mixed or workspace-only, when that
  group's workspace-tests lanes passed; a failed or missing workspace lane
  gives no credit, so a planned suite that never ran still fails verification.
  Forks and merge groups run without cross-worker test credit. The checkout keeps complete commit and tree
  history. PR and queue jobs fetch current files and materialize both sides of
  every change, including intermediate commits and deletions, before planning.
  Each worker checks its group against the reconstructed plan for both installation
  and execution. A dedicated Rivet worker includes its Turbo test build dependencies.
  Filtered installs include the training and runtime link prerequisites so the
  preparation hook can finish without a second install. A group of
  workspace test shards installs the packages for its own shards. If any of
  those shards needs the complete lockfile, the group installs everything. The
  data-live group installs its seven data and broker packages and their
  dependencies: 47 of 226 projects on 2026-12-17. A full install there took
  40–48 seconds; the 64-project pricing install took 20–26 seconds. The
  pr-affected group installs `@hobo/ci-dagger`, the affected packages and the
  packages their Turbo tasks build first, 55–62 of 226 projects on sampled PRs;
  a whole-workspace affected plan keeps the full install. Unrecognized install
  requirements retain the full workspace install. The registered MCP launcher
  compares the installed lockfile to the repository lockfile, so its cold-start
  test needs a complete install. Cold PR pricing runs use the push lane's
  build graph to verify generation and compile once. Up to two Turbo test
  tasks share the worker budget when all predecessors are builds. Test-only
  results are uncached. A cache hit, missing cache status or another kind of
  predecessor keeps Turbo in charge with concurrency one for both integration
  prerequisites and validation. Alchemy-only changes retain native affected
  selection. The pricing integration build prepares the
  SQLite test providers before running conformance without Turbo prerequisites.
  When the merge-group tree equals its base, Fabric skips the diff-driven workspace,
  scripts, model and integration lanes and retains action-lock, runner, CI and plugin checks.
  Before restoring dependencies, the queue checks the successful PR's evidence against
  the queue base, tree, runtime and CI policy. A v3 checkpoint can cover the affected
  checks for an app, package or example change, including accompanying
  Markdown under docs when the plan remains affected-only. It also covers private
  `.test.ts` files in control-plane-integration, provider-conformance,
  provider-planning, rivet-composition and service-emulators. Other changes in
  `tools/` still require fresh impact validation. Older receipts cover matching
  test shards. Missing or inconsistent evidence leaves the affected checks in place.
  The plugin is always validated against the queue commit. When promotion follows
  a successful plugin build in the same job, it uses the built CLI and bundle
  for the MCP smoke test. Missing outputs keep the prerequisite build.
  When only plugin validation,
  action-lock and secret scanning remain, dependency-layer misses install the plugin
  build's workspace closure. An unchanged merge-group tree alone does not select that
  closure: other selected lanes still need their own dependencies. Hosted runners first try a dedicated pnpm store seeded
  on main after lockfile changes, then fall back to the general store.
  On an unmounted self-hosted worker, same-repository PRs and merge groups try a
  compact pnpm v10 store from main after a layer miss. The key requires an exact
  lockfile, OS and architecture match. Mounted layers must match both the
  checkout and the payload marker before replacing workspace links.
  The fleet prewarm requests Linux through RelayRunner
  on changes to the lockfile or seed implementation. Routing can still choose
  another provider. An unmounted worker copies complete packages up to 1 MiB
  from an isolated fetch of the lockfile and its local patches. A repeat
  manual dispatch on main exercises the saved store. A miss or restore failure
  leaves the frozen install in place. Prewarm runs on main also request a
  GitHub-hosted runner through RelayRunner. It publishes in the cache used by
  hosted pricing and provider jobs, independently of the fleet worker.
  The pnpm store action's prewarm mode checks the exact compact key on a
  GitHub-hosted runner on main. A hit skips both the download and the fetch.
  A miss stages complete packages from an isolated frozen fetch with scripts
  disabled. This mode never reads or saves the full store.
  Pricing suites and provider checks probe the dependency layer before downloading
  a store. On unmounted GitHub-hosted and self-hosted workers they try the compact
  seed first and keep the full store as a fallback when the seed is missing or
  unreadable. Provider checks fall back to the pricing suite's Turbo archive on a Fabric miss.
  Install logs report actual pnpm reuse and downloads separately from layer matches.
  All verification installs bound fetch concurrency. Plugin-only installs use symlinked executables.
  It runs workspace preparation and resolves native binaries from the lockfile's platform
  packages. Dependency lifecycle hooks continue to run on full installs.
  Effect diagnostics use their own tool workspace, so their native compiler is installed
  by the full development install and stays outside the plugin build closure.
  Protobuf generation resolves Buf from the schema tooling workspace.
  Without a local Turbo archive or a configured remote tier, the plugin lane compiles that
  closure in one pass with the workspace compiler driver before validating the relay's
  generated sources, bundling and validating the plugin. The Vercel deployment CLI
  is installed separately by the full workspace install.
  The architecture guard classifies private manifests under `tools/` that declare
  only development dependencies as tooling when the workspace contains no code.
  The pinned version toolchain is prepared alongside that build and must pass before
  bundle validation. Runner and Fabric contract verification runs on demand.
  Fabric restores its job or partition archive without probing for a whole-workspace
  build archive. A preferred archive match, including a prefix match from an earlier
  commit, avoids a second fallback download. Pricing saves a suite archive only
  after a successful run with new cache files identified by Turbo run summaries.
  Same-repository hosted runs can restore main's pnpm store before installing dependencies.
  An unreadable base keeps the full fallback. The manual scripts-test lane checks
  the current Fabric workflow alongside the standalone workflows. A single-runner
  validation posts the required check names itself; otherwise a second job,
  `PR impact gate`, publishes them from the validation results. Either way the
  five alias contexts the `main` ruleset still requires are posted.
  Pull-request validation has a 90-minute limit so broad changes can finish all selected lanes;
  merge-group validation has a 40-minute job timeout within the `main` ruleset's 45-minute status
  check timeout, leaving time to publish the required checks. The queue deadline bounds each merge
  group, including runner allocation and reporting. GitHub can rebuild a group when the queue's
  order or inputs change. The status check timeout applies to each group, while the PR's displayed
  queue age includes the time spent across those rebuilds. Runs 48128680996 and 48129601262 reached
  the previous PR limit while still testing.
  The longer PR budget does not extend individual lane timeouts or remove any selected checks.
  Update the Actions lock when the workflow adds or removes an external action.
  Agent and queue-relay Git subprocesses clear inherited Git repository and index locations
  before operating on their own workspaces, including when invoked from a Git hook.

- **Estimates**: a lane's `seconds` is what its work took in the job it replaced, less that job's
  checkout, preflight, store restore and install, at the 75th percentile of recent successful runs,
  and its `notes` name the runs; a lane whose old job never did its work in those runs keeps an
  estimate. A sharded lane's `seconds` is one shard's. A lane whose work alone passes the
  budget is split rather than trimmed: `state-machine-verification` runs three shards of the sorted
  skills, `pricing-gate` has a pricing integration shard and an Alchemy Rivet provider shard
  (the integration shard builds `@hobo/economics-broker` and its dependencies before the root
  Alchemy integration test, even when an affected-only run builds nothing else),
  and `pricing-models` two halves of its model list. Each pricing-model shard runs
  its assigned checkers concurrently, divides its worker budget by the number of
  shards, uses the pinned model checker, and gives each checker its own scratch
  directory. The worker pool passes checker paths as arguments and suppresses
  empty batches. A failing checker fails the shard after the pool finishes.
- **Run** (`ci-lanes.mts run --lanes=a,b:0`): the validating job (`validate`, a
  `validate-parts` worker or a recovery job) checks out, runs preflight (tools are
  the union the lanes ask for), restores the Turbo cache and installs once. Hosted bootstrap
  installs scoped tools such as Z3 only when requested. It then runs its lanes:
  non-Turbo lanes concurrently, starting with the longest estimates, and `turbo: true` lanes one at
  a time in plan order. Fabric builds release integration dependencies once and lets Vitest schedule
  both integration projects within the runner's worker budget. Each lane gets private `LANE_TMP`
  and `LANE_ARTIFACTS`; `pricing-models` uses `scripts/lib/model-check.mts` with a separate temporary
  directory for each checker. Exit 78 means "not needed for this diff". The runner sets its
  exit status and lets Node flush standard output, so a long failing lane's whole log reaches the
  job log instead of being cut off at the pipe buffer; `scripts/test/ci-lanes-output.test.ts`
  pipes a 20,000-line failing lane through the runner and checks its last line and error annotation.
  The AWS emulator runner sends both KMS and Batch scenarios to its Moto instance; official-only
  mode skips those Moto-backed scenarios.
- **Gate** (the required `PR impact gate`) reports the validation result under the
  required check names. RelayRunner chooses Linux capacity on the first attempt.
  A GitHub-hosted probe inspects failures in routing, planning, validation groups
  and evidence collection. A rejected runner setup, empty job or disconnected
  worker can trigger a complete replay. A failed check prevents that replay.
  Fabric reads the provider list and routing code from trusted main. It can try
  one other eligible provider directly, excluding the failed provider across
  machine sizes. Fork PRs skip this direct attempt. A merge group's direct
  attempt has a reliability tier: it takes only a provider whose health,
  measured from the live job queue, reaches `runnerRouting.mergeGroup.minPoolHealth`
  in `.hobo/ci.json` (committed `healthy`, so a quiet, degraded or merely
  ledger-vouched provider is skipped). Pull requests keep every provider. If
  capacity is unknown, no provider qualifies or the direct worker fails to
  start, GitHub runs the same validation steps on Ubuntu. Full workflow reruns use GitHub directly.
  The queue reaper and CI health monitor run independently on GitHub.
  The reporting job also runs on GitHub, uses no repository code, and mirrors
  the gate under `CI runner image (mise oci)`, `CI fabric contract guard`,
  `Secret scan`, `artifact signing and install verification` and the legacy
  developer cold-loop context. On a pull request its `!cancelled()` guard
  releases the concurrency group when a newer push cancels the run. A merge
  group runs it with `always()`, so a cancelled group reports failure instead
  of leaving the queue waiting for checks that never come.
  A relay that needs another job starts its `if` with `!cancelled()` and
  checks that job's result. Without the guard, a skipped ancestor such as
  `stack-top` on a pull request into `main` skips the relay and its job, so a
  split validation never runs its groups. `actions:lint` enforces this.

Fabric flattens the planned buckets for PRs and merge groups and executes the
selected lanes in the validation checkout. The standalone actions lock, pricing and release workflows keep
their push, tag, schedule or dispatch triggers as applicable.

Changes to the CLI CD, fleet, JSON and remote broker test fixtures select
their importing tests through the dependency walker. Deleted fixtures and
unclassified helpers still select the owning package. Changes to CLI source
retain full package coverage.

CLI, CD core, commands, codegen and Alchemy Rivet use Vitest file shards when
their estimated runtime warrants it. Each shard receives a distinct `--shard`
index. Each index receives the same selected file list. CLI, commands and
Alchemy Rivet balance files using checked-in durations. Codegen uses Vitest's
default partition. With the current estimates commands and codegen each
receive two shards. The application build suite runs once. All five tasks
share the existing worker pool. At four workers the fifth task waits for a
slot, which must be counted in the critical path.

The native Turbo shard tests build a temporary workspace with its own package
names. They select Turbo inside that workspace even when the parent runner
uses the cold batch build for HoBo.

Workspace source checks use the pinned TSRS compiler. Additional contract and
framework checks retain their own commands. For a changed Vitest file under
`test/`, the planner can select that file and its readers when the compiler
only includes `src`, the package does not expose its tests, and the test
command has no custom lifecycle or positional filters. Deleted files,
unreadable inputs, custom commands and changes to shared build configuration
retain broader coverage. The planner keeps separate search results for
dependency checks and checks for direct readers outside the package graph.

Verification uses the install requirements declared by each selected project
check alongside the test graph. Site type checking includes the schema tools.
CLI build and plugin bundle checks include the CLI dependencies. An unknown
command or missing workspace falls back to a full frozen install.

The scheduler uses per-file weights for subsets in
`scripts/ci/commands-shard-seconds.json` and `scripts/ci/codegen-shard-seconds.json`.
These sum passing case times by file from local, single-worker runs with the
Vitest cache disabled. Unmeasured files and files under half a second use a
0.2 second estimate. Package tests with custom commands remain unsplit.
After a successful shared workspace build, available workers take the longest
estimated test commands first across the planned shards. Each command has its
own scratch directory and retains its shard's identity in the logs.
The native shard tests use a fresh Turbo cache per fixture so an earlier run
cannot supply the build that the test counts.
One logical shard can contain independent commands from several packages.
It uses the same bounded worker pool. Shard counts alone do not measure speed.
The batch reads one Turbo graph for the union of selected packages. Each shard
keeps its own file filters. An incomplete graph or a dependency on another test
task sends the batch back to the ordinary planner.

The workspace planner and test workers invoke the installed Turbo binary
directly when available. Install-free planning retains the mise invocation.
The worker records the executable and arguments for each test in
`workspace-timings.jsonl`. In a shared batch, only tests that reach the WASM
or local runtime or the CLI through the build graph need Wasmtime prewarming.
Tests without a known build keep the normal setup. A configured Wasmtime
binary takes precedence.

The distributed validation matrix and main pricing suites request at least
four CPUs through RelayRunner. This request does not determine the memory
limit. Preflight still caps Vitest and Turbo using the actual runner capacity.
Short routes, planning, evidence and reporting keep the default runner size.

The standalone pricing gate installs each matrix suite with its Turbo test
prerequisites, integration builds, Wasmtime setup and workspace preparation tools.
The pricing boundary check also reads YAML through the GitHub Actions workspace.
An unknown filter or unreadable graph selects a full frozen install.

On PRs, pricing shard 1 runs the complete Alchemy Rivet provider suite.
The pricing lane uses up to four Vitest partitions within the preflight worker
budget. The duration weights come from the local 86-file suite. Recheck the
largest partition after adding live fixtures. An unmeasured file defaults to 0.2s.
A passing result from that shard in the same validation job lets the workspace batch
reuse provider tests. The separate `tools/rivet-composition` workspace owns the live
matrix and the generated WebAssembly probe. The impact planner selects these and
the runtime Rivet package independently. Other consumers keep their prerequisite
builds. Merge groups never use the PR-only signal. Main-branch pricing includes
both the provider and composition suites. Before fetching dependencies, each
matrix member checks the full push diff. A change confined to unrelated CLI
sources or descriptive package metadata can skip these suites only if the
workspace graph proves disconnection from every pricing root, including
composition. Manual dispatch, uncertain diffs and dependency changes run them.

Promotion keeps root typechecking for orchestration-only edits. Changes to the
CI planner, workflow dispatcher, validation pool, lane checkpoints and manual
verification tests alone do not require the root product test suite. Local
checks still cover these edits and mixed product edits retain product tests.
Run `scripts-tests` in the manual verification workflow to check the dependency
image publisher, its permissions, and its relay and cache policies.
Changes to the publisher still select the provider tests that read its deployment
files. Editing the image build script also selects the full provider suite.

The private workspaces `tools/control-plane-integration`, `tools/provider-planning`,
`tools/provider-conformance` and `tools/service-emulators` declare test dependencies
separately. Only the service emulator needs the GitHub relay and its Alchemy build.
Single-provider client tests belong in the provider package. CLI tests own
command behavior, process boundaries and CLI integration.
The CLI topology integration tests reuse Node bytecode across subprocesses
while giving each test its own project and home directory.

The PR release contract checks each selected OCI image against its live contract
using the pinned runtime or carrier base. The SDK, CLI and MCP use a dedicated
shard so the build can reuse their prerequisite candidates. The runner-image
lane controls when the CI worker image itself needs verification.
The assembler tries the archive format that matches Docker's image store first
and verifies the loaded image identity.
SDK artifact staging owns the shared SDK build before packing and verification.

The Rivet provider
tests share the Turbo prerequisites and type checks before running in up to
three duration-balanced Vitest processes. Each process keeps one Vitest worker
and its own temporary state directory.

A lane script must not repeat checkout, preflight, Turbo cache, pnpm store or install, must not
touch git state or `$GITHUB_OUTPUT`/`$GITHUB_ENV`, and must keep its own scope check.

Use the `scripts-tests` suite in [HoBo manual verification](../../.github/workflows/verification.yml)
to run repository script tests, developer-environment tests, and skill mirror
checks. The suite builds the workspace dependencies those tests import and
shares Node's compiled bytecode across subprocesses. `scripts/ci/scripts-test-selection.mts`
still selects the script tests a local change reaches: a changed test, every test
that imports a changed file directly or transitively, and every test that names a
changed file. Shared test infrastructure, `scripts/test/`, and an untraced
`.github/` path select the whole suite. The static release contract tests
(`RELEASE_CONTRACT_TESTS`) stay with that selection.

Integration checks changed shell syntax and the scoped npm manifest. The
release train builds and inspects the actual OCI layouts before handoff and
verifies the installable CLI candidate. Docker runs when the release train
builds the layouts it will publish. Each candidate must pass inspection before
handoff. The site validates the assembled distribution before publishing it.
The `ci-guard` and `release-oci-live` manual suites inspect the workflow
definitions and a local OCI release candidate. The 12 GiB disk guard applies
on self-hosted workers.

The changed-file Oxlint check batches up to 2,000 misses per process. For the
34 changed sources in that run it starts one single-threaded Oxlint process
and loads the JS plugins once. The full-repository lint keeps its parallel
shards and both entry points enforce the same anti-slop rules.

## Pricing and provider integration

AWS Yard declares the contract harness as a development dependency so component subprocesses can resolve the TypeScript source loader in an isolated pnpm install.

The AWS and Cloudflare lanes finish their builds before starting tests. They
use the workspace build limit (one task per available CPU, reserving 768 MiB
and budgeting 1 GiB per task) or an explicit `HOBO_TURBO_BUILD_CONCURRENCY`.
The test worker limit still applies when Vitest starts. Merge-group smoke
and CLI release builds use that same build budget. The offline realize proof
and candidate integration tests use the workspace compiler with generated-code
verification when the planner requests a cold batch build. The CLI release uses
Turbo's build graph for both compilation and packaging. If the runner's
dependency layer misses, this job installs the root tools and the CLI dependency
closure from the frozen lockfile. Other release jobs keep the full fallback.
On a cold build it runs external packages with their declared compilers and
batches the workspace projects through TSRS with generated-code verification.
When internal build results are available Turbo restores them and rebuilds misses.

On a cold PR or merge-group worker, root tests and type checking read their own
Turbo task graphs. When all internal builds miss, Turbo runs or restores
external leaf builds with their native compilers and TSRS rechecks internal
projects with the plugin build's incremental TSRS state. The root check itself
always runs uncached on this path. An internal hit or unsupported graph keeps
the full Turbo command. When both are selected, the type check runs first
so the two builds cannot overwrite each other’s TSRS solution file.
The cold Dagger and artifact verification prerequisites
use the same incremental builder so they do not depend on the root check
populating Turbo's archive cache. Warm workers keep their existing cache path.

The AWS emulator lane verifies the pinned package digest on the runner and again
inside a network-isolated staging container. It extracts into a run-owned Docker
volume that the emulator mounts read-only. Shared-filesystem callers may instead
mount the verified executable read-only. Emulator test files run in up to four
workers with a separate Alchemy profile per file. The runner's memory cap can lower the worker count.
After verifying the archive, the runner starts Moto while staging the official
emulator. It waits for both before testing and drains startup before cleanup.
The emulator-only Vitest configuration schedules the real minute-bound
delivery and mapped-resource suites first. The default order applies to
other files. Up to two independent cases can overlap under the worker cap. Cases
that reuse storage or queue state still run in sequence.
The pricing and dispatcher package suites collect their Pact consumer cases.
Cloudflare has a separate workerd lane and main workflow. They typecheck the
storage bindings and exercise the Cloudflare catalog, R2, KV and D1 without starting either AWS emulator.
The D1 initialization timeout test holds a real workerd request until it is
released, then reuses its completed result when checking that initialization
can resume. The broker's generated quote-approval test runs 100 cases with a
60-second limit to allow for loaded CI workers.
The AWS and Cloudflare suites both select changes to SigV4, which signs AWS and R2 requests.
The R2 adapter selects Cloudflare. The CD S3 artifact-store package runs its own workspace tests.
Provider-owned changes select their own suite. Shared pricing, runtime and
workspace inputs select both. Each provider workflow calls its PR lane script.

## Promotion stages

The CLI release bundle records the Git revision and sorted build outputs.
Archive timestamps use the Unix epoch so rebuilding the same files with the
same permissions on another runner preserves the bundle digest.

| Environment or decision | Automatic work | Separate cadence or manual work |
| --- | --- | --- |
| Integration on a ready PR or merge group | Fabric plans affected workspace, CLI behavior, dependency, consumer, action pin, trust and secret checks. The aggregate reporter preserves the required contexts. A failed validation can trigger the recovery probe. | Developer bootstraps, CI parity, formal models, mutation sweeps and forced cold Pages builds run on request. |
| Integrated main | Fabric checks the push, Actions lock verifies changed action pins, pricing and fleet integration check their affected paths. The dependency-image publisher and store prewarm maintain CI inputs. | Pricing and provider emulator jobs ignore edits confined to proof models, checker drivers or the scorecard. Product source, CUE contracts and mixed diffs retain product validation. The live data tests follow the database test inputs, their dependency graph, and shared runner tools. |
| Release candidate and stable | The HoBo train qualifies the daily revision or authorized release, inspects image layouts, publishes digests, attests and promotes. Pages checks WIT inputs and the site at rollout. Pricing packs, installs and verifies its tagged tarball. The ts-autocode release checks its npm contents. | Integrating a pinned ts-autocode dependency checks the consumer surface. Pricing packaging, live OCI and the full CLI pnpm-deploy rehearsal are available on demand. The release CLI bundles its SDK overlay. Integration exercises the tarball overlay and verifies a consumer import. |
| Operations and evidence | CI health and fleet probes, queue recovery, PR supersession, the provider ledger, scheduled examples and nightly fuzzing follow their own triggers. | App credentials, hosting and Vercel evidence, fleet scorecards and runner acceptance have manual entries. Reusable lane and relay workflows run on their caller's event. |

The Rivet topic claim's protobuf records strings. Its package-local CUE definition
restricts topic kinds, digest syntax and actor identity. These checks apply at
validation. Alchemy also checks registry identity and the source fence against
the current binding. A copied binding, revoked authority or stale digest is a
reachable external input and belongs in the boundary tests. Within a validated
state, enumerate the alternatives its type and contract admit.

Changes to the pricing README and the AWS Yard budget emulator test reach the
changed test and workspace tests or configurations that read those files.
These inputs are outside the packages' exported builds. Missing or unreadable
inputs, test support changes, and package source changes retain broader scope.
An all-subset serial plan restores or builds its Turbo prerequisites once
before running the selected tests. Subset execution bypasses the whole-suite
test-result cache.

A promotion diff that only edits manual fixtures under the root scripts and
test directories still checks root types. Root implementation, product-test,
and shared configuration changes retain both the root suite and typecheck.

The root, pricing test, and AWS Yard test typechecks use the same pinned
compiler as the workspace builds. They retain their project files, file lists,
and no-emit settings, with the compiler's compatibility mode defaults.

Pull requests and merge groups gate integration on affected product behavior,
builds, types, consumer contracts, pinned action integrity, action policy, and secret scanning.
The signed-artifact contract also runs for affected pull requests and merge
groups; the OCI release workflow creates provenance and SBOM attestations.
`test/actions-policy.test.ts` checks that pull-request and merge-group validation
assert the CI fabric contract against the checked-out workflows and lanes.
The manual suite also runs the guard package tests and jactionlint.
Verified evidence can satisfy a repeated check when its inputs still match.
The cold developer loop, CI and release harness tests, runner-image and
dependency-image verification, simulations, formal models, and mutation sweeps
run on demand. The `ci-deps-image` lane accepts only `workflow_dispatch`; pull
requests and merge groups leave it unplanned, and the manual verification
workflow runs it. The `main` ruleset still requires all six check names.
The reporting job posts the five alias contexts with the same conclusion as
`PR impact gate`, including the legacy cold-loop name, because those checks
no longer run as their own jobs.
Use [HoBo manual verification](../../.github/workflows/verification.yml)
on `main` to dispatch an individual suite. The workflow reads the lane's tool
and dependency requirements before setup. The CI fabric contract and its private workspace tests run on demand. Site, CLI, and Relay typechecks are
also available there, or locally as `mise run site:typecheck`,
`mise run cli:typecheck`, and `mise run relay:typecheck`. The project task
files under `.mise/tasks/` delegate to Turbo and the package scripts. Mise
discovers these files automatically. Adding an orchestration task leaves the
root toolchain inputs intact, so workspace test selection stays impact-scoped. The site uses Astro. The CLI uses TSRS for its build and source type check,
then TypeScript for declaration checks. Relay generates its assets before its
TSRS build and Vitest tests and uses TypeScript for its separate check config.

Fabric invokes `mise run ci:verify` for the PR and merge-group events. The same
planner selects impact-scoped tests and the same executor batches workspace
shards around one prerequisite build. Before packages compile, the boundary
scan loads the kernel JSON helpers from source so clean and previously built
workspaces check the same source. The production package gate reuses the
affected Turbo build graph on package-scoped PRs. Changes to sibling pins or
workspace-wide inputs still run the full production build. Merge groups with
workspace-wide inputs qualify product checks through `mise run ci:check-wide`. The PR impact gate
owns the ts-autocode consumer checks whenever pins or consumer inputs change.

Run skill typechecking and the full scripts harness during local development
or manual verification. Neither is a product promotion prerequisite. A clean
local skills check needs the public core declarations built first.

Pull request CI runs once per stack, on its top layer. For a ready pull request
into a branch other than `main`, the `stack-top` job looks for an open pull
request based on its head branch. When one exists, validation and the PR impact
gate skip that layer. The top layer plans, scans and checks from its merge base
with `main` (`PR_STACK_BASE`), so the lanes cover every layer's changes, and the
`release-contract` shell lint diffs against `${PR_STACK_BASE:-HEAD^1}`
(the tested merge revision outside a stack). The
gate reports the required check names on the top layer's head. Lower layers are
validated locally. `lint:pr-scope` is the exception: it checks only the top layer's own diff
against its parent (`PR_BASE_SHA`), since each layer of a stack changes one
workspace package and the stack as a whole spans several. Deletions count the
same way as edits at each layer: a stack whose layers each delete files in a
different package fails when checked as a whole stack against `main`, passes
as a top layer whose own deletions stay in one package, and fails again once
the top layer also deletes in a second package
(`scripts/test/pr-scope.test.ts`). A pull request into `main` always validates as before. Because `stack-top` is skipped there, every job after another in
`hobo-ci.yml` names its status condition (`!cancelled()` or another status
function): GitHub skips a job whose implicit `success()` sees a skipped
ancestor, which once skipped every split validation group and failed the gate. The merge-group lookup below reuses only runs of pull
requests based on `main`, so a stack top's evidence is never reused.

On every other run `stack-top` is skipped. GitHub skips a job whose `needs`
chain holds a skipped job unless its `if` uses a status function, so each job
that depends on another in `hobo-ci.yml` starts its `if` with `!cancelled()`.

For a matching queue tree, the trusted lookup checks the successful PR run, both
parents of its tested commit and the exact queue base. A complete checkpoint
binds that commit, tree and base to the runtime. Linux self-hosted runners
fingerprint the OS release and installed Debian packages. Missing or different
evidence, changed CI policy or a wider workspace plan keeps fresh validation.
The hosted installer and the RelayRunner dependency-layer fallback verify the
same evidence before selecting dependencies. The execution step verifies it
again against the original plan. The installer still includes dependencies for
every outstanding lane. Secret scanning, action pin verification and impact
validation still run.
A single main advance confined to an existing AWS, Cloudflare or GitOps
provider README or Vitest config can preserve the affected-check result for
the same file types in a different provider. Both diffs must be regular
file modifications. In a temporary Git index, undoing the advance must
reconstruct the exact tested tree. The receipt must match the original
base, tested commit, runtime and policy. The queue still validates the
plugin and reruns every planned workspace and integration lane.
Content-only edits to the provider setup and cache actions or the provider
push probe can retain shared test receipts when the trusted workflow and
action callers are confined to the provider path. They do not qualify for
the promotion checkpoint. The non-executable CI README also preserves the
match, as does `scripts/ci/lanes/pricing-models.sh` when
the trusted lane definition lists only manual dispatch. The comparison rejects
renames, additions, deletions, file mode changes and edits to the lane definition.
This check only establishes eligibility. It cannot replace a matching PR receipt.

Commands, app-build and codegen own their private test files. Editing a test selects
that file and tests that directly read it. Production inputs, missing files
and changes to unknown helpers retain broader coverage. The six shared cloud
and resolver helpers in the conformance test directory select their readers
when the workspace builds only source and keeps tests private. For changes confined
to these helpers, the boundary checker's package inventory, comparisons and
canonical edges identify workspaces even when an edge spans several lines.
Other uses of the same directory string
still select the reader. Dependent
workspaces still check computed imports, directory reads, configuration
and transitive references. An edit to a CLI
adapter does not require the independent codegen suite.

For changes that reach commands or codegen only through development dependencies,
the planner follows imports and retains computed imports and registered runtime
fixtures for the owning package. When the registry changes, both versions
contribute tests. Missing evidence or production dependency changes retain the
full affected suite. A subset uses at most one shard per selected file.

Workspace selection follows direct readers of provider test files and the shared
Rivet messaging fixtures. For changes confined to those inputs, the workspace
suite owns those tests and each cloud provider retains its own emulator checks.
Missing inputs, production changes or no workspace coverage keep the normal lanes.

Other local verification commands include the following.

- `pnpm run verify:state-machines` for model checks and `pnpm run verify:state-machines:tlc` for differential checking.
- `pnpm run test:scripts --manual` and `pnpm run test:root --manual` for the harness tests classified by the test runners.
- `pnpm run test:ci-parity` for the CI parity scenarios and `pnpm run test:mutation:cd` for Stryker.
- `pnpm --filter @hobo/cli run test:release-integration --project development-ceremony` for the operator ceremony and CLI documentation exercises.
- `HOBO_MANUAL_VERIFICATION=1 pnpm --filter @hobo/cd exec vitest run test/evals/owner-ceremony-smoke.eval.test.ts` for the CD owner exercise.


The npm and GHCR production workflow selects one main revision on its daily schedule. The train gate
shares one checkout and dependency installation for the release-range secret scan, product
root suite, version calculation and image selection. The candidate integration suite tests the same CLI build
that supplies the digest-verified promotion bundle. Package and image publication
wait for qualification in the same run. The independently scheduled site release
has its own freshness, artifact verification, and promotion gates. Main Fabric pushes scan the merged
range without installing the workspace or restoring Turbo.

Workspace model drivers select their direct product readers, while model execution stays
manual. Integration runs the candidate project once on the validation worker. The offline
candidate keeps isolated homes and SQLite setup. The development project retains Wasmtime
setup. Scripts test workers share Node bytecode within each validation job.
Workspace shard batches share one prerequisite build even with a single test worker.
Each remaining shard runs against those build outputs with isolated scratch space
and with Turbo test-result replay disabled. Suites that rebuild those outputs or
hash them as a source fence run exclusively after the concurrent shard commands.
The workspace checkpoint model and the
native Turbo shard fixture cover the build barrier and the worker limit.

The production MCP build consumes the verified CLI image layout. Its narrow
checkout includes the pinned `mise` installer version and lock sidecars so
fallback to a fresh hosted runner can complete preflight. The release sparse
checkout contract and `McpReleaseHandoff` model cover this dependency.

The impact lane builds the CLI dependency graph and agent skills in one Turbo
invocation when using the cache. It still bundles the plugin and checks it on
the candidate commit. Cold validation waits for release tooling before checking
the bundle.

## Validation runner recovery

For a pull request or merge group, CI asks RelayRunner for a fresh runner once
when GitHub reports that the validation job failed without starting any steps.
The retry runs the same validation steps on the same commit. A failed check,
cancelled job, or missing job record fails the gate unless validation succeeded.
`scripts/test/pr-batch-route.test.ts` pins the gate wiring for the retry and
`scripts/test/workflow-job-timeouts.test.ts` pins its shared timeout.

The dependency image recipe digest includes repository paths. When moving the
recipe, verify that the payload, install flags and bucket assignments are
unchanged before refreshing only the digest in `scripts/lib/deps-key.mts`.
