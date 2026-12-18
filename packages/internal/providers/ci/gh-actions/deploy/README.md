# Deploy a HoBo CI relay partition

The image runs the actual GitHub App relay as UID/GID 1000 on Node 24. It builds
only the relay's workspace dependency closure with the committed frozen pnpm
lockfile and filtered Turbo build, then copies production dependencies into the
runtime image. The digest-pinned base includes `flock`; the service holds an OS
lock beside its database for its process lifetime.

One partition has one process and one SQLite directory. Compose uses a persistent
named volume; Kubernetes uses one replica, `Recreate`, a `ReadWriteOnce` PVC and
filesystem group 1000. This provides durable restart recovery, not multi-writer HA.
Do not scale the deployment or share its journal with another independently
configured partition. Use separate databases and budget partitions when adding
capacity; reconcile active leases before moving budget ownership.

## Configuration and secrets

Create an account configuration using [`../examples/config.json`](../examples/config.json)
and the [relay setup contract](../README.md). The sample offers are deliberately
disabled. Set real repository, App and provider bindings and fresh allocation
evidence before admitting jobs. Mount these files; do not bake credentials into
an image or commit them:

| Setting | Container path or value |
| --- | --- |
| `HOBO_CI_CONFIG` | `/etc/hobo-ci/config.json` |
| `HOBO_CI_DB` | `/var/lib/hobo-ci/relay.sqlite` |
| `HOBO_CI_PUBLIC_URL` | Public HTTPS origin, without a path; local HTTP requires the explicit loopback-only mode below |
| `HOBO_CI_GITHUB_APP_ID` | GitHub App identifier |
| `HOBO_CI_GITHUB_APP_KEY_FILE` | `/run/secrets/github-app-key.pem` |
| `HOBO_CI_WEBHOOK_SECRET_FILE` | `/run/secrets/webhook-secret` |
| `HOBO_CI_CONTROL_TOKENS_FILE` | `/run/secrets/control-tokens.json` |
| `HOBO_CI_INGRESS_FORWARD_SECRET_FILE` | Optional; required when a central ingress forwards webhooks with `X-Hobo-Ingress-Forward` |
| `HOBO_CI_TRUST_PROXY` | Set `1` when TLS terminates at a reverse proxy that sets `X-Forwarded-Proto` |
| `HOBO_CI_HOST` / `HOBO_CI_PORT` | `0.0.0.0` / `8787` inside the container |

Box-worker resource settings are resolved once at daemon startup. The class limits, aggregate admission
budget, distinct-merge-group cap, job-side caps and storage-pressure settings are documented with the other
non-secret worker settings below. Jobs in an already admitted merge group share its capacity; jobs in excess
merge groups remain queued without blocking push jobs, and each waiting job logs
`hobo_ci_merge_group_cap_wait` once with its `groupKey`.

`HOBO_CI_CONFIG` seeds a new empty partition. An existing database retains its
revisioned configuration; replacing the seed file does not override it on restart.
Use the authenticated account policy API described in the [relay README](../README.md)
for later changes, with its current ETag/`If-Match` revision.

The account-token file holds token SHA-256 digests, account IDs, permitted
installation IDs and scopes; its plaintext bearer tokens stay with the authorized
clients. The GitHub App private key and webhook secret remain secrets even when
the account-token file contains only hashes. Ensure mounted files are readable by
UID/GID 1000. On Compose hosts, file-backed secrets are bind mounts: ownership and
mode must be set on the source files. Use mode `0400` with owner 1000, or `0440`
with group 1000. Kubernetes projects secrets with mode `0440` and `fsGroup: 1000`.
After rotating source files, recreate the Compose relay or restart the Kubernetes
deployment so the process reads the new credentials. Keep the old credentials
valid until the replacement is ready, then revoke them with their issuer.

