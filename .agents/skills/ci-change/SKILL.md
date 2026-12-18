---
name: ci-change
description: Use before changing HoBo's GitHub Actions workflows, CI lanes, runner routing, RelayRunner relays, caches or CI images, when a CI run is slow, queued, cancelled or red, and when landing a pull request. Covers where a new check goes, how lanes are sized and selected, which tests pin each workflow, how runners are chosen, how to read and fix a failed run, and how pull requests get to main. Applies to every agent harness.
---

# Changing CI and landing work

Every CI path has one wall-clock target of **under five minutes**. Start at the
triggering run's creation and finish at the last required result. Include
runner waits, setup, retries and downstream workflow handoffs. Count parallel
work once. This applies to PRs, merge groups, main, manual runs and each
scheduled release or promotion from its own trigger. Job timeouts bound failure
recovery. Measure the complete path to establish whether it met the target.

For cold single-worker runs aim for under five minutes, and for workspace tests
aim for under three. The 30x goal from the 19m 42s merge-group baseline is
39.4s. Preserve the checks required for each path.

## Local validation before every CI push

1. Fetch the current base. Record its SHA and the candidate tree. Reproduce the
   proposed merge in a disposable clean worktree with the pinned submodules
   initialized before a frozen install. Use the actual scoped install, tool
   versions and cold build with generated outputs absent. Never borrow another
   checkout's node_modules or count a warm cache as cold evidence.
2. Replay the selected owner commands and the full promotion diff with
   `pnpm agent:check -- --promotion --base=<base-sha>`. Use an external coverage
   flag only for a check you ran separately on that tree. Test changed image
   inputs from their archive and check the PR and merge-group selections.
   Run the actual lane entry points with their diff and environment. For the
   queue, use `lane_merge_group_plan` from `scripts/ci/lanes/lib/bases.sh`
   with the current base and no assumed checkpoint. A repo-wide result needs
   `CI=true mise run --skip-tools ci:check-wide` even after a green PR replay.
   This runs strict test dependency checks on the whole merged tree.
3. Run `HOBO_Z3="$(mise which z3)" bash scripts/checks/state-machine.sh .agents/skills/verify-ci-impact-gate`
   and affected owner models locally. Keep proofs, mutations and environment
   tests on manual dispatch only. Include a negative control for each newly
   observed failure before retrying. Record missing capabilities and remaining
   hosted risks explicitly. A failed or partial replay cannot establish parity.
4. Repeat invalidated checks after edits or a base change. Report the base,
   tree, commands, results, counterexamples, forecast and measured times.
   For host tuning require an authorized disposable VM, memory and durability
   bounds, and matched end-to-end trials with equivalent checks and outputs.
   A runner label or a file-write microbenchmark cannot establish these facts.

## 1. The jobs in `hobo-ci.yml`

Pull requests, merge groups and pushes to `main` run one workflow,
`hobo-ci.yml` ("HoBo CI Fabric"). Its jobs, in order:

- `stack-top` ("Stack position") runs on `ubuntu-latest` only for a ready
  pull request into a branch other than `main`. It reports `below=true` when
  an open pull request uses this one's head branch as its base; validation and
  the gate then skip, so a stack runs CI once, on its top layer.
  It is skipped on every other run, so every job with `needs` must start its
  `if` with `!cancelled()`; an implicit `success()` skips it.

- `validate` ("Validate planned checks"; "Main integration" on `main`) plans
  the lanes with `scripts/ci/workflow.mts distribute`. When the plan fits one
  runner it runs the lanes itself; otherwise it outputs `groups` and
  `indexes` and runs nothing else. A pull request never splits while a
  merge-group run is queued or running, so merge groups get the runners.
- `validate-parts` ("Validate group N") is a matrix over `indexes`, one runner
  per group, on a 4-CPU relay. Each part uploads `validation-part-N`.
- `lint-cache-seed` ("Main build cache") runs on pushes to `main` only and
  publishes the Biome and anti-slop lint cache.
