---
type: Maintenance Note
title: "CI performance notes"
description: "How the self-hosted HoBo CI keeps PR gates fast, and where to look when it slows down."
tags: [hobo, ci, performance, maintenance]
---

# CI performance notes

How the self-hosted HoBo CI keeps PR gates fast, and where to look when it slows down.

- **Keep CLI clients out of provider integration.** PRs such as #3851 can hit the
  broad core path pattern through CLI sources. Keep workspace tests and the
  release checks. Skip pricing and cloud integrations only when every matching
  edit belongs to an audited CLI client outside the lane's transitive package
  inputs. Unresolved targets, manifests, deletions and shared kernel edits keep
  the original selection.
- **Keep deployment policy separate from runtime inputs.** The hosted
  `publish-deps.sh` affects its direct readers and deployment-directory tests.
  The isolated worker invokes `build-deps.sh`, so its consumers still run.
- **Scope the pricing lane on Alchemy PRs.** Use Turbo's `--affected` in
  intersection with the existing package filters only for a verified Alchemy
  delta. Keep conformance, integration prerequisites, root checks and WIT
  verification. Uncertain bases and mixed product changes run the full set.
  Validate changes manually with the CI impact model and the TypeScript
  planner, dependency selection and pricing workflow tests. No wire schema,
  CUE data constraint or PACT interaction changes here.
- **Pull requests and merge groups run lanes, not per-check jobs.** Every PR and merge-group check is a lane (`scripts/ci/lanes/<id>.sh`), planned from the diff by the route job and packed into a few bucket jobs that check out, preflight and install once; see [CI lanes](lanes.md). A small change runs Route runners, one bucket, the privileged lane job when an image lane is planned, and PR impact gate. The job names below that predate lanes (`pr_gate_plan`, `pr_gate_validation`, `workspace_tests`, `pr_affected`, `scripts-tests`, `pr-offpath`, `ci-guard`, `secret-scan`, `artifact-trust`, `ci-deps-image`, `dev-cold-loop-gate`, `data-live`, `merge-group-smoke`, `state-machine-verification`) are now lanes of the same id, with hyphens.
- **Pull request CI runs when ready for review.** Draft PRs skip entry and aggregate jobs, including when a label is applied. Review and validate the change locally, then mark it ready for review to start its applicable CI and release checks. Land it only after the ready-state checks pass. If a gate fails, keep the PR ready and push the fix to the same branch, which re-runs CI; never convert it back to draft. While the merge queue or the runners are broken, land through the admin bypass (see `AGENTS.md`). Required gates still reject failed, cancelled, or unverifiably skipped prerequisites on ready PRs and merge groups. Non-PR workflows keep their existing triggers.
- **CI stays inside the shared `GITHUB_TOKEN` REST budget.** Every workflow in the repository draws on one installation rate limit, and on 2026-12-05 the stranded-run reroute sweep spent it: it ran on every `HoBo CI Fabric` request and completion (60–80 times an hour) and each run read a page of runs plus one jobs page per unfinished routed run (about 24 reads), so required checks such as `actions lock` failed with `API rate limit exceeded for installation`. The sweep wakes on every Fabric completion and when a merge-group run is requested. Other Fabric requests skip runner allocation and carry a run title that excludes them from the sweep election. While recovery is in progress, only the latest pending Fabric wakeup of each kind is kept: merge-group completion, which also checks for orphaned queue branches, or a sweep alone. Each wakeup uses one runner and one setup for both scripts. A failed orphan check still allows the sweep to run. The sweep runs until an eligible `workflow_run` succeeds in the five-minute window. Scheduled and dispatched runs always sweep and wait their turn for the shared recovery job. It also reads no jobs pages while every reroutable run started less than five minutes ago, since none of their jobs can have waited long enough to be stranded. The route job sends repeated reads as conditional requests with the page's ETag, so the polls it makes while waiting for a probe cost nothing when the page has not changed (`304` answers are not charged). `actions-lock.yml` retries the extension install and `--verify` with growing waits when GitHub answers with a rate limit or a 5xx. When the route job's public-repository read answers 403 or 429, it takes the public-compute evidence from the `repository` object of the event payload GitHub wrote for the run (same id, owner id, visibility, archived and disabled checks), so a throttled read sends a PR batch or merge group to `ubuntu-24.04` instead of failing the required `Route runners` job; any other failed read still fails closed.
- **A self-hosted runner that takes a GitHub-hosted job stops it in seconds.** On 2026-12-06 self-hosted runners named `hobo-local-<epoch>`, registered outside this repository with the `ubuntu-24.04` label, took jobs that asked only for that GitHub-hosted image; they ran in slow containers, so checkouts timed out and shards hung until cancelled. The first step of `ci-runner-preflight` now reads the run's jobs page (without the token when the job token cannot read it, since the repository is public), and when its own job asked only for GitHub-hosted image labels (`ubuntu-*`, `windows-*`, `macos-*`) on a self-hosted runner it fails with an error naming the runner to remove under **Settings > Actions > Runners**. When the read fails, the job continues with a warning. The stranded-run reroute job cancels and re-runs any unfinished run that has a GitHub-hosted job running outside the `GitHub Actions` runner group, without waiting the five-minute stranding window, up to the usual three attempts.
- **Merge-queue jobs never ask for a label the box serves.** The box's local pool registers just-in-time runners (`hobo-local-<epoch>`) with `ubuntu-24.04`, and GitHub may hand such a runner any queued job with that label; the preflight above then fails it, and in a merge group a failed required check evicts the entry and cancels every group queued behind it (on 2026-12-07 nothing merged for over two hours). Every merge-group job now runs on the label its `relay-<job>` job answered, and a gate whose relay answered nothing falls back to `ubuntu-latest`, a label no pool registers; the workflows name no other label. `mergeGroupRunsOn` in `scripts/ci/route-runner.mts` still maps an `ubuntu-24.04` decision to `ubuntu-26.04` in a merge group. `scripts/test/merge-group-label-capture.test.ts` checks that every merge-group job's `runs-on` is its relay's answer, and emulates the outage locally: `scripts/ci/label-capture.mts` evaluates every merge-group job's `if` and `runs-on` expressions, lets each pool controller register runners with the real `JOB_MATCHERS` and `pickJob`, hands each runner every queued job its labels cover (as GitHub may), and runs the real preflight `runnerBinding` on each. The test requires no rejected merge-group job and reproduces the five jobs lost on 2026-12-07 when the relayed jobs ask for `ubuntu-24.04` instead. The `verify-ci-pool-routing` skill model-checks the same rule in `LabelCapture.tla` over the hosted images `ubuntu-24.04`, `ubuntu-26.04`, `ubuntu-latest` and `ubuntu-slim` (its constants tested against the code and the emulator).
- **Hosted toolchain bootstrap uses the pinned mise installer.** GitHub-hosted jobs fetch the installer for the exact version in `mise-version.txt` and verify it against the release digest in `.github/actions/ci-runner-preflight/mise-installer.sha256` before executing it. That versioned installer verifies its archive using the embedded release checksum, so a transient failure to fetch the separate GitHub checksum file does not prevent installation. An explicit `MISE_INSTALL_PATH` selects that installation even if another mise is already on PATH. Update both pins together when changing the mise version.
- **JSON tooling is pinned where repository actions are available.** The sjq installer checks the installed version and verifies the release archive against the configured SHA-256 before installing it. On every runner, `ci-runner-preflight` runs that installer right after the hosted toolchain, reading `.github/action-pins.env` (falling back to the install-sjq pins) and putting `$RUNNER_TEMP/sjq-bin` on `GITHUB_PATH`, so later steps have the pinned binary even when the job did not run `install-sjq` first. The installer exits without downloading when `sjq --version` already matches the pin, including on a fleet image that already carries it. The validation probe and required-check reporter use the runner's jq without checking out repository actions, keeping their narrow token permissions and checkout-free execution. The Git safety hook blocks a command if sjq is missing or cannot inspect its input.
- **Pricing model budget.** The bounded IaC model lane has 20 minutes so it can finish on a slower
  runner. It still runs the same model checks and fails if they do not complete successfully.
- **AWS emulator Docker context.** The Alchemy emulator lane builds a temporary image from the
  digest-verified emulator binary so a Docker daemon without the runner's temporary directory can
  start it. The container keeps its read-only filesystem, dropped capabilities and loopback port;
  the test removes its uniquely named image after use. An uncached package is fetched as eight
  concurrent byte ranges, checked for complete assembly, and verified against the pinned SHA-256.
  The emulator suite uses up to four Vitest workers within the runner's memory budget.
- **Hosted disk headroom.** Release jobs on GitHub-hosted machines run `.github/actions/hosted-disk-headroom`, which removes the preinstalled Android, .NET, GHC, CodeQL, Boost and PowerShell trees, in parallel, only when `/` has less free space than the job needs: `HOBO_CI_RUNNER_DISK_HEADROOM_GB` (12 GiB by default), plus the deps rebuild reserve and its inodes for jobs that may rebuild deps (`scripts/ci/hosted-disk-headroom.mts`). Removing them unconditionally cost 64 to 217 seconds per job on machines that already had enough room.
- **Deps image verification.** After the build, `build-deps.sh` runs `deps-layer.mts link` in the candidate image with a copy of only that script, so it passes the built key as `HOBO_CI_DEPS_EXPECTED_KEY` instead of computing it from `scripts/lib/deps-key.mts`, which the copy does not include.
- **Box-only Docker build.** The job that runs `deps/build-deps.sh` can ask for `runs-on: hobo-box` on
  pull requests, so fleet overflow (ARC pods under the shared `hobo` label) never builds a deps image that
  no job container reads. Trunk events keep the trunk label. It is opt-in: the job asks for the box
  label only when committed `runnerRouting.boxRunner` in `.hobo/ci.json` is `true` (the route job then
  outputs `box_runner`, `runnerRouting.labels.box`), set once the deployed box daemon is seen to serve
  `hobo-box`; otherwise it asks for `hobo` as before. No repository variable decides it (ADR-0181). The runner-image and cold-loop jobs do not need the label: they materialize the
  content-keyed worker image from the host cache or GHCR wherever they run.
- **Artifact trust is an attested job.** `artifact-trust` (signed hello-bindle install and the
  stripped-signature refusal, run by `tools/stage-gate`) is in `COVERED_JOBS`, so a signed local run
  may stand in for it on a pull request, like the other covered jobs.
- **The release contract reuses the worker image.** `release-hobo.yml` job
  `release-contract` resolves `hobo-ci-worker` through
  `scripts/ci/ensure-ci-worker-image.mts`, like the tag build and publish jobs: the
  runner's own content-keyed image, else a GHCR pull with the job token
  (`packages: read`), and `build.sh` only when neither has it. Tag releases resolve
  the worker tag to one immutable digest in `release-toolchain-image` before either
  matrix starts. `--resolve-digest` waits until the version tag is pullable from GHCR,
  pins the digest from that pulled image, and confirms the digest ref pulls, so release
  never races `ci-deps-publish.yml`'s
  worker push after a finished main run. A registry login failure during that wait is retried
  until the same deadline and, if it is still failing, reported as a GHCR login failure
  rather than a generic timeout. The digest confirmation pull still runs when the tag
  pull succeeds with less than a second of budget left. An unreadable manifest keeps the
  full pull budget and the default retries when that ref is the only source; the
  45-second one-attempt pull is only used when another source remains. `--published-status`
  shares a 120-second budget across login, bounded manifest retries, and a fallback
  pull. A confirmed manifest is published without a pull; the publisher rebuilds only
  if both manifest inspection and the pull report a missing image. Timeouts, network
  errors, or exhaustion before the pull remain inconclusive. That job's timeout is 15
  minutes so the wait can
  use the full `HOBO_CI_WORKER_PULL_BUDGET_SEC`. A supplied `HOBO_CI_WORKER_IMAGE_REF` must be this repository's
  immutable `hobo-ci-worker` digest (`ghcr.io/hobo-labs/hobo/hobo-ci-worker@sha256:<64 lowercase hex>`);
  an empty or invalid value fails the job instead of falling back to the version
  tag, and only an absent variable uses the version tag. Materialization with a
  supplied digest ref never falls back to the mutable version tag. Build and publish legs pull that digest under one overall
  `HOBO_CI_WORKER_PULL_BUDGET_SEC` deadline (540 seconds in release), with at most
  four attempts and exponential backoff plus jitter instead of 120-second
  per-attempt kills. A pull that `timeout` kills (exit 124) after docker has printed
  `Download complete` or `Pull complete` gets one immediate leftover-layer resume of
  `WORKER_PULL_EXTRACT_BUDGET_SEC` (150 seconds) so those layers can finish extracting.
  A kill that fetched no layers, and any other hard failure, stays inside the shared
  deadline and retries with what remains until that deadline is spent. A resume that still fails
  keeps the release-path "manifest present … pull failed … refusing build.sh" error.
  An already-present image after a timeout counts only for a digest-qualified ref;
  a mutable tag needs a successful pull before it can be reused.
  Those ensure steps, including the separate CLI and MCP jobs, have a 13-minute
  bound so the 540-second download, the extract resume, and login plus manifest
  inspection fit under the step cap. The
  `release-oci-build-tag` matrix permits six parallel legs for SDK, codegen,
  CI serve and site. The later CLI and MCP jobs load verified OCI layout
  artifacts instead of rebuilding their prerequisites. Each image uses a run-
  and image-specific candidate suffix so shared Docker daemons keep cleanup
  separate. The CLI job has 30 minutes; the other image jobs keep 20.