Repository environment profiles can declare required secret names for deployment
and execution, without embedding values. Use the `check-secrets` preflight in
the [repository environment guide](../README.md#repository-and-organization-environments)
with a trusted secret directory for the selected environment and phase. The
preflight checks only the declared files; it does not provision them, configure
these container mounts, or automatically gate deployment. Configure the actual
relay bindings above independently, and include all credentials needed by your
chosen backend in your declarations.

## Build and start with Compose

Run from the repository root:

```sh
pnpm --filter @hobo/ci-gh-actions deploy:check
docker build -f packages/internal/providers/ci/gh-actions/deploy/Dockerfile -t hobo-ci-relay:local .
```

In a managed build environment with a TLS proxy, add
`--secret id=proxy_ca,src="$CODEX_PROXY_CERT"` to the build command. The certificate
is an ephemeral build mount and is not copied into the image.
Keep certificate verification enabled. Runtime proxy deployments must separately
mount their CA read-only and set `NODE_EXTRA_CA_CERTS` to that file. Node uses
`--use-env-proxy` so the configured proxy environment is honored.

The build stages keep rebuilds small. `turbo prune --docker` reduces the context to
the relay's workspace closure. Dependencies install from its manifests and pruned
lockfile before any source is copied. BuildKit cache mounts keep the pnpm store and
the turbo cache between builds. `Dockerfile.dockerignore` keeps docs, Markdown,
tests and this `deploy/` directory out of the context, so editing them reuses
every layer. `pnpm deploy`, the strip and the hardlink pass run on the manifests
alone, before any source is copied. After the turbo build, a fill step copies each
workspace package's published `files` into its injected copy. A source edit
therefore rebuilds only from the turbo step, and a manifest edit reinstalls and
redeploys from the cached store.

The runtime image carries no source maps, `.d.ts` declarations or
`.tsbuildinfo` files, except the `typescript` package's own lib declarations.
Raw `.ts` sources stay because some dependencies export them and Node runs
them through type stripping. Byte-identical files in the dependency layer,
such as the peer-dependency copies of one package, are hardlinked and stored
once.

Store these non-secret selectors in a private deployment environment file, using
absolute host paths. The secret file contents stay out of this file:

```dotenv
HOBO_CI_PUBLIC_URL=https://ci.example.com
HOBO_CI_GITHUB_APP_ID=12345
HOBO_CI_CONFIG_FILE=/srv/hobo-ci/config.json
HOBO_CI_GITHUB_APP_KEY_PATH=/srv/hobo-ci/secrets/private-key.pem
HOBO_CI_WEBHOOK_SECRET_PATH=/srv/hobo-ci/secrets/webhook-secret
HOBO_CI_CONTROL_TOKENS_PATH=/srv/hobo-ci/secrets/control-tokens.json
HOBO_CI_DATA_VOLUME=hobo-ci-data
HOBO_CI_IMAGE=hobo-ci-relay:local
```

For an isolated box worker, class limits and admission share one budget. The worker refuses to start unless every
general class fits outside the trunk reservation and the heavy trunk class fits the full budget. These are
non-secret settings:

| Worker variable | Default | Purpose |
|---|---|---|
| `HOBO_CI_WORKER_MEMORY_BUDGET_MB` | host/cgroup total minus reserve | Sum available to active, reserved and warm containers; explicit values cannot exceed this ceiling |
| `HOBO_CI_WORKER_MEMORY_RESERVE_MB` | `2048`, minimum `2048` | Host, daemon, Docker and page-cache headroom subtracted from the budget ceiling |
| `HOBO_CI_WORKER_MEMORY_CLASS_LIGHT_MB` | `3072` | Exact-name guard/lint/contract job hard limits |
| `HOBO_CI_WORKER_MEMORY_LIGHT_RESERVE_MB` | `1024` | Unmeasured light reservation; integer 512 through the light class limit |
| `HOBO_CI_WORKER_MEMORY_CLASS_STANDARD_MB` | `4096` | Unlisted jobs and the pre-warmed container hard limit |
| `HOBO_CI_WORKER_MEMORY_STANDARD_RESERVE_MB` | `2048` | Unmeasured standard reservation; integer 512 through the standard class limit |
| `HOBO_CI_WORKER_MEMORY_CLASS_HEAVY_MB` | `6144` | Turbo build/test and image job hard limits; OOM/rollback reservation |
| `HOBO_CI_WORKER_MEMORY_HEAVY_RESERVE_MB` | `4096` | Unmeasured heavy and trunk reservation; integer 512 through the heavy class limit |
| `HOBO_CI_WORKER_MEMORY_LEARN` | `1` | `0` disables unmeasured and learned reservations, restoring full class admission |
| `HOBO_CI_WORKER_MEMORY_HOL_MS` | `60000` | Time smaller same-rank jobs may backfill behind a non-fitting head job |
| `HOBO_CI_JOB_POLL_MS` | `2000` | GitHub list-poll interval; minimum 2000, maximum 300000; every list uses its cached ETag and unchanged 304 responses do not consume primary rate limit |
| `HOBO_CI_WORKER_WORK_ROOT` | `${XDG_STATE_HOME:-~/.local/state}/hobo-ci/work` | Host per-job work mounts, teardown and pressure checks; same filesystem as pnpm store |
| `HOBO_CI_WORKER_WORKDIR_INODES` | `200000` | Host-workdir inode growth reserved per job; digits only, `0` disables this root's reservation |
| `HOBO_CI_WORKER_CONTAINER_INODES` | `170000` | Docker-writable-layer inode growth reserved per job; digits only, `0` disables this root's reservation |
| `HOBO_CI_PNPM_STORE_DIR` | `~/.cache/hobo-ci/pnpm-store` | Shared store mounted read-write at `/pnpm-store`; empty disables it |
| `HOBO_CI_PNPM_STORE_PRUNE_INTERVAL_MS` | `21600000` | Minimum interval between idle-only store prunes; integer at least 60000, persisted across failures and restarts |
| `HOBO_CI_WORKER_GC_MS` | `300000` | Scheduled image/builder/store/dead-workdir GC interval; minimum 60000, capped at 300000 |
| `HOBO_CI_WORKER_BUILDER_CACHE_CAP` | `4GB` | Hard BuildKit cache cap with no age exemption |
| `HOBO_CI_DEPS_BUILD_INODE_HEADROOM` | `400000` | Free inodes required on Docker's data root before a deps rebuild; digits only; sub-threshold runs LRU-evict unused `hobo-ci-deps:*` images via `scripts/ci/runner-image-gc.mts` after builder prune |
| `HOBO_CI_DEPS_BUILD_BYTE_HEADROOM` | `8589934592` | Free bytes required on Docker's data root before a deps rebuild; digits only |
| `HOBO_CI_DEPS_BUILD_TELEMETRY_PATH` | `$HOBO_HOME/ci/deps-build-telemetry.json` | Rolling peak inode/byte consumption recorded after successful deps builds |
| `HOBO_RELEASE_BUILDER_CACHE_CAP` | `2GB` | `docker builder prune --keep-storage` cap after release OCI builds on shared boxes |
| `HOBO_CI_DEPS_BUILD_WAIT_MS` | `300000` | Maximum wait in `scripts/ci/wait-deps-build-window.mts` for other job containers before a publisher or PR miss build (both callers also set it explicitly, inside 20-minute jobs); the script leaves its own job container out of the count and does not wait on Docker headroom, which `build-deps.sh` enforces after pruning |
| `HOBO_CI_DEPS_BUILD_WAIT_UNKNOWN_SELF_MS` | `120000` | How long that script waits on job containers when it runs in a container it cannot identify as its own; it then proceeds and logs why; digits only |
| `HOBO_CI_DEPS_BUILD_WAIT_POLL_MS` | `10000` | Poll interval for the deps build window script; digits only |

The box's routing settings are not environment variables. The slot split (`slots`, `trunkSlots`,
`trunkLend`), `prCapWithTrunk`, `mergeGroupLeases`, `capacityVolatilityMb`, `trunkHeadroomFleetDeferMs` and
`jobAdmission` are committed in the `runnerRouting.box` block of `.hobo/ci.json`, which the daemon reads
from its own checkout once at start (ADR-0181, decision 4).
The box's own isolated offer takes
`runnerRouting.box.slots` as its `concurrency`, whatever `HOBO_CI_CONFIG` says. See
[the runner queue guide](../../../../ci/core/RUNNER-QUEUE.md) for the table.