- Recovery: `validation-probe` runs when a validation job or its relay fails.
  It retries only when every failure was a runner that never set up or
  dropped mid-job, and `scripts/ci/validation-fallback.mts` picks an
  independent provider from `main`'s routing scripts. For a merge group it
  only picks a pool whose measured health meets
  `runnerRouting.mergeGroup.minPoolHealth` (committed `healthy`).
  `validate-direct` ("Validate directly") runs on that provider. When no
  provider is free or in the tier, or
  `validate-direct` is interrupted the same way (`direct-probe`),
  `validate-retry` runs on `ubuntu-latest`. A
  manual re-run (attempt 2 or later) skips `relay-validate` and goes straight
  to `validate-retry`.
- `required-checks` ("PR impact gate") runs on `ubuntu-latest` for merge
  groups and ready pull requests. On a same-repository pull request that was
  split into groups, unless the parts already recorded their evidence
  (`worker-evidence`), it first downloads every `validation-part-*` artifact,
  checks the results against the plan and records the tested tree. Doing this
  in the gate saves a second runner wait after the last group. The gate
  passes when `validate-retry` or `validate-direct` succeeded, or `validate`
  did, together with every group and that evidence check. It posts that
  result under the five legacy required check names.
- When `validate` runs the whole plan itself and passes, its last step
  (`id: gate`, `continue-on-error`) posts success under `PR impact gate` and
  the five legacy names for merge groups and same-repository PRs, then sets
  the `reported` output. `required-checks` then skips
  (`needs.validate.outputs.reported != 'true'`), so a passing focused run
  needs no second runner; a failed post leaves `reported` unset and the gate
  job still runs. Both jobs share the `&report-gate` script. Only `validate`
  has `checks: write`; the other validation jobs use `&validation-permissions`.

`validate`, `validate-parts`, `validate-direct` and `validate-retry` share one
step list (`&validation-steps`), so a step change reaches all four.

## 2. A new or changed check is a lane, not a job

Pull-request and merge-group checks run only from `hobo-ci.yml`. Other workflows
keep push, tag, schedule and dispatch triggers. Read `docs/ci/lanes.md` first.

- Add `scripts/ci/lanes/<id>.sh` and `<id>.json`, and an optional
  `<id>.scope.sh`. The planner `scripts/ci/ci-lanes.mts` packs lanes first-fit
  into up to 16 buckets with a default packing target of 180 s of estimated
  lane work. Full eight-shard plans can distribute existing lanes across RelayRunner workers.
- `<id>.scope.sh` runs with Node and no `node_modules`. It exits 78 when the
  change does not need the lane, and may print `shards=[…]`.
- A lane script never repeats checkout, preflight, the turbo cache, the pnpm
  store or install, and never touches git state, `$GITHUB_OUTPUT` or
  `$GITHUB_ENV`. Each lane gets its own `LANE_TMP` and `LANE_ARTIFACTS`; temp
  files go there, never to a shared `/tmp` path that parallel lanes race on.
- Set `seconds` to the p75 of the replaced job's recent successful runs, minus
  checkout, preflight, store restore and install, read through the Actions API.
  Name those runs in `notes`.
- A lane whose own work passes 480 s is split into shards, never trimmed and
  never given a longer timeout. Reserve 120 seconds of the 300-second path for setup and reporting.
  Include work before and after validation when budgeting the complete path.
- Privileged lanes run inside the validation jobs, which hold `actions`,
  `contents`, `packages` and `pull-requests` read. Do not widen those
  permissions for one lane.
- Jobs after a relay use `!cancelled()`, not `always()`. Otherwise a cancelled
  run leaves the job queued on a relay label and blocks the concurrency group.
- Select work, do not run everything: scripts tests through
  `scripts/ci/scripts-test-selection.mts`, verify skills through
  `scripts/ci/state-machine-scope.mts`, workspaces through
  `scripts/ci/affected-lanes.mts`. A shared input (root `package.json`, the
  lockfile, `pnpm-workspace.yaml`, root tsconfig, `turbo.json`, `mise.toml`,
  lane files) is allowed to run everything; nothing else is.
- Never duplicate a check across workflows. #3588 removed a second copy of the
  release-integration shards on pull requests (five jobs).

## 3. Workflow edits: update the tests that pin them first