- **Parallel isolated containers.** The box worker (`packages/internal/providers/ci/gh-actions/scripts/isolated-worker-daemon.mts`)
  runs up to `runnerRouting.box.slots` (`.hobo/ci.json`) jobs at once, subject to both slot and memory admission. Exact job names
  select light/standard/heavy hard container limits (3072/4096/6144 MiB); active, reserved and warm requests
  must sum within host/cgroup memory minus at least 2048 MiB reserve. On the 15989 MiB box that budget is
  13941 MiB, so three mixed classes can fit but three heavy jobs cannot. Job preflight derives the Node heap,
  serial turbo and `HOBO_TEST_MAX_WORKERS` from the admitted container limit; CI never exports
  `VITEST_MAX_WORKERS`, preserving single-worker config pins. Byte or inode usage above 85% triggers safe
  pruning before admission, and usage above 95% after pruning leaves the job queued. Inode and byte
  grants bin-pack against live `statfs` headroom (shared-root dedupe, measured peaks, 15s grant release);
  idle JIT listeners release after three minutes when the fleet mesh already holds the
  job, or after ten minutes when GitHub never assigns work.
- **Alchemy test worker limit.** The Alchemy suite caps Vitest at one worker. Some
  integration fixtures compile the adapter into separate temporary directories;
  running those compilers concurrently can exceed their subprocess deadline on a
  shared runner. The native-await fixture gives its compiler 90 seconds and its
  complete test 120 seconds, so a loaded runner can finish the same assertions.
- **Job disk headroom.** On a self-hosted runner, the first `ci-runner-preflight` step runs
  `scripts/ci/runner-job-disk-prune.mts`. It samples free bytes with `df` on Docker's data root
  (`docker info -f {{.DockerRootDir}}`) and on `GITHUB_WORKSPACE`. If either is below
  `HOBO_CI_RUNNER_DISK_HEADROOM_GB` (default 12 GiB), it prunes dangling build cache older than
  24 hours while retaining 4 GB. This step does not prune images; the existing following sweep
  still removes untagged images older than a day. GitHub-hosted runners skip the step. The pnpm
  store is left alone. Before and after free-byte samples are logged for both paths; a warning
  remains if the safe cleanup cannot recover enough space. An invalid
  `HOBO_CI_RUNNER_DISK_HEADROOM_GB` warns and skips the step. `df` (15s) and `docker` (120s)
  are time-bounded, and a stuck mount or daemon degrades to a warning.
  Release OCI builds (`scripts/release/build-release-oci-image.mts`) check the same 12 GiB headroom
  again before `docker build` and `docker save`, but only on self-hosted runners
  (`RUNNER_ENVIRONMENT=self-hosted`). The steps that run the guard set
  `RUNNER_ENVIRONMENT: ${{ runner.environment }}` in step `env`, the same wiring
  `ci-runner-preflight` uses, because that variable is not a GitHub default and
  `runner` is not available in `jobs.<id>.env`.
  Hosted runners and laptops get a
  warning and skip, so a GitHub-hosted `release-contract` job is not failed by the 40G-fleet
  threshold. A shortfall reclaims dangling images. If the Docker data root is still
  short, the guard lists images with `docker image ls --no-trunc --format '{{.Repository}} {{.Tag}} {{.ID}}'` and
  removes stale `hobo-ci-deps` and `hobo-ci-worker` tags. It skips that stage when only the
  workspace filesystem is short and the Docker data root has headroom. An unavailable Docker
  data root sample that was not already short skips the stage and is logged as unavailable. A failed or empty list, or an
  unresolved content key, leaves the tags in place. The refusal names that outcome (not
  attempted, with the reason, or removed N, refused M). The toolchain stage keeps required refs,
  the toolchain image the build selected (service image builds pass it too), the current content key, and `:local` / `:latest` on those repositories, plus the image
  ids those floating tags reference. Removal is `docker image rm --no-prune` without
  `-f`, then it samples again before refusing. The guard does not prune unused volumes, because that can delete another job's volume on the shared daemon. The guard does not
  run `docker builder prune`, because that can drop `:candidate` tags on the shared self-hosted
  store (including a sibling matrix leg's kept candidate). Required refs are re-inspected; a
  missing tag fails the step even if space recovered. Either path still short after the
  prune that applied fails the step. A path that was short before the prune and cannot be re-sampled after it
  also fails the step. An invalid headroom fails that step; preflight still warns and
  skips. A missing Docker socket on a self-hosted runner warns and continues. `--cleanup-only` does not check headroom.
- **Scripts test shards build what they import.** The `scripts-tests` lane runs only the scripts tests the diff reaches (see [CI lanes](lanes.md)), on one to four shards by how many it selected. Each shard derives `--filter=<name>...` arguments through `scripts/ci/scripts-test-imports.mts` from its selected tests' complete relative-import graph (including nested workspace packages and `src/` or `dist/` imports), adds the `affected-lanes` filters from the `HEAD^1..HEAD` tree diff, and builds that union before testing at `HOBO_TURBO_BUILD_CONCURRENCY` (default `100%`, not the serial `HOBO_TURBO_CONCURRENCY` test knob), with a six-minute limit. The shards restore the `main-build` Turbo cache and then the `scripts-tests` archive, which only shard 0 prunes and saves. No build job or `dist` artifact sits between the route job and the shards. An empty build base fails closed. The shards do not wait for `ci-deps-image`. The PR impact gate requires all four shards.
- **Scheduled main Fabric is a trunk event, and the S0 sparse list only names files that exist.** `TRUNK_EVENTS` in `scripts/ci/route-runner.mts` includes `schedule` along with `push`, `workflow_dispatch`, `merge_group`, and `workflow_run`, so those jobs ask for `hobo-trunk` rather than `hobo`. The main-gate S0 sparse file list (canonical `S0_ROOT_FILES` / `S0_FILE_PATHS` in `scripts/ci/checkout-cone.mts`, plus the inlined lists in `.github/workflows/hobo-ci.yml` and `.github/actions/hobo-checkout/action.yml`) only names files that exist in the tree. `scripts/test/s0-checkout-cone.test.ts` fails if a listed file is missing. This is the regression for Fabric 45998217336, which failed at sparse S0 checkout on a stale `.env.example` pathspec.
- **Batch fleet pins fail closed.** If trusted routing fails for an initial pull-request or merge-group fleet pin, the wrapper fails the route instead of choosing the fleet without verification. See [runner routing](../../packages/internal/ci/core/RUNNER-QUEUE.md).
- **Release integration is a lane.** `release-integration` runs as four lane shards in the PR and merge-group buckets; `release-hobo-pr.yml` was removed and `release-hobo.yml` no longer runs on pull requests or merge groups. Merge groups diff `github.event.merge_group.base_sha`; a missing base runs the lane.
- **No shared database on the box.** The worker keeps its lease journal and webhook inbox in a local
  SQLite file (`@hobo/ci-core/sqlite`, `${XDG_DATA_HOME:-~/.local/share}/hobo-ci/worker.sqlite`) and polls
  GitHub every `HOBO_CI_JOB_POLL_MS` (2 s by default) for queued `runs-on: hobo` jobs, so CI does not stop when a hosted
  Postgres quota or webhook relay does. SQLite is the only store: the shared-Postgres option was removed
  with the hosted relay's database (ADR-0179 phase 7). `ci-store-contract.test.ts` runs the store
  contract against it; see `packages/internal/ci/core/RUNNER-QUEUE.md` for the env vars.
- **Pinned SBOM scanner.** `syft@1.56.0` is pinned through mise for the hermetic runner image, so runner and release SBOM generation use the same reproducible scanner version.
- **Job mounts.** A worker with missing run metadata, a fork head, or a
  mismatched run attempt starts without the host Docker socket or shared
  writable mounts. A warm spare starts with the same restricted mounts.
  Same-repository reserved runs can use the socket when fleet policy allows
  it. GitHub still chooses assignments on a shared runner label, so the
  reserved-run check does not establish the identity of the eventual job.

- **Shared pnpm store.** The box worker uses GitHub’s run metadata to check the reserved run’s repository and attempt.
  For a same-repository run it bind-mounts the content-addressed store and sets `HOBO_CI_PNPM_STORE_MOUNTED=1`; `.github/actions/pnpm-store` reads that from the process env
  (an `if: env.X` expression never sees container env) and skips `actions/cache`. An ARC pod gets its
  node's store as a hostPath at `/pnpm-store` (`HOBO_CI_PNPM_STORE_DIR`, applied by
  `hobo ci fleet caches --apply`), which `scripts/ci/pnpm-install.mts` installs into when it is
  writable. A self-hosted runner with neither installs from the registry and the pnpm-store action warns
  `hobo-ci-cold-pnpm-store`: on `hobo-trunk` ARC pods that downloaded at 2–17 KiB/s per tarball and never
  finished.
  GitHub-hosted runners use the `actions/cache` archive; the Pages smoke may
  also attempt a bounded restore on a self-hosted runner with no shared store.
  To find the archive, the store action reads the root `pnpm-lock.yaml` directly.
  Restore and save use the same single-file digest as GitHub Actions, so main's
  existing archives still match when a runner reuses a large checkout.
  **`hobo-ci-deps:local` must stay selectable after a worker toolchain promotion** — a label-only lag on
  `hobo.ci.toolchain` used to drop `HOBO_CI_DEPS_LAYER`, force a ~5m install, and leave S0 cold.
  Trunk admission now prefers `merge_group` over `push` at the same rank so merge-queue shards are not
  stuck behind a long main push gate when trunk slots are scarce.
  The worker daemon picks the git mirror root with `resolveGitMirrorRoot` (`HOBO_CI_GIT_MIRROR_ROOT`
  when set, falling back to `~/.cache/hobo-ci/git` when the preferred root is not writable). A lazy
  mirror clone whose owner directory still cannot be created under that root (**EACCES** on a root that
  exists but is not writable) does not throw: it is a mirror **miss** with the reason, and the job
  falls back to a plain checkout.
  The runner-image job's script-free `pnpm install` (root dependencies for shell lint) goes through
  `scripts/ci/pnpm-install.mts` like every other workflow install. The wrapper's bound
  (`HOBO_PNPM_INSTALL_TIMEOUT_S`, default 180 s) is a stall bound: pnpm's progress counters restart it, so
  an install that keeps downloading is never killed and restarted, and one that stops changing them for
  that long is killed and retried once with `--prefer-offline` against the store it already filled.
- **Production release budgets.** The CLI image leg has 30 minutes for its SDK
  prerequisite, image contract and artifact handoff; other image legs keep 20.
  The Pages candidate publishing job has 30 minutes including setup; the stable
  publishing job keeps 20. Each promotion step has a 19-minute limit and an
  18-minute wall budget. In run 46026930551 the CLI image and Pages candidate
  jobs hit their former 20-minute job limits during verified work.
- **Pages cold installs.** When no reusable deps layer is available, the browser-WIT
  smoke installs the site closure, root tooling, pinned training dependencies,
  try-site examples, and the runtime-Wasm toolchain. The job restores the most
  recent main build's Turbo cache when available, builds the complete site
  closure, and forces real componentization; a cache miss runs the same build.
  Without a reusable deps layer or shared store, it attempts to restore the
  main pnpm store for at most five minutes, then installs from the registry if
  the cache is unavailable. A restored store is still checked by the frozen
  lockfile install. The full smoke has a documented 45-minute job limit: on
  cold runners cache restoration and installation can consume most of the job
  before the required componentization and cleanup finish.
  When the runner lacks zstd commands, it fetches a pinned Debian zstd package
  for the cache restore. If the package is unavailable, the normal cache and
  full-build fallback remain in effect. Node-local stores remain the preferred
  way to avoid registry downloads.
- **Full clones.** Checkouts stay full (no `filter: blob:none`): a blobless clone fetches every blob
  lazily at checkout and timed out with HTTP 408 on this repo.
- **Turbo cache saves even when the job fails.** `.github/actions/turbo-cache` restores at job start and
  saves in a separate `if: always()` step (`mode: save`). The combined `actions/cache` it replaced saved
  only on job success, and the Main full gate kept failing, so main never seeded a cache and every run
  rebuilt all 135 packages. Turbo caches only successful tasks, so a partial save is still correct.
  `scripts/ci/turbo-cache-prune.mts` (node builtins only) runs first as a workflow step: it keeps every
  entry a `.turbo/runs` summary from this job named and stamps it used, keeps other entries used within
  `HOBO_TURBO_CACHE_KEEP_DAYS` (default 7), and drops the rest. When
  `HOBO_TURBO_CACHE_RUN_SHARED=1` and `TURBO_CACHE` has no `remote:` tier, it keeps only misses for
  run-scoped `actions/cache` saves on merge-group shards. It outputs `save=false` when no task
  missed the cache and left an entry, and the save step is skipped, so a fully cached run never starts
  the save composite (whose `actions/cache/save` resolve once timed out for 2 minutes). Keeping only the
  entries one run touched shrank main's cache to an affected-only run's handful of packages, and the next
  run rebuilt the rest cold. Saves from PRs stay scoped to the PR ref (no cross-PR poisoning);
  push-to-main saves are the ones every PR and merge group restores. Merge-group validation and
  workspace shards opt into run-scoped keys containing `github.run_id` and `github.run_attempt`
  (turbo-cache input `shared-run`): shards prefer validation's completed save, then the newest same-run
  shard save, before the older per-job fallback. Every merge-group shard saves under its own job and
  matrix-index key, so concurrent saves do not contend for one immutable key. These caches share only
  within the run; fork PRs never opt in. Run-scoped saves contain only entries written for this job's
  misses, avoiding a full copy of every restored shard in every save.
- The release workflow's `release-pages-browser-wit-smoke` job runs on the runner its
  route step chose, falling back to `ubuntu-24.04`. Route scoring picks Agent37 only when it
  has verified free slots. A fixed `agent37` label in the merge queue left the job queued with
  no runner online, and the required release gate held every merge group behind it. It uses the same
  `ci-deps-recovery` composite, with the job token passed as the `token` input so the GHCR
  pull is authenticated. A miss does not fail that job: the step is `continue-on-error` and
  the filtered Pages install still runs under the 45-minute limit. `dependent-tests.mts --run` first runs the plan's `build` tasks in their own turbo call at
  one per CPU, capped at 1024 MB per build after a 768 MB reserve (`HOBO_TURBO_BUILD_CONCURRENCY`
  overrides it), then the unchanged test calls at the memory-derived `HOBO_TURBO_CONCURRENCY`.