One `hobo_ci_job_pickup` log per lease records job/run identity, workflow event, runner label, admission,
container-start and registration timestamps, and their millisecond deltas. Polled job creation time and total
pickup delay are included when known. The metadata comes from existing GitHub reads; no additional API calls
are made.

The class size remains the container's `--memory` and `--memory-swap` hard limit and its
`HOBO_CI_JOB_MEMORY_MB` environment variable. Unmeasured jobs reserve 1024 MiB light, 2048 MiB standard,
or 4096 MiB heavy. After three measured peaks for a job name, the last 20 peaks in
`${HOBO_CI_WORKER_WORK_ROOT}/memory-peaks.json` produce `ceil256(max(peak) × 1.25 + 256)` clamped to
1024 MiB through the class size. An OOM forces the class reservation for seven days. The unmeasured idle
trunk reservation is 4096 MiB before it learns from **Main full gate**. Warm-container matching still uses
the class limit.

Each job and warm admission samples `/proc/meminfo` once and requires the reservation to leave the
configured host reserve after subtracting it from `MemAvailable`. Missing host data uses the budget-only
check. A live-host block logs `reason=host-available` with `availableMb`. With a 13954 MiB budget and the
unmeasured trunk reservation, the PR share is about 9858 MiB: up to nine light, four standard, or two heavy
unmeasured PR reservations fit before slot and live-host limits.

Settlement reads the running container's cgroup peak before stopping it and logs
`hobo_ci_container_memory_peak` with `jobId`, `jobName`, `memoryClass`, `limitMb`, `reservedMb`, and
`peakMb`. Missing or corrupt history starts empty. Admission wait/admit logs include `classMb` and
`learned`. Setting `HOBO_CI_WORKER_MEMORY_LEARN=0` rolls admission back to class sizes without lowering
container hard limits. On the 15989 MiB box with a 2048 MiB reserve, the admission budget is
**13941 MiB**.

Rank-0 trunk containers also receive `--cpu-shares 8192` and request `--blkio-weight 800`; other ranks use
512 and 200. These fixed 16:1 CPU and 4:1 IO preferences need no environment setting. The first weighted
create/update probes block-IO support once per daemon process. An unsupported engine or cgroup logs
`hobo_ci_blkio_weight_unsupported` once and retries with CPU-only weighting, so IO support never gates
admission. Warm spares start at PR weight and are updated to their lease's weights on assignment. The
trunk-active PR cap leaves running PRs untouched and preserves strict trunk-first ordering. All of these
scheduling changes require a box daemon restart before their effect is observable.

At startup and before every admission or drain check, the worker reconciles its lease journal against the strictly
parsed `hobo.ci/isolated=1` Docker inventory. Running containers are never reaped; exited/dead containers settle;
missing containers release after a two-minute reservation grace, or immediately during drain. Unleased worker
containers are removed. A Docker listing failure releases nothing. Watch `hobo_ci_lease_orphan_released`,
`hobo_ci_container_orphan_removed`, `hobo_ci_container_timeout_enforced`
(enforces `hobo.ci/timeout-ms` on idle isolated containers), `hobo_ci_memory_without_containers` and
`hobo_ci_lease_reconciliation_failed` when diagnosing stale admission memory. Optional drain mode waits only for live
containers, up to the configured 30-minute bound; the default handoff mode exits without that wait. See [the runner queue guide](../../../../ci/core/RUNNER-QUEUE.md) for the full state rules
and event fields.

Orphaned GitHub job recovery uses the installation's existing `actions: write` permission. It logs
`hobo_ci_orphan_job_detected`, `hobo_ci_orphan_job_dropped` with a `reason`,
`hobo_ci_orphan_job_confirmed`, `hobo_ci_orphan_runner_delete` with a `status`,
`hobo_ci_orphan_run_force_cancel` with a `status`, and either `hobo_ci_orphan_run_rerun` with a `status` or
`hobo_ci_orphan_run_rerun_skipped` with the run `event`. The recovery sequence, rerun policy, and restart
limits are documented in [the runner queue guide](../../../../ci/core/RUNNER-QUEUE.md).

