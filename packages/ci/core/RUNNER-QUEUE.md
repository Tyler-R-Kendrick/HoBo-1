# HoBo runner queue troubleshooting

GitHub shows **`queued`** (no steps, no runner name) when no self-hosted runner with the job’s label is online. HoBo CI jobs use **`runs-on: hobo`**. Those runners are **ephemeral JIT** registrations created by the HoBo CI relay when it admits a `workflow_job` webhook—not long-lived machines sitting in the org runner list.

## Symptom

- Workflow runs stay **`queued`** for minutes or hours (for example **HoBo CI Fabric** on a pull request).
- Manual **HoBo runner acceptance** with `jit_only=true` also queues if the relay is not dispatching.

A successful acceptance run on `main` or a feature branch only proves the relay worked **at that time**; org transfer or disabled providers can break dispatch without changing workflow YAML.

### Fork pull requests (untrusted code)

Release workflows (`release-hobo` and related) **skip Docker socket work and secret-backed publish** when `github.event.pull_request.head.repo.fork` is true. A lightweight `fork-policy` job documents the skip; contract/static jobs may still run on `hobo` without pushing images or uploading build artifacts that carry workspace `dist/` trees. Require human approval for fork workflows in GitHub branch protection if your org policy demands it.

## Root cause checklist (operator)

Work through these on **Hobo-Labs/HoBo** after an org/repo transfer:

### 1. GitHub App + webhooks

- HoBo CI GitHub App must be **installed on the Hobo-Labs org** (or updated) with access to **Hobo-Labs/HoBo**.
- App webhooks must target the **ingress front door** HTTPS origin (`workflow_job`, `workflow_run`), not a relay URL baked into the App settings. The front door reads **`.hobo/ci.json` at the event’s config ref** and forwards signed webhooks to the selected environment’s `relayOrigin`.
- For **local dev and agents behind NAT**, set `jobAdmission: "pull"` on the `local` environment (or rely on default pull inference for loopback relays). Run `hobo ci enable` against `.hobo/ci.json`, then **`hobo ci serve --environment local --installation-id <id>`** (or `createGithubJobPoller` in custom hosts) — no public URL on your laptop. `hobo ci serve` runs the same poller as the box worker below, every 15 seconds, for the repository it was started for once the relay holds a connection for it; a polled job goes into the relay's inbox and the relay's own tick admits it, so `hobo-trunk` jobs are admitted the same way as `hobo` ones.
- **Fork pull requests** never choose a contributor-controlled relay: routing uses the **base-branch** config ref and `selection.forkPullRequestEnvironment` when set.
- Webhook deliveries should be **200/202** in the GitHub App settings; repeated **401/503** means wrong secret or ingress/relay down.

See [`packages/providers/ci/gh-actions/ONBOARDING.md`](../../providers/ci/gh-actions/ONBOARDING.md) and [`packages/providers/ci/gh-actions/deploy/README.md`](../../providers/ci/gh-actions/deploy/README.md).

The `@hobo/ci-gh-actions` Biome lint now keeps engine-inventory lookups assertion-free, uses optional chaining for relay ref-prefix checks, explicitly guards test environments before use, and imports Zod as types only where only `z.infer` and `typeof z.json` are needed.

### 2. Repository connection (policy)

Runners tied to **`tyler-r-kendrick/HoBo` do not follow a transfer** to **Hobo-Labs/HoBo**. Re-run isolated repository onboarding:

- `connectIsolatedRepository` for **`Hobo-Labs/HoBo`** with required acknowledgments (`trustedRepositoryAcknowledged`, `publicRepositoryAcknowledged`, `acceptAllMatchingRepositoryJobs`).
- Provider offer enabled with current budget/observation evidence.

Without an admitted connection for the **current** repository full name, the relay ignores jobs even when webhooks arrive.

### 3. Isolated host (required for most CI here)

Admission sets **`isolatedRequired`** when the repo is **public**, on **`pull_request`**, or when the connection is isolated-only. That path needs an **isolated JIT host** on the relay—not the standalone Docker relay’s bridge-only mode.

**Paid path:** Vercel Sandbox (`provider: vercel`, `backend: sandbox`) on the hosted relay.

**Free path (budget exhausted):** add a zero-price **`hobo-box-worker`** offer with **`backend: isolated-container`** and `runsOn: hobo-isolated-worker` (see [`packages/ci/core/data-models/fixtures/valid/isolated-container-offer.json`](./data-models/fixtures/valid/isolated-container-offer.json)). Routing picks it when Sandbox reservation would exceed **`offer.budgetMicros`**. Launch requires the **isolated worker sidecar** on an operator-owned VM with Docker.

**Box mode (default): local SQLite + GitHub job poller.** The daemon keeps its own lease journal and webhook inbox in a SQLite file (`node:sqlite`, `@hobo/ci-core/sqlite`) under the user data dir — **`${XDG_DATA_HOME:-~/.local/share}/hobo-ci/worker.sqlite`**, override with **`HOBO_CI_WORKER_DB`**, never inside the checkout. With SQLite, admission defaults to **pull**: every **`HOBO_CI_JOB_POLL_MS`** (default 2000; minimum 2000) it lists queued and in-progress workflow runs for each connection's repository with the App installation token, keeps jobs whose only label is **`hobo`** or **`hobo-trunk`**, and enqueues a synthetic `workflow_job` delivery into the local inbox. A separate inbox drain pass (default every **≤5s**, budget **30s**, **5s** per delivery via **`HOBO_CI_INBOX_DRAIN_BUDGET_MS`** / **`HOBO_CI_INBOX_DELIVERY_TIMEOUT_MS`**) processes queued deliveries like signed webhooks, including the REST re-check of run and job; the admission tick only reconciles leases and dispatches so poll loops stay under slow-tick alerting. No Vercel relay, webhook ingress, or shared database is needed. The poller pauses on GitHub rate limits (429, 403 with `x-ratelimit-remaining: 0`, or fewer than 300 calls left) until the reset time. To stay well above that floor, every list read—queued, in-progress, newest and completed runs, plus every per-run job list—uses `If-None-Match` with the last ETag whenever one was returned (a 304 does not count against the installation's primary rate limit), rounds the completed-runs lookback down to 10 minutes so that URL holds still, and reads a completed run attempt's jobs only until it has seen all of them completed: a re-run is a new attempt and is read again. An idle poll then costs no rate limit; before, every poll re-read the jobs of each run completed in the last two hours (any workflow, up to 50). Because GitHub's status-filtered list has missed a queued run for over 16 minutes, each poll also reads the newest 50 runs with no status filter (same ETag rule) and unions them with the filtered lists. A refused GitHub read logs `hobo_ci_isolated_worker_github_read_failed` (path and status). `hobo_ci_isolated_worker_jobs_polled` is logged when a poll accepts or refuses a job, fails a read or pauses, and when its `waiting` queued `hobo` jobs (`run/job:result`, not newly accepted) change, then once a minute while they keep waiting. A duplicate queued poll delivery is checked against local pending demand and active leases; uncovered jobs are re-admitted through the relay at most once per minute per delivery id. When a poll's GitHub reads already show a run or job cancelled or completed, admission (at most every 30s) drops matching local pending jobs and unlaunched reservations, clears poll coalesce backoff, and logs `hobo_ci_held_job_pruned` without calling GitHub to cancel or rerun.

```sh
export HOBO_CI_CONFIG=/etc/hobo-ci/config.json   # or HOBO_CI_CONFIG_JSON; accounts + connections, no routing, no secrets
export HOBO_CI_GITHUB_APP_ID=…
export HOBO_CI_GITHUB_APP_KEY_FILE=/etc/hobo-ci/app.pem
export HOBO_CI_WORKER_PROVIDER_ACCOUNT_ID=box     # = offer.providerAccountId
node --import tsx packages/providers/ci/gh-actions/scripts/isolated-worker-daemon.mts
```