- **A lockfile change rebuilds only the packages it touches.** `turbo.json` does not list
  `pnpm-lock.yaml` in `globalDependencies`. Turbo hashes each package's resolved external dependencies
  from the lockfile into that package's tasks, so bumping one package's dependency changes that package's
  hashes and its dependents' and leaves the rest of the `main-build` cache usable. A change to the root
  importer's resolutions still changes the global hash and every task.
- **Slimmer impact gate.** `scripts/ci/affected-lanes.mts` filters the turbo lanes to the changed
  packages and examples, including the packages inside a pnpm-workspace group such as
  `packages/internal/providers/<name>` (the groups are read from `pnpm-workspace.yaml`; before that, any change
  under a group read as a removed package and ran the whole workspace). Root build inputs (workspace, behavior-changing turbo config, tsconfig, biome, toolchain pins,
  vendored sources) run the whole workspace. A `mise.toml` or `mise.lock` diff that only touches a tool no
  package task runs (`betterleaks`, `shellcheck`, `syft`; the list is explicit in the script) does not.
  The main-gate secret scan (`scripts/ci/betterleaks-main-scan.mts`) scans a push's landed range, and
  other events scan `baseline..HEAD` from the committed `.github/betterleaks-main-baseline.sha`; with no
  usable baseline it refetches every blob and scans full history under longer timeouts. Scripts-only root manifest edits and root `//#` task edits
  stay scoped by comparing root files with the diff base; `globalDependencies` additions and removals
  run the whole workspace because they change every task's hash inputs. Missing or invalid base content
  fails closed. A lockfile-only diff runs everything, but lockfile plus package
  paths stay scoped to those packages. `apps/agent-plugin` has no manifest, so its paths run the
  `apps/cli` lane, whose tests build and import that bundle, instead of the whole workspace. Workflows and root scripts are covered by the
  root checks in the same gate. `scripts/test/affected-lanes.test.ts` pins the skip logic. Dependents are
  not added yet: several packages carry pre-existing biome lint debt that a dependents sweep would surface.
  The impact job and its merge-group S0 step have a 20-minute limit so large affected sets can finish
  on a cold worker; a timeout cancels the gate and does not count as a passing check.
  Root typechecking builds the Redis-compatible package first because the Upstash provider sources
  referenced by root tests resolve its declarations from `dist` on a clean worker.
- **Loaded local release checks.** Set `HOBO_TEST_TIMEOUT` to a larger duration in milliseconds
  when a busy machine needs more time for release integration tests. The OCI deploy test retains
  its six-minute default and the freight realization suite retains its two-minute default; smaller
  or invalid values cannot reduce those limits. For example, `HOBO_TEST_TIMEOUT=900000` allows
  either check up to fifteen minutes without changing its assertions.
- **Pricing gate on fleet hosts.** `@hobo/pricing affected gate` sets `HOBO_TEST_TIMEOUT=120000`
  and allows 40 minutes, because routed Agent37 workers ran the broker and dispatcher property tests
  8–14× slower than GitHub-hosted runners and timed them out at the 10 s default on 2026-12-03.
  The dispatcher route-model trace keeps its 30 s limit as a floor.
  `scripts/test/workflow-job-timeouts.test.ts` lists the job as a documented long job.
- **Cold dev loop on fleet hosts.** `hobo dev cold loop` probes `sudo -n true`, not `command -v sudo`,
  before it chooses an isolation path. Agent37 workers have sudo but require a password, so on
  2026-12-04 the gate skipped the image build and failed at `sudo unshare --net`. Those workers
  now build the worker image and run the gate in a `--network=none` container.
- **Type-check tests.** A test that spawns `tsc --noEmit` declares `{ timeout: 60_000 }`.
  The compile takes about 1.4 s on an idle machine, but on a shared runner it can run past the
  10 s default, which failed a merge-queue run on 2026-12-01.
- **Changed-test flags.** Selected and watch runs preserve a package’s no-tests option without adding it twice, which keeps strict Vitest versions runnable.
- **Git test isolation.** Changed-test subprocesses clear inherited repository and index variables, so Git hooks run their temporary checkout tests against the intended repositories.
- **Root test and typecheck builds.** `test:root`, the root unit-test shards, and root typecheck build the Alchemy adapter before the Cloudflare catalog test imports it. The root typecheck also builds the GitHub Actions and 1Password packages before checking the CI app's imports.
- **Workspace duration table typing.** `scripts/ci/workspace-test-durations.mts` uses pins-json tag narrowing so root `typecheck:root` accepts the JSON leaf parser on CI.
- **Test results across runs.** Without a remote Turbo cache, the only cache that crossed runs
  was `main-build`, so every `test` task missed in PR and merge-group shards. Each main workspace
  shard now keeps `.turbo/test-cache` (`scripts/ci/turbo-test-cache.mts collect`): this run's test
  task entries from the run summaries, plus the earlier ones it restored, dropping any no run has
  used for seven days (`HOBO_TURBO_TEST_CACHE_KEEP_DAYS`). It saves them as
  `turbo-<os>-main-tests-<shard>-<sha>-<attempt>`. PR and merge-group shards restore all eight
  shard keys and `merge` them into the Turbo cache before testing, so a test whose inputs match
  main's hits instead of rerunning. The restore, merge, collect and save steps continue on error,
  and `scripts/ci/attested-jobs.json` marks the `workspace_tests` ones as local skips because they
  only restore CI caches.
- **PR package lint.** When the full PR plan includes impact validation,
  its required `pnpm run lint:all` checks every tracked Biome input. The
  affected-package lane uses the same Turbo dry run for lint and unit tests.
  It retains custom commands, lifecycle hooks and tasks with dependencies.
  Without the root check it runs the original lint target. An unreadable
  plan restores both lint and unit test targets. The manual
  affected-lanes tests cover these boundaries. No protocol or schema changes.