Before touching `.github/workflows/*` or `.github/actions/*`, `git grep` the
file name under `scripts/test/` and `test/` and run every test that reads it,
on the unmodified tree and on yours, so environment failures are not mistaken
for real ones. Known pins:

- `scripts/test/attested-jobs.test.ts` holds each locally attested job
  (`scripts/ci/attested-jobs.json`) to its `hobo-ci.yml` job step for step,
  and to the lanes that name it.
- `scripts/test/s0-checkout-cone.test.ts` pins the sparse checkout cone in
  `scripts/ci/checkout-cone.mts`, `.github/actions/hobo-checkout/action.yml`
  and `hobo-ci.yml`.
- `workflow-job-timeouts.test.ts` (`LONG_JOB_TIMEOUTS`),
  `release-integration-job.test.ts` (`LINUX_RELAY_INPUTS`),
  `merge-queue-reaper.test.ts`, `provider-ledger.test.ts`,
  `lint-actions-runner.test.ts`, `draft-pull-request-workflows.test.ts`,
  `merge-group-label-capture.test.ts`, `merge-group-gate.test.ts`,
  `deps-image-scope.test.ts`, `test/actions-policy.test.ts`.
- `pnpm run actions:lint` checks relay pairs, pinned `uses`, permissions,
  `deps-layer` steps and class labels.
- `actions-lock.yml` changes need `actions.lock` refreshed.

`docs:freshness` wants a documentation line beside code. For CI that is usually
`docs/ci/lanes.md` or `docs/ci/runner-order.md`.

## 4. Runners: describe needs, never providers

- Every job picks its runner through a `relay-<job>` job
  (`relayrunner/actions/.github/workflows/relay.yml`, pinned, `permissions:
  {}`) and `runs-on: needs.relay-<job>.outputs.runner`. Read
  https://relayrunner.dev/docs/get-started/overview before changing a relay.
- An ordinary job runs with
  `if: ${{ !cancelled() && needs.relay-X.result == 'success' }}`.
- A job that needs a job with an `if` (directly or through others) uses
  `!cancelled()` or `always()`. GitHub otherwise adds `success()`, which is
  false when any job up its `needs` chain was skipped, so a skipped
  `stack-top` would skip it too. Read `needs.X.result` wherever you read
  `needs.X.outputs`: a skipped or failed job has no outputs. The PR impact gate
  runs with `always()` for merge groups and reads every `needs.*.result`.
  `pnpm run actions:lint` enforces all three, and the `SkipPropagation`
  model in `verify-ci-impact-gate` checks the gate against them.
- Recovery and gate jobs have no relay, so they still run when the relay
  providers are stuck. `pnpm run actions:lint` holds each one to its exact
  `needs` list and runner: `required-checks`, `validation-probe`,
  `direct-probe` and `validate-retry` run on `ubuntu-latest`, and
  `validate-direct` runs on `needs.validation-probe.outputs.runner`. Add a new
  validation job to these `needs` lists and to the gate's `GATE` expression,
  or the gate passes without it.
- `validation-probe` reads its routing scripts from `main`, not from the pull
  request, so a routing fix in those scripts cannot protect the pull request
  that introduces it. Put the guard in the YAML too.
- A relay asks for `os: linux` with `github: ubuntu-latest` as the fallback.
  `relay-validate-parts` also asks for `cpus: 4`; `actions:lint` rejects any
  other inputs on the three validation relays. Relays listed in
  `GITHUB_HOSTED_RELAYS` in `scripts/checks/lint-actions.ts` (Docker, npm
  OIDC, releases, `relay-lint-cache-seed`) ask for `github: ubuntu-latest`
  alone.