Job preflight reserves 768 MiB for native/non-heap memory, then chooses
`workers = max(1, min(cpuCount, floor((limit - 768) / 1280) - 1))` and
`heap = min(3072, floor((limit - 768) / (workers + 1)))`. It exports that heap through `NODE_OPTIONS`,
always exports `HOBO_TURBO_CONCURRENCY=1`, and exports the worker count through `HOBO_TEST_MAX_WORKERS`.
This keeps `(workers + 1) × heap + 768 <= limit`, including the turbo/Vitest parent's heap. It never exports
`VITEST_MAX_WORKERS`, preserving configs that pin one worker or disable file parallelism.

| Class | Container limit | Node heap per process | Max Vitest workers |
|---|---:|---:|---:|
| `light` | 3072 MiB | 1152 MiB | 1 |
| `standard` | 4096 MiB | 1664 MiB | 1 |
| `heavy` | 6144 MiB | 1344 MiB | 3 |

Each job bind-mounts its host work directory. After pass, failure, cancellation, crash or timeout, teardown
atomically renames it into the work root's `.retired` directory and triggers a single-flight background sweeper;
recursive deletion no longer blocks lease reconciliation or admission. Startup reaps only directories with no
active lease or container and retires them through the same path. Startup and scheduled GC trigger the sweeper,
drain-mode shutdown awaits it, and handoff mode leaves it for the successor. Watch `hobo_ci_work_dir_retired`,
`hobo_ci_work_dir_removed` and `hobo_ci_work_dir_remove_failed`. Ticks over five seconds also log
`hobo_ci_isolated_worker_tick_slow` with delivery, worker/lease reconciliation and dispatch timings.
Orphan-job GitHub recovery (`reconcileOrphanJobs`) runs off the dispatch tick (same interval as job poll) so long force-cancel/rerun chains do not hold the worker slot while live runners finish uploading logs.
All jobs install from the shared `/pnpm-store` with `npm_config_package_import_method=hardlink`; cross-filesystem
store/work-root configurations fail startup. Jobs and admission-pressure maintenance never prune the store. Only
scheduled GC requests pnpm pruning, and only with no active leases and no running container mounting the store;
a failed Docker inventory check treats it as busy. Pruning is single-flight per daemon and across processes through
`pnpm-store-prune.lock` beside the store. `pnpm-store-prune.stamp` records each start before spawn and rate-limits
prunes to one per **6 hours** by default, including failed prunes and daemon restarts. The detached prune's whole
process group is killed on timeout. Admission waits while a prune runs, logging `hobo_ci_storage_admission_wait`
once with `message=pnpm store prune in progress`; other non-rate-limited outcomes log `hobo_ci_pnpm_store_prune`.
Scheduled GC runs at least every five minutes for fetch intermediates, old deps images (two newest plus `local`
and in-use images retained), old worker images (current and previous content keys plus `local` and in-use images
retained), dangling images and builder cache. BuildKit has a hard 4 GB default cap with no age exemption. Byte or
inode usage above **85%** triggers non-pnpm GC before admission, at most once per 60 seconds; every admission
decision still takes a fresh sample. Usage still above **95%** blocks admission and logs `hobo_ci_inode_pressure`
once per episode. A dispatch pass stops storage admission after its first refusal because pressure is host-wide.
A refused trunk-label job blocks lower ranks and logs `hobo_ci_trunk_wait` with `reason: "storage"`.
Admission additionally reserves **200000** workdir and **170000** container inodes per granted job, summed when
both roots share a device and reduced by observed consumption. Insufficient reserved headroom uses the same
rate-limited GC/recheck, then logs `hobo_ci_inode_reserve_wait` once per episode while the job waits.
See [the runner queue guide](../../../../ci/core/RUNNER-QUEUE.md) for operations and admission logs.

For a release, publish the tested image to your registry and replace
`HOBO_CI_IMAGE` with its immutable `registry/image@sha256:...` reference. The local
tag is for building and checking these assets, not a moving production release.

```sh
docker compose --env-file /srv/hobo-ci/deploy.env -f packages/internal/providers/ci/gh-actions/deploy/compose.yml config --quiet
docker compose --env-file /srv/hobo-ci/deploy.env -f packages/internal/providers/ci/gh-actions/deploy/compose.yml up --no-build -d
curl --fail http://127.0.0.1:8787/readyz
docker compose --env-file /srv/hobo-ci/deploy.env -f packages/internal/providers/ci/gh-actions/deploy/compose.yml logs --tail=100 relay
```

Compose publishes HTTP only on loopback. Put a certificate-managing reverse proxy
on the same host, forwarding the public HTTPS origin to `127.0.0.1:8787`. For
example, an installed Caddy service can use this Caddyfile, with its normal
persistent certificate storage:

```caddyfile
ci.example.com {
    reverse_proxy 127.0.0.1:8787
}
```

Supply your own hostname and point DNS at that proxy before enabling GitHub
webhook delivery. HTTPS terminates at the proxy; the relay does not issue
certificates. Verify the public `/readyz` URL and webhook signature handling.
Keep the control API behind its account-scoped bearer authorization as well.

## Local development