- **Workspace command order.** The shared test queue uses `queueMinimums` in
  `scripts/ci/workspace-test-durations.json` to start long commands early.
  [Queue run 49180490456](https://github.com/Hobo-Labs/HoBo/actions/runs/49180490456)
  and [PR run 49184728306](https://github.com/Hobo-Labs/HoBo/actions/runs/49184728306)
  measured 82–89s for Fleet Core and 46–48s for Stage Gate. Both had the 6s
  default. Use command wall time per slice for the CLI. Changing these floors
  leaves test selection, shard membership and worker limits intact. Replay
  `workspace-timings.jsonl` with the same worker count and compare the last
  finish across all groups. The manual `dependent-tests` property check covers
  ordering and one queue entry per command. No wire or provider contracts change.
- **Main full gate workspace sharding.** `main-gate-plan` (runner image only; install-free mise turbo) resolves the last-green
  base and prints a duration-balanced shard matrix capped by `runnerRouting.mainWorkspaceParallelCap` (committed four
  parallel slots; the fleet capacity record it once read is retired).
  Each shard packs several workspace groups (`scripts/ci/workspace-test-durations.json`, target 180s
  slowest shard when slots allow; weights refreshed from turbo build+test seconds in
  [run 42951579615](https://github.com/Hobo-Labs/HoBo/actions/runs/42951579615) so
  `packages/internal/core/commands`, `apps/cli`, and `packages/internal/providers/ci/gh-actions` land on different shards).
  While `main-gate` runs S0, unless the push widens the gate (lockfile or root config), workspace
  shards run `dependent-tests` against the last-green main SHA with `turbo run test --affected`,
  `TURBO_SCM_BASE`, and the box-local shared `hobo-turbo-cache` directory (`TURBO_CACHE=local:rw`
  when no remote token). `ci-runner-preflight` sizes `HOBO_TURBO_CONCURRENCY` from cgroup headroom
  and learned peaks for `Main workspace test shard *` (4096 MiB standard floor).
  `main_workspace_tests` starts after the plan job only,
  links the deps layer first, and skips pnpm store/install on a layer hit; when the plan emits
  `shards=[]` the shard job is skipped and finish passes without workspace legs. S0 uses
  `--external-workspace-tests` when affected. Gitleaks runs in the plan job, outside S0.
  The PR validation lane also passes `--external-format-check` and `--external-plugin-check`, so
  agent:check does not rerun `lint:code` or `agent-plugin:check` after the lane already ran them.
- **One trunk pickup per main run when the merge queue passed the tree.** A main run's jobs did 4 to 5
  minutes of work and waited 2 to 7 more for runners between them. The route job
  (`scripts/ci/merge-queue-reuse.mts`) looks for a successful `merge_group` run of this workflow whose head
  is the pushed commit or tree; GitHub fast-forwards main to the commit the merge queue tested. On a match
  its `merge-queue-green` output is `true`: **Main full gate** is skipped and the plan emits no shards.
  **Main workspace plan** carries what main still owes on every push: the deps layer check that was the
  `CI deps layer (pnpm)` job (now pull requests only; promotion happens on the box alone), the secret scan
  that was in finish, and the plan. A full-history secret scan first refetches every blob with
  `--prune` and the checkout's head and tag refspecs. A branch deleted upstream after the checkout
  would otherwise leave a stale ref whose blobs were never fetched, and the scan would fail on it. **Main full gate (finish)** is GitHub-hosted and only adds up results.
  The plan and the gate follow the route job and the shards follow the plan's second ask (#1965), so a
  run goes to GitHub-hosted runners when the fleet is not taking jobs; the plan's deps layer steps run
  only on the box worker. Set committed `runnerRouting.mainGate.reuseMergeQueue` to `false` in
  `.hobo/ci.json` to make every push run the full gate again. A reused push does not run the generated-output drift check or
  refresh the `actions/cache` seeds GitHub-hosted pull request runs restore; the daily schedule does both.
- **Merge-group gate jobs skipped when a green PR Fabric run tested the same tree at the same base.**
  30% of the last 50 merge groups tested a tree a green same-repo `pull_request` run of this
  workflow had already tested with the queue's base absorbed into the PR head. The route job's `pr-fabric`
  step (`scripts/ci/pr-fabric-reuse.mts`) verifies that shape from the trusted base checkout —
  same-repo run, bound to the entry's PR, base tip matching the branch name and the event, tree
  SHAs from the commits API, base contained in the PR head by the compare API — and reports it
  as the route job's `pr-fabric-green` output. On a verified match, **PR impact validation**,
  **Workspace test shards**, **Scripts tests** and **State-machine verification** are skipped and the `pr-gate` required check
  accepts them; anything short of a verified match is `reuse=false` and the merge group runs its
  gate jobs as before. The plan job, secret scan, merge-only required checks and the gate itself
  are untouched. Committed policy gates it: `runnerRouting.mergeGroup.reusePrFabric` in
  `.hobo/ci.json` (`true`, and an absent block means the same; an unreadable or invalid policy
  turns reuse off).
- **Merge groups test only what changed since the tree the pull request run proved.** Every
  `pull_request` run's route job records the merge commit it tested as the artifact name
  `pr-fabric-tested-<merge sha>-<tree>`. In a merge group the route job's `pr-fabric` step
  (`decideProvenTreeDelta`) finds the newest green same-repo run for the entry's current head with
  that record, checks the commit through the API (recorded tree, pull request head as second parent,
  first parent contained in the group's base) and outputs it as `proven-base`. The plan job,
  PR impact validation and each workspace shard run `scripts/ci/proven-tree.mts`, which fetches it,
  checks its tree and ancestry again, and checks out a local commit with the group's tree over it, so
  the gate scope, the S0 gate set and the shard plan all diff from it. The S0 gate set runs it only
  for an affected check: a repo-wide check builds the agent plugin, which requires the checked-out
  commit to be the group head. Anything missing or doubtful
  keeps `merge_group.base_sha`; a later job that cannot repeat the proof widens to `check:all` or
  every suite of its shard. The same `reusePrFabric` policy gates it.
- **Merge groups take a fast path when the group changes nothing the pull request run could not see.**
  When a proven tree exists but the group's tree differs from it, the route job's `pr-fabric` step
  reads two diffs through the compare API from the trusted base checkout — the group (`base...head`)
  and the drift since the pull request run's tested base (`tested...base`) — and passes them to
  `classifyMergeGroup` in `scripts/ci/merge-group-classifier.mts`. It chooses the full run when any of
  these holds, in this order: a diff could not be read or hit the compare API's 300-file page; the
  tested base is not an ancestor of the group's base or is more than 30 commits behind it; the group
  touches a shared input (the lockfile, root `package.json`, `pnpm-workspace.yaml`, `turbo.json`, root
  `tsconfig*`, `biome.json`, `.npmrc`, `.node-version`, `.pnpmfile.cjs`, `mise.toml`/`mise.lock`,
  `patches/`, `vendor/`, `external/`, `.gitmodules`, `tools/pins/`, `.hobo/`, or anything under
  `.github/` except Markdown); the group's own affected-lanes plan is repo-wide; the drift touches
  `.pnpmfile.cjs`, `patches/`, `external/`, `.gitmodules` or `tools/pins/`, or the main gate's scope
  for the drift is repo-wide (it reads the root `package.json`, `turbo.json`, `mise.toml` and
  `mise.lock` at both commits, so a change to an unrelated script or tool pin stays affected-only); or a workspace package the group reaches (the changed package and its
  transitive dependents) is also reached by the drift; or root code (scripts, tests or config outside every package, which package `pretest` hooks and root tests import and run) changed on one side while any package changed on the other. If the group changes a workspace `package.json` and anything landed on main since the tested base, it also chooses the full run: the graph is read from the trusted base checkout, which would miss a dependency the group just added. Otherwise it chooses the fast path:
  `pr-fabric-green` is `true`, the heavy gate jobs are skipped as for an exact-tree match, and the new
  non-required **Merge group smoke** job installs from the pnpm store and deps layer, then runs
  `turbo run build typecheck` for the packages `affected-lanes.mts` selects from the group diff. The
  required `PR impact gate` fails when the classifier chose the fast path and the smoke did not
  succeed. Every decision prints one `hobo-merge-group-path` notice with the rule and reason. A push
  to `main` whose merge-group run took the fast path runs **Main full gate** (merge-queue reuse is
  refused when that run's smoke job succeeded, or its jobs cannot be read), so main still tests every
  merged tree in full. Run the classifier against local history with
  `node scripts/ci/merge-group-classifier.mts --tested=<sha> --base=<sha> --head=<sha>`.
- **Separate workspace budgets.** A cold S0 validation took almost 19 minutes in run 42312939250,
  leaving too little of its 20-minute job for dependent workspace tests. PR and merge-group validation
  now delegate workspace tests to bounded shards; the PR's build, lint, schema, and contract lanes
  get a separate job. `dependent-tests.mts` assigns each whole suite or dependent subset to exactly one
  shard and verifies that a repo-wide run discovers every Turbo test workspace. The validation job
  plans the matrix (`--plan-shards=8`): one shard per four planned suites, eight for a repo-wide plan or
  whenever the plan is missing. Each shard splits by its position in the matrix GitHub built, so the
  list cannot drop a suite. Shards prefer the
  validation job's same-run Turbo cache but run their complete selected plan on a cache miss. The required
  `PR impact gate` fails unless validation, every workspace shard, and the event's other required lanes
  succeed. The PR merge base is pinned from the event's base SHA and passed to every job, so a later
  target-branch update cannot silently change their test scope. `scripts/test/merge-group-gate.test.ts`
  covers failed, cancelled, skipped, and missing results.
- **Merge-group batch routing.** After the validation job plans its shards, an auto-routed batch of
  more than one uses the configured `ubuntu-24.04` fallback when a fresh GitHub read confirms the
  exact caller repository is public. A recent fleet pickup does not establish that the whole batch
  can start within the queue deadline. Explicit pins, a single shard and other events retain the
  original route. Missing routing policy or unavailable public-price evidence fails validation
  before the shard matrix is queued.
  The visibility observation does not prove future capacity, total job cost, or budget admission.
  The routed workspace shards still check the sibling pins after checkout and before installing;
  `scripts/test/pins-wiring.test.ts` verifies that order and the shard's runner fallback.
- **Pull-request batch routing.** Auto-routed PRs in `hobo-ci.yml` and `release-hobo.yml` choose before any
  dependent jobs are queued. A trusted host may select the fleet only after it verifies a
  durable, exact-run capacity claim and Broker admission for the complete reviewed fan-out,
  including the eight-shard maximum and any separately selected box. The standalone action
  currently has no installed batch-claim authority, so it uses `ubuntu-24.04` after a fresh
  read verifies the caller repository and public standard-runner compute pricing. A missing
  policy or unavailable public-price evidence fails the route instead of starting the batch.
  The PR-only deps-image job also requires the route to succeed, and its candidate is
  checked without promotion; main runs the deps check in the workspace plan instead.
  Explicit pins still select their configured tiers. The public-price observation covers
  compute only; it does not establish availability, other costs, or financial settlement.
  GitHub documents [free standard-runner minutes for public repositories](https://docs.github.com/en/actions/concepts/billing-and-usage)
  and lists [`ubuntu-24.04` as a standard runner](https://docs.github.com/en/actions/how-tos/write-workflows/choose-where-workflows-run/choose-the-runner-for-a-job).
- **Trace export.** `.github/actions/ci-trace` runs `scripts/ci/ci-trace.mts` to export per-step timings
  (artifact names include a per-matrix `disambiguator`, usually `matrix.shard`, so parallel workspace shards
  do not collide on `upload-artifact`)
  from each job, so queue time and run time can be compared before and after a change. The script
  imports node builtins only, because the step also runs on jobs that skipped or failed `pnpm install`
  (an inert PR diff skips install in the off-path job). With `zod` it failed `ERR_MODULE_NOT_FOUND`
  there and turned a skipped job red (#1653's run 41583817166). `scripts/test/ci-trace.test.ts` pins
  the import rule; the hand-written parser emits byte-identical spans and summaries.
- **Relay and worker traces.** The box worker exports its own OpenTelemetry spans when an OTLP
  endpoint or `HOBO_CI_TRACE_FILE` is set: every GitHub call that changes something (runner created,
  runner deleted, run force-cancelled or re-run) and every structured log event, with a job's pickup
  split into queue, container start and runner registration. A run's trace id comes from its run id,
  and `ci-trace.mts` now uses the same id, so the job's Turbo spans and the worker's spans for that
  run form one trace. Runs were being cancelled with nothing recording by whom; a cancelled run whose
  trace has no `force-cancel` span was not cancelled by the worker. Settings and the span list are in
  [`packages/internal/ci/core/RUNNER-QUEUE.md`](../../packages/internal/ci/core/RUNNER-QUEUE.md).
- **Regenerated proxy bundle passes the generated-file guard.** `sandbox-proxy-bundle.ts` embeds relay
  sources, so changing them regenerates it with no generator change to stage, which the guard used to
  refuse. It now runs `generate-proxy-bundle.mts --check` for that file and allows the commit only when
  the bundle on disk is exactly what the generator emits.
- **Image builds read the checkout's pins.** `build.sh` runs inside a job container that carries the
  tool pins of whichever commit last built `hobo-ci-worker:local`. After a pull request pinned `syft`
  and rebuilt the shared image, `mise install --locked` failed on every branch without that pin
  (`syft@1.56.0 is not in the lockfile`, release run 42741596338). The script now ignores the image's
  baked `/etc/mise/config.toml`, and `scripts/test/ci-runner-image-contract.test.ts` pins that it does
  so before its first mise call.
- **A trace upload never fails a gate.** The `ci-trace` action's artifact upload is diagnostics. When
  GitHub's artifact service answered with an HTML error page, the upload retried for ten minutes and
  failed Main full gate after every gate in it had passed (run 43094500900), which also held back the
  release. The upload step is `continue-on-error`; the trace export, which is this repo's code, still
  fails loudly.
- **No serial PR jobs.** `ci-runner-image` and
  `secret-scan` skip the ts-autocode submodule checkout because neither installs packages.
- **Slot budget.** The box has two runner slots, so a job that gates nothing still delays every other
  run. Main full gate does not run on `merge_group` (it is not a required check, and the push to `main`
  re-runs the same tree), and `pr-offpath` diffs the PR merge commit against its first parent: when
  `affected-lanes.mts` prints nothing and no pin, submodule or package-boundary path changed, it skips
  install, the ts-autocode surface tests and `build:packages` and frees its slot in seconds.
- **Live data engines.** `data-live` runs the data packages' suites against a real PostgreSQL 16 and a
  real MongoDB 8 replica set (`pnpm run test:data-live`). A fleet job is a container on the host
  engine, so `scripts/ci/data-live-servers.mts` starts the two servers as *sibling* containers on the
  `bridge` network the job container is on and hands the suites their addresses there: a published
  port would bind the host's loopback, which is not the job's, and the fleet has no `services:`. The
  containers carry the lane's own label (`hobo.data-live`), not the worker's — the daemon removes
  lease-less containers under `hobo.ci/isolated` — and are bounded at 1 GiB each because they sit
  outside the job's cgroup. They are not started with `--rm`: when a server dies during start-up the
  start step prints its logs before removing it, and when the step itself is killed the failure step
  prints them.
  Teardown does not rely on the job surviving. An `always()` step removes the containers; a job that
  is killed never runs it, so each server runs under `timeout` and stops itself after 25 minutes
  (longer than the 20-minute job, so never under a live one), and every job's preflight removes
  containers of the lane older than 30 minutes. A leaked pair therefore holds memory for at most 25
  minutes and disk until the next job starts on that box.
  The job is in the worker's `heavy` memory class (it installs, builds about two dozen packages and
  runs six package suites, including Broker recovery against PostgreSQL). The two servers are **not** counted by admission — up to 2 GiB beside the job
  that the daemon does not see — which the heavy reservation is meant to leave room for; this has
  not been measured on a box.
  The images are digest-pinned in `packages/internal/data/core/deploy/live-engine-images.json`.
  MongoDB is started with `GLIBC_TUNABLES=glibc.pthread.rseq=1`: MongoDB 8's allocator misuses
  restartable sequences on Linux 6.19 through 7.0.13 (SERVER-121912), recent 8.0 releases refuse to
  start there, and until 8.0.37 they also refused on Ubuntu kernels that already carry the fix — the
  lane's first run failed on a GitHub-hosted runner for exactly that. With glibc owning rseq the
  allocator falls back to per-thread caches and the host's kernel stops mattering.
  Every `mongosh` the lane starts, and the compose healthcheck, runs with `HOME=/tmp`. The image sets
  `HOME` to `/data/db`, where mongosh keeps its lock files, and the image's entrypoint chowns that
  tree as the container starts. A readiness probe that created and removed a lock file there during
  the chown made it fail (`chown: cannot access '/data/db/.mongodb/mongosh/...json.lock'`) and the
  server exit during start-up, which failed the job on one pull request before any test ran.
  The suites do not run through turbo: it passes `HOBO_*` through without keying its cache on them,
  so a cached offline result would replay as a live pass. The lane's build step includes
  `@hobo/data-node-sqlite` because the fence test starts a Node worker that loads the provider's built installer.
  A green exit is not taken as proof either:
  the live tests skip themselves when their variable is missing, so the step ends with
  `data-live-servers.mts verify`, which reads the run's output and fails unless each of the six
  packages printed a summary and no test in it was skipped, failed or left todo. The start step
  prints the server versions and addresses the run was against. Five of these packages run under the root
  vitest config and `packages/internal/core/trails` under its own; both apply `HOBO_TEST_MAX_WORKERS` through
  `capVitestWorkers` (the root config through `vitestWorkerLimit`, which leaves `maxWorkers` out
  when no cap applies, as `exactOptionalPropertyTypes` requires). The step used to export the cap as `VITEST_MAX_WORKERS`, which Vitest lets
  override every config (single-worker pins included) and which `scripts/test/memory-env.test.ts`
  forbids in any workflow. The job is scoped by `scripts/ci/job-scope.mts` (below) to the live test files, so a
  pull request that cannot reach the data engines frees the slot after checkout
  (`scripts/test/job-scope.test.ts` pins the entry list and checks it against the repository, so
  changing the entries means changing that test); a manual dispatch always runs it, whatever its tip
  commit is. It never runs on the schedule or on `merge_group`: it needs a runner that can start
  containers, and a scheduled run would fail on its own whenever none is available.
  On a GitHub-hosted runner the servers are up in under half a minute and the suites take about a
  minute and a half.
- **PR jobs skip what the diff cannot reach.** `data-live` tests a fixed subject (its live suites with
  the root `vitest.config.ts` and its setup files). `scripts/ci/job-scope.mts` walks those
  entries' relative imports and `new URL(…, import.meta.url)` references, adds every workspace package the walk
  enters or names plus those packages' workspace dependencies, and prints `run=false` only when no path
  in the PR merge commit's diff lands in that set. Workspace-wide inputs, `.github/`, pins, submodules,
  the runner image and a computed or unresolvable import always run the check. A skipped step keeps the
  required check green, as on `pr-offpath`, and the job frees its slot after checkout. The script imports
  node builtins only, since it decides whether to install; `scripts/test/job-scope.test.ts` pins the walk
  and checks that the real entries scope without giving up.
- **State-machine verification runs only when the diff reaches the verification skills.** The four
  former `state-machine-verification` shards held a runner for 5 to 7 minutes each on every pull request and
  merge group. The PR impact plan's "Decide whether state-machine verification is needed" step pipes the
  event's diff (the PR merge commit's first parent, or the merge group's base, proven-tree delta
  included) into `scripts/ci/state-machine-scope.mts` and outputs `state_machines`. It is `false` only
  when no changed path lands in what the skills exercise: every `.agents/skills/verify-*` file, the two
  `scripts/verify-*state-machine*.sh` drivers, the job's install scripts, `hobo-ci.yml`,
  `.github/actions/`, the action pins, the job-scope CI inputs (pins, submodules, runner image, root
  `vitest.config.*`), root `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `turbo.json`,
  `mise.*`, `.npmrc`, `.node-version` and `tsconfig*.json`, every workspace-wide input `affected-lanes.mts`
  knows, and the workspace closure (from package manifests) of the six packages the job builds plus
  every package, file or directory a skill file or a reached shell script names. Relative imports of
  reached code are followed; a package-relative name such as `src/github.ts` counts when a reached
  package holds it and otherwise widens to the nearest existing directory. An empty diff, a missing
  base, an unreadable file, an unresolvable or out-of-tree relative import, a missing built package or
  no skills at all keeps it `true`. The job is skipped when the plan succeeded with `false`, and in a
  merge group when `pr-fabric-green` is `true`; `pr-gate` accepts a skipped run only in those two
  cases. A skipped plan (a signed local run) leaves the output empty, so the job runs. The job is not
  an attestation-covered job: a local run would need Java and TLC. Its build step uses
  `--concurrency=${HOBO_TURBO_BUILD_CONCURRENCY:-100%}`. It no longer builds `@hobo/cli`: since the skill runners leave package tests to workspace-tests, only those runners (in mutation runs, where they build it themselves) read the CLI. On an unbuilt worktree all 79 skills passed with no build except nine, and those nine passed once the six remaining packages were built. Without `@hobo/cli` the step is 55 Turbo tasks instead of 141; built cold (`--force --no-cache`, median of three on a 4-vCPU container) that is 34.5 s of wall and 33.9 s of CPU instead of 102.7 s and 95.9 s, and with a warm cache it restores 86 fewer task outputs. The lane has three shards. Each builds and
  runs `pnpm run verify:state-machines -- "--jobs=$(nproc)" "--shard=${SHARD}/${SHARD_TOTAL}"` from
  `LANE_SHARD` and `LANE_SHARDS`, which checks every third skill of the sorted list, up to that many at
  a time, each in its own scratch and Java temporary directory, and reports them in sorted order. As one
  job the 79 skills took 628 seconds at the median and 822 at p90, past the 480-second lane budget; in
  three shards the slowest, which holds `verify-ci-pool-routing` (386 seconds alone), takes about 407.
  The scope script also writes the selected skills: the sorted skills whose own files or walk (without
  the six built packages) reach a changed path. It selects `all` when the diff is empty, touches a
  driver, a workflow or root input, an all-lane input, or a path no single skill accounts for. With a
  selection it prints `shards=[0..n-1]` for at most one shard per skill, and each shard passes the
  selection to the verifier. Over 30 `main` commits, 16 selected 2 to 42 of the 79 skills and 14 ran all.
  `scripts/test/state-machine-scope.test.ts` pins the walk on an in-memory tree and checks that the
  repository's own skills scope without giving up.

## Reuse within one pull request job

The workspace planner reports whole package suites over a dedicated pipe only
after the shared build and every test command succeed. The scheduler discards
the report on failure or cancellation. File selections, Vitest slices, missing
tasks and the serial fallback never earn credit. No report survives a job or
enters the merge queue.

Pricing excludes those package tests but keeps boundary, dispatch, integration
and WIT checks. The affected lane asks Turbo for the selected unit tasks and
keeps every distinct command. A matching Vitest command with a unit lifecycle
hook or a separate browser environment still runs. Builds, lint, type checks,
schema and consumer contracts retain their original filters. When changing
these rules, compare executable task IDs and hashes with and without the
report, then run the manual CI impact model and lane tests locally.

The CLI protocol tests exercise the shipped MCP executable. The registered
launcher still starts from a source checkout. A Turbo test can bundle directly
when the CLI build exists. Direct runs without a prepared build retain the
normal build path.

The Turso database clock tests share no databases. Six real expiration waits
can overlap in a single Vitest worker. The ten-second TTL and delayed refresh
remain unchanged.

| Local workload | Baseline | Forecast | Measured | Observed saving |
| --- | ---: | ---: | ---: | ---: |
| 36 no-emit configurations, summed wall | 128.22 s | 8–14 s | 11.37 s | 116.85 s (91%) |
| Same configurations, process CPU | 248.51 s | 15–25 s | 17.45 s | 231.06 s (93%) |
| Turso, 128 tests, one worker | 102.09 s | 22–40 s | 26.46–28.36 s | 73.73–75.63 s (72–74%) |

These are component measurements. The compiler comparison counted each
configuration once, including optional checks. It required matching repository
inputs, successful checks and detection of an invalid assignment and an
unused error directive. Relay still uses TypeScript for its incompatible check.
In a full-coverage dry run, Turbo retained 659 of 701 executable tasks with
unchanged hashes. The difference was 42 duplicate unit tasks. Parallel test
durations cannot be added to estimate a workflow speedup.

On the Alchemy-only PR replay at `703859582`, pricing shard zero took
168.85 seconds with Turbo result caching disabled. Reusing the completed
workspace suite cut that to 92.51 seconds. On the cold build route, the
conformance and integration targets have the same 43 distinct build projects
as their combined Turbo graph. Building the union with the existing workspace
builder reduced the shard to 41.73 seconds. This replay already had the
workspace build outputs. It measures the marginal cost of the pricing lane
after that build, excluding checkout, bootstrap and the other lanes.

## The ci-gh-actions test suite

`packages/internal/providers/ci/gh-actions/vitest.config.ts` runs its test files in two projects. `shared` (everything
but five files) sets `isolate: false`, so the files share their worker's module graph instead of each
re-importing the `@hobo/*` graph; `restoreMocks: true` undoes a spy a test leaves, and
`test/setup/no-leaked-handles.ts` fails a file that leaves a timer, server, socket or child process
running in the shared worker. `isolated` keeps per-file isolation for the files that load Docker, Pact
or Dagger tooling, which could not be run in a shared worker where this was measured. A globalSetup
(`test/setup/tmpfs-tmpdir.ts`, declared once at the root, so it runs once) moves the tests' `TMPDIR` to
`/dev/shm` when it has at least 512 MiB free and can run a file from there, because every SQLite store
the tests open waits on an fsync per commit; `HOBO_CI_TEST_TMPFS=0` keeps the disk.

The suite also no longer runs pnpm (the `project` script is checked statically and its built CLI
started once), no longer starts a Postgres container only for `SELECT 1` (`ci-store-contract.test.ts`
runs the same pinned image), stalls 1 s less in the bootstrap shutdown case, starts no cleanup
`stop` for a local runner already stopped, keeps the daemon import cases from running a build outside
turbo, removes the fake docker directories it made, and declares `@hobo/stations`, so a change there
now selects the two ci-gh-actions tests that load it.

A later merge (#1792) brought the pnpm case back, and with it the pre-commit timeouts: `pnpm --filter
@hobo/ci-gh-actions project inspect` costs about 1.1 CPU-seconds for two cold node starts, and with
the hook's turbo run sharing the CPUs it reached the 10 s default (10.1 s and 10.2 s at a load of ~30
on 4 CPUs) and left its pnpm process running in the shared worker. It is the two cases above again.
The built CLI's start is a third of that CPU (3-4 s at that load, 9 s once at a load of 44), so its
case's budget now covers the child's own 30 s bound instead of the 10 s default, and the case's
`signal` stops the child if the case is cancelled anyway.

`relay-mcp.test.ts`'s journal-bounds case seeds a neighbour's rows between an account's events to
prove a read reaches past the old 10,000-row bounded look. Each seeded write commits on its own, and
21,500 of them were 85% of the case (1.8 of 2.2 s idle); with the hook's turbo run sharing 4 CPUs
with 16 busy loops it took 9-17 s and passed 10 s in two of three runs. It now seeds 10,100 rows,
just past the bound: 1.2 s idle, 4.3-6.4 s under the same load.

Measured back to back on one CPU (`taskset -c 0`, `CI=1`, `HOBO_TEST_MAX_WORKERS=1`, `TURBO_HASH` set
as under turbo, TMPDIR on disk) on a shared host: 145.6 s wall and 73.3 s CPU before (load 28.0 →
34.1), 44.9 s wall and 28.2 s CPU after (load 33.2 → 32.4).

## The hobo package's child-process tests

About 80% of `@hobo/cli`'s test time went to four files that start the `hobo` binary as child
processes, each spending seconds loading the CLI before doing any work. The suite now starts fewer of
them, and each of the rest from the built `dist` where TypeScript loading is not what it tests:

- `starter-deployment-end-to-end` runs the packaged `up` → HTTP → `down` lifecycle for one starter
  (fullstack). The four starter trees are byte-identical, and `packages/internal/core/commands/test/starter-end-to-end.test.ts`
  runs `new → codegen → build → /proof` for all four in-process.
- `persistent-local-deployment` walks one deployment through serve, reuse, edit and `down`, and
  expires one `--anonymous` deployment. `--temporary` takes the same TTL rule (`wantsAnonymousMode`), and
  `self-hosted-broker.test.ts` checks in-process, with the worker start stood in for, that the persistent
  lane asks for the TTL under each flag. Its cleanup, and the starter test's, runs `down` only while a
  receipt is left.
- `composed-temp-dirs` runs its fixture on bare node against `dist`, in seven cases instead of nine.
- `bin-opensesame` keeps the CLI's TypeScript loader (`--import` of `apps/cli/src/typescript-loader.ts`) only for the case about relaunching with the loader.
- `dev-devenv` exercises missing configuration and missing executable through
  the compiled launcher. Profile arguments, help, opt-out and signal forwarding
  still exercise the composed CLI. The signal test sends SIGINT after the
  fixture confirms it has installed its signal handler.
- `ci-runs` passes its no-op `sleep` from the shared harness, and `runtime-requirements` gives the oci
  placement case a ready stub host instead of equipping kubectl, asserting only that it gets past the
  runtime check.
- `login-device-grant` keeps the cases only the command shows; RFC 8628 protocol cases are in
  `oidc-device-grant.test.ts`.

- The package's `pretest` builds it outside turbo (`scripts/dev/ensure-built.mts`), so a local run does
  not test a stale `dist`.

Measured back to back on one CPU (`taskset -c 0`, `CI=1`, `HOBO_TEST_MAX_WORKERS=1`) on a shared host,
whose load rose through both runs: 896.5 s wall and 461.8 s CPU before (load 3.8 → 24.6), 460.4 s wall
and 241.9 s CPU after (load 24.6 → 37.3). CPU is the steadier figure. The wasm files, `fileParallelism`,
and the CLI's eager imports are left for later changes.

## Changed paths on stdin

`job-scope.mts`, `state-machine-scope.mts`, `dependent-tests.mts` and `impact-classifier.mts` read the changed paths that a
`git diff --name-only …` pipe gives them through `scripts/lib/read-stdin.mts`, not `readFileSync(0)`.
In Node 22, `import process from "node:process"` builds that module's exports from every property of
`process`. That opens `process.stdin`, and on a pipe libuv sets O_NONBLOCK on fd 0. If node reaches
the read before git writes, `readFileSync(0)` fails with `EAGAIN`. `artifact-trust` failed that way in
14 s on #1772, and the same job passed on other PRs. After an empty read, `readStdin` sleeps 10 ms on
`Atomics.wait` and reads again. It gives up only when nothing has arrived for 30 s.
`scripts/test/read-stdin.test.ts` runs the three scripts with a writer that starts one second late,
plus a late write larger than the 64 KiB read chunk. It keeps a `readFileSync(0)` control that must
still fail with `EAGAIN`, so the harness is shown to reproduce the failure; the control skips itself
on a Node/platform where fd 0 stays blocking, since the quirk it pins is libuv's, not the scripts'.
`scripts/lib/read-stdin.mts` is in the impact classifier's `SELF_PATHS`: changing the reader the
classifier itself reads stdin through counts as a classifier self-change. Edits to the reader or its
three callers also select `scripts/test/read-stdin.test.ts` + `job-scope.test.ts` in
`scripts/dev/relevant-check-policy.ts`, since the broad `test:scripts` lane is not part of the PR gate.

## Planner

`scripts/ci/dependent-tests.mts` plans a changed path outside every package (the root vitest config, a
shared setup file, a doc) by asking each other package whether its vitest config or a test reaches it.
It used to skip any package whose `test` script is not plain `vitest run` before asking, so a root
`vitest.config.ts` change ran `apps/cli` and missed `packages/internal/core/commands`
(`pnpm run build && vitest run`), whose config merges the root one; `test/setup/*` had the same gap.
Such a package is now asked like any other and runs whole when it is reached, since its script cannot
take a file list. The same question is now asked of every package that neither changed nor depends on
one, not only when a path outside every package changed: a package can import another's source by
relative path without depending on it, as the CI routing test did from `@hobo/stations` when it imported
`@hobo/economics-broker`'s `budget-signals.ts` without depending on `@hobo/economics-broker`, and a change to the imported
package used to skip that test. That test now lives at `packages/internal/ci/core/test/ci-routing.test.ts`, and
a `budget-signals.ts` change still plans it there. Only a concrete reach counts there.

A bare `"./"` or `"../"` string literal is an edge to its directory only where it can be a path.
`entry.startsWith("./")` in `packages/internal/core/kernel/src/plugin-manifest.ts` read as reaching every file of
`@hobo/core`, so any core change ran 53 whole suites and 53 subsets; a change to
`packages/internal/core/kernel/src/_generated/actor_host_port_pb.ts`, which no module of core imports, planned 13 whole
suites and 14 subsets when the edge was dropped. Those figures are a measurement of that day's
workspace, not something a test holds: `scripts/test/dependent-tests.test.ts` pinned the three counts
and went red on main when three packages the file does not reach were added. The case now counts no
package. It asserts that no module of `packages/internal/core/kernel/src` reaches the generated file (with the `./`
edge back, `plugin-manifest.ts` and `index.ts` do, and the failure names them), that `packages/internal/core/kernel`
runs whole, and that `packages/internal/economics/broker`, `packages/internal/core/contracts` and `packages/internal/data/events`, which import
`@hobo/core` and name nothing wider, are skipped. Adding a package changes none of that. The same
file's root-config cases list by name the packages whose vitest config merges the root one
(`packages/internal/core/commands`, `apps/cli`, and `packages/internal/providers/cloud/aws-yard` and
`packages/internal/providers/cloud/cloudflare-yard`, which took over the Alchemy provider tests, and
`packages/internal/providers/iac/alchemy-rivet`); that list changes when such a package is added, and the failure
says which list to edit. Nothing in CI runs this test file: `test:root` runs only `test/`, the unit
lanes skip `node:test` files, `scripts/dev/relevant-check-policy.ts` selects `read-stdin.test.ts` and
`job-scope.test.ts` for a planner change but not this file, and `test:scripts` is in no workflow. Run
it by hand after changing the planner: `node --import ./scripts/lib/ts-loader.mts --test scripts/test/dependent-tests.test.ts`
(or `pnpm run test:scripts` for the whole directory), with `turbo` on `PATH` for the two cases that
read the real turbo graph. The edge is dropped
only where the literal is provably a string test: the first argument of `startsWith`, `endsWith`,
`includes`, `replace` or `replaceAll` (what is searched for), an operand of `===`, `!==`, `==` or
`!=`, or a `case` label. Everywhere else it stays (`new URL("../", import.meta.url)` with or without a
comment or a cast, `join(__dirname, "./")`, `resolve(import.meta.dirname, "../")`, `cwd: "../"`,
`"../" + name`, and a replacement value such as `s.replace("@/", "../")`, which may be a path), and
it is the directory itself, not the `index.ts` inside it. The rule reads text, not a syntax tree,
since the planner runs on Node builtins before `pnpm install`; what it cannot tell keeps the edge. A trailing `// …` comment
between a call and the literal is read past before the literal is judged, so it can neither hide a
string test nor fake one; a `//` inside a string on that line is not a comment, and a literal that
sits in a trailing comment is still an edge. A template literal with a substitution
(`` `../${name}` ``) is no edge, as on main: the planner cannot tell what it names. An unknown or
unmapped change still runs everything.

A package's `package.json`, its `turbo.json`, its `tsconfig.json`, every tsconfig one of its scripts
names by path (`tsc -p tsconfig.build.json`, `tsc -p config/tsconfig.types.json`), whatever those
extend inside the package, and the `tsup.config.*` or `vite.config.*` beside the manifest when a script
runs that tool are inputs to whatever imports the package: `exports`, `type`, the task definition and
the compiler and bundler options decide what an importer gets. An `extends` that leaves the package
(the root `tsconfig.base.json`) is a path outside every package and is planned as one. No other
bundler config is followed (`esbuild.js`, a rollup config), nor a config a bundler config imports. A closure that enters a package reaches them, and
entering means importing it or naming one of its files; a directory read does not
(`join(here, "../../connectivity/contracts/pacts")` reads data the manifest does not shape, so only a
change under that directory selects the reader). Before this, nothing led from an `@hobo/x` import to
`packages/x/package.json`; the bare `./` edge hid that for core and cli, and without it a
`packages/internal/core/kernel/package.json` change planned 13 whole suites and 14 subsets. It now plans 70 and 56, a
`packages/internal/core/commands/package.json` change 6 and 3, and a `packages/internal/core/policy/package.json` change 25 and 13
(5 and 8 before, when its importers were never selected).

The planner's own time matters: `scripts/test/read-stdin.test.ts` runs it behind a late writer under
a 20 s guard, in the same step as the root type-check and the root tests. On an idle runner that step
took 12 s in all; on a busy one the planner alone passed 20 s, was killed (`null !== 0`) and failed
"PR impact validation" (run 42824059139). Eight busy loops on four cores reproduce it. The test sent
`docs/a.md`, and a plan for a path outside every package walks every package's tests: about 3 s on
main and 2 s on this branch when idle. Two changes answer it. The test now sends `pnpm-lock.yaml`,
which plans the whole workspace without walking a test (0.2 s) and still proves the late path arrived,
since the reason names it and an empty read says "empty diff". And the walk is about a third cheaper:
a path's package is found by walking up its directories instead of scanning every workspace, a path
many files name is resolved once, and the comment strip no longer backtracks over blank lines.
`dependent-tests.test.ts` ("the walk's cost") counts workspace comparisons and file lookups on a
40-package fixture, since a time budget would be the same flake again.

`pnpm-lock.yaml` plans the whole workspace only when it is the whole diff. Beside changed package
paths it widens nothing: the plan is the one those paths give, so `packages/internal/core/kernel/package.json` with
the lockfile plans what `packages/internal/core/kernel/package.json` alone does. That rule is `affected-lanes.mts`'s
(a lockfile-only diff runs everything; Turbo hashes each package's lockfile resolutions into that package's tasks), and the
planner takes it unchanged.

`scripts/ci/plan-replay.mts` replays the planner over the last N main commits (`--count=100`), each
with its parent as the base, and prints whole/subset counts. `--before=REF` compares against the
planner at REF. `--check` reads a second import graph from the syntax tree
(`scripts/lib/test-import-specifiers.mts`) and fails if a test whose imports or vitest config reach a
changed file is not in the current planner's plan; the misses of the planner at `--before` are printed
and do not fail the run. Run against the old planner, it reports the 41 `packages/internal/core/commands` tests a root
config change missed. The check graph covers import edges only, plus one manifest edge: an import of a
workspace package by name reaches that package's `package.json` and `tsconfig.json`. Path literals,
directories and data files a test reads, spawned programs and a tsconfig only a script names are edges
of the planner that `--check` does not check; `scripts/test/dependent-tests.test.ts` pins those on a
fixture and on the real tree, and `scripts/test/plan-replay.test.ts` pins the check graph. The
real-tree cases name packages and count none, so adding a package the change does not reach leaves
them alone (the Planner section above says what each asserts).

## Frozen proofs and live-repo tests

`scripts/dev/run-tests.ts` skips a frozen proof test that scans the live repo when its promoted package keeps
the maintained copy. The S0-04 codegen proof flagged ci-vercel's non-protobuf `src/_generated` files as
drift; `tools/schema-tools` already handles them, and the frozen proof cannot be edited.
The `unit` category runs `rootAndDraftUnitPatterns` from `scripts/lib/unit-test-selection.ts`: the
root `test/` files and the `src/draft` proof tests. The runner image contract names its inputs
`CI_RUNNER_BASE_DOCKERFILE` and `CI_RUNNER_BUILD_SCRIPT`; there is no separate Dockerfile alias.

## Runner image base digest

`packages/internal/providers/ci/gh-actions/deploy/ci-runner/build.sh` checks the pinned `debian:bookworm-slim` digest with
`scripts/ci/runner-verify-base-digest.mts` (anonymous Docker Hub registry API, digest compared against the
`docker-content-digest` header). The digest lives in both `FROM` lines (`base/Dockerfile`, `Dockerfile.monolithic`)
and in `CI_RUNNER_DEBIAN_BOOKWORM_SLIM` in `scripts/lib/ci-runner-contract.mts`; a Dependabot base-image bump that moves
only the `FROM` lines fails the contract test until that constant moves with it. `docker manifest inspect` from the worker image's Debian `docker.io` CLI
rejects that OCI index because its attestation children are OCI manifests, which failed the
`CI runner image (mise oci)` job on every dispatch. `scripts/test/ci-runner-image-contract.test.ts` pins
the check offline with a synthetic registry; `HOBO_CI_VERIFY_BASE_DIGEST=1` runs it live. The same
contract file expects every `mise.lock` tool (including `syft`) to be installed and version-probed in
`Dockerfile.monolithic` when the OCI path is not used. Until every box worker retags a syft-era image,
`ci-runner-preflight` also exports checkout `mise bin-paths` onto `PATH` when an older tag already ran
`mise install` but did not ship the new tool directory.

The same job runs inside a `--network bridge` container, where `127.0.0.1:5000` is the container's own
loopback rather than the host's local registry, so `mise oci build` failed after six seconds. `build.sh`
publishes the `hobo-ci-registry` container on a free loopback port (the box already had something on
5000, so a fixed `-p 5000:5000` failed with "port is already allocated"), pushes over that port, reads
the registry at the container's bridge address from inside a job container, loads
the OCI layout directly when the daemon uses the containerd image store (only the tool layers,
config and manifest; the base layers are already in its content store: 2 s instead of 33 s for the
skopeo archive of the whole image on a 4 vCPU host), else with skopeo (now in `system-packages.txt`) or, without it, pushes the layout to that
registry with `mise oci push --image-dir` and has the daemon `docker pull` it (the box's classic image
store cannot `docker load` an OCI layout), and retags
`hobo-ci-worker:local` only after the live preflight contract passes. Its change detection greps a
depth-2 diff of `HEAD~1`; before, it used `rg`, which the worker does not ship, so it never fired.
The optional GHCR push step calls `scripts/ci/push-ci-runner-image-ghcr.mts`, which retags
`hobo-ci-worker:local`, pulls, or rebuilds on the runner executing the push and emits a notice
instead of failing when the version tag is absent on that box. The script and its tests stay
Biome-formatted (`pnpm run lint:code`).

## Which runner a run uses

Every routed workflow starts with a **Route runners** job on a GitHub-hosted
machine. The run's jobs ask for the label it chose: the fleet (`hobo`, or
`hobo-trunk` for trunk events) while it is taking jobs, an enrolled local box
(`hobo-local-host`) when it is not, and `ubuntu-24.04` when neither is (the
Docker-dependent routed jobs ask for `ubuntu-26.04` instead, a label the box's
Docker-less local pool never serves; see the [release pipelines](../release/pipelines.md)). A
backend is taking jobs when a runner took a job for its label in the last 15
minutes, no such job has waited 120 seconds, none it took in the last hour
had, and fewer than 4 are waiting. The hour is deliberate: the probe is one
small job, and a run sent to the fleet because a runner took the probe at once
waited 17 minutes for runners. The route job reads the three longest finished
runs of the last hour to find such waits after their run has ended. The **Fleet probe** workflow, run every five
minutes and on manual dispatch, keeps a pickup on record for every label that
has a runner behind it. No pull request runs it, so no pull request's checks
carry a probe job that another pull request's probe can cancel. A label that
is down holds one probe job that goes on waiting, which reads as a label past
its limit; it has its own concurrency group, so it does not hold up the probe
of another label. A run that starts while a probe is under way waits up to 60
seconds for it before giving up on the fleet. Runs that start together take turns: one that started just
after another that has not chosen yet goes to GitHub-hosted. The two required
gates are always GitHub-hosted. A run that says `runner: ubuntu-24.04 (github)`
in its Route runners log was sent there for one of those reasons, and the same
line says which.

The deps image publisher samples Docker headroom with bind-mount and host-root
fallbacks.
Its publish job has 40 minutes: after a lockfile change it waits up to five
minutes for other isolated jobs and then builds the new deps image from scratch,
which ran past the former 20-minute limit and left main's release jobs without
the image.
The publish job runs on GitHub-hosted `ubuntu-26.04`, not `hobo-trunk`. From
2026-12-03 the trunk label was served by ARC pods with no shared pnpm store, where
the cold build downloaded every package from the registry, ran into the 40-minute
limit or was cancelled by the next main run, and never pushed. Release OCI builds
on `hobo-trunk` then failed as `hobo-ci-deps-layer-unavailable` because main's
deps tag was missing. The deps key names only the platform (`linux/amd64`), so a
hosted build publishes the tag that trunk consumers look up. The Actions runner
lint (`scripts/checks/lint-actions.ts`) allows `ubuntu-26.04` for that one job
(`ci-deps-publish.yml`'s `publish`) and no other job in the workflow; it asks
for `ubuntu-26.04` rather than `ubuntu-24.04` because the box's Docker-less local
pool registers runners for `ubuntu-24.04` (see the [release pipelines](../release/pipelines.md)).
Both publish relays run only for a `workflow_run` whose triggering event is `push`
and whose head repository is this repository. The `branches: [main]` filter matches
the head branch name alone, so a fork pull request from a branch named `main` would
otherwise check out the fork's commit and run its scripts with a `packages: write`
token. Both checkouts set `persist-credentials: false`.
The main-train release jobs that consume that image left `hobo-trunk` for the same reason: those pods pulled it for 15 minutes and failed every image leg at the 900-second materialize budget, so they run on GitHub-hosted `ubuntu-26.04` too (see the [release pipelines](../release/pipelines.md)).
Before tagging, `build-deps.sh` runs `scripts/ci/deps-layer.mts link` in the new
image with only the deps context and the files it stages. It stages that script and
every local module it imports (`scripts/lib/workspace-packages.mts`). Without that
module the check failed with `ERR_MODULE_NOT_FOUND` on 2026-12-05, after the first
hosted build finished, so no tag was pushed.
The mounted-job check that follows stages the deps context from
`depsContextPaths` (`scripts/ci/deps-key.mts --stage`), so that list carries the
same imports (`DEPS_LAYER_SCRIPT_IMPORT_PATHS`). They are staged, not hashed, and
the deps key is unchanged.
On a GitHub-hosted runner, `publish-deps.sh` prints `df -h /` and removes the
preinstalled .NET, Android, GHC and CodeQL toolchains before a cold build. On
2026-12-06, three hosted publishes received a runner shutdown signal (exit 143)
two and a half minutes into `exporting layers`, while runs that exported in
about 13 seconds went on to the image checks. The `df` lines show the free space
on the next run.
Release OCI hand-offs compare the image's version label with the release semver
without the tag's `v` prefix, the form the image build writes.
Each `Build all OCI images on tag` leg pulls the published deps layer before it
builds, with a 15-minute pull budget (`HOBO_CI_DEPS_MATERIALIZE_BUDGET_MS`) inside
a 30-minute job; the 7-minute default timed out on fleet runners.
**CI deps layer (pnpm)** builds the deps image in the runner's own Docker
context. It runs on the fleet box, or on the runner the route picks when the
fleet is not taking jobs; on a GitHub-hosted machine it first installs the
pinned toolchain (`.github/actions/ci-runner-preflight/hosted-toolchain.sh`),
because it may have to build the worker image itself. The same script installs
the checksum-pinned mise on a self-hosted runner whose image has none, such as
a Boat runner. Off the fleet it runs
`build-deps.sh` with `HOBO_CI_DEPS_VALIDATE_ONLY=1`: the whole deps Dockerfile builds into the
build cache, but the image is not exported and the build cache is not pruned
(a GitHub-hosted runner is killed exporting or pruning it, and nothing there
could use it), so the offline-install and
job-mount contracts run on the fleet only. `build-deps.sh` is part of the
deps layout recipe, so editing it moves `DEPS_LAYOUT.recipeSha256` in
`scripts/lib/deps-key.mts`; a change to image contents or paths also bumps
`DEPS_LAYOUT.version`. No gate waits for it.
Release OCI image inputs (`scripts/release/release-oci-affected.mts`) read
`packages/`, `apps/` and `tools/`, so an image's workspace closure resolves
packages from all three roots.
Each turbo input glob compiles to a regular expression once per run and is
reused for every tracked file, as are the lane globs in `scripts/ci/ci-lanes.mts`.
`scripts/ci/route-runner.mts` reads the GitHub event payload once per decision.

On the fleet, the deps layer is linked only into package directories the
checkout still has. A layer built before a package was removed from the tree
used to recreate that package's directory with only `node_modules` in it, and
the package-layout check (`konsistent`) then failed for a package that no
longer exists.

On a GitHub-hosted machine a job runs the same steps with no deps layer and a
cold pnpm store unless main has saved one, so installs are slower and the
tests are not. Jobs that run package tests download the image's pinned headless
shell first, and one storage test that needs the image's user is skipped
there. With a Docker engine present, the Postgres container tests run rather
than skip.
A dispatch's `route` input, or a committed `runnerRouting.pin` of `fleet`, keeps
every run on the fleet; no variable does. The runbook is
"Runner routing" in [`packages/internal/ci/core/RUNNER-QUEUE.md`](../../packages/internal/ci/core/RUNNER-QUEUE.md).

## Running a pull request's CI on your own machine

The slowest part of a pull request is often not the tests but the wait for a
runner. `pnpm ci:attest run` runs the covered CI jobs on the machine you are
sitting at, signs the result, and `pnpm ci:attest publish` pushes that record
to the `ci-attestations` branch. The **Route runners** job of the next CI run
verifies the record and the covered jobs are skipped: they need no runner, and
the remaining jobs follow the ordinary fleet routing decision.

When even the route job has no runner, `pnpm ci:attest fleet --local-signoff` uses
[`basecamp/gh-signoff`](https://github.com/basecamp/gh-signoff) to post
per-job commit statuses after choosing the local fallback and running the checks.
It first considers the committed fleet policy, routing slip, and queue; known
runner capacity stays ahead of the opt-in local fallback, and unknown capacity
waits. It verifies the exact
head, live remote base, local signature and event coverage first. The statuses
are separate from Actions job checks and do not by themselves satisfy the
current required checks or a merge queue's generated commit. The runbook below
documents installation, status names and the no-Docker partial result.
`scripts/test/local-attest.test.ts` and its `local-attest-signoff*.test.ts`
siblings exercise the CLI-to-`gh` contract with a
local executable and git remotes, including failed publication and stale or
partial evidence. `scripts/test/fleet-signoff.test.ts` exercises the fleet
selection and fallback execution. These TypeScript changes add no Protobuf or
CUE contract. Live observation of the fleet-to-signoff decision and GitHub
acceptance of these statuses remains separate evidence.

The route job plans the lanes with node builtins only; a lane whose `jobs` a
verified record covers is not planned.

Covered: the lanes for `pr_gate_plan`, `pr_gate_validation`, `workspace_tests`, `pr_affected`, `scripts-tests`, `pr-offpath`,
`ci-guard` and `secret-scan`, and
`release-contract` in `release-hobo.yml` when no release image is affected. Not
covered: `ci-runner-image`, `ci-deps-image`, the route
job and the gates.

The record is bound to one git tree and one base tree, and it is signed with a
key listed in `.hobo/ci-attestors.json`. The workflow reads that list at the
pull request's base commit, never from the pull request itself. The local run
executes the same commands as the workflow jobs, read from
`scripts/ci/attested-jobs.json`; a test fails when that file and a workflow
drift apart. When `main` changes a covered job, that test fails on a branch
rebased onto it until the file is updated, so a local run never signs for an
older version of a job. It has caught two such changes already: the stray-package
prune added to the S0 gate set, and the DCO check that now skips merge
commits.

What this does not give you:

- It does not make a pull request more trustworthy than before. A
  same-repository pull request can already edit the workflow that tests it.
  Reading keys at the base commit only stops a pull request adding its own key.
- Whoever holds a trusted private key can make the covered checks pass without
  running them. Keep the list short. Every entry has an expiry of at most 90
  days, which the verifier enforces, and removing an entry only affects events
  whose base no longer lists it.
- The commands under test run as the same user as the key. Steps get an
  allowlisted environment and a scratch `HOME`, which is hygiene, not a
  sandbox: never attest code you would not give the key to.
  The attestation tests run inside those steps too (`agent:check` selects
  them for changes to what they guard), so they set every variable they
  check and assume nothing about the host's environment.
- The secret scan is accepted only for the exact head and base commits that
  were scanned; every other covered job is bound to the tree.
- Protect the `ci-attestations` branch from deletion and force-push with a
  ruleset. An unsigned or altered record is refused regardless.
- Container-backed tests are skipped on a machine with no Docker engine. The
  record says whether there was one. Turbo still replays cached results, so
  `pnpm ci:attest run --fresh` is the way to run every task again.
- The pull request that adds a machine's key cannot be attested with that key:
  the key has to be on the base first.
- A merge-group run matches the record only when the queue builds the same
  tree. When it does not, the merge group runs in CI as before.
- If `main` moves after the local run, the trees no longer match and CI runs
  normally.

The full procedure and every limit are under "Signed local runs" in
[`packages/internal/ci/core/RUNNER-QUEUE.md`](../../packages/internal/ci/core/RUNNER-QUEUE.md).

`pnpm ci:attest publish` pushes from a scratch bare repository that borrows the checkout's
objects. Newer git (2.56 on GitHub's runners) moves a remote's tracking ref when a push names
that remote's URL, so a push by URL from the checkout itself would leave a new
`origin/ci-attestations` behind.

## Fleet acceptance timing

The in-memory job scenarios in `pnpm test:behavior` advance the Fleet clock
and Node interval callbacks by one device beat after submission and after
reconnection. They exercise the actual dispatcher and receipt queue. The
scenario teardown stops the agent and restores timers even on failure.
The outage and recovery checks each exercise an extra beat before inspecting
the queue. Polling deadlines and live transports still use wall time.
Changes to the production cadence need a replay of these
scenarios. Omitting the clock tick must leave the held job waiting.
Root TypeScript checking excludes `test/features`. Cucumber executes the
steps. The fixture leaves Protobuf, CUE and Pact contracts unchanged.

## Reading a main failure

`gh run view --log` and the web viewer can drop the tail of a long step, so a step can look as if it
stopped inside `test:unit` when Vitest passed and a later command failed. Read the raw job log instead:
`gh api --allow-escape-sequences repos/Hobo-Labs/HoBo/actions/jobs/<job-id>/logs`. That is how the
"unit test hang" on main turned out to be the live examples-console Cloudflare scenario failing in the
offline `test:behavior` lane; it now runs only under cucumber's `live` profile. Main full gate has a
20-minute job limit and step limits, `scripts/dev/run-tests.ts` kills a Vitest run after
`HOBO_TEST_RUN_TIMEOUT_MS` (default 600000), and main's workspace tests are affected-only:
`scripts/ci/dependent-tests.mts` runs changed packages whole and, in each dependent, only the test
files whose import closure reaches a changed file. Its first output line is the plan; to see why a
dependent's file was picked, pipe the same diff into the script locally without `--run`.

If Vitest's `Duration` is far below the wall time between its `Start at` and its summary line, the host
paused: both of Vitest's numbers come from the monotonic clock, which a suspended box stops.
`scripts/dev/run-tests.ts` prints `the wall clock ran Ns ahead of the monotonic clock` when the gap passes
30 s. Check the box's power and sleep settings before you tune Vitest.

Every `run-tests` lane also loads `scripts/lib/vitest-progress-reporter.ts` and Vitest's
`hanging-process` reporter. Every 30 s (`HOBO_TEST_HEARTBEAT_MS`) it prints `vitest progress: N/M files
done; running: <file> (<age>s)`, so a stuck file is named while it is stuck. A heartbeat that arrives
late on the wall clock but not on the monotonic one prints `the host was paused for about Ns`, which
places the pause in the log. The run ends with the ten slowest files. If the step dies with no summary,
the last heartbeat names what was running. If the log just stops, the box itself stopped.

## Gate steps that failed for their own reasons

Four steps in `hobo-ci.yml` failed runs whose change was fine. Each has a test in
`scripts/test/merge-group-gate.test.ts` or `scripts/test/ci-deps-image-contract.test.ts` that runs the
step's own shell or loads what the step loads.

- **Main's S0 step window.** "S0 gate set" had 12 minutes on main and 20 in the merge group for the
  same commands on the same runners, so a commit the queue had passed could time out on main. Both
  are 20; on a push that equals the job's own limit.
- **The deps layer job loads its test without an install.** `ci-deps-image` runs
  `scripts/test/ci-deps-image-mount.test.ts` under `node --experimental-strip-types` with no
  `pnpm install`. The test imported `storage-admission.ts`, which imports `zod`, so the step ended in
  `ERR_MODULE_NOT_FOUND` before Docker ran. #1792 moved the node:fs job-directory operations to
  `packages/internal/providers/ci/gh-actions/src/isolated-worker/worker-storage-fs.ts` (node builtins only, re-exported
  by `storage-admission.ts`), which the test imports. The job's path filter did not list that file, so
  a PR that broke it skipped the job; it now does. The contract test walks the test's import graph,
  refuses a package import anywhere in it, requires every file in it to be in the path filter, and runs
  the test in a copy of those files with no `node_modules`.
- **DCO check.** The step listed `origin/<base>..HEAD` including merge commits (the PR merge ref and
  an update-branch merge are made by GitHub and carry no sign-off), and ran without
  `set -euo pipefail`, so a `git rev-list` that failed read as zero commits and passed. It now lists
  with `--no-merges` into a variable first, and greps a variable instead of a pipe (an early `grep -q`
  exit under `pipefail` would read as a missing sign-off).

Two script tests were wrong about the tree they guard:

- **Single-worker pins are read under `CI`.** `scripts/test/memory-env.test.ts` holds every Vitest
  config that pins one worker to `capVitestWorkers(1)`. `apps/cli/vitest.config.ts` set
  `fileParallelism: false` (one worker, whatever `maxWorkers` says) next to
  `capVitestWorkers(process.env.CI ? 2 : undefined)`, which never took effect; it now says
  `capVitestWorkers(1)`. `packages/internal/core/commands/vitest.config.ts` pins one worker in CI only, a form the test
  did not recognise while still listing that config as required, so it failed behind the first
  failure. The test now loads the configs with `CI` set and accepts both forms, written with
  `capVitestWorkers` or with `vitestWorkerLimit` (which returns the same cap as `{ maxWorkers }`).
  The test imports the configs through `scripts/lib/ts-loader.mts`, because the core configs
  re-export `scripts/ci/vitest-core.js`, which exists only as `vitest-core.ts`: Vitest resolves that
  specifier and plain Node did not, so the test failed with `ERR_MODULE_NOT_FOUND` before checking a pin.
- **Git-fixture cases get 30 s.** Three cases in `scripts/test/stage-release-oci-app.test.ts` only
  spawn git against a fresh repository (no remote, no network), and such cases passed the 10 s default
  on a loaded runner.

## Running the scripts tests

`pnpm run test:scripts` runs every `scripts/test/*.test.ts` file and exits 0 on a healthy tree. It
is `scripts/dev/run-tests.ts --category=scripts`: the Vitest-style files run in one Vitest process, then
the `node:test`-style files run under `node --import ./scripts/lib/ts-loader.mts --test`, and a failure in the first no longer
skips the second. A file is `node:test`-style when it imports `node:test` (`isNodeTestFile`), whatever
else it imports. The script used to hand the whole directory to `node --test`, which cannot load a
Vitest-style file, so it reported one failure per such file (25 of them) on any tree and nobody could
use it as a gate.

The slowest scripts tests are kept cheap by sharing work, not by dropping cases (median of three
`node --test` runs of the file alone, user plus system CPU, on a 4-vCPU container):

- `lint-actions-runner.test.ts` lints its 49 fixtures in process through `lintActionsRepository`
  (with `HOBO_LINT_ACTIONS_SKIP_REMOTE_PIN_VERIFY=1` for the call, and an exception counted as the
  CLI's exit 1) instead of starting `lint-actions.ts` once per fixture; it still runs the CLI on
  the repository twice. 43.7 s of CPU and 54.3 s of wall became 2.4 s and 4.2 s.
- `check-package-boundaries.test.ts` runs the boundary scan once and its four tests read the same
  report: 31.6 s of CPU and 38.7 s of wall became 8.1 s and 11.2 s.
- `local-attest.test.ts` held 114 tests in one file, and its `local gh-signoff` suite alone took about
  100 s, so the shard that drew it (shard 3 of 4, with `fleet-signoff.test.ts`) was the lane's slowest.
  The suite now lives in `local-attest-signoff.test.ts` and `local-attest-signoff-git.test.ts`, which
  hash to shards 0 and 1, with the shared fixtures in `support/local-attest-fixtures.ts`. The same
  114 tests under `--test-concurrency=4`: 86.6 s of wall became 55.4 s, CPU unchanged (96.4 s and 92.4 s).

No workflow and no commit hook runs that lane. CI names single files instead: `hobo-ci.yml` runs a
few `node:test` files with plain `node --test` (type stripping), `release-hobo.yml` runs its Vitest-style files
with `pnpm exec vitest run`, and `scripts/dev/relevant-check-policy.ts` selects four sets by changed path.
`scripts/test/script-test-runners.test.ts` holds each of those invocations to the runner
`test:scripts` gives the same file.

`pnpm run test:changed` (`scripts/dev/test-selection.mts`) skips a selected test that sits inside a
nested package directory that is not a pnpm workspace member,
and lists it as `skip` in the plan. Such a package has its own manifest, Vitest config and
dependencies, so the root `vitest.config.ts` cannot load its tests.

GitHub's native `.github/workflows/actions.lock` must be regenerated with
`gh actions-lock` when verify fails: apply the CI `actions-lock-patch` artifact
(lanes runs carry it as `artifacts/actions-lock/actions-lock.patch` in the `lanes-<bucket>` artifact)
(do not hand-add `actions/cache/restore` or `actions/cache/save` lock keys;
composites pin restore/save in YAML under the existing `actions/cache@` entry).
Each workflow that calls an action has its own entry, `lane-bucket.yml` included, and a deleted
workflow's entry goes with it.
Dependabot bumps of a pinned action, such as `actions/setup-node` from v7.1.0 to v7.2.0, update
that action's SHA in each workflow entry and in the `dependencies` block of `actions.lock`, so the
lock stays in step with the workflow pins.
The relay can route the `actions lock` job to a hobo-local runner that has no
`gh` (the 2026-12-05 merge group for #3525 failed with `gh: command not found`),
so the job installs the checksum-pinned `gh` 2.106.0 the main gate uses before
it installs the extension, and skips that when `gh` is already on PATH.

Some runners (celesto) use umask 002. A test fixture whose file modes or
directory permissions it asserts, or which a permission check reads, sets
them explicitly (`chmodSync`, `mkdirSync(..., { mode: 0o700 })`) rather than
relying on the default umask: `scripts/test/oci-assemble.test.ts` and the
ceremony explorer under `apps/cli/test/evals/support/` do. `fileSettingsStore`
in `@hobo/ui-connect` creates the secret-store locator's directories
owner-only, so the owner write guard and sign-in cache accept them whatever the
umask.

Hosted Fabric workspace shards pass `save-playwright-cache: true` on
`matrix.shard == 0` only so parallel shards do not race on a cold Playwright
browser cache save (the same pattern as Turbo cache save on shard 0).

`release-ts-autocode.yml` uses `hobo-checkout` with `TS_AUTOCODE_SPARSE_PATHS`
so root manifest files are materialized outside cone-mode sparse-checkout (cone
mode alone cannot list `package.json` alongside directory cones).

## Checks that went stale on main

No workflow and no commit hook runs the scripts tests as a whole, only the files they name, so these
checks failed on main before anyone saw them:

- **`actions:lint` on the real workflows.** `main_gate_finish`'s second checkout lacked
  `clean: false` (a box checkout at the default path must set it). The lint's tests only linted
  fixtures; `lint-actions-runner.test.ts` now also runs it on the repository. The lint also refuses a
  checkout that sets `clean: false` twice: two branches that each add the line to the same checkout
  merge without a git conflict into a duplicate YAML key, which GitHub cannot parse, so the workflow
  does not run at all.
- **An enabled workflow the lint does not list.** #1688 added `fleet-enrollment.yml` (the fleet
  enrollment scorecard eval) without adding it to the lint's approved set, so `actions:lint` and the
  `lint-actions-runner.test.ts` repository checks failed on main and refused every commit hook that
  ran them. #1959 lists it in `activeCiFiles`, and its two jobs follow the rules the lint then
  applies: the trunk label expression (the workflow can be dispatched) and `clean: false` on the box
  checkout.
- **`fleet-enrollment.yml` in `actions.lock`.** The fleet enrollment workflow pins only
  `actions/checkout`; after #1688 the lockfile omitted that workflow until the merge forward,
  which made the standalone actions-lock job fail while the scorecard workflow still ran.
  `ci-runner-preflight` also restores the turbo cache through `actions/cache`, so the workflow
  lock entry must list that pin or the scorecard and strict-store jobs fail before checkout.
  The strict-store job targets `test/fleet-start-fence-handler.test.ts`, matching the
  handler suite shipped in `@hobo/ci-gh-actions`.
- **Who waits for the deps image.** `ci-deps-image-contract.test.ts` sliced the workflow from
  `main-gate:` to `artifact-trust:` and required that text not to mention `ci-deps-image`. #1840 put
  `main_workspace_tests` inside that slice, and it waits for the image on purpose. The test now reads
  each job's `needs`: the required PR jobs and `main-gate` must not wait for the image even through
  another job; only `main_workspace_tests` does (the plan job runs beside it). Neither is gated on the
  deps job's result, so a failed deps job leaves the shards to install for themselves.
- **Deps layout recipe digest.** `DEPS_LAYOUT.recipeSha256` was last right at #1741. #1740, #1747,
  #1816 and #1792 edited `build-deps.sh` only: disk and inode headroom checks before a rebuild, an
  unused-image GC when headroom is short, and resolving the toolchain image when it is not in the
  Docker context. The Dockerfile and the bucket
  script are unchanged, so image contents and paths are too: the digest is updated and
  `DEPS_LAYOUT.version` stays 1, which leaves the deps key and every existing layer as they were.
  The next edit did change the Dockerfile: the deps install now sets
  `npm_config_package_import_method=hardlink` and stages `node_modules` with `cp -al` instead of
  `mv`.
  An install flag is one of the things the rule names, so `DEPS_LAYOUT.version` is 2 and the digest
  is new: the deps key changes once and the image is rebuilt with the new recipe. The scripts lane
  only became a pull-request gate with #1962, which is how the stale digest was caught.
  The scripts regroup moved the bucket script to `scripts/ci/deps-layer-buckets.mts` and changed
  the script paths `build-deps.sh` stages. Those are payload paths, so `DEPS_LAYOUT.version` is 5
  and the digest is new.
- **Main shard planning vs Turbo affected.** The import-walk planner can list dependents Turbo
  would not schedule under `--affected`. `plan-main-workspace-shards.mts` and the shard CLI now
  intersect scoped plans with `turbo run test --affected --dry=json` at `TURBO_SCM_BASE` before
  balancing shards, so partition counts and weights match what each shard runs.
- **Repo-wide shard plan.** #1840 made `shardTestPlan` read the real `turbo run test --dry=json`
  graph for a repo-wide plan, while its test passes an in-memory tree of five fixture packages, so the
  real graph's packages were all "undiscovered". The graph is now a parameter (`TestGraph`, as
  `planCommands` already takes), defaulting to turbo. The test gives the fixture tree its own graph,
  and a second case partitions the real workspace list against the real graph.
- **Two memory-env checks after #1792 and #1833.** `scripts/test/memory-env.test.ts` read a
  hand-kept workflow list that still named `release-code.yml`, which #1772 deleted; it now checks
  every file in `.github/workflows/`. And #1833's live data lane exported `VITEST_MAX_WORKERS`, which
  Vitest lets override every config and the same test forbids in a workflow. The root vitest config
  and `packages/internal/core/trails`'s now apply `HOBO_TEST_MAX_WORKERS` through `capVitestWorkers` themselves, so
  the lane no longer exports anything.

## The cli package's test cost

The current layout separates CLI behavior, application builds and codegen.
The CLI tests use the pinned workspace tsrs to check freshly scaffolded projects.
The codegen tests compile consumers with tsrs, execute their output and verify
the resulting artifacts. The production compiler continues to use TypeScript.
The second declaration emission pass targets only generated files. The first
pass owns authored declarations. A build without the required TypeScript
manifest reports drift before emitting declarations or bundling the project.

The measurements below describe the earlier combined suite.

`packages/internal/core/commands`'s suite spends nearly all of its time compiling TypeScript inside the tests (codegen
passes over real projects), not sleeping, spawning or waiting on a network. What keeps it down:

- **One module graph per worker.** `packages/internal/core/commands/vitest.config.ts` keeps the root's `isolate: false`.
  Per-file isolation re-imported `src/index`, every `@hobo/*` dependency and the compiler for each of
  the 40-odd files. No file keeps state across files: env changes are restored in `finally`/`afterEach`
  (to the runner's value, not deleted), and every file that registers trainables or imports generated
  code in-process calls `resetTrainables()` after each test. The suite passes in file order and
  shuffled (`--sequence.shuffle --sequence.seed=<n>`).
- **Shared fixtures.** `test/support/built-starter.ts` builds each starter (`new` → `codegen` →
  `build`) once per worker and hands each caller a copy; a run-scoped `globalSetup`
  (`test/support/run-scratch.ts`) removes them. The cli config keeps the root's `globalSetup` list
  minus its wasmtime warm-up, which no cli test uses, so a setup the root adds later still runs.
- **Cheaper codegen passes, mostly from the declaration cache.** Codegen's compiler host takes the lib
  files and installed packages' `.d.ts` from a bounded cache (`packages/internal/core/codegen/src/declaration-cache.ts`, least
  recently used out past 2048 entries), so the two programs of a pass, and every later pass, reuse
  them; that is most of the win. Codegen also type-checks no declaration file, but it must still check
  tests and every other non-declaration file (`sourceDiagnostics`, so a missing global type a test
  file needs is still reported), which gives back much of that saving, and a project with
  `skipLibCheck` gains about nothing from it because the compiler skips declarations anyway. `typescript-app-build`'s fixture uses real
  `@types/node` (with `skipLibCheck`) only in the case that packages and runs the app.
- **Generated declarations checked on their own.** `codegen-app-compilation`'s three compile cases
  used to type-check all ~320 files of each program (TypeScript's libs, `@types/node`, the built
  `@hobo/core` and `@hobo/runtime-core` declarations), 2-5 s a case on a quiet machine and past the 10 s
  default with the pre-commit hook's turbo run sharing the CPUs. They now ask for the generated
  files' diagnostics only, from programs that share the dependencies' parsed source files, and a
  `beforeAll` pays the once-per-worker costs (the training stack's import, the first parse): 0.3-2 s
  a case and 1.5-6 s for the `beforeAll` under 8 busy loops on 4 CPUs, which timed out the first
  case (and at times all three, at 11-20 s) before.
- **Cheap refusals first, on authoritative inputs only.** `hobo build` refuses an explicit empty
  `services` list, or an explicit runtime for a Node app whose imprint's recorded inputs all still
  match, before its freshness gate regenerates the project. A project codegen has not generated (just
  scaffolded, or cloned without `.hobo/`) still gets the gate's drift answer
  (`test/build-before-codegen.test.ts`).
- **Workers.** CI runs one worker (`CI` set); elsewhere files spread across cores under the
  memory-derived `HOBO_TEST_MAX_WORKERS` cap. `typescript-project-codegen` is four files so it is not a
  single critical path. Case timeouts go through `test/support/slow.ts`, so `HOBO_TEST_TIMEOUT` can
  raise them on a loaded runner.
- **Lighter `hobo` processes.** `@hobo/codegen` loads `ts-autocode-training` only when a codegen
  directive scan runs, and `@hobo/commands/argv` exports `CANONICAL_VERBS` and `parseArgv` without the CLI.
  The compiler still loads with `@hobo/commands`: `ts-autocode-grounding`'s only export imports it, and
  the cloud loader takes its digest helper directly from there.

Measured on one CPU (`taskset -c 0`, `CI=1`, `HOBO_TEST_MAX_WORKERS=1`, `HOBO_TEST_TIMEOUT=600000`,
fresh `HOME`/`HOBO_HOME`/`TMPDIR`), back to back on a shared 4-CPU host: origin/main 550 s wall, 519 s
CPU (545 tests, load 16.5 → 12.5); after these changes 316 s wall, 303 s CPU (562 tests, load 12.7 →
8.4). Both runs fail the same 2 tests and one file, all because of this host: no `cue` v0.14.0 on
`PATH` (`codegen-schema-contract`), and a `/tmp/.hobo` marker above `os.tmpdir()` that `ci.test.ts` and
`shell.test.ts` read as a project root.

- **Worker image on PR deps rebuilds.** `ensure-ci-worker-image.mts` may pull `ghcr.io/.../hobo-ci-worker` on same-repo pull requests (not forks) so deps layer builds avoid a host `build.sh` when the runner lacks mise.
- **Release sparse cones.** `scripts/test/release-sparse-cone.test.ts` pins the exports in
  `scripts/lib/release-sparse-cone.mts` (for example `hoboReleaseSparseCones` and
  `filePathsRequiredByReleaseOciContractTests`) so release workflows do not drift from the cone list.

### Worker image downloads retry

The worker image's base layer downloads the GitHub Actions runner and Playwright's headless shell
with `curl`. A single connection reset from the CDN used to fail the whole image build, and with it
the CI deps layer job (seen on 2026-11-11: `curl: (35) Recv failure: Connection reset by peer`).
Both downloads now retry five times, on any error, three seconds apart; the pinned SHA-256 check
after each download is unchanged, so a retry can only produce the same verified file.

The optimizexp visual-discovery fixture now creates scripts/checks before writing the token contract, and the verify-dev-bootstrap mutation scratch creates scripts/dev before copying bootstrap.sh, so both harnesses run after the scripts move.

`codegen-drift.mts` reads the shared codegen inputs once per run, `ci-lanes.mts` reads the workspace inventory once per plan, `route-runner.mts` parses `.hobo/ci.json` once per decision, and `dependent-tests.mts` reads each working-tree and base file once per run; the digests and plans are unchanged.

A package's CLEAN stamp in `codegen-drift.mts` also covers its `package.json` and `@hobo/core`'s `src/cue.ts`. Codegen reads the manifest to choose between importing `@hobo/core/cue` and writing a vendored copy of that runtime, so adding or removing the dependency changes the generated parsers; before, a stamp from the old manifest let that drift pass until a full `codegen:check` ran.

### Persistent caching, dynamic scoping, and phase reuse

- **Balanced concurrency and delta-only Turbo caches.** `packages/internal/providers/ci/gh-actions/src/isolated-worker/job-memory-config.ts` (`BALANCED_TURBO_MEMORY_FLOOR_MB = 8192`) allocates multi-worker concurrency (`turboConcurrency: 3` at 8 GiB, `4` / `vitestMaxWorkers: 2` at 16 GiB) while keeping `<=4096 MiB` serial. `scripts/ci/turbo-cache-prune.mts` defaults to delta-only saves (`planPrune` avoids re-uploading unchanged HIT archives), and `.github/actions/turbo-cache/action.yml` plus `.github/actions/pnpm-store/action.yml` reuse exact `pnpm-lock.yaml` cache keys and report `cache-hit` outputs while preserving `archive-platform` isolation.
- **Relay `/v8/artifacts` router and provider replication.** `apps/relay/src/artifact-cache.ts` provides a content-addressed remote cache router mounted at `/v8/artifacts` behind bearer identity verification in `apps/relay/src/stateless-composition.ts`, and `scripts/ci/cache-sync.mts` selects healthy cache tiers (`cache-tier`, `cache-api`) and syncs new delta artifacts across remote providers.
- **Formal cache reuse and phase reuse helpers.** `scripts/checks/all-state-machines.sh` supports `--skills=` targeted invocation and `HOBO_SM_CACHE_DIR` with `scripts/ci/state-machine-cache.mts`, `scripts/ci/prefetch-formal-verification-tools.mts` honors `HOBO_FORMAL_CACHE_DIR`, and `scripts/ci/phase-reuse.mts` reuses prior verified green runs on matching tree SHAs when required gate jobs succeeded in the same repository.