The daemon imports `@hobo/ci-gh-actions` and `@hobo/ci-core` from their built `dist`, so the start script first runs `pnpm exec turbo run build --filter=@hobo/ci-gh-actions` (a cache hit on a current tree, about 0.3 s) and refuses to start when that fails, logging `hobo_ci_isolated_worker_start_failed`. Before this, a checkout pulled past a new export started the daemon against the old `dist` and it crashed on a missing export (`createJobDurations` after #1663). Set `HOBO_CI_WORKER_BUILD=0` to skip the build when you build separately; a stale `dist` is then still reported with the rebuild command instead of a bare `SyntaxError`.

On start the daemon applies the config to the journal when it changed (a change refused because an active lease pins the provider identity keeps the stored policy and logs `hobo_ci_isolated_worker_configuration_kept`), and logs one `hobo_ci_isolated_worker_offer` line per offer with `launchable`, `enabled`, `concurrency`, `validUntil`, and `expired`. An expired `validUntil`, or one closer than `maxRuntimeMinutes + startupMinutes`, makes routing skip the offer.

**`HOBO_CI_CONFIG` carries no routing**. It and `HOBO_CI_CONFIG_JSON` supply accounts, budgets and repository connections. What chooses where work runs comes from the checkout's `.hobo/ci.json`: each of the box's own isolated offers takes `runsOn`, its provider kind and `enabled` from the committed provider with the same `id` whose `connectionRef` is `HOBO_CI_WORKER_PROVIDER_ACCOUNT_ID` (`oracle-free-isolated` in the `ci` environment), and its `concurrency` from `runnerRouting.box.slots`. The labels the box serves, advertises to the fleet as its capacity and decides slips for are `runnerRouting.labels.fleet`, plus `.trunk` when it keeps trunk slots. A replaced value logs **`hobo_ci_isolated_worker_offer_committed`** (`field`, `configured`, `committed`). An offer no committed provider names keeps what its configuration says and logs **`hobo_ci_isolated_worker_offer_uncommitted`** (with `conflicting: true` when two committed providers of that id disagree): unknown changes nothing.

The journal is always SQLite: `HOBO_CI_STORE` may only be `sqlite`, and the shared Postgres partition mode was removed with the hosted relay's database. `runnerRouting.box.jobAdmission: "push"` in `.hobo/ci.json` makes the worker wait for a relay to feed its inbox instead of polling. `hobo ci serve --with-worker` reads the store from the CI project config, `"store": { "kind": "sqlite" }` (the default, at `<HOBO_HOME>/ci/serve/worker.sqlite`). The contract suite (`packages/providers/ci/gh-actions/test/ci-store-contract.test.ts`) runs against that store.

Each job runs in a **fresh Docker container** with the official Actions runner JIT (`labels: [hobo]` or `labels: [hobo-trunk]`, matching the job). The container image is **hermetic**: OS + system packages + pinned Actions runner bundle in a digest-pinned base, then **one OCI layer per tool** from repo-root `mise.toml` / `mise.lock` via **`mise --locked oci build`** (experimental). Healthy jobs do not install Node, pnpm, cue, turbo, betterleaks, shellcheck, syft, or other pinned tools at runtime. As a compatibility path for an older image, preflight discovers missing checkout tools and installs only those with `mise install --locked`, logs the names and elapsed time, then reruns the contract. Whether or not anything was missing, it then resolves each `mise.toml` tool that `command -v` cannot already see with `mise which`, verifies that absolute executable, prepends its bin directory to the current process `PATH`, and appends those dirs to `$GITHUB_PATH` on GitHub Actions so `command -v` probes (for example `syft` on an image predating the syft layer) succeed after a shell-level `mise install`; tools already visible keep their existing resolution and are not resolved again.

### Rebuild the runner image (box worker)

`build.sh` reads tool pins from the checkout only (`MISE_IGNORED_CONFIG_PATHS=/etc/mise/config.toml`). The job container it runs in carries the pins of whichever commit last built `hobo-ci-worker:local`; without this, a pull request that pinned a new tool and rebuilt the image made `mise install --locked` fail on every other branch with `<tool> is not in the lockfile` (release run 42741596338, after an image built with `syft` pinned). `dev-env-smoke.yml`'s mise job sets the same variable for the same reason.

Run on a **native-arch Linux** host (arm64 box builds arm64 only; amd64 builds amd64 — no cross-compile). Requires **Docker** and pinned **mise** (`packages/providers/ci/gh-actions/deploy/ci-runner/mise-version.txt`). Set **`MISE_EXPERIMENTAL=1`** only for the build (the build script exports it).

```sh
# From repo root — exact command Tyler asked for:
bash packages/providers/ci/gh-actions/deploy/ci-runner/build.sh
```

That script:

1. Checks that Docker Hub serves the pinned **`debian:bookworm-slim@sha256:…`** digest (`scripts/ci/runner-verify-base-digest.mts`, anonymous registry API; `docker manifest inspect` from the image's Debian `docker.io` CLI rejects that OCI index) and that `skopeo` is on `PATH` or the engine loads OCI layouts (API ≥ 1.44), then `docker build` with context **`packages/providers/ci/gh-actions/deploy/ci-runner/`** (not repo root) → `hobo-ci-runner-base:local`.
2. Push the base to the local **`registry:2`** container **`hobo-ci-registry`** (recreated for each build with ephemeral tmpfs storage, published on a free `127.0.0.1` port so it cannot collide with anything already on 5000) so `mise oci build --from` does not pull from Docker Hub. The daemon pushes over the published loopback port; inside a job container the script reads the registry at its bridge address. The registry, its transient tags, the OCI layout and any temporary archive are removed after the load.
3. `mise install --locked` + **`mise --locked oci build`** — every configured tool layer from **`mise.lock`**, built with `SOURCE_DATE_EPOCH=0` so the image config, and with it the image id, is the same for the same inputs on every run and host (tool layers were already reproducible; only the config's creation time varied), and with `--no-mise`: the pinned mise binary is a cached layer of the base image (`build.sh` stages the host's into the base context), so `mise oci build` no longer re-gzips its 176 MB on every build (warm tail 13.3 s → 9.0 s on a containerd-store daemon). When the daemon uses the containerd image store, [`scripts/ci/load-worker-oci-layout.mts`](../../../scripts/ci/load-worker-oci-layout.mts) `docker load`s only the index, manifest, config and the layers after the base's (the base layers are already in the daemon's content store), about 2 s against 33 s for the skopeo archive round trip of the whole 2.4 GB image. Otherwise **`skopeo copy`** loads it as `hobo-ci-worker:<version>`. Without skopeo, `mise oci push --image-dir` puts the layout in the local registry and the daemon `docker pull`s it, because the classic image store's `docker load` reads only docker-save archives. The runner contract runs inside that candidate (inputs streamed in, no bind mount) before it is tagged `:local`.

Version tag: `node --no-warnings scripts/ci/runner-image-version.mts` (hash of `mise.lock`, `mise.toml`, base Dockerfile, `system-packages.txt`, and `build.sh` itself). When `hobo-ci-worker:<version>` is already on the host (a re-run, or main after the pull request that built the same inputs), `build.sh` skips the build: it runs the contract in that image and retags `:local`. On a local miss it next tries `ghcr.io/<owner>/<repo>/hobo-ci-worker:<version>` (lowercased `GITHUB_REPOSITORY`, default `Hobo-Labs/HoBo`), then runs that same contract before promotion. Only a registry miss, unavailable or failed login, or failed contract triggers the native build. The image and release workflows all call this script instead of treating an arbitrary existing `:local` as current. The monolithic fallback uses the same content tag and skip check. Every success prunes BuildKit to the hard cap and deletes unused worker tags other than the current and previous keys; `:local` and every tag of an image used by a running container are protected.

**When to rebuild:** any change to `mise.toml`, `mise.lock`, `packages/providers/ci/gh-actions/deploy/ci-runner/**`, or runner contract scripts. HoBo CI Fabric job **`CI runner image (mise oci)`** rebuilds affected-only on `hobo` when those paths change (needs host Docker socket — worker daemon mounts `/var/run/docker.sock` by default; set `HOBO_CI_MOUNT_DOCKER_SOCKET=0` to disable). On push, the job-level condition checks every commit's added, modified and removed file lists and skips the job when none contains an image input; missing file lists and forced pushes fail open toward building. A skipped job satisfies `needs` immediately, so Main full gate does not wait for a no-op. Inside a job container `build.sh` reaches the registry by the `hobo-ci-registry` container's bridge address (`127.0.0.1` there is the container's own loopback) and loads the layout with `docker load` when the image has no `skopeo`. When the job runs, its Detect step diffs `HEAD~1..HEAD` on a depth-2 checkout (the previous main commit on push, the base on a pull request's merge commit) with `grep`. It is skipped on `merge_group`, so a queue entry never retags `hobo-ci-worker:local` from an unmerged group commit; a pull request that changes the image inputs does retag it, but only after the runner contract passes inside the candidate. GHCR publishing runs on main only. `PR impact gate` and `Main full gate` declare `needs: ci-runner-image` (with `!cancelled()`), so a run that changes the image inputs starts its gate on the image it just built.

**Host disk between jobs.** Each job's Actions work folder is `HOBO_CI_WORKER_WORK_ROOT/hobo-<lease-id>`, bind-mounted into its container. On pass, failure, cancellation, crash or timeout, lifecycle teardown atomically renames it to `HOBO_CI_WORKER_WORK_ROOT/.retired/<lease>-<timestamp>` and triggers a single-flight background sweeper; the original path is free without waiting for recursive deletion. Startup reaps leftovers with the same inactive-lease and absent-container checks, then retires them too. Reaping lists work directories before reading leases afresh, protects every listed directory with an active lease even before its container exists, and retires nothing if that lease read fails. Startup and scheduled GC also trigger the sweeper. Drain-mode shutdown awaits it; handoff mode does not, because the successor's startup sweep finishes the work. `hobo_ci_work_dir_retired` logs the fast handoff and `hobo_ci_work_dir_removed` logs path, bytes, entries and elapsed deletion time; failures log `hobo_ci_work_dir_remove_failed`. Ticks over five seconds log `hobo_ci_isolated_worker_tick_slow` with delivery, worker/lease reconciliation and dispatch timings plus lease and pending counts. `/tmp` still lives in the `--rm` container. `ci-runner-preflight` also prunes untagged images over a day old and stopped `hobo.ci/isolated=1` containers over ten minutes old, then prints `docker system df`; unlabelled containers are never touched.

**Launch failure loop guard.** Every failed launch logs `hobo_ci_launch_failed` with its stage and job identity. Three failures for the same job attempt within 30 minutes cancel the lease, remove its work directory, log `hobo_ci_launch_parked`, and suppress replacement admission for 10 minutes unless the GitHub job state changes first. This prevents a persistent Docker or registration failure from repeatedly creating and deleting multi-GB, inode-heavy work directories.

**Workdir inode measurement.** On retire the worker logs **`hobo_ci_work_dir_inode_breakdown`** (`git`, `linkedNodeModules`, `pnpmVirtualStoreInWork`, `other`). Storage peaks learn **`localInodes`** — total workdir entries minus symlinked deps roots and an in-tree **`.pnpm`** virtual store — so the shared store and **`/opt/hobo-deps`** layer do not inflate admission. **`deps-layer.mts link`** collapses stray real **`packages/**/node_modules`** trees back to payload symlinks after a miss **`pnpm install`**.

**Shared packages and daemon GC.** Every job mounts the host pnpm store read-write at `/pnpm-store` and installs with `npm_config_package_import_method=hardlink`. The store and work root must be on one filesystem; daemon startup refuses a cross-filesystem configuration. Only scheduled daemon GC requests pnpm pruning; jobs and admission-pressure maintenance never do. A prune requires no active leases and no running container mounting the store, with Docker failure treated as busy. Per-daemon single-flight plus the cross-process `pnpm-store-prune.lock` beside the store prevent concurrent prunes. `pnpm-store-prune.stamp` persists each prune start before spawn and enforces the default **6-hour** interval across failures and restarts; `HOBO_CI_PNPM_STORE_PRUNE_INTERVAL_MS` overrides it with an integer of at least **60000**. The detached prune's entire process group is killed on timeout. Admission waits while pruning and logs `hobo_ci_storage_admission_wait` once with `message=pnpm store prune in progress`; non-rate-limited outcomes log `hobo_ci_pnpm_store_prune` with `{result, ms}`. At least every five minutes and on storage pressure the daemon removes unused `hobo-ci-deps-fetch:*` intermediates, all but the two newest non-local `hobo-ci-deps:*` images, unused worker versions other than the current and previous keys, dangling images, and BuildKit entries beyond the hard 4 GB default cap regardless of age. Both `:local` tags and images used by running containers stay.

**GHCR (optional, public repos):** when `GITHUB_TOKEN` is non-empty, the build logs in and can reuse or push `ghcr.io/<owner>/<repo>/hobo-ci-worker:<version>`. The optional push step runs `scripts/ci/push-ci-runner-image-ghcr.mts`, which retags `:local`, pulls, or rebuilds on the runner executing the push and skips with a notice when the image is still missing (fleet routing may place the step on a different box than the build). With no token, pull and push are skipped and no interactive login is attempted. A failed login also skips the pull and falls back to the native build.

**Release tag for HoBo CD:** when that push publishes a version GHCR did not have, it also pushes `release-<UTC yyyymmddHHMMSS>-<version>` (a failed release push is a notice, never a failed step). HoBo CD's `hobo-ci-runner-image` Freight source polls GHCR for those tags and rolls the new image across the runner hosts, pilot first, as the `hobo-ci-runner-fleet` Bindle; the hosts are Camps and each runs `hobo deploy agent run` beside its controller. Job routing does not change. What is declared, how a host enrolls and what CD still refuses are in [`deploy/runner-fleet/README.md`](../../providers/ci/gh-actions/deploy/runner-fleet/README.md). `hobo deploy agent run` with `HOBO_CD_RUNNER_HOST` registers the runner-host realizer (drain, swap the controller by digest, verify, restore on a failed verify), reading the worker's leases, its mesh advert and its admission marker from the worker's data directory. A local runner is realizable the same way: its controller writes its runner's GitHub presence (`runner-presence.json`) and its advert to its state directory and holds admission while the marker is there. A controller that runs as a process (the box worker and local runner today) is swapped through its daemon's supervisor (`scripts/controller-supervisor.mts`, releases staged by digest), not a shell script. Its releases are single-file bundles (`pnpm --filter @hobo/ci-gh-actions release:build`), each identified by its own bytes' digest and paired with the image of the same version in the fleet's Freight. A promotion of the fleet's node now writes each host's Set (Matching plans the Freight the source discovered onto the host's runner-host offering, its row pinned to the Freight's image and releases), and a host qualifies only on its agent's own converged report. A host is adopted into CD once (its first Set, before it is placed), and until the release indexes are published a process host's first release is adopted by hand, so hosts are still rebuilt as below until both are done.

**Deps layer:** `CI deps layer (pnpm)` builds `hobo-ci-deps:<toolchain>-<depsKey>` from the staged lockfile, workspace and dependency-field manifest data, optional npm/pnpm configuration, patches, platform, toolchain version, and an explicit deps-layout version. Layout recipe edits do not change the key unless that version is deliberately bumped; the job-side link/check script is staged into the deps context so mount verify can run `link`, but it is not hashed into the key. Node and pnpm mise entries are already covered by the toolchain version. The build verifies an offline up-to-date install, then proves the candidate under a real uid-1000 job-directory mount before promoting `hobo-ci-deps:local`. Fetch and install reuse the persistent host pnpm store through BuildKit's `hobo-pnpm-store` cache mount. The final image holds repo-relative `node_modules` trees and a key marker under `/opt/hobo-deps`, with no `.git` or files under `_hobo_work`. `scripts/ci/deps-layer-buckets.mts` partitions `.pnpm` entries into 64 reproducible `COPY --link` layers plus one residual layer. Every event first compares the computed key with the `hobo.ci.deps-key` label on `hobo-ci-deps:local`; an exact match skips resolution, verification, promotion, and build. After a read-only GHCR login, a miss checks the exact keyed local tag and then GHCR, skipping the build on either hit; a remaining non-PR miss defers to the publisher and daemon ensure loop instead of rebuilding on Fabric. A PR or publisher rebuild samples free inodes and bytes on Docker's data root before `pnpm install`/`mv` into `/opt/hobo-deps`; below **400000** inodes (`HOBO_CI_DEPS_BUILD_INODE_HEADROOM`) or **8 GiB** (`HOBO_CI_DEPS_BUILD_BYTE_HEADROOM`) it prunes only the BuildKit cache and refuses the rebuild if still short, so a key miss cannot `ENOSPC` main. Never `docker image prune -af`. PRs touching deps-build inputs run with `--no-promote` and never push. Neither Main full gate nor PR impact gate depends on this job. **CI deps image publisher** is a separate `workflow_run`/`workflow_dispatch` workflow that builds the key if no local candidate exists before pushing it; its failure never changes the fabric run's result.

The worker selects the deps image only when the lease repository matches **`HOBO_CI_DEPS_REPOSITORY`** case-insensitively (default **`Hobo-Labs/HoBo`**), **`HOBO_CI_DEPS_IMAGE`** (default **`hobo-ci-deps:local`**) exists, and its `hobo.ci.toolchain` label equals the `hobo-ci-worker:<version>` tag on the current worker image. A once-per-image-id probe checks payload readability and runner-directory writability; failure logs `hobo_ci_deps_image_fallback` with `reason=unwritable-workdir` and falls back. `prepareJobDirectory` creates and chowns the job root, `HoBo`, and `HoBo/HoBo` to uid/gid 1000 so `actions/checkout` can write `.git` inside the bind mount. After checkout, `scripts/ci/deps-layer.mts link` links `/opt/hobo-deps` into the checkout, including for mounted jobs. It links only into package directories the checkout has: a layer built before a package left the tree would otherwise bring that package's directory back holding nothing but `node_modules`, which failed the package-layout check on the first pull request after `packages/code` was removed. `Check deps layer match` additionally requires payload key metadata, `.modules.yaml`, the virtual store, root/workspace `tsx` resolution, and `pnpm exec`; every miss installs. The worker exports **`HOBO_CI_DEPS_LAYER`** only on successful selection, so mounted jobs claim the layer because the payload remains visible outside their mount. A pre-warmed container is reused only when image and deps key match the lease. Default-path box checkouts use `clean: false`, and exact-match gates verify the ts-autocode links. The daily scheduled Main full gate always installs as the correctness verifier, and other jobs retain their frozen install.

For immediate recovery from an unwritable promoted image, stop the daemon, run **`docker rmi hobo-ci-deps:local`**, and restart. Alternatively set **`HOBO_CI_DEPS_IMAGE=`** (empty) and restart to disable selection and the ensure loop. Setting `HOBO_CI_DEPS_REPOSITORY` to a non-HoBo name also disables HoBo selection. Redeploy the fixed daemon and rebuild the image before re-enabling it.

**Daemon-owned availability:** the worker no longer waits for a workflow event to produce the layer. On startup and every **`HOBO_CI_DEPS_POLL_MS`** (default **300000**, five minutes), it checks the head of its default-branch checkout. **`HOBO_CI_DEPS_ROOT`** overrides the default repository root derived from the daemon module, so the service manager's working directory does not matter. A changed head resolves the same toolchain as `build-deps.sh`: the checkout-computed worker tag when present, otherwise the versioned tag on `hobo-ci-worker:local`. It recomputes the key with that explicit toolchain; an unchanged key does no further Docker work. For a missing key it tries `docker pull ghcr.io/<owner>/<repo>/hobo-ci-deps:<key>`, then falls back to one background `build-deps.sh --no-promote` at a time. Success tags the candidate `hobo-ci-deps:local` and runs the daemon's shared keep-2 selector through `scripts/ci/runner-image-gc.mts`. Builds never block admission or consume a worker slot; they run under `nice`/`ionice` with **`HOBO_CI_DEPS_BUILD_MEMORY_MB`** (default **4096**) passed as Docker's `--memory` limit. `hobo_ci_deps_image_ensure_started` logs the key before work and `hobo_ci_deps_image_ensure` logs `{key, action: hit|pull|build, ms}` after success. A failed key read, pull/build, tag, or GC logs `hobo_ci_deps_image_ensure_failed` and retries with exponential backoff from one minute to 15 minutes, fail-open. Jobs continue using the ordinary worker image until the local tag is ready.

**Preflight:** every `runs-on: hobo` job starts with `.github/actions/ci-runner-preflight` (`scripts/ci/runner-preflight.mts`). Failures mean the worker image is stale — rerun `build.sh` on the box.

**CI fabric contract guard** (HoBo CI Fabric `ci-guard` job): `node --import tsx --test scripts/test/ci-runner-image-contract.test.ts` after install. The file uses `node:test`, like its sibling script contract suites; Vitest cannot discover those suites.

**Fallback:** if a tool cannot be packaged with `mise oci` (asdf backend, broken vfox hooks), use `Dockerfile.monolithic` and document why — see `packages/providers/ci/gh-actions/deploy/ci-runner/README.md`.

```sh
export HOBO_CI_WORKER_IMAGE=hobo-ci-worker:local
node --import tsx packages/providers/ci/gh-actions/scripts/isolated-worker-daemon.mts
```

**Graceful stop:** send **`SIGTERM`** (systemd/Kubernetes preStop). The default **`HOBO_CI_WORKER_STOP_MODE=handoff`** stops admitting work, finishes any in-flight poll or launch tick, releases leases that have no container, closes the store, and exits **`0`** without waiting for running job containers. The next daemon adopts those containers through startup and tick reconciliation, so supervisor restarts are near-immediate and trunk jobs are admitted again within seconds. Set **`HOBO_CI_WORKER_STOP_MODE=drain`** for host maintenance or decommissioning (for example `packages/providers/ci/gh-actions/deploy/restart-worker.sh`, which signals **`SIGTERM`** with drain as the default) to wait until every live lease **and** every still-running `hobo-*` container has finished. While draining, reconciliation does **not** abort a `running`/`dispatched`/`claiming` lease for a missing inventory row, does **not** retire its work directory when the container still exists, and does **not** stop unleased running worker containers. Drain reconciles before every count and exits only when **`drainJobInFlight`** reaches zero: running `hobo-*` containers and leases that actually hold a live container or in-flight launch (bare `reserved` rows without a container do not count). Poll/tick/inbox/gc/orphan work is bounded to **30s** on **`SIGTERM`**, with **`hobo_ci_drain_progress`** while either phase runs (default **`HOBO_CI_WORKER_DRAIN_TIMEOUT_MS=1800000`**, 30 minutes for real jobs; the supervisor's stop timeout must be longer). Reconcile cancels reservations whose GitHub run or job already finished, and **`HOBO_CI_WORKER_DRAIN_NO_CONTAINER_MS`** (default **30s**) drops drain holds for leases that never reach a live container. Drain closes the store and exits **`0`** when drained or **`1`** on timeout. In **drain** mode only, a second **`SIGTERM`/`SIGINT`** exits immediately when no `hobo-*` container is still running.

**Merge-queue admission (pull mode):** each job poll refreshes GitHub merge-queue positions (`HOBO_CI_MERGE_QUEUE_BRANCH`, default `main`) and admits `merge_group` jobs in queue order by head SHA; queue position overrides run `startedAt` when the snapshot is present. Runs whose head SHA is no longer in the queue are deprioritized but never cancelled. Merge-group cap and memory ignore leases in `stopping`/`stopped` and bare `reserved` rows; JIT empty-exit marks `stopping` before settle so cap and memory free immediately.

Job containers run as **`1000:1000`**; when the host Docker socket is mounted, **`createCliDockerDriver`** adds **`--group-add`** for the socket’s gid so in-container **`docker`** can talk to the engine (see **`cli-docker-driver.ts`**).

Job containers are created with **`--init`**. Their PID 1 is `sleep infinity`, which ignores `SIGTERM`, so without an init every **`docker stop -t 30`** ran its full 30 s while the finished lease still held its slot — and the poll tick reconciles leases serially, so that stop also delayed the next launch. Across 43 post-parallel runs the gap between a slot freeing and the next queued job starting had a median of **48 s** (p90 82 s). The change takes effect only after the box daemon is redeployed.

Force-stop settlement on the box worker **re-queues the reserved job** when GitHub still shows it **`queued`** (for example the ephemeral runner picked up a different workflow job first); the store dedupes pending demand.

**Runner exit frees the slot.** The runner start script sets `umask 022` before `run.sh` so job `mkdirSync` directories are `0755`, not world-writable (the Actions runner default umask is `0000`; OpenSesame refuses a world-writable PATH entry as `opensesame_bin_untrusted`). The JIT runner takes one job and exits, but the container (`sleep infinity`) keeps running. `startRunner` therefore writes **`/tmp/hobo-ci-runner-exited`** once `run.sh` returns, whatever its status. Each tick, reconcile checks for the marker with `docker exec <id> test -e` (30 s timeout; a failed check is retried, never treated as an exit) and stops and settles the lease. A slot no longer waits for the job poll (`HOBO_CI_JOB_POLL_MS`) to report the job completed, and a runner that died without taking a job no longer holds its slot until the lease's maximum runtime. Before stop, remove, work-dir retirement, foreign-runner yield, or orphan-container removal, the worker resolves which job GitHub assigned to `hobo-<leaseId>` via the Actions API (reserved run first, then in-progress workflow runs), adopts `actualJobId` / `originalRunId` when GitHub served a different job, and refuses teardown while that runner still holds an active job. Foreign-runner webhook yield retains the lease whenever that adoption still reports an active assignment (including when GitHub served the same job on the box runner but stale REST fields still name another fleet runner). If assignment attribution or the marker is unavailable on a **trunk-labelled** lease, reconcile also reads the original job when `actualJobId` is zero: a completed job whose `runner_name` exactly matches the lease authorizes the same stop on that tick. General leases retain the exact-assignment requirement and incur no additional reads. A swapped lease still checks only its actual job, so the fallback cannot stop a different job using the runner. Settlement requeues the reserved job when GitHub still shows it `queued`. A job can create the marker itself, but that only ends its own container early.

**Memory admission:** exact GitHub job names select `light` (3072 MiB) for guard/lint/contract jobs, `standard` (4096 MiB, the unlisted default), or `heavy` (6144 MiB) for turbo build/test and image lanes. The class remains the Docker `--memory` and `--memory-swap` hard limit and the `HOBO_CI_JOB_MEMORY_MB` value. Before three samples, admission reserves **1024 MiB light**, **2048 MiB standard**, or **4096 MiB heavy**. After three measured peaks for that job name, the last 20 peaks produce `ceil256(max(peak) × 1.25 + 256)`, clamped to 1024 MiB through the class size. An OOM within seven days forces the full class reservation and clears that name's samples. The unmeasured **Main full gate** trunk reservation is therefore 4096 MiB. Active reservations, the standard-sized warm reservation, and the learned trunk reservation must fit the budget. An untouched reservation waiting for a launch slot consumes no container-memory budget. Warm-container reuse compares class limits, not reservations, and the trunk reservation is recomputed on each admission as new peaks arrive.

Every admission and warm-reservation decision also samples `/proc/meminfo` once. The request must leave the configured host reserve (2048 MiB by default) after subtracting its reservation from `MemAvailable`. A blocked job logs `reason=host-available` with `availableMb`; an unavailable or invalid host sample falls back to the budget-only check. With a 13954 MiB budget and a 4096 MiB idle trunk reservation, the PR share is about **9858 MiB**: up to nine light, four standard, or two heavy PR reservations fit before slot and live-host limits. `HOBO_CI_WORKER_MEMORY_LEARN=0` restores full class reservations for every job and trunk.

Settlement reads the running container's cgroup v2 `memory.peak`, falling back to the v1 maximum-use counter, before stopping it. A readable peak logs `hobo_ci_container_memory_peak` with `jobId`, `jobName`, `memoryClass`, `limitMb`, `reservedMb`, and `peakMb`; measurement failure never blocks settlement. The reserved lease carries `Job.name` as `Lease.jobName` into both peak history and OOM recording. History is stored atomically in `${HOBO_CI_WORKER_WORK_ROOT}/memory-peaks.json` (default `${XDG_STATE_HOME:-~/.local/state}/hobo-ci/work/memory-peaks.json`). Missing or corrupt history starts empty, and `HOBO_CI_WORKER_MEMORY_LEARN=0` restores class-sized reservations without reducing container limits.

**CPU/IO priority and trunk-active PR cap:** rank-0 trunk containers get `--cpu-shares 8192` and request `--blkio-weight 800`; other jobs get 512 and 200 respectively. The 16:1 CPU ratio gives one trunk container about 94.1% of the CPU shared with one PR container on the four-CPU box. IO weighting is optional: the first weighted create/update probes support, and rejection logs `hobo_ci_blkio_weight_unsupported` once and continues with CPU-only weights. Warm spares start at PR weight and are reweighted with `docker update` when assigned. While a trunk lease is active, **`runnerRouting.box.prCapWithTrunk`** (default **1**) limits new non-trunk reservations; **0** pauses them. Existing PR jobs are not stopped, the cap disappears when trunk settles, and strict trunk-first ordering is unchanged. These settings take effect only after the box daemon restarts.

**Lease/container reconciliation:** at startup, before every admission tick, at drain start and on every drain poll, the daemon lists `docker ps -a --no-trunc --filter label=hobo.ci/isolated=1 --format json` and strictly parses the inventory. A lease with a running, starting or paused container is kept and is never reaped. An exited/dead container is settled through the normal runner-exit/job-completion semantics. Reserved leases are never treated as missing containers. For `dispatching`, `dispatched`, and `claiming` leases, the **two-minute missing-container grace** starts at `dispatchingAt`, not `createdAt`, so time spent waiting for memory does not consume dispatch grace. An in-process in-flight launch also protects its lease and work directory. Once the in-flight tick has finished, drain releases missing-container leases without that wait. Each release logs `hobo_ci_lease_orphan_released` with `leaseId`, `jobId`, `runId`, `state`, `reason`, `ageMs` and `memoryMb`. Admission therefore recomputes memory only from leases that survived the same tick's reconciliation. If launching leases still report memory but there are no worker containers, `hobo_ci_memory_without_containers` records the journal `inUseMb` and lease count.

Reconciliation inventories only containers with `hobo.ci/isolated=1`. It removes a running orphan after the grace period when Docker supplies `createdAtMs` and both the lease and GitHub custody checks are clear. Missing `createdAtMs` never implies age. Containers already in Docker `removing` state and in-flight orphan removals are skipped for the tick (no parallel `docker rm` races). Exited orphans are removed and logged as `hobo_ci_container_orphan_removed`; the protected pre-warmed container is not treated as an orphan. Removal failures log `hobo_ci_container_orphan_remove_failed`. A failed or timed-out Docker listing logs `hobo_ci_lease_reconciliation_failed`, skips the runtime reconciliation/admission pass and releases/removes **nothing** that tick: unknown inventory is never treated as gone, and drain retains conservative in-flight counts until Docker can be read.

**Orphaned GitHub jobs:** candidates identify the job the runner actually ran (`actualJobId`, falling back to the reserved `jobId`), not necessarily the lease's reserved job. Each reconciliation sweeps only this worker's active leases for an actual job assigned to `hobo-<leaseId>` whose container is missing or dead. Exited containers do not enter the sweep: normal exit-marker and exit-code-zero settlements enqueue nothing, while failed nonzero-exit and OOM settlements enqueue through the controller. The sweep reuses the tick's Docker inventory and makes no extra GitHub calls. Its first missing-container or dead-container observation starts the candidate's 60-second confirmation window. Later ticks drop candidates whose jobs completed, returned to `queued`, or moved to another runner. A job still `in_progress` on the same runner is then confirmed orphaned. The worker deletes the runner registration (accepting 204, 404, or the expected busy 422), force-cancels the actual job's run, and waits for it to complete. It then calls `rerun-failed-jobs` once per run attempt for `pull_request` and `push` events. A `merge_group` run is not rerun because its group has already left the merge queue; the log says the pull request needs re-queueing. Other events are not rerun. Candidates are capped at 200, expire after 30 minutes, and remain queued across GitHub 5xx or network failures. Candidate state is in memory. Active leases re-feed the sweep after restart, and controller settlement retains cancelled-lease candidates only in the current process; if that state is lost, GitHub's roughly ten-minute lost-runner timeout remains the fallback.

A feasible rank-0 job waiting for memory, the distinct-merge-group cap, or a slot blocks every lower rank immediately and on later passes until it is admitted. Non-zero ranks retain the HOL backfill window below. A trunk request larger than the whole budget cannot fit even when idle, so it never raises that lower-rank barrier and cannot starve PRs forever.

| Daemon variable | Default | Meaning |
|---|---|---|
| `HOBO_CI_WORKER_MEMORY_BUDGET_MB` | host/cgroup memory minus reserve | Total admitted memory; an explicit value may not exceed that derived ceiling |
| `HOBO_CI_WORKER_MEMORY_RESERVE_MB` | `2048`, minimum `2048` | Docker daemon, worker and page-cache headroom used by the budget ceiling and live `MemAvailable` guard |
| `HOBO_CI_WORKER_MEMORY_CLASS_LIGHT_MB` | `3072` | Light class hard limit |
| `HOBO_CI_WORKER_MEMORY_LIGHT_RESERVE_MB` | `1024` | Unmeasured light reservation; integer 512 through the light class limit |
| `HOBO_CI_WORKER_MEMORY_CLASS_STANDARD_MB` | `4096` | Standard class and warm-container hard limit |
| `HOBO_CI_WORKER_MEMORY_STANDARD_RESERVE_MB` | `2048` | Unmeasured standard reservation; integer 512 through the standard class limit |
| `HOBO_CI_WORKER_MEMORY_CLASS_HEAVY_MB` | `6144` | Heavy class hard limit and OOM/rollback reservation |
| `HOBO_CI_WORKER_MEMORY_HEAVY_RESERVE_MB` | `4096` | Unmeasured heavy and trunk reservation; integer 512 through the heavy class limit |
| `HOBO_CI_WORKER_MEMORY_LEARN` | `1` | `0` disables unmeasured and learned reservations, restoring full class admission |
| `HOBO_CI_WORKER_MEMORY_HOL_MS` | `60000` | Backfill window before a non-fitting head job blocks smaller jobs in the same non-zero rank; feasible rank-0 waits block lower ranks immediately |
| `HOBO_CI_WORKER_MEMORY_RAMP_MS` | `120000` | How long a started job's reservation stays counted against host MemAvailable while it grows into it (full until the container runs, then falling to zero); `0` stops counting running jobs |
| `HOBO_CI_WORKER_MEMORY_LOW_WATER_MS` | `60000` | Admission reads the lowest MemAvailable over this window, dropped when one of the worker's own leases ends; `0` uses the current reading alone |
| `HOBO_CI_JOB_MEMORY_MB` | class hard limit | Per-container value exported to the runner; fallback when its cgroup limit cannot be read |
| `HOBO_CI_JOB_POLL_MS` | `2000` | GitHub list-poll interval; minimum 2000, maximum 300000; cached ETags make unchanged lists free 304 reads ([finding 152](../../docs/ci/findings/0152-two-second-job-poll-and-hard-linked-deps-staging.md)) |
| `HOBO_CI_WORKER_WORK_ROOT` | `${XDG_STATE_HOME:-~/.local/state}/hobo-ci/work` | Host root for per-job work mounts, teardown and byte/inode pressure checks; same filesystem as pnpm store |
| `HOBO_CI_WORKER_WORKDIR_INODES` | `200000` | Expected host-workdir inode growth reserved per admitted job; digits only, `0` disables this root's reservation |
| `HOBO_CI_WORKER_CONTAINER_INODES` | `170000` | Expected Docker-writable-layer inode growth reserved per admitted job; digits only, `0` disables this root's reservation |
| `HOBO_CI_GIT_MIRROR_ROOT` | `/home/box/.cache/hobo-ci/git` on box workers (`/var/lib/hobo-ci/git` elsewhere) | Host root for per-repo **full** bare mirrors (`<root>/<owner>/<repo>.git`); falls back to `$HOBO_HOME/.cache/hobo-ci/git` when the preferred root is not writable; injected into job containers for checkout probe |

**Box routing policy is committed, not set on the box.** The slot split, trunk lending, the admission margin, the trunk fleet-defer wait and how the box sees jobs choose where work runs, so they live in the `runnerRouting.box` block of `.hobo/ci.json` ([ADR-0181](../../docs/design/adr/routing-slips.md#adr-0181)). The daemon reads that file from its own checkout once at start. A missing file, missing block or invalid routing policy prevents startup. Its start record carries `routingPolicy` (the loaded configuration path) and `commit` (the checkout’s `HEAD`).

| `runnerRouting.box` field | Committed value | Meaning |
|---|---|---|
| `slots` | `2` | Container slots; the box's own isolated offer takes this as its `concurrency`, whatever `HOBO_CI_CONFIG` says (logged as `hobo_ci_isolated_worker_offer_concurrency` when they differed) |
| `trunkSlots` | `1` | Slots only `hobo-trunk` jobs may use; at most `slots - 1` |
| `trunkLend` | `0` | `1` lends spare trunk slots to shared-label jobs while no trunk job waits |
| `prCapWithTrunk` | `1` | Maximum non-trunk leases admitted while any trunk lease is active; 0–8; no effect when trunk is idle |
| `mergeGroupLeases` | `1` | Maximum distinct merge groups with active reserved/running leases, grouped by `head_sha` |
| `capacityVolatilityMb` | `1024` | Extra MemAvailable margin in worker memory admission and in the slip's evaluation |
| `trunkHeadroomFleetDeferMs` | `45000` | After any Main Fabric trunk admission wait, cooperate when mesh `peerAbsorbSlots` &gt; 0; log `hobo_ci_trunk_fleet_defer_decision` and `hobo_ci_trunk_headroom_fleet_defer` on release |
| `jobAdmission` | `pull` | `pull` polls GitHub; `push` waits for a relay to feed the inbox |

| `HOBO_CI_GIT_MIRROR` | unset | `0` disables the box git mirror (jobs fetch GitHub as today); any other value or unset keeps Phase 2 on |
| *(job env)* `HOBO_CI_GIT_MIRROR_RESOLVED` | set by `hobo-repo-checkout` / `hobo-checkout` probe | Absolute path to a **full** bare mirror used for `objects/info/alternates` seeding before sparse/partial remote fetches; empty when mirror miss |
| `HOBO_CI_PNPM_STORE_DIR` | `~/.cache/hobo-ci/pnpm-store` | Shared content-addressed store mounted at `/pnpm-store`; empty disables it |
| `HOBO_CI_PNPM_STORE_PRUNE_INTERVAL_MS` | `21600000` | Minimum interval between idle-only store prunes; integer at least 60000, persisted across failures and restarts |
| `HOBO_CI_WORKER_GC_MS` | `300000` | Scheduled image, builder, store and dead-workdir GC interval; minimum 60000, capped at 300000 |
| `HOBO_CI_WORKER_BUILDER_CACHE_CAP` | `4GB` | Hard BuildKit cap independent of age |
| `HOBO_CI_DEPS_BUILD_INODE_HEADROOM` | `400000` | Free inodes required on Docker's data root before a deps rebuild; digits only |
| `HOBO_CI_DEPS_BUILD_BYTE_HEADROOM` | `8589934592` | Free bytes required on Docker's data root before a deps rebuild; digits only |
| `OTEL_EXPORTER_OTLP_ENDPOINT` | unset | OTLP/HTTP base URL; the worker posts traces as JSON to `<base>/v1/traces`. `OTEL_EXPORTER_OTLP_TRACES_ENDPOINT` is used as given instead. Unset means no export |
| `OTEL_EXPORTER_OTLP_HEADERS` | unset | `key=value,key=value` request headers for the export (values percent-encoded); `OTEL_EXPORTER_OTLP_TRACES_HEADERS` wins |
| `OTEL_SERVICE_NAME` | `hobo-ci-worker` | `service.name` on every span |
| `OTEL_SDK_DISABLED` | unset | `true` turns tracing off whatever else is set |
| `HOBO_CI_EVENTS_URL` | unset | CloudEvents receiver. Infrastructure events are POSTed there as `application/cloudevents-batch+json`; unset means none are sent |
| `HOBO_CI_EVENTS_HEADERS` | unset | `key=value,key=value` request headers for that receiver (values percent-encoded) |
| `HOBO_CI_EVENTS_TENANT` | `hobo-ci` | The authority in each event's `source` (`hobo://<tenant>/<stream>`) |
| `HOBO_CI_TRACE_FILE` | unset | Also append each export as one line of OTLP/JSON to this file (mode 0600); rotated to `<file>.1` past 64 MiB |

Startup fails unless every general class fits outside the trunk reservation and the heavy trunk class fits the full budget. Wait/admit decisions log `hobo_ci_memory_admission_wait` / `hobo_ci_memory_admitted` with `classMb` and `learned`; Docker-confirmed exit-137 OOM kills log `hobo_ci_container_oom` with the class and job name.

The daemon computes each job's heap from its admitted memory class and injects `NODE_OPTIONS=--max-old-space-size=<heap>` at container creation. `ci-runner-preflight` also runs `scripts/ci/memory-env.mts` before install (heap math lives in `packages/providers/ci/gh-actions/src/isolated-worker/job-memory-config.ts` so preflight does not load worker peak history). It reads the job cgroup limit and writes the non-blocked **`HOBO_NODE_OPTIONS`** (never `NODE_OPTIONS` through `$GITHUB_ENV`), **`HOBO_TURBO_CONCURRENCY=1`**, and the repo-owned `HOBO_TEST_MAX_WORKERS`. After a 768 MiB native/non-heap allowance, workers are `max(1, min(cpuCount, floor((limit - 768) / 1280) - 1))`; the selected heap is `min(3072, floor((limit - 768) / (workers + 1)))` MiB. The budget `(workers + 1) × heap + 768 <= limit` covers the planned parent and file workers when they inherit that heap setting. Some test launchers deliberately sanitize `NODE_OPTIONS`, and tests may spawn their own processes, so this is not a guarantee of peak memory usage.

The memory-class re-export is blank-line separated from the memory-peaks import for Biome `organizeImports`.

| Class | Container limit | Node heap per process | Max Vitest workers |
|---|---:|---:|---:|
| `light` | 3072 MiB | 1152 MiB | 1 |
| `standard` | 4096 MiB | 1664 MiB | 1 |
| `heavy` | 6144 MiB | 1344 MiB | 3 |

Configs resolve the smaller of their own cap and this value; CI does not export `VITEST_MAX_WORKERS`, which Vitest would apply after config resolution and after `fileParallelism: false`, overriding correctness-critical single-worker pins. Workflows retain a conservative 1-worker/1024 MiB fallback if preflight is skipped. The Main full gate's `check:all` step also sets **`HOBO_RELEVANT_CHECK_CONCURRENCY=1`**. If `test:unit` ends with exit 1 and no Vitest summary, look for `run-tests: vitest was killed by <SIGNAL>` in the log.

The required Scripts tests lane assigns tracked test files to four deterministic shards for pull requests and merge groups. Each shard derives its `--filter=<name>...` arguments from `scripts/ci/scripts-test-imports.mts`, which follows the complete relative-import graph through nested packages and both `src/` and `dist/` imports, plus the filters emitted by `scripts/ci/affected-lanes.mts`, and builds that union itself after restoring the `main-build` Turbo cache and the `scripts-tests` archive through `preferred-job: scripts-tests`; only shard 0 saves that archive. An empty two-commit diff base fails closed. The shards do not wait for the deps image. Each shard uses the configured worker cap for both Vitest and concurrent `node:test` files, and the PR impact gate requires every shard to succeed.

Release-integration shards use GitHub-hosted `ubuntu-24.04` runners rather than fleet slots. The new unfiltered PR/merge-group workflow gives each shard an 8-minute ceiling and gates their aggregate result separately from `HoBo release PR gate (required)`. Temporary Fabric shards are pull-request-only and do not join the PR impact gate. PR sidecars such as `ci-deps-image`, `pr-offpath`, `data-live`, `ci-guard`, and `secret-scan` have no shared canceling concurrency group.

**Disk and inode admission:** before each reservation, the daemon samples bytes and inodes on Docker's data root and the work root. Above 85% for either resource it runs the full non-pnpm GC described above at most once per 60 seconds, then samples again; decisions within that interval still use a fresh sample. Above 95% after pruning, the job waits and `hobo_ci_inode_pressure` is logged once per episode. A dispatch pass stops calling storage admission after its first refusal because pressure is host-wide. A trunk-label storage refusal blocks lower ranks and records `hobo_ci_trunk_wait` with `reason: "storage"`. Each admitted job reserves **bytes and inodes** from a **storage class** (`default`, `release_trunk` for Pages/npm/GHCR publish, `runner_image` for OCI gate builds); learned peaks from retired workdirs blend with class caps like memory admission. Defaults without peaks: **200000** workdir plus **170000** container inodes and class byte caps (release trunk **18 GiB** workroot + **6 GiB** container growth). Reservations on the same device add together; consumption since the oldest live grant reduces the outstanding estimate. If free space or inodes minus outstanding growth cannot fit the new job, the same rate-limited GC/recheck runs before the daemon waits and logs `hobo_ci_disk_reserve_wait` or `hobo_ci_inode_reserve_wait` once per episode. Grants without an active lease expire after a 60-second grace, and failed lease reservations release immediately. A live job's directory is never retired or deleted.

**The hobo fleet:** several box workers share one queue as members of the hobo fleet (`@hobo/fleet-core`, enrolled devices running the fleet agent), not through a relay mesh of their own. Ranking, claims, reliability, observation, member identity and the listing of members are the fleet's; see `hobo fleet status` and the [fleet package](../../fleet/core/README.md). The worker's memory, storage and host-health admission become its capacity in the fleet, and the fleet's verdict (`FleetCapacity`: live, healthy, total and free slots) is what routing reads.

**No hosted database needed.** A worker with `HOBO_CI_STORE` unset keeps its lease journal in SQLite on the box and polls GitHub itself, so the hosted relay is not in the path from a queued job to a running runner. `runnerRouting.box.jobAdmission: "push"` puts it back in it; the fleet does not need it.

**Tracing:** with an OTLP endpoint or a trace file set, the daemon exports OpenTelemetry spans (`packages/providers/ci/gh-actions/src/relay-trace.ts`; no SDK, no collector of its own). Startup logs `hobo_ci_trace_export` with what is enabled. Two things become spans:

- **Every GitHub call that changes something**, and every call GitHub refused or never answered: `POST …/actions/runners/generate-jitconfig`, `DELETE …/actions/runners/{runner_id}`, `POST …/actions/runs/{run_id}/force-cancel`, `POST …/actions/runs/{run_id}/rerun-failed-jobs`. Each carries the method, the route with ids replaced, the status, the repository and the run, job and runner ids. Successful reads are left out: the worker polls.
- **Every log event in this document.** An event that names a run joins that run's trace. `hobo_ci_job_pickup` becomes a span over the whole wait with three children: `ci.job.queue` (job created to admitted), `ci.job.container_start` and `ci.job.runner_register`.

A run's trace id is derived from its run id alone, and each job's Turbo trace (`scripts/ci/ci-trace.mts`, uploaded as the `ci-trace-*` artifact) uses the same id. Load both into one backend and a run reads top to bottom: queued, admitted, runner registered, Turbo tasks, runner deleted.

To answer "who cancelled this run?", open the run's trace. The only code that cancels a run is the lost-runner path, and it leaves `hobo_ci_orphan_job_confirmed`, a `DELETE` on the runner and a `POST …/force-cancel` span. A cancelled run with no `force-cancel` span was cancelled by someone else: a newer push, a person, or another tool using a token with `actions: write`.

**Events:** traces and logs are for reading; CloudEvents are for reacting. With `HOBO_CI_EVENTS_URL` set, the daemon also delivers the infrastructure facts among its log events as CloudEvents 1.0, mapped from the platform's event envelope as ADR-0046 prescribes. Each has a past-tense type, for example `ci.RunForceCancelled`, `ci.ContainerOomKilled`, `ci.RunnerLaunchFailed`, `ci.JobPickedUp`, `ci.WorkerDrainStarted` and `ci.HostInodePressureDetected`; the full table is `CI_INFRA_EVENT_TYPES` in `packages/providers/ci/gh-actions/src/cloud-events.ts`. A worker in a relay mesh also emits its capacity and availability: `ci.MeshNodeJoined`, `ci.MeshNodeLost`, `ci.MeshNodeDegraded`, `ci.MeshNodeRecovered`, `ci.MeshCapacityExhausted`, `ci.MeshCapacityRestored` and a periodic `ci.MeshCapacityReported`, and what became of the jobs it took: `ci.MeshJobDropped` with the reason, and `ci.MeshReliabilityChanged` each time its score moves a twentieth. `source` is `hobo://<tenant>/ci-worker/<host>/<start>`, `hoboseq` orders one worker start, and an event about a workflow run carries `hobocorrelationid: github-actions-run:<run id>`. Delivery is the CloudEvents HTTP binding in batched structured mode, best effort: a bounded queue, no retry, and `hobo_ci_events_export_problem` when batches fail. The hosted relay emits `ci.RelayStartFailed`, `ci.RelayRequestFailed`, `ci.WebhookIngestFailed`, `ci.ControlRequestFailed` and `ci.ReadinessCheckFailed` the same way.

No request body, response body, header or query string is recorded; JIT runner configs and tokens travel in those. Spans do carry repository names, run and job ids, runner names and job names, so point the endpoint at a backend that may hold them. A slow or dead endpoint cannot stall the worker: spans queue up to 4096, the oldest are dropped past that, a failed batch is not retried, and `hobo_ci_trace_export_problem` reports the counts at most once a minute. Shutdown waits at most 3 s for the last export.

This preserves PR isolation without Sandbox spend.

From [`packages/providers/ci/gh-actions/ONBOARDING.md`](../../providers/ci/gh-actions/ONBOARDING.md):

> The Vercel composition enables the isolated host only when Sandbox is explicitly configured. Without that configuration, isolated onboarding and dispatch fail closed.

PR CI (**HoBo CI Fabric** on `pull_request`) is always in this bucket for a public repo.

### 4. JIT label contract

- Workflows must use exactly one runner label. On the fleet that is **`hobo`**, or **`hobo-trunk`** for the jobs of `push`, `workflow_dispatch` and `merge_group` runs; a routed job asks for whichever label the route job chose (see "Runner routing" below). The relay rejects jobs with extra runner labels. Each JIT runner registers with the one label its lease's job asked for (`packages/providers/ci/gh-actions/src/runner-labels.ts`).
- Trunk-capable jobs that are not routed, in every enabled box workflow and in the installable smoke template (`packages/providers/ci/gh-actions/templates/hobo-ci-smoke.yml`, kept equal to `hobo-ci-acceptance.yml` and its pinned digest), ask for **`hobo-trunk`** through `${{ contains(fromJSON('["push","workflow_dispatch","merge_group","workflow_run"]'), github.event_name) && 'hobo-trunk' || 'hobo' }}`. This includes **PR impact gate** on `merge_group`; its `pull_request` runs use `hobo`. PR-only jobs, including Secret scan (trunk events scan history inside Main full gate), request plain `hobo`. The repository-variable kill switch `HOBO_CI_TRUNK_RUNNER` is retired ([ADR-0181](../../docs/design/adr/routing-slips.md#adr-0181), rule R2): no `vars.HOBO_CI_*` reaches a workflow, an action or a template.
- **Routed jobs** ask for `${{ needs.route.outputs.runner }}`, and the Docker-dependent ones for `${{ contains(fromJSON('["ubuntu-24.04","boat"]'), needs.route.outputs.runner) && 'ubuntu-26.04' || needs.route.outputs.runner }}`, which keeps them off the labels the box's Docker-less local pool serves; the main gate's shards ask for `${{ needs.main-gate-plan.outputs.shard_runner || needs.route.outputs.shard_runner }}`. A routed job requires a successful route decision. The route job ([`scripts/ci/route-runner.mts`](../../scripts/ci/route-runner.mts), [ADR-0181](../../docs/design/adr/routing-slips.md#adr-0181)):
  1. Reads the committed `runnerRouting` labels and pin from `.hobo/ci.json`.
  2. Uses an explicit `workflow_dispatch` or committed pin when one is set.
  3. In auto mode, reads the relay slip from `refs/hobo/routing-slip` using the job's token. A missing, expired, foreign or malformed slip stops the route step before it emits runner outputs. A signed test result can skip covered jobs. The remaining jobs use the same routing authority.
  4. Records the selected runner or the reason for refusal in the `hobo-ci-route` annotation. The main workspace plan reads the slip again before asking for shard runners.

- `scripts/lint-actions.ts` allows only those expressions and `runs-on: hobo`, bans every `vars.HOBO_CI_*` in `.github/` and in the templates (onboarding's relay-origin placeholder `${{ vars.HOBO_CI_RELAY_URL }}` in `hobo-ci-host.yml` excepted: it is replaced by a literal before installation and names a relay, not a route), and bans every routing name of ADR-0181's routing list as an input, output or environment variable. Its **`trunk-label-routing`** rule also fails a push/merge-group/dispatch-capable job on plain `hobo` and a PR-only job on the expression. Other repositories served by the same box must use the expression for their push, merge-group, and manual-dispatch jobs too: event rank alone does not reserve trunk capacity, and a shared-label runner can be assigned to an older PR job.
- A trunk-event job still requesting `hobo` logs **`hobo_ci_trunk_job_on_shared_label`** once per job, with `repository`, `workflow`, `runId`, and `jobId`. Treat that event as a workflow misconfiguration; it remains capped with shared-label demand.
- Registered JIT runners must match **`hobo-{uuid}`** name pattern (see acceptance workflow).

### 5. Budget and concurrency

The relay acknowledges a signed delivery as **`accepted`** once it is in its inbox; admission happens on the worker tick, on every host. When account/provider budget or concurrency is exhausted the job stays in the pending queue with no lease. Check `GET /ci/accounts/self/leases`, relay logs and the policy API; queued GitHub jobs will not start until a reservation succeeds.

Capacity goes out in admission order, not arrival order: `merge_group`, `push` and `workflow_dispatch` jobs first, then pull-request jobs, then `schedule`, and within each the run that started first. A pending job whose single label is `hobo-trunk` keeps trunk rank even if its run lookup fails; a `hobo` job takes its rank from the run event. The poller primes each run's event and start time from the run lists it already reads, without another GitHub request; a later lookup failure retains that rank. Within a run, the box daemon admits the job expected to take longest first: the median of that job name's last five successful durations, which the job poller learns from the jobs lists it already reads. A job with no history counts as 0, and the job id breaks any remaining tie. The history lives in memory and is re-learned from the two-hour completed-runs lookback after a restart. Reservations and reserved-lease launches both use this order. Deferred reservation applies it to the poller's accepted batch regardless of delivery order, and a swapped job re-enters it with the labels read from GitHub.

**`runnerRouting.box.mergeGroupLeases`** defaults to **1 distinct merge group** and must be a positive integer. The daemon groups active reserved and running leases by the run's **`head_sha`** in the admission cache, falling back to a run-specific key if that metadata is unavailable. Another job from a group that already holds a lease is admitted, still subject to memory, slot, and trunk rules; a different group waits and logs **`hobo_ci_merge_group_cap_wait`** once per job with its **`groupKey`**. Finishing the group's last active lease frees the cap, and a waiting merge group never blocks a push job from taking trunk capacity. Set the repository merge queue's **maximum pull requests to build** to **1** on this 16 GiB box too: that is a repository setting, not code, and limits how many groups GitHub builds in parallel before they reach the worker.

Each runner registration logs one **`hobo_ci_job_pickup`** JSON event per lease with **`jobId`**, **`runId`**, **`runEvent`**, **`label`**, **`admittedAt`**, **`containerStartedAt`**, **`runnerRegisteredAt`**, **`admittedToContainerStartedMs`**, and **`containerStartedToRunnerRegisteredMs`**. When the polled or ingested job supplied its creation time, the record also has **`jobCreatedAt`**, **`jobCreatedToAdmittedMs`**, and total **`pickupMs`**. Unknown metadata is omitted, and these records add no GitHub calls.

**`runnerRouting.box.trunkSlots`** defaults to **1** when **`slots >= 2`**, otherwise **0** (explicit values remain validated from 0 through `slots - 1`, and the box's own offer takes `slots` as its `concurrency`). It sets aside slots whose runners GitHub can assign only to **`hobo-trunk`** jobs. Shared-label runs, including push jobs mistakenly still on `hobo`, hold at most `slots - trunkSlots` active leases. Strict mode is the default: **`trunkLend: 1`** lends spare trunk capacity to shared-label jobs while no trunk-label job waits. Once one is pending without a lease, the cap applies. In either mode, a trunk-label job that cannot reserve cancels the newest general lease still in `reserved` with no container, runner, or host run, requeues its job, and retries in the same pass. This also lets trunk demand beyond the reserved slot count reclaim general reservations. Leases with a launched host or running job are never cancelled. An idle pre-warmed container has no lease and does not count against the slot budget; launch renames and reuses it. If GitHub gives a trunk runner to another job, the original queued job becomes pending again and takes the next free slot rather than waiting for the borrowed runner to finish, unless this worker already has an idle registered runner with the same label that GitHub reports as unbusy; that runner takes the original job without fresh demand. This requeue reads the still-queued job directly, independently of the poller's duplicate delivery marker, and launches the replacement with the job's own label. The swapped lease continues the other job untouched, while replacement detection permits only one unswapped active lease for the original job.

The target is for a queued main or merge-group job to be admitted on the **next daemon tick after a slot frees**, normally seconds after the poller discovers it. A second trunk job may take a free general slot immediately, or reclaim an unlaunched PR reservation, ahead of all queued PR work. This trunk-to-general borrowing does not depend on `trunkLend`; that setting controls only the opposite direction. **Running PR jobs are never preempted**, because killing one would lose its work and fail its PR check. Label separation keeps GitHub from handing a trunk runner to an older PR job.

A trunk job that cannot reserve for more than **10 s** logs one **`hobo_ci_trunk_wait`** JSON event per wait episode with **`reason: "lease-capacity"`**, **`waitedMs`**, **`repository`**, **`runId`**, and **`jobId`**. Its wait clock survives across relay ticks and resets after reservation or when the job leaves the queue. Use this to separate lease-capacity starvation from job discovery and container startup.

The daemon change and its `runnerRouting.box` trunk settings take effect only after the box daemon restarts.

### 6. Overflow (Hostinger ARC, GitHub-hosted)

Overflow is off until you enable it. When enabled, Hostinger ARC (`runsOn: hobo-arc`) and GitHub-hosted (`runsOn: ubuntu-24.04`) compete with every eligible offer under the account’s budget objective. Policy rejects `ubuntu-latest`.

`.hobo/ci.json` `environments.ci.policy.providers` ships both enabled, like every other provider:

- `github-hosted`: `kind: github`, `connectionRef: github-hosted`, `runsOn: ubuntu-24.04`, `enabled: true`.
- `hostinger-arc`: `kind: kubernetes`, `connectionRef: hostinger-arc`, `runsOn: hobo-arc`, `enabled: true`, and `scaleSet` with `name`, `namespace`, `minRunners`, and `maxRunners`. The runtime offer uses backend `gh-actions`. `isolated-container` stays paired with `runsOn: hobo-isolated-worker` on the box worker.

The GitHub Actions route job reaches ARC through the `runnerRouting.externalPools` entry `{ "labels": ["hobo-arc"], "runnerNamePrefix": "hobo-arc-", "maxRunners": 4 }`. It routes as provider `arc` (spend basis `prepaid-host`, the prepaid Hostinger VPS) under the same slot cap and wait refusal as the Agent37 pool, and the fleet probe's `hobo-arc` job supplies its pickup or refusal evidence.

Anti-loop: a job already labeled `ubuntu-24.04` or `hobo-arc` stays on that member and is not sent back to hobo. Queued demand for a GitHub-hosted or ARC offer keeps that concrete label instead of `hobo`. The isolated controller can abort Vercel Sandbox and `hobo-box-worker` leases. Kubernetes runner leases keep their own lifecycle.

#### Host health

Memory and storage admission answer for one job at a time. The daemon also watches the machine as a whole and logs **`hobo_ci_host_health`** with `state`, `previous`, `reasons`, `loadPerCpu`, `memoryAvailableFraction`, `storageFreeBytesFraction` and `storageFreeInodesFraction` (the worst of Docker's data root and the work root). It samples at most every 10 s from the dispatch tick.

| State | When (defaults) | What the daemon does |
| --- | --- | --- |
| `ok` | below every threshold | nothing |
| `pressured` | 1-minute load ≥ 1.5 per CPU, available memory ≤ 15%, or free bytes or inodes ≤ 15% | runs storage collection as soon as the current tick ends when the reason is storage, instead of at the next `gcIntervalMs` |
| `critical` | load ≥ 3 per CPU, available memory ≤ 7%, or free bytes or inodes ≤ 5% | critical storage also refuses the box's labels in its routing slip, busy or not, when nothing else can take the job (see "The routing slip issuer (box)") |

The state rises only after three consecutive samples worse than the held level and falls only after six better than it, so a single spike or a single quiet sample does not move it; a run that moves between two bad levels settles on the milder one. Load is divided by the host's logical CPUs, not the daemon's cgroup share. A sample that takes longer than two seconds counts as unread, so a stalled disk cannot hold up the dispatch tick. A lasting `pressured` or `critical` state is logged again every five minutes; a sample that cannot be read logs **`hobo_ci_host_health_sample_failed`** and leaves the state as it was. A job that was assigned a runner and then failed in **Set up job** with no log, minutes later, is the signature to check this record against: the runner died with the job, and a dead runner's run is force-cancelled and re-run.

Host health does not stop admission by itself: memory and storage admission still decide whether a job launches. It changes where runner routing sends work that has not been queued yet, through the routing slip the next route job reads.

**PSI, CPU admission, and stall recovery (Linux):** the dispatch tick also logs **`hobo_ci_host_resource_pressure`** about every 10 s with memory/CPU/IO PSI `full` avg10, swap use, and load — separate from per-job `hobo_ci_memory_admitted` and container peaks. Worker memory admission applies **`runnerRouting.box.capacityVolatilityMb`** to MemAvailable and refuses with `reason: host-pressure` when PSI or swap thrash crosses fixed thresholds, even if raw `MemAvailable` still looks adequate. CPU pressure is read from PSI `some` (the kernel reports system-wide CPU `full` as zero). The MemAvailable it compares is the lowest reading over **`HOBO_CI_WORKER_MEMORY_LOW_WATER_MS`**, less the reservations of admitted jobs that have not taken their memory yet (**`HOBO_CI_WORKER_MEMORY_RAMP_MS`**; waits log `committedMb`), so jobs admitted seconds apart are not all checked against the same free memory. For **standard-class** trunk jobs (≥ 4096 MiB), admission also reserves **~4 CPUs** per active standard-or-heavier container and compares **logical cores − 1m load − reserved − 1 CPU volatility** against that request; refusal logs **`reason: cpu-contention`** with `cpuHeadroom` fields. A job that has started keeps the share of those CPUs the 1-minute load average does not show yet (`e^(−t/60 s)`, zero after three minutes). **`cpu-contention`** shares the trunk headroom fleet-defer path: immediate defer when **`peerAbsorbSlots > 0`**, else defer after **`runnerRouting.box.trunkHeadroomFleetDeferMs`**. While a job container is running, consecutive stall samples log **`hobo_ci_container_stall_requeue`** and stop only the local container; **`stall-job-recovery`** may request one per-job `rerun` on main push or merge_group within 15 minutes (pull_request: annotate only; never workflow cancel).

**Dead JIT registration:** before reserving demand, the relay refuses a duplicate lease for a job that already has box custody and deregisters a **`hobo-<lease-uuid>`** runner when GitHub shows `in_progress` without a live local lease (`hobo_ci_jit_runner_ghost_binding_cleared`). Isolated settle always deregisters the runner name it registered.

**Fleet witness (peer host offline):** the minting host owns deregister when its shared relay lease is still active and the container exits. Any other box worker may act as a **fleet witness** when GitHub reports the assigned peer **`hobo-<lease-uuid>`** runner **offline** — witness release runs before storage/memory admission and on `in_progress` webhooks, never while the peer runner is still `online`, and never for ARC (`hobo-runner-*`) or GitHub-hosted runners. Main-gate witness reruns follow the stall policy (single job `rerun`, no workflow cancel).

**Main Fabric trunk pickup:** on a shared push run, admission orders **Main workspace plan** before **Main full gate**, then workspace shards by index (`admission-order.ts` `mainFabricTrunkPhase`) for **pending reservation and reserved launch**. When local **`trunkSlots`** are full **or** a trunk job waited on headroom/storage longer than **`runnerRouting.box.trunkHeadroomFleetDeferMs`**, and mesh **`arcFreeSlots > 0`**, the relay defers reserving additional **Main workspace test shard** jobs locally (`hobo_ci_trunk_wait` `reason=fleet-capacity`) or requeues unlaunched custody (`hobo_ci_trunk_headroom_fleet_defer`) so ARC or peer box workers claim them.

**Unlaunched reservation release:** when a box worker reserves demand but does not start a container (slot cap, storage, or memory admission), it cooperates with fleet capacity instead of churning custody. After the reserve pass, **`releaseBlockedUnlaunchedReservations`** cancels and requeues only when **`arcFreeSlots` (non-local fleet capacity) > 0** so ARC or a peer box can absorb the job, and either the reservation age exceeds **`HOBO_CI_UNLAUNCHED_RESERVE_MS`** (default 25000) or — when **`HOBO_CI_UNLAUNCHED_BACKLOG_IMMEDIATE`** is not `0` — **pending + unlaunched** exceeds **launch slots minus live containers** after **`HOBO_CI_UNLAUNCHED_BACKLOG_MIN_AGE_MS`** (defaults to the launch bound, not one tick). **`HOBO_CI_UNLAUNCHED_RE_RESERVE_COOLDOWN_MS`** (default 30000) blocks re-reserving the same job until fleet headroom improves. Logs **`hobo_ci_unlaunched_reservation_released`** with **`releaseCount`** and **`nonLocalFreeSlots`**.

#### Fleet balancing and routing slips

The [fleet planner](../../docs/design/ci-fleet-balancing.md) ranks eligible offers by the account's budget objective. The relay publishes a routing slip for the route job, based on the capacity of the box, the mesh and any connected external pools.

- Cooperative mesh defer for headroom/storage-blocked trunk jobs uses **`runnerRouting.box.trunkHeadroomFleetDeferMs`** (committed 45000) and mesh **`arcFreeSlots`**; it does not cancel or rerun workflow runs.

### Workflow runner selection

The **Route runners** job uses the committed policy and a relay slip for the run's class. An explicit `fleet`, `local` or `github` pin chooses its configured label. In auto mode the job checks expiry, repository and allowed labels. Failed checks leave downstream work without a runner selection. Operators can run Fleet probe manually to inspect pickup times on enrolled self-hosted labels.

The route job and required gate summaries run on the runner declared directly in their workflow. A successful route emits `runner`, `shard_runner`, `tier` and `box_runner`. Verified test attestations report which jobs may be skipped. [Routing slips](../../docs/design/adr/routing-slips.md)

#### The routing slip issuer (box)

The box relay decides routing and writes it down for the route job ([ADR-0181](../../docs/design/adr/routing-slips.md#adr-0181), decisions 1-5). The daemon reads the committed `runnerRouting` settings and publishes its decisions to the repository’s routing-slip reference.

- **Where the slip lives.** `refs/hobo/routing-slip` points at a parentless commit whose tree is one file (`README.md`, made once per process and reused) and whose **message** is the slip's JSON (`routing_slip.proto`): per class (`pr`, `fork`, `trunk`) a `runner`, a `tier` (`fleet`, `local`, `github`, `refused`) and a `reason` code, plus `issuedAt`, `expiresAt` (10 minutes later) and `relay: {nodeId, commit}`. No slot count or memory figure leaves the box. Written with `POST /git/trees` (first time), `POST /git/commits`, then `PATCH /git/refs/hobo/routing-slip` with `force: true`, or `POST /git/refs` when the ref does not exist yet. The App's existing `contents: write` covers it.
- **When it writes** (`packages/providers/ci/gh-actions/src/isolated-worker/routing-slip-issuer.ts`). One sample every 10 s on its own unreferenced timer, per connected repository. A slip is written when its decision changes and, unchanged, every 3 minutes as a heartbeat. Writes are hard-capped at **20 a minute and 300 an hour**; a 403 or 429 stops writing for **10 minutes** and logs **`hobo_ci_slip_write_refused`** with the `status`. Only the **mesh leader** writes: the live node with the lowest id, the same election the mesh monitor uses (`meshLeaderId`); a box without a mesh leads itself. A draining box stops writing, and its last slip expires on its own. A daemon that cannot read its checkout's commit writes no slip and logs `hobo_ci_slip_leader` with `reason: commit-unknown`.
- **What it decides, per class.** The class's label is `runnerRouting.labels.fleet` (`pr`, `fork`) or `.trunk` (`trunk`).
  1. A committed `runnerRouting.pin` other than `auto` goes into every class with `reason: pinned` (a fork pinned to `local` is refused).
  2. **`no-node`**: no live node (this box, unless it is draining, or a validly signed mesh peer) serves the label.
  3. **`stalled`**: a lease on the label has waited in `reserved` for `runnerRouting.verdict.stallMs` (committed 600000) and nothing on the label started in that time. The clock starts with the daemon, so a restart is never a stall.
  4. **`no-capacity`**: the held evaluation refuses the label (next item).
  5. A refused class has an empty runner and stops automatic dispatch.
  6. Otherwise the fleet label: **`fleet-open`**, or **`fleet-busy`** when no live healthy node serving it has a free slot. Busy is never refusal (R4).
- **The evaluation** (`fleet-verdict-evaluator.ts`, pure). A label is refused only while admission would refuse a job for a reason other than the box's own running jobs: idle, `hostMemoryAdmitFits` with nothing committed (memory headroom, memory or CPU pressure stall, swap); idle **or busy**, a host health verdict that is `critical` for `storage-bytes` or `storage-inodes`. A busy box short of memory is short because of its own jobs and is never refused. The load average is left out: it stays high for minutes after CI's own jobs end. On top of that, **nothing else can take the job**: no live healthy mesh peer serving the label has a free slot; the committed `runnerRouting.externalPools` serving it have fewer online, `busy: false` runners (read from `GET /repos/{r}/actions/runners`, at most every 30 s, only when pools are declared) than `runnerRouting.verdict.minFreeRunners`; and no runner nobody can account for took a job on the label in the last 15 minutes. A runner list that cannot be read, or is older than 60 s, is unknown and refuses nothing (R3). The label enters refused once every sample over `runnerRouting.verdict.enterMs` (60000) was refused and leaves once every sample over `exitMs` (30000) was clear.
- **Events.** `hobo_ci_slip_written` on every changed slip (`repository`, the ref's new `commit`, `relayCommit`, `classes`), `hobo_ci_slip_write_refused` (403/429), `hobo_ci_slip_write_failed` (anything else), `hobo_ci_slip_write_deferred` once per budget wait, `hobo_ci_slip_leader` when leadership changes, `hobo_ci_slip_decision_failed` when a decision throws (no slip is written; the old one expires).

### Signed local runs: CI on your own machine

A pull request's CI jobs can be run on a developer's machine, signed, and published. The workflows then **verify** that record on a GitHub-hosted machine in seconds and skip the jobs it covers. Covered jobs consume no fleet minutes. The route job still requires authorization for the run, including any uncovered checks.

```bash
git fetch origin && git merge origin/main        # the head must contain the base tip
pnpm ci:attest run                               # runs the covered jobs, signs the result
pnpm ci:attest publish                           # pushes it to the ci-attestations branch
git push                                         # only now: the run that starts finds the record
```

| Step | What it does |
|---|---|
| `pnpm ci:attest init-key` | Creates this machine's ed25519 key at `$HOBO_CI_ATTESTOR_KEY` (default `~/.config/hobo/ci-attestor/ed25519.pem`, directory `0700`, file `0600`) if there is none, and prints only the **public** trust entry. The private key is never printed. |
| `pnpm ci:attest run` | Refuses a dirty tree. Fetches the base (`origin/main`, or `--base=`). Refuses a head that does not contain the base tip and says how to fix it. Runs each covered job's commands and writes the signed record to `.hobo/attestations-out/<tree>.json`, with each job's log beside it. If any command fails, or a command rewrote a tracked file, it exits non-zero and signs nothing. Each step gets an allowlisted environment and a scratch `HOME` (below). `--fresh` makes Turbo run every task again instead of replaying its cache. |
| `pnpm ci:attest publish` | Checks the record first, the way a workflow would, against the keys trusted at the record's own base commit, and pushes nothing that would be refused. It then commits the record as `attestations/<tree>.json` on the orphan branch `ci-attestations` and pushes it. It uses git plumbing in a temporary index and pushes from a scratch bare repository that borrows your checkout's objects, so your checkout, index, HEAD and refs, including remote-tracking refs, are not touched. A push that loses a race is rebuilt on the new tip and retried, five times at most. The remote's URL never appears in its output, and credentials in any URL git reports are masked. |
| `pnpm ci:attest verify` | The same check the workflows make, with git in place of the GitHub API. |
| `pnpm ci:attest signoff` | After pushing HEAD, verifies this machine's signed record for the current head and the current remote base, then calls `gh signoff` to post one commit status per covered job. This path does not require a runner, a relay, an entry in the base's trusted attestor list, or the `ci-attestations` branch. |
| `pnpm ci:attest fleet --local-signoff --policy-current` | Checks the fleet's current routing slip and queue, keeps available runner routes first, and runs local checks followed by `gh signoff` only when all enabled runner tiers are known unavailable. |

#### Sign off without an Actions runner

The workflow reuse path above still needs a GitHub-hosted machine for its route
job. Before using `--policy-current`, compare enabled live providers, their
execution backends, and routing with the trusted base in every relevant account
and environment. An authenticated `GET /ci/accounts/self/policy` (`policy:read`)
or `createCiRelayClient().getPolicy()` shows account offers, but not the desired
policy, its tenant, or the routing pin. Obtain those from the relay operator's
`ci-policy:<account-id>` store and the routing policy loaded by the running
daemons. An ARC scale set must match a `gh-actions` offer. Status and mesh alone
do not establish this comparison. If any value is unknown, omit
`--policy-current` and local signoff waits. The [local guide](../../providers/ci/gh-actions/LOCAL-DEVELOPMENT.md#local-signoff-in-fleet-routing)
describes the comparison in detail.

To let the fleet decision use local signoff when runners are unavailable,
install the GitHub CLI extension from
[basecamp/gh-signoff](https://github.com/basecamp/gh-signoff), update the branch,
push the tested commit, and run the local fleet decision after that comparison:

```bash
gh extension install basecamp/gh-signoff
git fetch origin && git merge origin/main
git push
pnpm ci:attest fleet --local-signoff --policy-current
```

To verify a generated merge-queue commit, use a clean checkout and the live
queue branch returned by GitHub. For example, with `queue_ref` set to a branch
such as `gh-readonly-queue/main/pr-123-<base SHA>`:

```bash
git fetch origin "refs/heads/$queue_ref"
git switch --detach FETCH_HEAD
pnpm ci:attest fleet --local-signoff --policy-current --merge-group-ref="$queue_ref"
```

HoBo verifies the queue entry and its ref before and after the local run and
around signoff. It accepts a group directly based on the current base and
waits for a rebuilt group when another queued commit is ahead. A signoff on
the PR head without this option remains a simulation of the merge-group event.
These per-job statuses do not themselves replace the repository's required
Actions checks.

The command respects the committed pin and uses a usable routing slip with the
same pickup and queue limits as runner routing. A fresh healthy fleet pickup
takes precedence over an unpinned fallback slip. A slip naming the local runner
does not by itself prove it is taking jobs; the queue must establish that. A
known available fleet, enrolled local runner, or GitHub-hosted runner stays
ahead of local signoff.
When no option is observed available, an unknown runner state or failed queue
read causes `waiting`, not an assumed outage. `--local-signoff` opts this
invocation into executing the fallback; without it the decision waits when all
runners are unavailable. The policy assertion does not change runner selection:
healthy and pinned runners remain selectable without it. It cannot turn an
unknown provider into an unavailable one or override an available runner. To
declare an independently observed provider outage, pass
`--provider-unavailable=ID` for that exact enabled inventory member, once per
confirmed outage. Policy providers use `ENV:PROVIDER`, integrations use
`integration:ID:LABEL`, and external pools use `external-pool:INDEX:LABEL`.
Unknown or disabled IDs cannot authorize fallback and are reported if no runner
is selected; malformed or duplicate options are rejected before selection. A
healthy pickup for that label prevents an outage assertion from enabling
fallback. Without outage evidence an unobserved provider remains unknown. If the queue is
silent, a separately confirmed outage of the fleet or an enrolled local runner
can be supplied with `--runner-unavailable=fleet` or `--runner-unavailable=local`.
These assertions cannot override a pin, healthy observed pickup, or failed
queue read. The base SHA used to read the policy must still be the tested
base when checks run and when statuses are published; if it moves, the command
stops and the operator must update and retry. For hosted jobs that fail before entering the queue,
an operator who has observed the outage may add `--github-unavailable`; this
only supplies missing hosted availability and does not displace an observed
healthy hosted runner or another available runner. A selected runner is reported;
the existing workflow still owns its own routing. The command never relabels,
dispatches, cancels, or completes an already queued Actions job.

For a record already produced by `pnpm ci:attest run`, an operator can also
invoke `pnpm ci:attest signoff` directly. This publishes statuses for that
record without changing the fleet's runner decision.

`gh` needs authentication with permission to write commit statuses in the
target repository; `git user.name` must be set. The command verifies that the
repository selected by `gh` matches the base remote, pins `GH_HOST` and
`GH_REPO` to that identity, and checks GitHub's live base tip before it calls
the extension. A mismatch or unavailable identity/base check refuses signoff.
The tested head must also be reachable from a live branch on that remote, or be
the exact current head of an open PR against the tested base. Same-repository
and readable fork heads are supported; pass `--pr=123` when the PR cannot be
discovered from the current branch, including a detached checkout. A narrow
fetch is supported: fetch a target branch if its newer tip is not present
locally. Proving ancestry from a newer tip requires Git 2.45 or newer; older Git
can still use an exact target-branch tip or a verified PR head. Fleet checks
publication before running local jobs, and signoff
rechecks the branch or PR, base and checkout before publishing. These reads are
not atomic with the status write. The command does not use the extension's
force option. Replacement refs or nonempty Git graft metadata cause attestation
to refuse; remove those local graph overrides or use a clean clone. A separate
`pnpm ci:attest signoff --event=merge_group` reports only jobs run for that
simulated event. `--base=upstream/main` selects another remote branch; signoff
must be able to read its live tip and refuses when it differs from the tested
base. The record must match the exact current head and tree, the checkout must
be clean, its signature must verify with this machine's local key, and each
reported job must have command evidence for the requested event, including at
least one command for every matrix shard, and must state that each selected
step ran individually. Old records without that evidence must be rerun for
signoff; their existing workflow-reuse verification remains compatible. A
failed retry removes the previous local record for that tree.

For each job to be signed, the local job description (including skipped steps
and release-image guards), its full workflow job, and workflow-level settings
must match the trusted base. A skipped repository-local action must be one of
the explicitly reviewed actions and neither it nor its listed helpers or
configuration inputs may differ from the base. The list is maintained in
`SKIPPED_ACTION_DEPENDENCIES` in `scripts/ci/local-attest.mts`; it covers the
checkout, preflight, cache and trace actions, including preflight's toolchain
files, memory and runner-contract helpers, and lockfiles. Unknown local actions
fail closed. A changed workflow job, job description, skipped action, or listed
dependency therefore needs normal CI until that change reaches the trusted
base. A change to another job alone does not disqualify an unchanged job. A job
depending on GitHub variables, secrets, or the PR number that are unavailable
locally is also omitted. This currently includes `pr_gate_plan` and
`pr_gate_validation` because their shadow classifier uses a repository
variable; the related PR impact jobs
are therefore omitted together, even when Docker is available. The fleet command checks these restrictions
per job before running and reports omissions; direct `signoff` refuses a record
containing a disqualified job. To publish other jobs directly, rerun with
`--skip-job=<id>` for each disqualified job. The PR impact gate's jobs remain
an all-or-nothing group.

Statuses are named `signoff/hobo-ci/local/<event>/<job>`. For example,
`signoff/hobo-ci/local/pull_request/ci-guard` reports that job alone. An omitted
job gets no success status: in particular, without Docker, the container-backed
workspace tests and the PR impact group are omitted. A failed `gh` invocation
may already have posted some of the individual statuses; inspect GitHub before
retrying. The statuses use the GitHub credential's authority, not the trusted
attestor list used by workflow reuse. As with `gh signoff` itself, anyone with
that credential can create them without running checks.

These statuses do not replace the existing required Actions jobs or produce a
green Actions run. A repository administrator can require selected signoff
contexts, but existing required checks and merge-queue rules still apply. A
merge-group status is attached to the tested PR head for a local simulation,
or to GitHub's generated commit when `--merge-group-ref` is used.
Commit statuses do not automatically expire when the base moves, or disappear
after a failed or partial retry on the same commit. Rebase or merge a new base
and repeat the run and signoff; inspect existing statuses after any retry before
relying on them.
The commands under test run as the same user as the key and local credentials,
so only run code trusted with that access. For other repositories, run their
own checks and use `gh signoff` directly; HoBo's `ci:attest` job list is specific
to this repository's workflows.

- **What is covered.** In `hobo-ci.yml`: `pr_gate_plan`, `pr_gate_validation`, `workspace_tests` (every shard), `pr_affected`, `scripts-tests` (all four shards), `pr-offpath`, `ci-guard`, `secret-scan`. In `release-hobo.yml`: `release-contract`, but only when no release image is affected. If `release-oci-affected.mts` reports an image, the local run leaves that job out of the record and it runs in CI as usual.
- **What is not covered** and still runs in CI: `ci-runner-image`, `ci-deps-image`, the route job and both gates.
- **The same commands.** `scripts/ci/attested-jobs.json` holds each covered job's steps as the workflow writes them: the script, the `if:`, the `env:`, in order. The local runner reads only that file, never a workflow. `scripts/test/attested-jobs.test.ts` fails when a workflow job and its description differ in any step. Steps that set up or tidy a CI machine (checkout, preflight, cache restore and save, trace export) are marked `skip` with a reason; every other step runs. When `main` changes a covered job, that test fails on every branch that rebases onto it until the description is updated to match, so a local run never signs for an older version of a job.
- **Both events in one record.** The run executes each job once as `pull_request` and once as `merge_group`, with each step's own condition deciding. The record lists the events it ran for; the verifier also requires an exact event commit for history-sensitive jobs. `--events=merge_group` makes a record that covers the merge group's jobs and nothing for the pull request.
- **The tree it is bound to.** GitHub tests a pull request as a merge of its head into the base. That merge has the head's own tree exactly when the head already contains the base tip, which is why `run` requires it. The run rebuilds that merge commit locally (base first, head second, the head's tree) and points `HEAD` at it for the duration, because the jobs read `HEAD^1` and `HEAD^2`. The index and files do not change, and `HEAD` is put back afterwards, also on Ctrl-C.
- **How a workflow verifies.** The **Route runners** job reads the attestation, the tested tree and `.hobo/ci-attestors.json` at the event's base through GitHub's API. The signature, key expiry, tree, base tree and event must match. The secret scan and scripts tests also require the exact head and base commits. Scripts-test evidence must cover all four shards for the event; an incomplete record cannot skip the impact gate. The job outputs `attested` and the accepted `attested-jobs`.
- **It cannot fail a run.** No record, an API error, a bad signature, an expired key, a script that does not start: each is `attested=false`.
- **Skipping.** Each covered job has a condition that skips it when `needs.route.outputs.attested == 'true'` and its own id is in `attested-jobs`. A skipped job needs no runner at all. `scripts/lint-actions.ts` rejects that condition on a job that is not covered, or naming another job's id.
- **The gates.** **PR impact gate** needs the route job and accepts a skipped validation, workspace or affected-lanes job only when the route job succeeded and reported that job attested. A failed or cancelled job never passes, and with no attestation its rules are the old ones. **HoBo release PR gate** requires the route job to have succeeded and now accepts a skipped release contract only when the route job reported it attested; before, it accepted any skipped contract. Both gates decide with the same `attested()` shell helper, and `scripts/lint-actions.ts` rejects a gate that waits on a covered job and does not use it unchanged. **CI fabric contract guard** and **Secret scan** are required by name and are satisfied by being skipped, as they already are on `merge_group`.
- **Routing.** Uncovered jobs require a valid routing slip or explicit pin.
- **Merge groups.** The record matches a merge-group run only when the queue's group commit has the same tree: the pull request is first in the queue and its head already contains the queue's base. Otherwise the tree differs, verification says `attested=false`, and the merge group runs in CI as it does today. Nothing tries to predict a queue tree.
- **Timing.** A run reads the record when it starts. Publish before you push. A record published later is picked up by re-running the workflow.
- **Adding a machine.** Run `pnpm ci:attest init-key --note="whose machine"`, add the printed entry to `.hobo/ci-attestors.json`, and merge that change to `main`. The key works only for pull requests whose base already has the entry, so the pull request that adds a key cannot itself be attested with it. Every entry needs an `expiresAt` in ISO-8601 UTC; the default is 30 days out and `--days` takes at most 90, which the verifier enforces too.
- **Revoking a key.** Remove its entry on `main`. That takes effect for events whose base commit no longer lists it: a pull request whose base still has the entry can still be attested with that key until the pull request is updated or re-based. Expiry is the backstop, so keep it short.
- **The evidence in a record is what was observed.** `environment.dockerEngine` is whether an engine answered when the run started; `environment.tools` holds the versions `node`, `pnpm` and `turbo` reported, and the engine's version only when one answered. A job whose tests start containers (`workspace_tests`) is not run or signed for when no engine answers, and the verifier refuses it from a record that says there was none. The PR impact gate's jobs then go together, so a run on a machine without an engine covers the other jobs only.
- **The environment a step gets.** Steps start from an allowlist of this machine's variables: `PATH`, locale and terminal, proxies and certificate paths, tool locations, `TURBO_*`, `MISE_*`, `TESTCONTAINERS_*`, and the CI-shaped variables the runner sets. Any name that says it holds a credential (`*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*AUTH*`, `*_PAT`, `*_KEY`, and the like) is dropped even under an allowed prefix, and so is every other variable; a step that needs one declares it in its own `env`, as in the workflow. `HOME` and `XDG_CONFIG_HOME` point at a scratch directory that is removed afterwards, so `~/.config/hobo/ci-attestor`, `~/.npmrc`, `~/.gitconfig`, `~/.ssh` and `~/.aws` are not where tools look. Caches keep working through explicit paths (`XDG_CACHE_HOME`, `XDG_DATA_HOME`, and Cargo, Rustup, Bun, mise and npm cache directories where they exist). `run` refuses a key file kept inside the checkout or one of those cache paths.

**Limits. Read these before relying on it.**

- **It does not strengthen the pull-request boundary, and does not weaken it.** A same-repository pull request can already edit the workflow it is tested by, including the verify step and the gate. This change adds no new way around that and closes none.
- **Reading keys at the base commit stops one thing:** a pull request adding its own key to `.hobo/ci-attestors.json` and signing with it. Nothing more.
- **Whoever holds an attestor's private key can make the covered checks pass without running them.** The record says what a machine claims it ran. Treat a key like merge rights on the covered checks: few entries, short expiry, removed when the machine goes away.
- **Never attest code you would not give the key to.** The commands under test run as the same user as the signing key. The allowlisted environment and scratch `HOME` keep a test from finding the key by accident; they do not stop code that looks for it, because same-user isolation is not a sandbox. Code from a pull request you have not read can read the key file by its absolute path and sign anything.
- **Changing a guard runs the guards.** A change to either workflow, the route action, the verifier, the job description, the trusted keys or the lint selects `pnpm run test:attestation` and `pnpm run actions:lint` in `agent:check` (`scripts/dev/relevant-check-policy.ts`), which the PR impact validation runs. Affected lanes and workspace tests select nothing for such a change, because none of these files belongs to a package.
- **Container-backed tests are skipped where no Docker engine answers.** The runner asks the engine once, when the run starts, and records the answer in `environment.dockerEngine`. A record made without an engine did not run the container tests.
- **Turbo replays cached results, as it does in CI.** A task whose inputs are unchanged is not run again, and its cached result may come from a run with no Docker engine. So `dockerEngine: true` says an engine answered, not that every container test ran in this run. `pnpm ci:attest run --fresh` runs every task again.
- **Every trust entry expires.** An expired entry is refused even if the signature is good, and a list with an entry that reaches more than 90 days ahead is refused whole.
- **Not everything a CI machine has is reproduced.** Repository variables and secrets are empty locally, so there is no remote Turbo cache. Step and job timeouts are not enforced. The pinned headless browser is used if this machine already has it and is not downloaded.
- **The pull request's base in the event must be the base the run tested against.** If `main` moved after the run, the trees differ and CI runs normally. Merge `main` in and run again.
- **Anyone who can push to the repository can write to `ci-attestations`.** That lets them publish records, not forge one: an unsigned record, or one altered after it was signed, is refused whatever the branch holds.
- **Protect the audit trail.** The branch is the record of what was attested. Protect `ci-attestations` with a ruleset that blocks deletion and force-push, so a published record cannot be quietly removed or rewritten. This repository does not set that ruleset; an administrator has to.

**Where it lives:** `scripts/ci/attestation.mts` (format, signing, verification), `scripts/ci/verify-attestation.mts` (the route job's step), `scripts/ci/local-attest.mts` (`pnpm ci:attest`), `scripts/ci/attested-jobs.json` and `attested-jobs.mts` (what a local run executes), `.hobo/ci-attestors.json` (trusted public keys).

### 7. Merge queue (landing, not pickup)

**Merge queue** requires branch protection on `main` with merge queue enabled and the required HoBo CI checks. **Main full gate** is not one of them and does not run on `merge_group` (it runs on the push to `main`), so a queue entry holds no slot for it. Instead, the required **PR impact gate** runs on `merge_group` and executes Main full gate's affected S0 and dependent workspace-test lanes against the merge group's base SHA. That gates **merge** after jobs complete; it does not cause **`queued`** by itself. The required **CI fabric contract guard** runs only on `pull_request`; its two contract steps run inside **Main full gate** on push, schedule and dispatch, and inside **PR impact gate** on `merge_group`.

**Shards overlap the S0 gate.** The queue's **PR impact plan** job resolves the merge-group base, the gate scope and the shard plan (checkout plus node-builtins scripts; no install), and the **workspace test shards**, **PR impact validation** (the S0 gate set and the PR-only gates) and **PR affected package lanes** all start from it in parallel instead of queueing behind one validation job. Measured (2026-11-20): the shard plan was ready about a minute into a validation job that ran two to three minutes more, and each shard then spent ~1.4 min on its own setup, so the queue's critical path paid the shard setup serially. The split removes that serialization — roughly one to two minutes off enqueue→merge for a typical entry — while the **PR impact gate** still requires the plan, the validation, every shard, the PR package lanes and the scripts tests.

The workflows read the repository variable **`TURBO_TEAM`** and secret **`TURBO_TOKEN`** for remote Turbo cache when they exist (fork PRs use read-only remote mode in workflow); agents never create either ([AGENTS.md](../../../AGENTS.md#repository-rules-for-every-agent)). With only those two it is Vercel's. To use the fleet's own cache server, also commit its URL as **`turboCache.api`** in `.hobo/ci.json`: `.github/actions/turbo-cache` reads it from the checkout and exports `TURBO_API`, and every box job, ARC pod and GitHub-hosted runner reads and writes one store. `packages/providers/ci/gh-actions/deploy/turbo-cache/compose.yml` runs the open-source server (`ducktors/turborepo-remote-cache`, pinned by digest) with a local volume, accepting only GitHub Actions OIDC tokens for this repository; the address must be reachable from every runner that should use it. With `"auth": "oidc"` beside `turboCache.api`, a job with `permissions: id-token: write` signs in with an id token for that address and no `TURBO_TOKEN` secret or `TURBO_TEAM` variable is needed; other jobs and fork pull requests keep the `actions/cache` fallback. The action and the project schema refuse a value that is not a plain `https` URL; no repository variable carries it.

**A push to main reuses its merge-queue run.** GitHub fast-forwards main to the commit the merge queue tested. The route job looks for a successful `merge_group` run of HoBo CI Fabric for that commit or tree (`scripts/ci/merge-queue-reuse.mts`); when there is one, **Main full gate** and the main workspace shards are skipped, and the push runs **Main workspace plan** (deps layer check, secret scan) and the GitHub-hosted **Main full gate (finish)** only. A push that did not come through the queue, or whose queue run cannot be shown to have passed, runs the full gate. Set committed **`runnerRouting.mainGate.reuseMergeQueue`** to `false` in `.hobo/ci.json` to turn reuse off.

Without them, a box job's Turbo local cache is **`hobo-turbo-cache`** inside the host-mounted pnpm store (`TURBO_CACHE_DIR`, set by `.github/actions/turbo-cache` when `HOBO_CI_PNPM_STORE_MOUNTED=1`). Same-repository PR, merge-group, push, dispatch and schedule jobs share it, so a main push replays the test tasks its PR already passed on the same tree. A PR whose head repository is not this one (a fork, or a deleted fork) never gets `TURBO_CACHE_DIR` and keeps the per-ref `actions/cache` fallback. On hosted merge-group runners, validation and workspace shards instead use independent run-and-attempt-scoped `actions/cache` saves; restores prefer completed validation and same-run shard saves before per-ref fallbacks. Every shard has a matrix-unique save key, and `scripts/ci/turbo-cache-prune.mts` limits those archives to newly written entries. Other saves retain entries used within 7 days (`HOBO_TURBO_CACHE_KEEP_DAYS`).

**Workspace hygiene on the box:** a deps-layer or aborted checkout can leave `packages/*` directories without a `package.json` (for example after `hobo-code` moved off `main`). HoBo CI Fabric runs `scripts/ci/prune-stray-workspace-packages.mts` before **S0** gates so `pnpm konsistent` does not treat those folders as broken packages.

## Verify end-to-end

1. **`curl --fail https://<relay-origin>/readyz`** — relay healthy (local: `hobo ci serve` then `curl --fail http://127.0.0.1:8787/readyz` when using default local `relayOrigin`).
2. **GitHub → App → Recent deliveries** — `workflow_job` **queued** events succeed when you re-run a stuck workflow.
3. **Manual JIT smoke** (does not need checkout):

   ```sh
   gh workflow run hobo-ci-acceptance.yml --repo Hobo-Labs/HoBo -f jit_only=true
   ```

   Run should leave **`queued`** within ~1–2 minutes if dispatch works; watch runner name **`hobo-…`** in job details.

4. **Live relay acceptance** (admin token, local clone):

   ```sh
   node --import tsx packages/providers/ci/gh-actions/scripts/acceptance.ts --live-verify --repository Hobo-Labs/HoBo
   ```

## Follow a job from an agent (MCP)

An agent with an account token does not need to poll these endpoints. The
relay is an MCP server at `https://<relay-origin>/mcp` (`hobo ci serve`:
`http://127.0.0.1:8787/mcp`): `list_pending_jobs` shows what is queued without
a lease, `list_leases` and `get_lease` show where a lease is stuck, and
`wait_for_events` returns the moment a job is queued, reserved, claimed,
settled, cancelled or expired. The hobo fleet's members (which are live, and their free capacity) are listed
through the fleet surfaces of the relay. Setup, the tool list and the client
configuration are in
[`packages/providers/ci/gh-actions/README.md`](../../providers/ci/gh-actions/README.md#mcp-server).

## What repo CI cannot fix

These require org admin / platform operator action, not a workflow edit:

- Installing or re-pointing the GitHub App after org transfer.
- Relay deploy, secrets, the relay's cache, Vercel Sandbox credentials.
- Re-onboarding **Hobo-Labs/HoBo** in relay policy.
- Org/repo **Actions** permissions for fork PRs if you expect fork contributions to run CI.

Workflow YAML in this repository requests **`hobo`** or **`hobo-trunk`** unless the route job sent the run elsewhere; a permanently **`queued`** run on those labels means **no matching JIT runner registered**, almost always because the relay did not admit or launch the job.

## Quick probe (repo script)

```sh
node --import tsx scripts/ci/verify-relay-dispatch.mts
# optional: --relay https://hobo-ci.vercel.app --repository Hobo-Labs/HoBo
```

Exit **0** only when **`GET /readyz`** returns JSON **`{"ready":true}`** (HTTP 200). As of the last operator check, **`https://hobo-ci.vercel.app/healthz`** was **`{"ok":true}`** while **`/readyz`** returned **`{"ready":false}`** — isolated JIT dispatch stays off until readiness clears (Sandbox env, worker health, database — see [`apps/relay/README.md`](../../../apps/relay/README.md)).