The URL used by a local control client can differ from the GitHub-facing public
URL. The Compose manifest listens inside the container and publishes its HTTP
port on host loopback only. A local client can therefore use
`http://127.0.0.1:8787` with `allowInsecureLoopback: true`; credentials remain
in the local token binding rather than in the project configuration. Use a
separate local configuration and `HOBO_CI_DATA_VOLUME=hobo-ci-local` so its
budget and lease journal are independent of a hosted environment.

For offline development with simulated GitHub delivery, `HOBO_CI_PUBLIC_URL`
can be a reserved HTTPS origin such as `https://local.invalid`. This is an
identity placeholder; GitHub cannot deliver webhooks or reach runner callbacks
at that address. To receive real GitHub events, set `HOBO_CI_PUBLIC_URL` to a
public HTTPS tunnel or reverse proxy pointing to the local container, and
register that public URL with the GitHub App. The repo-local control endpoint
can remain `http://127.0.0.1:8787`.

The standalone relay currently runs its trusted companion-workflow bridge for
private repositories. It does not provide the Vercel adapter's isolated Sandbox
host for public-repository or pull-request jobs. Use the hosted isolated relay
for those jobs; changing the control endpoint does not add a runner backend.

A relay process bound directly to loopback can instead opt into an HTTP public
origin by setting `HOBO_CI_PUBLIC_URL=http://127.0.0.1:8787`,
`HOBO_CI_HOST=127.0.0.1`, and `HOBO_CI_ALLOW_INSECURE_LOOPBACK=1`. This mode
rejects wildcard and non-loopback listeners and binds `localhost` to numeric
loopback without DNS resolution. Use the listener's port in the public URL
unless a local proxy maps it separately. This mode works in a container with
host networking where supported; the normal Compose bridge listener uses the
separate public HTTPS URL described above. GitHub still cannot reach a loopback
address, so use the public HTTPS tunnel mode for real GitHub traffic.

## Kubernetes

Use an existing namespace and a storage class that supports local SQLite locking
and durable filesystem writes. Avoid network filesystems with incompatible
locking. Create the configuration and secret bindings from files without printing
their contents:

```sh
kubectl create configmap hobo-ci-config --from-file=config.json=/srv/hobo-ci/config.json --from-literal=public-url=https://ci.example.com
kubectl create secret generic hobo-ci-secrets --from-literal=app-id=12345 --from-file=private-key.pem=/srv/hobo-ci/secrets/private-key.pem --from-file=webhook-secret=/srv/hobo-ci/secrets/webhook-secret --from-file=control-tokens.json=/srv/hobo-ci/secrets/control-tokens.json
```

Replace the manifest's `hobo-ci-relay:local` image with your tested immutable
registry digest before applying it:

```sh
kubectl apply -f packages/internal/providers/ci/gh-actions/deploy/kubernetes.yaml
kubectl rollout status deployment/hobo-ci
kubectl get pods -l app=hobo-ci
```

The Service is `ClusterIP` on port 8787. Configure your cluster's existing TLS
Ingress or Gateway to route the public origin to that Service, using its managed
certificate. There is no NodePort or plaintext public LoadBalancer in this
manifest. `/healthz` checks process liveness; `/readyz` reports partition readiness
and becomes unavailable while draining. Recreate updates deliberately incur a
brief availability gap. Kubernetes secrets, ingress/certificate provisioning,
registry access and storage lifecycle remain operator-managed infrastructure.

## Box worker deps image

Run `scripts/isolated-worker-daemon.mts` from a checkout that tracks HoBo's default
branch. The daemon reads that checkout's head on startup and every
`HOBO_CI_DEPS_POLL_MS` (default `300000`), recomputing the deps key only when the
head changes. The checkout defaults to the repository containing the daemon script,
independent of the service manager's working directory; set `HOBO_CI_DEPS_ROOT` to
override it. The checkout needs the lockfile importer manifests, including the
pinned ts-autocode submodule. The deps key hashes the lockfile, workspace,
normalized importer dependency fields, optional `.npmrc` and `.pnpmfile.cjs`,
patches, platform, toolchain version, and `DEPS_LAYOUT.version`. Recipe edits
update the pinned recipe digest but do not rebuild the image unless the layout
version is deliberately bumped. Node and pnpm mise entries are covered by the
toolchain version, and `scripts/ci/deps-layer.mts` is staged into the deps
context so mount verify can run `link`. It is not hashed into the key.

The same checkout is where the daemon reads `runnerRouting` (`.hobo/ci.json`) and its own commit
(`git rev-parse HEAD`). The commit is the `commit` field of the `hobo_ci_isolated_worker_started` record and
the `relay.commit` of every routing slip the box writes, so the version a box runs can be read from its log
or from `refs/hobo/routing-slip`. A checkout whose commit cannot be read writes no slip.

The install stage moves every repo-relative `node_modules` under `/opt/hobo-deps` and splits its `node_modules/.pnpm` into 64 stable entry-name hash buckets under `/opt/hobo-deps-buckets`. `scripts/ci/deps-layer-buckets.mts` owns the assignment and generates the Dockerfile's `COPY --link` section into `/opt/hobo-deps`; `--check` and `scripts/test/deps-layer-buckets.test.ts` reject drift. A residual layer holds workspace links and pnpm metadata, with no `.git` and no checkout path. A final root step chowns `/opt/hobo-deps`, its `node_modules` and `.pnpm` to uid 1000 so `--link` cannot leave them root-owned. Ownership and timestamps are normalized, and `build-deps.sh` opts into timestamp rewriting only when supported, so unchanged bucket layers are reused across deps keys.