- Never name provider labels (`blacksmith:`, `depot:`, …) in a workflow, and
  never add labels to "fix" capacity. Provider order, spend caps and exclusions
  live in the RelayRunner dashboard. #3654 pinned five providers; once they hit
  their caps every job queued on GitHub-hosted runners (#3681 fixed it).
- Never name fleet labels or `github.event_name` in `runs-on`; the route
  runtime emits the class label.
- Every provider in `.hobo/ci.json` stays enabled and routable, spending only
  prepaid credit. Disabling a provider is a regression.
- Merge groups have a reliability tier: the engine's merge-group routes give a
  pool slots only when its health measured from the live queue reaches
  `runnerRouting.mergeGroup.minPoolHealth` (CUE `#RunnerRouting`), and fall
  back to GitHub-hosted otherwise. Lower the tier in that file, never by
  disabling providers; pull requests keep every pool. RelayRunner's first pick
  for `relay-validate*` follows the dashboard's runner order, so keep unproven
  providers out of its merge-queue order there.
- Never delete the routing engine: `route-runner.mts`, `pool-routing.mts`,
  `runner-routing.mts`, `reroute-stranded.mts`, `provider-ledger.mts`,
  `routing-slip-probe.mts`, `routing-replay.mts`, the `verify-ci-pool-routing`
  skill, and `provider-ledger.yml`. Relay work changes only `runs-on`,
  `needs` and `if`, even when no workflow calls the engine.
- Measure routing changes with `scripts/ci/routing-replay.mts` against
  recorded history; do not assert them.
- Never rely on `schedule` for anything time-critical (GitHub started 2 of 288
  five-minute runs in a day); trigger from `workflow_run` or dispatch.

## 5. Builds, caches and images

- Reuse a successful shared build across compatible shards and lanes, including
  one-worker execution. Validate tree, base, trust, runtime and required inputs
  before reusing a checkpoint. Incomplete, failed, stale or unreadable evidence
  selects fresh work. A failed build blocks every dependent shard.
- Keep direct test and configuration readers in impact selection and widen
  scope when the graph or inputs cannot be read. Check current official docs
  for native Turbo and test-runner selection before adding custom analysis.
- Place checks at the stage they protect. Run harness tests, workflow models,
  proofs and mutation sweeps locally or on demand. Keep release-specific
  qualification on each production release and aggregate routine production
  releases on a schedule, with an explicit manual release path.

- One compiler pass: `pnpm run build` runs a single `tsrs -b` over the
  workspace. Never build another package from a package script
  (`pnpm run standards:check` refuses it); turbo owns the graph and the cache.
- Builds emit no source maps, and the local turbo cache is bounded
  (`cacheMaxAge`, `cacheMaxSize` in `turbo.json`).
- Tools come from `mise.toml` and `mise.lock` and are baked into the worker
  image. Do not add a language runtime for one tool. Canonicalize `mise.lock`
  with the CI mise version
  (`packages/internal/providers/ci/gh-actions/deploy/ci-runner/mise-version.txt`).
  After a local hook run, `git checkout -- mise.lock` if the container's mise
  rewrote it.
- System packages for runners come from one list,
  `packages/internal/providers/ci/gh-actions/deploy/ci-runner/system-packages.txt`,
  which the worker image installs and the hosted-runner preflight reads
  (#3688). Fix a missing library there, not in a provider dashboard.
- Release images are assembled without `docker build` where possible. Never
  pull the CI worker image in a build job.
- Images ship a distroless runtime base, an esbuild bundle built from the
  workspace (#3589) and a stripped Node binary (#3609); that took hobo-cli
  from 6.45 GB to 273 MB and site from 3.49 GB to 50 MB. Images carry no
  general tools such as git or curl: code uses `fetch`, and optional tools are
  plugins. Apply a size or startup change to every app and package image, not
  one.
- Node stays the runtime and `node:sqlite` the SQLite default: Bun started
  about 20% faster but ran codegen slower, and the other runtimes failed. CLI
  `--help` dropped from 3.1 s to 0.08 s through Node's compile cache, lazy
  TypeScript loading and a root-help fast path (#3614).
- The `release-contract` job's attestation pins are a human review gate; do
  not edit them to get green.
- Release image matrices stay matrices: collapsing them serializes docker
  builds on one disk. Keep focused changes local to one job. For broad changes, account for each additional runner and the time to collect results.

## 6. A run is slow, queued, cancelled or red

Before editing, report the baseline, forecast, assumptions, risks and validation
method in a table. Separate scheduling and scope counts from latency and cost.
For example, four shards becoming one can serialize work or leave concurrency
unchanged. Report worker capacity, observed concurrency and coverage alongside
the timings. For every optimization measure the baseline and project the
numeric result and savings in units and percent before editing. Use a range
based on measured work when uncertain. Never leave a forecast blank or use a
null, dash, unknown or placeholder zero. Show regressions as negative savings.
Preserve forecasts in the final table alongside actual results and explain
differences. Only actual savings can be marked unmeasured when equivalent
measurements are unavailable. Explain why.

Include a before-and-after table for every CI performance checkpoint, including
local checkpoints, in both the user handoff and the PR description when opened.
Identify the two revisions, replay input, worker count, cache state, sample
count, and evidence. Show end-to-end wall time, the affected critical-path
steps, the absolute and percentage change, and the result against the target.
Report P0, P50, and P95 when repeated samples are available. Use equivalent
inputs and execution conditions for a timing delta. Label modeled timings,
unmeasured results, failures, and timeouts explicitly. A timed-out replay gives
a lower bound on duration.

Bound each local replay or verification attempt to five minutes and fix the
bottleneck when it fails. Measure cold execution on one worker as well as warm
reuse. Model scope, scheduling, stage eligibility and failure paths, then check
the model against production entry points. Add deterministic regressions for
observed failures and state the proof's assumptions and limits. Use fake clocks
where they preserve the behavior being verified.

Fix CI failures in the repository (workflows, lanes, images, preflight), never
by handing the owner dashboard work, and fix every failure you find, including
ones already on `main`.

1. Act on the pull request's current head only. Failures on a superseded head,
   including the gate and its mirror checks after a newer push cancelled the
   lanes, are not real.
2. For a slow run, compare queue wait with run time per runner label before
   blaming capacity. If a job sits queued, count the repository's queued runs
   (`actions/runs?status=queued`): when many runs across branches and the merge
   queue wait on the same label, the backlog is shared. Do not push, re-run or
   cancel to get ahead of it; each of those adds another run to the queue.
   Do not call it capacity either until you have checked where jobs land: a
   GitHub-hosted backlog while paid providers sit idle is a routing fault, as
   it was before #3681.
3. For a failed job, read the runner name first. `relayrunner-move-*` jobs with
   zero steps are RelayRunner moving a stuck job; `hobo-local-*` is the box's
   pool. A split run's lane results are in the `validation-part-N`
   artifacts; an unsplit run's are in the validating job's log. When
   `validation-probe` ran, read which retry job took over before reading
   logs. Reproduce a shard locally with `LANE_SHARD` and
   `LANE_SHARDS` (zero-based) and `EVENT_NAME=pull_request`, under Node 24
   (`mise exec`), with the cloud proxy's GitHub token variables removed from
   the environment (tests that read them fail on its placeholder value).
4. Re-run an infrastructure failure once per run attempt, after the run
   completes (a running run answers 403). Never re-run a superseded head's
   run: it joins the same concurrency group and cancels the current head's.
   A re-run attempt skips `relay-validate` and validates on `ubuntu-latest`
   through `validate-retry`.
5. Cancel stale runs that hold the concurrency slot.
6. A RelayRunner move runner registers under the shared pool label, so GitHub
   can hand it a sibling job, which then fails with zero steps (#3632: eight
   lanes). The repository cannot fix this; do not repeat RelayRunner's "took
   the job by mistake" note as a diagnosis. A re-run of such a job can report
   the old runner and start time without running: push or merge `main` for a
   fresh run instead.
7. After a routing fix lands, re-running an old run reuses the old workflow
   and the old routing. Merge `main` into each open pull request and cancel
   its old queued runs.
8. Before fixing a failure on a pull request, check whether `main` fails the
   same test, and `git fetch` to see whether another session already landed
   the fix (#3645, #3684 and #3686 were closed as duplicates). Fix it on
   `main`, then merge `main` in.
9. Data sources: `actions/runs?status=queued` and each job's labels and
   `runner_name`. The `actions/runners` API is blocked in cloud sessions, a
   run listed as queued may have running jobs, and a job dropped by its runner
   has an empty log, so read the run's zipped logs.

## 7. Landing pull requests

- Mark a pull request ready as soon as its local review and checks pass; draft
  pull requests run no CI. Never convert a ready pull request back to draft:
  sessions share the owner's account, so it looks like the owner's action and
  stops CI. Treat a draft that you did not create the same way: decide from the
  evidence and mark it ready.
- `hobo-ci.yml` runs once per stack, on its top layer, and validates the whole
  stack against `main`; validate lower layers locally. The `stack-top` job
  skips a pull request into another branch when an open pull request is
  stacked on its head branch. The top layer plans and checks from its merge
  base with `main` (`PR_STACK_BASE`), and the gate posts the required checks
  on its head. A pull request into `main` always runs CI. Land stacks with
  `pnpm run stack:land` (preview, then `--apply`): GitHub's stacked merge
  merges the ready layers downward and queues the `main`-based pull request,
  so the unit runs CI once. Never retarget layers to `main` or land them
  one at a time; each layer would rebuild and rerun everything.
- `main` lands by merge commit so a stack's layers stay ancestors of `main`.
  `.github/rulesets/main.json` is the intended ruleset; `pnpm run ruleset:check`
  names any setting on GitHub that differs from it.
- Fix a red pull request in place on its branch. Never open a replacement pull
  request, and never close one after landing it.
- Check the draft flag before calling a pull request ready, and verify every
  PR number you cite. A pull request title must be a Conventional Commit
  (`type(scope): summary`); the "PR title" check fails otherwise.
- Do not merge `main` into a pull request whose CI is running or that sits in
  the merge queue just because `main` moved: the queue already tests against
  current `main`, and the push takes the entry out of the queue.
- The merge queue drops an entry whose run gets no runner within the ruleset's
  45-minute check timeout (`dequeued`, reason `CI_TIMEOUT`). That is runner
  starvation, not a failure: queue it again with
  `pnpm run stack:land -- --apply --pr=<n>` and change nothing on the branch.
- A push refused with "fetch first" or GH006 means another session moved the
  branch or it is in the merge queue: fetch and re-check, never force.
- The `Merge flow` job of `ci-health.yml` measures landings, gaps, lead and
  queue time and open stack depth after each merge-group run, and opens
  `[ci-health] M1`–`M3` issues (stack not draining, landing stalled, queue
  dwell) that close themselves once clear; see `docs/ci/health-monitor.md`.
  Before landing a stack, check its numbers with
  `node scripts/ci/merge-flow-metrics.mts --dry-run`.
- Before landing several pull requests, run `git merge-tree` pairwise and
  against `main`, and resolve conflicts on the branches first.
- Merge `origin/main` into a branch only when it is behind something it needs;
  every push restarts CI. Merge with `git merge --no-commit` and then commit, so
  the pre-commit hook runs. Take `main`'s `pnpm-lock.yaml` and run
  `pnpm install --lockfile-only`, then check `--frozen-lockfile` (on
  `ERR_PNPM_LOCKFILE_MISSING_DEPENDENCY`, add `--fix-lockfile`); never let git
  merge the lockfile as text.
- Commit with `git commit -s` (DCO) under the agent's own identity. Never use
  `--no-verify` or `HOBO_SKIP_HOOKS`, and never force-push or rebase someone
  else's branch.
- Land through the Repository-admin bypass whenever the merge queue or the
  runners are broken, including the fix that repairs them (AGENTS.md):
  `gh api -X PUT repos/{owner}/{repo}/pulls/{n}/merge -f merge_method=<method> -f sha=<head>`,
  with the method the repository allows (`merge` once merge commits are on).
  This is a standing permission; do not ask. Never land a fix through the
  pipeline it repairs. A pull request stuck in the merge queue refuses this
  merge; push a merge commit with parents `origin/main` and its head to `main`
  instead. Then merge `main` into every open pull request.
- Run `pnpm --filter <pkg> run lint` for every changed package before landing
  directly; the hook runs tests, not every package's lint.
- Keep working while pull requests run CI: start the next change on a new
  branch from `main`, and stack it only when it needs work that has not
  landed. Report merges, not CI progress, re-runs or fixes you made. The one
  other report is a blocker only the owner can clear (a permission, access or
  approval they hold), said once. Otherwise, when nothing merged, say nothing.
  A wake-up that changes nothing gets no visible reply, but keep watching:
  silence never means unsubscribing from the pull requests.