The install stage moves every repo-relative `node_modules` under `/opt/hobo-deps` and splits its `node_modules/.pnpm` into 64 stable entry-name hash buckets under `/opt/hobo-deps-buckets`. `scripts/ci/deps-layer-buckets.mts` owns the assignment and generates the Dockerfile's `COPY --link` section into `/opt/hobo-deps`; `--check` and `scripts/test/deps-layer-buckets.test.ts` reject drift. A residual layer holds workspace links and pnpm metadata, with no `.git` and no checkout path. A final root step chowns `/opt/hobo-deps`, its `node_modules` and `.pnpm` to uid 1000 so `--link` cannot leave them root-owned. Ownership and timestamps are normalized, and `build-deps.sh` opts into timestamp rewriting only when supported, so unchanged bucket layers are reused across deps keys.

The daemon and `build-deps.sh` use the checkout's computed
`hobo-ci-worker:<toolchain>` when that image exists. If it is absent, they use the
`hobo-ci-worker:v[0-9a-f]{12}` tag carried by `hobo-ci-worker:local`; the same
selected toolchain prefixes the deps key and labels the image. They fail only when
neither toolchain is available. For a new key, the daemon checks
`hobo-ci-deps:<key>`, tries the corresponding
`ghcr.io/<owner>/<repo>/hobo-ci-deps:<key>` pull, then builds a registry miss with
`build-deps.sh --no-promote`. Before that build's `pnpm install`/`mv` into
`/opt/hobo-deps`, the script samples free inodes and bytes on Docker's data root.
Inside a job container the daemon-reported `DockerRootDir` path is usually not
mounted; the script then `df`s a host bind mount on the same device (`HOBO_CI_HOST_JOB_DIRECTORY`,
`GITHUB_WORKSPACE`, `/pnpm-store`, or `/`). If free inodes or bytes are below headroom, it prunes only the BuildKit cache (`docker builder prune`);
it never runs `docker image prune -af`. A remaining shortage refuses the rebuild
so a key miss cannot `ENOSPC` a concurrent main job. Builds are single-flight and asynchronous: they do
not block admission or hold a job slot. The process runs under `nice` and `ionice`,
and `HOBO_CI_DEPS_BUILD_MEMORY_MB` (default `4096`, minimum `512`) caps both the
Docker build and its offline verification container. A successful local, pulled,
or built candidate is tagged `hobo-ci-deps:local` only after the real mounted-job
contract passes, then passed to keep-2 GC. `HOBO_CI_DEPS_IMAGE=` disables both
selection and this ensure loop.

GHCR publication is deliberately outside HoBo CI. `ci-deps-publish.yml` starts after a successful main fabric run (or manually), recomputes the key at that run's commit, and skips unless the keyed local image or a matching `:local` is present. It also skips an existing remote manifest. Only a genuine miss is tagged and pushed, with a five-minute workflow budget and a 240-second command timeout. A stalled registry therefore fails or cancels only the publisher; it cannot make the fabric run red. When the publisher must rebuild and a local worker can sample Docker headroom, `build-deps.sh` resolves the remote `ghcr.io` worker manifest to an immutable digest and uses it as `TOOLCHAIN_IMAGE`, so BuildKit fetches only needed layers inside the 20-minute job cap. Otherwise it runs `scripts/ci/ensure-ci-worker-image.mts` (GHCR pull or bounded `build.sh`). The deps workflow's worker job treats a readable manifest as published without a cold pull; an absent or unreadable manifest is followed by a pull, and only explicit missing results from both probes permit a rebuild. Release trains refuse `build.sh` when the GHCR worker is missing; the runner base installs headless-shell from `HOBO_CI_PLAYWRIGHT_CACHE` / staged `playwright-cache`, not unbounded CDN retries inside the Dockerfile.

Look for `hobo_ci_deps_image_ensure_started` with the selected key before local,
registry, or build work, then `hobo_ci_deps_image_ensure` with
`action=hit|pull|build` after success, and `hobo_ci_deps_image_ensure_failed` with
`retryMs` after failure. Failures are fail-open and retry with one-minute
exponential backoff capped at 15 minutes. Jobs keep using
`hobo-ci-worker:local` until deps promotion succeeds; an image build never
prevents the daemon from admitting other work.

The final image mirrors repo-relative `node_modules` trees under
`/opt/hobo-deps`, not the mounted work directory. After checkout,
`scripts/ci/deps-layer.mts link` links them into the checkout. The matching check
validates the checkout and payload keys, `.modules.yaml`, virtual store, root and
workspace `oxc-transform` resolution, and `pnpm exec`; any miss runs the normal install.
Workflow jobs run that sequence through the `.github/actions/deps-layer`
composite: `mode: lane` links, checks, verifies the ts-autocode sibling links on
a match and installs through `scripts/ci/pnpm-install.mts` on a miss, and
`mode: release` links, requires a match and otherwise runs `pnpm install`.
`actions:lint` (`deps-layer-steps`) refuses an inline `deps-layer.mts link` step
outside the jobs `scripts/ci/attested-jobs.json` describes, which a signed local
run executes step by step (the `hobo-ci.yml` lanes run the `lane-bucket.yml` job
inline for that reason), and `main_workspace_tests` and `main_build_cache` in
`hobo-ci.yml`, which interleave those steps with cache restores and GHCR recovery.
`prepareJobDirectory` pre-creates and chowns the job root, `HoBo`, and `HoBo/HoBo`
to uid/gid 1000. A once-per-image-id probe checks payload readability and runner
writability before selection. Failure logs `hobo_ci_deps_image_fallback` with
`reason=unwritable-workdir` (runner directory not writable by uid 1000),
`reason=missing-payload` (no `/opt/hobo-deps` payload or key marker, as in an
image built before the off-workdir layout), or `reason=probe-failed`, and uses
the worker image.

For immediate recovery from an unwritable promoted image, stop the daemon, run
`docker rmi hobo-ci-deps:local`, and restart it. Alternatively set
`HOBO_CI_DEPS_IMAGE=` (empty) and restart to disable selection and the ensure
loop. Redeploy the fixed daemon and rebuild the image before re-enabling it.

## Runner hosts as HoBo CD Camps

The runner hosts themselves (this box worker, mesh nodes, local runners) are
declared in [`runner-fleet/hosts.json`](runner-fleet/hosts.json) and delivered by
HoBo CD: [`runner-fleet/hobo.delivery.ts`](runner-fleet/hobo.delivery.ts) is the
delivery module, and [`runner-fleet/hobo-cd-agent.service`](runner-fleet/hobo-cd-agent.service)
runs `hobo deploy agent run` beside the worker daemon. Enrollment, the rollout
policy and what is still refused are in [`runner-fleet/README.md`](runner-fleet/README.md).

## Shared Turbo cache server

`turbo-cache/compose.yml` runs the open-source Turborepo remote cache server
(`ducktors/turborepo-remote-cache`, pinned by digest) with a local volume, so
every box job, ARC pod and GitHub-hosted runner can replay what another already
built. It is separate from the relay and optional; nothing uses it until
`.hobo/ci.json` names the server's URL in `turboCache.api` (committed
configuration, read by `.github/actions/turbo-cache` from the checkout; no
repository variable carries it).

The server holds no shared secret. It runs in `AUTH_MODE=jwt` and accepts only
GitHub Actions OIDC tokens: it verifies the signature against
`https://token.actions.githubusercontent.com/.well-known/jwks`, the issuer
`https://token.actions.githubusercontent.com`, the audience, the `repository`
claim (read and write) and, for each team the request names, the
`repository_owner` claim.

```sh
docker compose --env-file /abs/path/to/turbo-cache.env \
  -f packages/internal/providers/ci/gh-actions/deploy/turbo-cache/compose.yml up -d
```

The env file sets `HOBO_CI_TURBO_CACHE_AUDIENCE` (exactly the committed
`turboCache.api` value) and `HOBO_CI_TURBO_CACHE_REPOSITORY` (the `owner/name`
of the repository whose jobs use the cache), and optionally
`HOBO_CI_TURBO_CACHE_BIND` (default `127.0.0.1`), `HOBO_CI_TURBO_CACHE_PORT`
(default `3000`) and `HOBO_CI_TURBO_CACHE_VOLUME`. None of them is a secret.
To serve ARC pods or another box, bind the private address they reach this host
on; do not expose it publicly without TLS in front. The server must reach
`token.actions.githubusercontent.com` to fetch GitHub's signing keys.

On the CI side, commit `"turboCache": { "api": "<server URL>", "auth": "oidc" }`.
In a job that has `permissions: id-token: write`, the action requests an id
token whose audience is that URL and exports it as `TURBO_TOKEN`, with the
repository owner as `TURBO_TEAM`; the workflow's `turbo-token` input is
ignored. GitHub mints no id token for a pull request from a fork or for a job
without that permission, so those jobs keep the `actions/cache` fallback
without an error. `auth` defaults to `token`, which sends the `turbo-token`
input to the server or to Vercel's cache as before.

## ARC runner node caches

An ARC runner pod (`hobo-trunk-runner-*`, `hobo-runner-*`) starts with an empty
pnpm store and an empty Docker engine, so every job downloaded every package
and image again over the node's slow link.
`hobo ci fleet caches` gives the scale sets node-local caches that outlive the
pod:

```sh
hobo ci fleet caches --plan
hobo ci fleet caches --apply --prewarm "$(git rev-parse origin/main)"
hobo ci fleet caches --status
```

An agent runs the same verb through HoBo MCP: the `ci` tool with
`args: ["fleet", "caches", "--apply", "--prewarm", "<sha>"]` and the project
directory as `cwd`. Nobody runs kubectl against the cluster for this.

It reads the `hostinger-arc` kubernetes pool in `.hobo/ci.json` for the
namespace (`arc-runners`) and, by default, acts on every
`AutoscalingRunnerSet` there (`hobo-trunk` and `hobo-runner`; `--scale-set`
narrows it, `--namespace` overrides it). It reaches the cluster's API server
with the kubeconfig the owner keeps in their store as
`HOSTINGER_ARC_KUBECONFIG` (the pool's `connectionRef`, upper-cased, with
`_KUBECONFIG`), resolved through the owner's store session; without it the
verb refuses with `HOBO_CI_FLEET_CREDENTIAL_UNAVAILABLE` before any network
call. The kubeconfig must carry the server, `certificate-authority-data` and
a `token` or inline client certificate data; file paths, exec plugins and
skipped TLS verification are refused. The identity needs `get`, `list` and
`patch` on `autoscalingrunnersets.actions.github.com` and `create` and `list`
on `jobs.batch` in that namespace, and nothing else.

`--plan` (the default) prints the idempotent JSON patch that mounts `/var/lib/hobo-ci/pnpm-store` at `/pnpm-store` and
`/var/lib/hobo-ci/images` at `/var/cache/hobo-ci/images` (hostPath,
`DirectoryOrCreate`, owned by UID 1000 through the `hobo-cache-owner` init
container), and sets `HOBO_CI_PNPM_STORE_DIR` and `HOBO_CI_IMAGE_CACHE_DIR` on
the runner container; `--apply` sends it, guarded by the object's
`resourceVersion`, and changes nothing on a scale set that already has the
caches. `--prewarm <sha>` also creates a Job (`<scale set>-store-prewarm-<sha
prefix>`) that runs `pnpm fetch --frozen-lockfile` for the whole workspace's
lockfile at that commit into the node store, so the first job on the node is
warm too; a second run for the same commit finds the Job already there.
`--status` reports, for each scale set, whether the caches are mounted and
whether its newest prewarm Job succeeded, failed or is still running;
`--json` carries the record as `data.fleetCaches`. Run `--apply` again after
a `helm upgrade` of a scale set, which replaces the pod template.

After that, each push to main that changes `pnpm-lock.yaml` runs
`.github/workflows/runner-cache-prewarm.yml` on the trunk label. Its one job
runs `scripts/ci/prewarm-runner-store.mts`, which `pnpm fetch`es that lockfile
into the shared store of whichever runner takes it: the box worker's
host-mounted store or the ARC node's `HOBO_CI_PNPM_STORE_DIR`. A runner with
neither fetches nothing and succeeds. It needs no cluster credential and no
secret, so it warms only the node the job lands on; `--prewarm <sha>` still
reaches every node of a scale set.

Inside the pod, `scripts/ci/pnpm-install.mts` installs into the store named by
`HOBO_CI_PNPM_STORE_DIR` when it is writable, `.github/actions/turbo-cache`
keeps the Turbo local cache in `hobo-turbo-cache` inside it, and
`scripts/ci/data-live-servers.mts up` loads the digest-pinned PostgreSQL and
MongoDB images from `HOBO_CI_IMAGE_CACHE_DIR` (`<digest>.tar`), saving them
there after the first pull.

## Backup, restore and stop

The SQLite database, WAL and shared-memory files live together in the persistent
directory. Do not copy only a live database file. The shipped operations CLI uses
SQLite's consistent online backup and refuses an existing output path:

```sh
docker compose --env-file /srv/hobo-ci/deploy.env -f packages/internal/providers/ci/gh-actions/deploy/compose.yml exec -T relay node dist/ops.js backup --database /var/lib/hobo-ci/relay.sqlite --output /var/lib/hobo-ci/backup-20261027.sqlite
docker compose --env-file /srv/hobo-ci/deploy.env -f packages/internal/providers/ci/gh-actions/deploy/compose.yml cp relay:/var/lib/hobo-ci/backup-20261027.sqlite /srv/hobo-ci/backups/backup-20261027.sqlite
```

Choose a new backup filename each time. Keep enough volume space for the snapshot,
copy completed snapshots to encrypted off-host storage, and test restoration.
For Kubernetes, use the same backup command through `kubectl exec` and copy the
completed snapshot with `kubectl cp`.

Restore only while the relay is stopped, into a fresh empty volume. Keep the old
volume and its journal for investigation. The restore command refuses an existing
database. An older snapshot omits launches and spend recorded after its creation.
Fence webhook delivery and provider dispatch, inventory that later activity,
verify its hosts have stopped and reconcile usage against the retained journal
and current provider evidence before restarting admission. If the old journal is
lost, reconstruct that interval from provider records; restoring old balances
does not establish current free allocation or budget headroom. This is an offline
data restore, not automatic failover.

For Compose, stop the service, create a new named volume and mount it
into a one-shot container using the same image and nonroot identity:

```sh
docker compose --env-file /srv/hobo-ci/deploy.env -f packages/internal/providers/ci/gh-actions/deploy/compose.yml stop relay
docker volume create hobo-ci-restored
docker run --rm --network none --read-only --cap-drop ALL --security-opt no-new-privileges --user 1000:1000 --mount type=volume,src=hobo-ci-restored,dst=/var/lib/hobo-ci --mount type=bind,src=/srv/hobo-ci/backups/backup-20261027.sqlite,dst=/run/restore.sqlite,readonly --entrypoint node hobo-ci-relay:local dist/ops.js restore --database /var/lib/hobo-ci/relay.sqlite --input /run/restore.sqlite
```

Use the same immutable image reference used by the service. Make the backup
readable by UID/GID 1000. Set `HOBO_CI_DATA_VOLUME=hobo-ci-restored` in the
deployment environment file. After the activity and budget reconciliation above,
run Compose `up --no-build -d` again and restore webhook delivery. On
Kubernetes, scale the deployment to zero, run the same restore CLI in a one-shot
pod against a fresh PVC, update the data claim, then return to one replica.
Restore does not prove external hosts have stopped: recovery retains ambiguous
running leases as uncertain; reconcile them before releasing reservations or
re-admitting side effects.

`docker compose stop` and Kubernetes termination send SIGTERM. The relay first
withdraws readiness, drains in-flight requests/work, closes SQLite and releases
its process lock. Both manifests allow 90 seconds before forced termination.
After a forced kill, the worker tick marks a launch that was in flight uncertain
once it is two minutes old rather than blindly retrying it. A healthy readiness response is service evidence; it does
not certify vendor runner availability or final invoices.
