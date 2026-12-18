# HoBo CD from the `hobo` binary

`hobo deploy`, `hobo incident status` and `hobo serve cd --port 8791` all run
against one composition of `@hobo/cd-core` (`composeContinuousDelivery`). The
`--simulate` path labels its command results and observations (`data.simulated:
true`, reason code `simulated`). None of them needs a Bindle in the
working directory: they act on the Station's journal and its declared topology.

## Composition

| Concern | Default | Configure |
|---|---|---|
| Journal | SQLite at `$HOBO_HOME/cd/journal.sqlite` | `HOBO_CD_SQLITE_PATH`; Postgres (>= 16) with `HOBO_CD_POSTGRES_URL` (`HOBO_CD_POSTGRES_POOL`). More than one replica (`HOBO_CD_REPLICAS`) requires Postgres. |
| Artifact store | filesystem at `$HOBO_HOME/cd/artifacts` | `HOBO_CD_ARTIFACT_ROOT`; s3-compatible with `HOBO_CD_S3_ENDPOINT` (https), `HOBO_CD_S3_BUCKET`, `HOBO_CD_S3_REGION`, `HOBO_CD_S3_CREDENTIAL_REF` |
| Tenant / Station | `local` / `local` | `HOBO_TENANT`, `HOBO_STATION` |
| Principal | the OS user | `HOBO_USER`; `HOBO_AGENT_ID` makes the session an agent principal (proposal-only unless granted, ADR-0094) |
| Telemetry | none: nothing is exported | `OTEL_EXPORTER_OTLP_ENDPOINT` (OTLP/HTTP JSON) |
| Topology | none | `--yard <file,...>` on every `deploy`/`incident`/`serve cd` command, and `HOBO_CD_TOPOLOGY=<file,...>` (see [Topology from the repository](#topology-from-the-repository)). Camp ids are `<yard>/<camp>`; label `hobo.cd/management: observe-only` declares an OBSERVE_ONLY Camp |
| Rails | the journal's Station `rail.*` events | a Rail's `delivery` object (Camp sets, posture, failover, enrollment); a topology file's `rails` export is the Station's Rail while its journal has none active, and the only source of `approvedProviders` placement reads (without it placement refuses `rail-providers-unknown`) |
| Runner hosts | none | `HOBO_CD_RUNNER_HOST=<agent config.json>` on a runner host: `agent run` registers the runner-host realizer (packages/internal/providers/ci/gh-actions/deploy/runner-fleet/README.md) |
| Kubernetes fleets | none | `HOBO_CD_KUBE_FLEET=<file.json>`: `{ "ocm": … }` or `{ "karmada": … }` realizer record, optional `clusterProfiles` import (OBSERVE_ONLY Camps) |
| Service tick | 1 s | `HOBO_CD_TICK_MS` |
| Credential locators | `owner://NAME` from the owner store session (HoBo MCP `choose_secret_store`), and `github-app://<owner>/<repo>`: an installation token the session mints for that repository from HoBo's GitHub App (`HOBO_CI_GITHUB_APP_ID` and `HOBO_CI_GITHUB_APP_PRIVATE_KEY` in the store's relay folder, written when the owner creates the App with its `ci app create` command); each resolved for one use, never stored; anything else, `env://` locators included, is refused | any `CredentialResolver` |

Ports the host did not configure fail closed: RUNBOOK and SUITE hooks refuse,
a Camp without Station cutover routing offers no traffic capability (a required
canary is refused as `progressive-unsupported`), and an unrouted NOTIFY is
dropped and counted. A reconciler mode with no realizer is refused with
`compose-realizer-missing`.

## Topology from the repository

Camps are declared where the repository declares them, and a CD command reads
them from the files it is given (`--yard`, `HOBO_CD_TOPOLOGY`; both take a
comma-separated list, the environment's first):

- a **Yard module** that default-exports its configured provider Yard, such as the
  CI relay's [`apps/relay/deploy/yard.ts`](../../apps/relay/deploy/yard.ts)
  (Camps `hobo-ci-relay/hobo-ci-relay/preview` and
  `hobo-ci-relay/hobo-ci-relay/production`);
- a **delivery module** that also exports `yards` (Yards) and/or `camps`
  (Camp records: `campId` `<yard>/<camp>`, `yardId`, `provider`, `envType`,
  optional `logicalId`, `regions`, `labels`, `stationId`, `management`). The
  physical `campId` must belong to `yardId`; `logicalId`, when supplied,
  preserves the CD identity used by pipelines and the journal across a move
  to another Yard. Without it, CD uses `campId`. CD keeps the physical ID
  alongside the logical alias and refuses duplicate physical Camps, including
  declarations loaded from different topology sources. Examples include the runner
  fleet's
  [`packages/internal/providers/ci/gh-actions/deploy/runner-fleet/hobo.delivery.ts`](../../packages/internal/providers/ci/gh-actions/deploy/runner-fleet/hobo.delivery.ts)
  (one Camp per runner host, `hobo-ci-runners/<host>`) and the **release
  topology**
  [`deploy/release/train.delivery.ts`](../../deploy/release/train.delivery.ts)
  (provider Yards `hobo-release-npm`, `hobo-release-oci`, `hobo-release-pages`;
  each Camp's physical id is `<yard>/<family>-<channel>` while `logicalId`
  keeps `hobo-release/<family>-<channel>` for pipelines and journal, see
  [release channels](#hobo-releases-through-hobo-cd)).
  [`test/release-provider-yards.test.ts`](../../test/release-provider-yards.test.ts)
  asserts each provider stays in its own Yard while logical Camp IDs stay stable.
- a module or JSON file that exports `rails`: Station Rail declarations
  (`id`, `name`, `version`, `stationId` (empty: this Station),
  `approvedProviders`, `delivery`, `metadata`), each built with
  `@hobo/stations` `createRail` so its digest is computed, never read. The
  runner fleet's module declares one that binds its Camp set and approves
  `self-hosted`. A Rail the Station's journal activated wins over a declared
  one; two declared Rails for one Station refuse `cd-rail-conflict`.


### Publication Camps (catalog resolver realizers)

A Camp whose `provider` is `@hobo/cloud-npm`, `@hobo/cloud-oci-registry`
or `@hobo/cloud-github` (or its native id) is realized by that provider's
shipped resolver (`createCatalogResolverRealizer` in `cd-runtime.ts`), and the
planner offers it exactly that product as a port, so a declaration resource
`{ "type": "data.v1", "port": "hobo:<product id>" }` places only there. The
Camp's labels bind where (`CATALOG_REALIZER_LABELS` in
`provider-hosting-catalog.ts`); the Freight binds what, by digest:

| Provider | Camp labels | Freight |
|---|---|---|
| all | `hobo.cd/credential-ref`: the one locator the resolver may use (`owner://NAME`, or `github-app://<owner>/<repo>` for GitHub); nothing else is resolved for the Camp. Optional `hobo.cd/realize-mode`: `converge` (default) or `observe` (resolver `read` only, never a write) | |
| npm | `hobo.cd/npm.registry` (`npmjs`, `github-packages`, `https://` origin), `hobo.cd/npm.auth` (`token`, `oidc-trusted-publishing`, or `anonymous` for an observe-only Camp that resolves no credential), `hobo.cd/npm.provenance: required`, optional `hobo.cd/npm.dist-tag` | `PACKAGE` artifacts named `<package>@<version>`, optional `<name>.sigstore` bundle, label `hobo.cd/npm.dist-tag` |
| oci-registry | `hobo.cd/oci.registry` (host), `hobo.cd/oci.auth-realm`, `hobo.cd/oci.username` (non-secret), optional `hobo.cd/oci.tags` | `OCI_IMAGE` artifacts with a `<host>/<repo>@<digest>` coordinate on that host (already there, or every blob in the artifact store: the realizer pushes them on a byte transport), label `hobo.cd/oci.tags`, optional `hobo.cd/oci.mount-from` (a repository on that host to cross-mount blobs from) |
| github | `hobo.cd/github.repository` (`owner/repo`), `hobo.cd/github.pages.branch`, `hobo.cd/github.pages.path` | a `STATIC_ASSETS` `hobo.static-site-tree/v1` index (its file blobs in the store), label `hobo.cd/github.commit-message` |
| netlify | `hobo.cd/netlify.account-id`, `hobo.cd/netlify.account-slug`, `hobo.cd/netlify.site-id` | one STATIC_ASSETS tree, candidate Camps only |

Netlify creates a draft preview for an existing site. It accepts the same
digest-pinned static tree as GitHub Pages with up to 256 UTF-8 files and
one MiB total. The conductor checks the index and file hashes before sending
credentials or creating a deployment. It reads the files from the preview
without credentials and checks the content before reporting convergence.
The owning account, site and credential locator belong to the Camp. The
provider journal records the mutation against the active writer fence.
Reapplying the same Freight adopts its matching preview. This adapter never
switches the site's production alias.

GHCR OCI Camps allowlist `pkg-containers.githubusercontent.com` for cross-repository blob redirects. Release Freight (`scripts/release/create-github-release.mts` `openReleaseCd`) maps each camp's `github-app://<owner>/<repo>` locator to the workflow job `GITHUB_TOKEN` for that repository.

CONVERGED is reported only when every resolver outcome reads `ready` from its
own observation; a resolver refusal is a BLOCKED observation carrying its
typed code. A missing or invalid label, or a Freight artifact the Camp cannot
bind, is `catalog-binding-invalid`; the npm provider limits are named
`npm-provenance-bundle-missing` and `npm-oidc-scoped-unsupported`. These Camps
are the conductor realizer unless `--simulate` or the host supplies another; a
topology that also opens a Kubernetes fleet (`HOBO_CD_KUBE_FLEET`) is refused
with `cd-conductor-conflict` instead of silently using one conductor. Planning reads a Freight's
declaration by `canonicalManifestHash`, the digest the build records (`hobo` build verb, D13).

`pipeline apply --file <module>` also reads the module it applies as topology.
Serialized Camp and Yard records use the generated `cd_topology.proto` schemas.
An executable module can also register a Station, Junctions and prebuilt deliveries.
A malformed record, a Yard export without the configured provider implementation,
a Camp declared for another Station or the same Camp declared twice refuses
the whole command before the journal opens. Other exports of a Yard module are
not topology and are ignored here.

## `hobo deploy`

Run `hobo deploy` with no arguments for every usage line. Output is one
envelope for humans, scripts and agents: `--format json|text` (or `--json`)
changes only `message`; `data` holds the records as canonical protobuf JSON.
Every refusal has a `code` and at least one `remediation` (the next step).

Each subcommand takes exactly the flags its usage line names, plus `--format`,
`--simulate` and `--yard`, typed by the shell (`@hobo/commands`
`src/shell/subcommands.ts`): a value flag takes the next token or
`--name=value`, a switch takes none. Any other flag is refused with
`Unknown option` (`HOBO_CLI_USAGE`), as for every other verb.

| Group | Subcommands |
|---|---|
| Freight | `freight record`, `freight list`, `freight show`, `freight timeline`, `freight yank`, `freight approve` |
| Sources | `source define`, `source list`, `source poll` |
| Pipelines | `pipeline apply`, `pipeline show`, `pipeline graph`, `pipeline list` |
| Windows | `window define`, `window list`, `window override` |
| Promotion | `promote`, `status`, `logs`, `rollback`, `reconcile`, `preview create`, `preview list`, `verify show`, `metrics` |
| Agents | `agent token`, `agent enroll`, `agent approve-key`, `agent accept`, `agent run`, `agent revoke` |
| Publishers | `publisher define` |
| Fleet | `campset define`, `campset list`, `camp list`, `camp show`, `camp enroll`, `camp taint`, `camp untaint`, `camp manage`, `placement define`, `placement decide`, `placement show`, `scores report`, `fanout show`, `fanout halt`, `fanout resume`, `fanout rollback`, `failover list`, `failover approve`, `rebalance` |
| Policy | `compliance show`; Rails promote with `promote` and Rail Freight |
| Hosting | `hosting-status`, `hosting-resume`, `hosting-cancel`, `hosting-resume-mutation` (unchanged) |

An embedded CD host can supply named verification suites, runbooks and
notification channels through the `deliveryHooks` option of `openCdRuntime`.
The host controls the executors. A delivery module can reference them by name.
The runner-host readiness suite still uses the agent's reports. An unknown
suite without a configured runner fails verification.

### Choosing and approving a release

Use `promote origin` to select the eligible version for a named source. The
pipeline owns the target Camps and rollout strategy. On a node with automatic
promotion, a successful manual choice of a different version pins its origin.
The `holds` list in `pipeline graph` identifies the slot, digest and start time.
Promote the current automatic candidate successfully to resume that slot.
Supply a fresh idempotency key to request a new promotion of a previously
requested digest.

A pending promotion is decided by its promotion ID. Rejecting it requires a
reason. Quote a reason that contains spaces. A time-limited `freight approve`
exception only covers lineage for the named Camp. It cannot approve a proposal.

After a restart, any `hobo cd` subcommand given `--relay` and the relay's https
origin (or HoBo MCP's `relay_login`) signs in to the owner's already configured CI relay with one
GitHub confirmation and resolves `github-app://<owner>/<repo>` and
`owner://HOBO_CI_ACCOUNT_TOKEN` through it for that process only; `--relay` is
taken off the arguments before the subcommand parses them. Long-lived provider
entries (a Vercel or Hostinger token) are not handed out by the relay, so the
steps that read them still need the owner's store session
([CI.md](CI.md#reconnect-after-a-restart-hobo-login---relay)).

Promotions and rollbacks derive a deterministic idempotency key from their
inputs (override with `--idempotency-key`), so the same request twice is one
request (I12).

### Examples

Run from the repository root. Every line below is executed by
`test/cd-md-examples.test.ts` against the built binary (with `--simulate` and a
temporary `HOBO_HOME`); none may fail in the shell. Names such as
`hobo-ci-relay@1` or `freight-manifest.json` stand for your own Freight and
files.

```sh
hobo deploy
hobo deploy freight record --file freight-manifest.json
hobo deploy freight list --bindle hobo-ci-relay --limit 20
hobo deploy freight show hobo-ci-relay@1
hobo deploy freight timeline hobo-ci-relay@1
hobo deploy freight yank hobo-ci-relay@1 --reason cve-2026-0001
hobo deploy freight approve hobo-ci-relay@1 --camp hobo-ci-relay/hobo-ci-relay/production --reason hotfix --ttl-ms 3600000
hobo deploy source define --file apps/relay/deploy/delivery.ts
hobo deploy source list
hobo deploy source poll hobo-ci-relay
hobo deploy pipeline apply --file apps/relay/deploy/delivery.ts --yard apps/relay/deploy/yard.ts
hobo deploy pipeline apply --file packages/internal/providers/ci/gh-actions/deploy/runner-fleet/hobo.delivery.ts
hobo deploy pipeline show hobo-ci-relay
hobo deploy pipeline graph hobo-ci-relay
hobo deploy pipeline list
hobo deploy window define --file change-window.json
hobo deploy window list
hobo deploy window override weekend-freeze --camp hobo-ci-relay/hobo-ci-relay/production --reason incident-fix --ttl-ms 3600000
hobo deploy promote hobo-ci-relay@1 --camp hobo-ci-relay/hobo-ci-relay/preview --pipeline hobo-ci-relay --node preview --strategy all-at-once --yard apps/relay/deploy/yard.ts
hobo deploy promote hobo-ci-relay@1 --camp hobo-ci-relay/hobo-ci-relay/production --source-camp hobo-ci-relay/hobo-ci-relay/preview --propose --idempotency-key relay-production-1 --yard apps/relay/deploy/yard.ts
hobo deploy status --camp hobo-ci-relay/hobo-ci-relay/preview --limit 10 --yard apps/relay/deploy/yard.ts
hobo deploy logs --camp hobo-ci-relay/hobo-ci-relay/preview --limit 50
hobo deploy rollback --camp hobo-ci-relay/hobo-ci-relay/production --reason slo-burn --to set-1 --idempotency-key rollback-1 --yard apps/relay/deploy/yard.ts
hobo deploy reconcile --camp hobo-ci-relay/hobo-ci-relay/preview --yard apps/relay/deploy/yard.ts
hobo deploy preview create hobo-ci-relay@1 --source-camp hobo-ci-relay/hobo-ci-relay/preview --ttl-ms 86400000 --pipeline hobo-ci-relay --node preview --idempotency-key preview-42
hobo deploy preview list
hobo deploy promote origin hobo-ci-relay --pipeline hobo-ci-relay --node preview
hobo deploy promote approve promo_example
hobo deploy promote reject promo_example failed-smoke-check
hobo deploy verify show verification-1
hobo deploy metrics --window-ms 604800000 --camp hobo-ci-relay/hobo-ci-relay/production
hobo deploy agent token --camp-set hobo-ci-runner-fleet --camp hobo-ci-runners/box --mode agent --ttl-ms 3600000 --yard packages/internal/providers/ci/gh-actions/deploy/runner-fleet/hobo.delivery.ts
hobo deploy agent enroll --token bootstrap-token --jwk-file public.jwk.json
hobo deploy agent approve-key reconciler-1
hobo deploy agent accept reconciler-1 --camp hobo-ci-runners/box --yard packages/internal/providers/ci/gh-actions/deploy/runner-fleet/hobo.delivery.ts
hobo deploy agent run --feed https://station.example/v1/cd/ --reconciler reconciler-1 --key-file agent.jwk.json --svid-file agent.svid --camp hobo-ci-runners/box
hobo deploy agent revoke reconciler-1 --reason host-retired
hobo deploy publisher define --file trusted-publisher.json
hobo deploy campset define --file packages/internal/providers/ci/gh-actions/deploy/runner-fleet/hobo.delivery.ts
hobo deploy campset list
hobo deploy camp list --campset hobo-ci-runner-fleet --yard packages/internal/providers/ci/gh-actions/deploy/runner-fleet/hobo.delivery.ts
hobo deploy camp list --yard apps/relay/deploy/yard.ts
hobo deploy camp show hobo-ci-runners/box --yard packages/internal/providers/ci/gh-actions/deploy/runner-fleet/hobo.delivery.ts
hobo deploy camp taint hobo-ci-runners/box --key maintenance --value disk-swap --effect no-place --reason disk-swap --yard packages/internal/providers/ci/gh-actions/deploy/runner-fleet/hobo.delivery.ts
hobo deploy camp untaint hobo-ci-runners/box --key maintenance --effect no-place --yard packages/internal/providers/ci/gh-actions/deploy/runner-fleet/hobo.delivery.ts
hobo deploy camp manage hobo-ci-runners/box --management observe-only --yard packages/internal/providers/ci/gh-actions/deploy/runner-fleet/hobo.delivery.ts
hobo deploy placement define --file packages/internal/providers/ci/gh-actions/deploy/runner-fleet/hobo.delivery.ts
hobo deploy placement decide hobo-ci-runner-fleet --pipeline hobo-ci-runner-fleet --node fleet --station local --count 1 --yard packages/internal/providers/ci/gh-actions/deploy/runner-fleet/hobo.delivery.ts
hobo deploy placement show hobo-ci-runner-fleet
hobo deploy scores report --file score-snapshot.json
hobo deploy fanout show --pipeline hobo-ci-runner-fleet --node fleet
hobo deploy fanout halt fanout-1 --reason pilot-failed
hobo deploy fanout resume fanout-1
hobo deploy fanout rollback fanout-1 --reason pilot-failed
hobo deploy failover list --camp hobo-ci-relay/hobo-ci-relay/production --limit 10
hobo deploy failover approve failover-1
hobo deploy rebalance --pipeline hobo-ci-runner-fleet --node fleet --reason drain-box --idempotency-key rebalance-1
hobo deploy compliance show hobo-ci-relay/hobo-ci-relay/production --yard apps/relay/deploy/yard.ts
hobo deploy hosting-status deployment-1
hobo deploy hosting-resume deployment-1
hobo deploy hosting-cancel deployment-1
hobo deploy hosting-resume-mutation deployment-1
hobo incident status --camp hobo-ci-relay/hobo-ci-relay/production
hobo incident open --camp hobo-ci-relay/hobo-ci-relay/production --signal slo-burn --reason error-budget --yard apps/relay/deploy/yard.ts
hobo serve cd --port 8791 --host 127.0.0.1 --yard packages/internal/providers/ci/gh-actions/deploy/runner-fleet/hobo.delivery.ts
```

### Delivery as code

`pipeline apply --file hobo.delivery.ts` loads a module that exports plain
records (protobuf JSON form) and applies them in dependency order:
`publishers`, `sources`, `windows`, `campSets`, `placements`, `pipelines`. It
may also export topology (`yards`, `camps`; see above), which is read, not
applied. An unknown export or a malformed record refuses the whole file before
anything is applied.

The pinned Git source reader is a building block for source delivery. It reads
literal repository-relative paths from a full commit ID, ignoring checkout edits
and untracked files. It rejects unsafe paths, symlinks, submodules, missing Git
objects, and snapshots above its file-count or byte limits; it does not fetch
missing objects. Reading a snapshot does not deploy it.

The reader gives Git a minimal environment: the executable search path, the
Windows system root when needed, and an explicit Git discovery ceiling when
configured. Owner-session values are not inherited. Global and system Git
configuration are disabled, so a `safe.directory` exception defined only there
does not apply; read the repository as its owner or make it accessible without
that exception. The synthetic environment-isolation and missing-object tests
currently skip Windows; that platform's behavior remains unverified.

Vercel source preparation reads that pinned snapshot and produces a deployment
manifest plus content-addressed upload bytes. The manifest uses file uploads
without a Git-connected Vercel project; production plans require a new build,
disable automatic domain assignment, and include an operation identifier.
Optional archives are gzip-compressed tar files with the
`.vercel/source.tgz.part1` marker. If an archive exceeds the 32 MiB request
limit, the plan falls back to individual files, each still subject to that
limit. Preparation does not call Vercel or authorize an upload, build,
promotion, or rollback. Archive extraction and [emulator checks](../../packages/internal/providers/cloud/vercel/README.md#deployment-test-emulator)
use synthetic fixtures and do not establish live provider behavior. The
emulator caps aggregate file content at 32 MiB, so it can refuse an
individual-file fallback plan even when each upload is within the request limit.
Production dispatch still needs a durable, owner-authorized boundary and a
request-bound terminal outcome.

```ts
// hobo.delivery.ts
export const camps = [
  { campId: "edge/staging", yardId: "edge", provider: "vercel", envType: "staging" },
  { campId: "edge/prod", yardId: "edge", provider: "vercel", envType: "production" },
];
export const sources = [
  { name: "web-ci", bindle: "web", subscriptions: [{ name: "web-ci", kind: "SUBSCRIPTION_KIND_HOBO_CI", locator: "acme/web" }] },
];
export const pipelines = [
  {
    name: "web",
    bindle: "web",
    nodes: [
      { name: "staging", campIds: ["edge/staging"], sources: ["web-ci"], autoPromotion: "AUTO_PROMOTION_NEWEST" },
      { name: "prod", campIds: ["edge/prod"], sources: ["staging"], approvalRequired: true },
    ],
  },
];
```

### HoBo's own CI (dogfooding)

`@hobo/cd-core/compose` exports `hoboSelfDeliverySources({ ciPipeline })`: HOBO_CI
Freight sources for HoBo's CI relay (`hobo-ci-relay`) and runner fleet
(`hobo-ci-runner-fleet`). Write them into a delivery module and apply them;
their pipelines promote the relay and the fleet like any other Bindle. The
relay's Camps come from its Yard module and the fleet's from its delivery
module (the examples above).

## `hobo incident`

`incident status` lists failed, rolled-back and rejected promotions and open
failovers from the journal. `incident open` (with `--camp` and `--signal`)
runs the CD rollback (D12): zero exposure, then a Delta to the predecessor Set
through the same gate. An agent principal's rollback is recorded as a proposal.

## `hobo serve cd`

`serve cd` (with `--port`, default 8791, `--host`, default 127.0.0.1,
`--simulate` and `--yard`) hosts the CD service: the tick loop, a conductor
reconciler over the Station's MANAGED Camps, `/v1/cd/` (read API for
operators, delivery feed for enrolled agents), `/healthz` and `/readyz`.
Agents connect outbound to `/v1/cd/`; the Station never dials an agent (I3).
On a loopback listener, which has no operator login, every route answers 421
unless the `Host` header names a loopback address (`127.0.0.1`, `localhost`
or `[::1]`) with the bound port. A web page that rebinds its own host name to
127.0.0.1 therefore cannot read releases, plans or readiness.

The mount and the passes are `composeCdHost` (`src/cd-host.ts`), which
`serve cd` runs behind `node:http` with the service's own tick loop. A
platform function with no loop uses the same host: `handle` answers one
request, and `pass` reconciles each MANAGED Camp once and runs one tick.
Built with `readiness: "composed"` (the Vercel host), its `/readyz`
answers 200 only when the journal's durable pass record — a
`host.PassSucceeded` event on the `cd-host-pass` stream whose `campIds`
match the current managed camps — is fresh within the readiness window
and a live journal probe succeeds. A function never starts the service's loop, so
readiness is read from the journal every request, never from a
process-local latch; any function instance sees the same record. With
`fleetPassLease`, one holder at a time claims the shared fleet pass
lease for the pass, with a lease TTL strictly greater than the pass
deadline so the lease never expires mid-pass.

By default the CLI listener binds to loopback only. Legacy local deployment
reads and streams are visible to other local processes. To enable release
reads and writes, use the [authenticated release host](#starting-an-authenticated-release-host).
It requires a current operator grant even on loopback.

For a hosted release service, supply `operators` to `composeCdHost` or
`startCdServer`. The `CdReleaseOperators` contract from
`@hobo/cli/cd-platform` uses the runtime tenant and journal. Its
`bind(runtime)` supplies source inspection, adoption, review, authority,
provider evidence and controller dispatch. Bind the reviewed assignment's
`operation` to the provider action so execution and retry report its durable
operation ID. Supply a tenant-scoped cursor signing key from the owner
session and an authenticator that resolves the caller, delegation chain and
allowed apps. Do not derive identity from request parameters. Revocations
take effect on the next authority check. Cookie sessions also require the
exact configured origin and CSRF verification.

The HTTP listener reserves `POST /v1/cd/actions/{verb}` for that mount.
Function hosts call `handleOperatorAction(req, res, path)` before reading
the body and use `handle` for ordinary requests. A 202 receipt confirms
acceptance. Read `/v1/cd/operations/{operationId}` for the latest effect
and evidence. Drain operator actions before closing the runtime.
A hosted Node service can use
`openCdRuntime` from `@hobo/cli/cd-runtime` and `startCdServer` from
`@hobo/cli/cd-serve`, with the same public HTTPS origin, a TLS certificate
and key, and an operator authorizer that validates each caller's identity.
The TLS and SVID signing keys must be distinct.
Operator reads require that authorizer; the delivery feed verifies agent
enrollment and proof of possession, and is unavailable while the service is
unready. Public readiness exposes only its status. A simulated public runtime
stays unready and never dispatches the agent feed; authenticated operator
readiness reports the simulation. Loopback readiness labels simulated mode.
Public runtime startup can use `openSigningKey(origin)` to reopen the elected
private issuer, for example by calling `openCdIssuer` with the supplied origin
and private candidate and journal authorities. Each call must return a fresh
handle; the runtime owns it and closes it on shutdown or failed startup. A
failed injected authority refuses startup without falling back to another key.
If the handle later reports that it is unavailable, public readiness and the
agent feed stay unavailable until it recovers.
A host may call `prepareCdIssuer` during owner setup to elect a key; the
built-in ceremony does not yet connect these authorities.
Without an injected authority, public startup reads the pre-provisioned CD SVID
RSA signing key from the owner's store through `readSecret`; it refuses to
start if that key is missing or invalid. All replicas must read the same key.
Replacing it invalidates outstanding SVIDs, so coordinate rotation and agent
reactivation across the service. The key is never generated independently by a
replica.
This listener requires a continuously running process; the CD lifecycle command
does not yet provide a production executor for it.

## HoBo Releases Through HoBo CD

HoBo's own release train (`.github/workflows/release-hobo.yml`) maps the
release-candidate and GA classes onto `@hobo/cd-core` Camps, records every
artifact as Freight with provenance, and lets the Camps' realizers publish
([`hobo deploy`](#hobo-deploy)).

The topology is delivery-as-code:
[`deploy/release/train.delivery.ts`](../../deploy/release/train.delivery.ts)
declares the Yard `hobo-release` with a candidate and a stable Camp per
artifact family and one pipeline per family (`hobo-release-<family>`,
`candidate` -> `stable`, all at once, one HTTP probe per node). Any CD command
reads it with `--yard deploy/release/train.delivery.ts`; `hobo deploy pipeline
apply --file deploy/release/train.delivery.ts` applies the pipelines.

| Family | Camps | Provider (realizer) | Target and credential | What the realizer does |
|---|---|---|---|---|
| `oci` | `hobo-release/oci-candidate`, `oci-stable` | `@hobo/cloud-oci-registry` | `ghcr.io`, a HoBo GitHub App installation token (`github-app://<repository>`) | candidate: pushes the image from the HoBo artifact store (config and layers uploaded, or mounted from the toolchain image's repository; the manifest PUT by digest with its exact bytes; then the release tag) and observes digest and tag; stable: re-observes |
| `pages` | `hobo-release/pages-candidate`, `pages-stable` | `@hobo/cloud-github` | this repository's `gh-pages` branch, a HoBo GitHub App installation token (`github-app://<repository>`) | candidate: uploads missing blobs, creates the tree (id computed before upload) and one commit `deploy: <sha>` on the observed head, moved by compare-and-swap; stable: re-observes the tree and its Pages build |
| `npm` | `hobo-release/npm-candidate`, `npm-stable` | `@hobo/cloud-npm` | `registry.npmjs.org`, npm trusted publishing through GitHub Actions OIDC (`github-actions://npm-oidc`), provenance required; stable reads anonymously (`none://npm-public-read`) | candidate: publishes each version with its Sigstore provenance bundle attached and the release dist-tag, and observes both; stable: re-observes without a credential |

Candidate Camps converge; stable Camps declare `hobo.cd/realize-mode:
observe`, so their realizer only calls the resolver's `read` (pull-only token
scope) and never writes. The stable passes run in the tag and GitHub Release
jobs, whose `GITHUB_TOKEN` has `contents: write` and no `packages`
permission: they never ask GHCR for push scope, and a target that drifted
after candidate blocks stable instead of being repaired there.

The steps are the `hobo deploy` subcommands, run through the `hobo` package's
own CD composition (`openCdRuntime` with the release topology, as `--yard`
loads it). That package is built once per run, by the `release-hobo-cli` job
(`turbo run build --filter=@hobo/cli...`, `contents: read`, no release
secret, no Turbo cache another run wrote), and only for a run that publishes
or promotes (the main train releases, Pages is stale, a release tag, or a
dispatch that pushes images). It runs on the GitHub-hosted `ubuntu-24.04`
runner, like the npm job: the npm job runs this CLI while it holds the OIDC
token whose provenance names a GitHub-hosted builder, so no self-hosted runner
produces code that runs inside the signing job. It packs the `dist/` of every
package in turbo's build closure with a manifest naming the commit it was
built from (`scripts/release/release-freight-cli.mts pack`), and its `digest`
output is that archive's sha256. Every release job that runs `hobo deploy`
(GHCR publish, npm publish, Pages, the tag and GitHub Release jobs) needs
`release-hobo-cli` to succeed and restores the archive only when its sha256 is
that digest and its revision is the commit the job checked out; anything else
fails the job. Building the closure in each of them had run every one past the
20-minute job limit. The npm job still builds and packs the tarballs it signs
itself; only the CLI it promotes them with comes from the artifact. The
pull request's offline realize proof is its own `release-realize` job, which
restores the Turbo cache, builds `@hobo/cli` and runs the realize test; the
release PR gate requires it, so a cache miss on that build never runs the
release contract's image builds past their limit.

`pnpm run bundle:cli [outdir]` builds a standalone, minified `hobo` with
`scripts/release/bundle-workspace-app.mts` (default output
`node_modules/.cache/hobo-bundle/apps-cli`); `pnpm run bundle:app <package-dir>
[outdir] --entry <dist/file.js> [--runtime <package>]` does the same for any
workspace package. esbuild bundles the entry points and the worker scripts
their dependency tree starts, laid out from the package's own directory so
`dist/bin/hobo.js` stays `dist/bin/hobo.js`; other workspace packages' data
files (`patterns/`, `templates/`, `wit/`, built clients) sit at their relative
paths beside it, and every bundled module's `import.meta.url` points at its own
path in the bundle, so code that reads files beside itself finds them. What
cannot be bundled is copied from the workspace's pnpm store with its whole
dependency tree: external native addons (esbuild, oxc-transform, iroh, the Bitwarden SDK),
packages a bundled module loads by name at run time
(`createRequire(...)("typescript")`, `require.resolve("@bufbuild/buf/package.json")`,
the `jco` WebAssembly toolchain) and the `--runtime` packages a tool runs
as commands. Measured on Linux x64: the `hobo` bundle is 36 MB of code and
545 MB with those packages, of which about 400 MB is `jco`, against 3.0 GB for
`pnpm --filter @hobo/cli deploy --prod`; its `hobo` runs `new`, `dev --once`
and `doctor` with no other `node_modules`. The release images
`hobo-ci-serve` (1.2 GB deployed, 1.8 MB bundled), `hobo-fleet-authority` and
`hobo-fleet-witness` (86 MB, 0.8 MB) and `hobo-codegen` (155 MB either way,
nearly all of it the `buf` binary) are staged this way, and so are `hobo-cli`
and `hobo-mcp` (2.6 GB deployed, 1.6 GB bundled): their stage extracts the
published SDK tarballs into an overlay, the bundle resolves `@hobo/*` and
`@hobo-labs/*` imports from those tarballs (their own bare imports from the
workspace package each was built from), and the tarballs land in the app's
`node_modules` with their dependencies and peers, so the SDK stays importable
from the image as before.

1. `freight record`: the manifest names each artifact by sha256 digest, the
   release commit, the run id and the workflow as builder, and a declaration
   (a Bindle with one resource on the family's product) under its canonical
   hash. Tarballs, their Sigstore bundles and the Pages tree go into the HoBo
   artifact store first. A built GHCR image is exported as an OCI image layout
   (`docker save`, `exportReleaseOciLayout`); every blob goes into the store
   and the root digest is recorded at its GHCR coordinate (`ecosystem:
   store`). A release tag already on GHCR for this build is reused and
   verified at the registry instead. A refusal stops the job.
2. `pipeline apply --file deploy/release/train.delivery.ts`.
3. `promote <freight> --camp hobo-release/<family>-candidate --pipeline
   hobo-release-<family> --node candidate`, then in the tag jobs (or the Pages
   job) the same into `<family>-stable` with `--source-camp`. Each promotion
   is driven the way `hobo serve cd` ticks it (promotions, one conductor pass
   of the Camp, rollouts, verification) until it is PROMOTED or the realizer
   reports BLOCKED. The journal (`HOBO_RELEASE_CD_HOME`) travels between jobs
   as the `hobo-release-freight-<family>` artifact, so `@hobo/cd-core` enforces the
   candidate -> stable lineage itself.

The verdict is `qualified` (PROMOTED: the realizer converged by its own
observation and the node's probe passed) or `blocked`. Every realizer
refusal blocks, including `npm-provenance-bundle-missing` (a tarball whose
Sigstore bundle the Freight does not carry), `npm-oidc-scoped-unsupported`,
a generic `RESOLVER_PRODUCT_UNSUPPORTED` and `catalog-binding-invalid` (a
missing or invalid Camp label, or a package artifact not named
`<package>@<version>`), and so does not finishing. There is no fallback
publisher: no `npm publish`, no `docker push`.

How each family publishes:

- **npm.** `scripts/release/publish-npm-sdk.mts` signs each staged tarball's
  provenance keyless in the `release-npm` job (`@hobo/cd-npm-signer`
  `signNpmProvenance`: npm's GitHub Actions in-toto statement with the
  tarball's sha512 and sha256, a Fulcio certificate for the job's OIDC
  identity, a Rekor entry). The bundle is recorded next to its tarball as
  `<package>@<version>.sigstore`; the realizer binds it to the tarball's
  sha512 and attaches it to the publish, and npmjs verifies it. Auth is the
  hobodev token: npm's OIDC exchange routes only for the `%2f`-escaped scope,
  which the transport guard refuses, so a scoped name cannot use trusted
  publishing through the realizer. The bundle is not a Freight
  `ProvenanceRef`: a pushed manifest's provenance is unverified by design,
  and the trust gate refuses unverified provenance.
- **OCI.** `scripts/release/push-release-ghcr-images.mts` builds the image,
  exports it as an OCI layout and records it; the realizer runs on a byte
  transport (`ociLatin1Transport`: binary bodies bypass the UTF-8 host
  transport) and pushes config and layers (monolithic up to 32 MiB, `CATALOG_OCI_CHUNK_BYTES`, chunked
  past it), the manifest by digest with its exact bytes, then the tag. GHCR
  answers a ranged chunk `PATCH` over 4 MiB with HTTP 416 and serves no
  upload-status `GET` (it answers 303 to its package page), so GHCR chunks
  are 4 MiB (`CATALOG_OCI_GHCR_CHUNK_BYTES`; other registries keep 32 MiB)
  and a 416 there restarts the upload session. A
  cross-repository mount from the toolchain image's repository is tried
  first; a mount GHCR or the token declines is uploaded. The digest recorded
  as Freight is the digest GHCR serves: the registry recomputes it from the
  bytes the realizer PUT, and the realizer refuses anything it does not
  observe there.

Remaining gaps and limits:

- **Not yet run live.** Both publishers are proven offline against the
  providers' recorded registry worlds (`scripts/test/release-freight-realize.test.ts`);
  the first live npm publish still waits on `HOBO_NPM_PUBLISH` and the
  hobodev `NPM_TOKEN`. Until then the main train releases without npm: the
  SDK publication gate passes only when `release-npm` was skipped with every
  job it depends on green, and says so in the run summary
  ([pipelines](../../docs/release/pipelines.md)). The export refuses a Docker daemon older than 25
  (`dockerOciSaveSupport`: older `docker save` writes no OCI layout). On a
  runner without the containerd image store, `docker save` writes
  uncompressed layers, so the pushed image is larger and its layers are not
  mountable from the toolchain repository; the export warns, and the image
  is still correct by digest.
- **Pages history.** The Pages realizer commits on the observed head instead
  of force-pushing an orphan commit, so `gh-pages` keeps one commit per
  deploy. Blobs are shared by content, so each commit adds only the files
  that changed (hashed `_astro/` bundles, regenerated pages), but the branch
  and a full clone of it grow without bound. Nothing prunes it yet; resetting
  the branch to a single orphan commit is a manual operation (the next deploy
  commits on whatever head it observes).
- **Pages upload rate.** Each new blob is one `POST /git/blobs`, which counts
  against GitHub's secondary limit on content creation (80 per minute, 500 per
  hour). The catalog realizer looks each blob up first (`GET`, outside that
  limit) and remembers the blobs GitHub acknowledged across passes, so a
  repeat pass or a re-run uploads only what GitHub does not hold yet. A deploy
  that changes more than about 75 files at once (a full rebuild of the about
  290-file site) can still hit the limit: that pass blocks with the
  provider's rate-limit refusal and fails the release, and re-running the job
  continues from the blobs already uploaded.

## Runbook

- **`Unknown option` (`HOBO_CLI_USAGE`)**: the flag is not one the subcommand
  declares. Run `hobo deploy` for every usage line.
- **`compose-realizer-missing`** on `serve cd` or `deploy reconcile`: no
  conductor realizer is composed for the Station. Configure one (Kubernetes
  fleets via `HOBO_CD_KUBE_FLEET`, the hosting-transition or orchestrator
  realizer through the host API), enroll agents for agent-mode Camps, or use
  `--simulate` for a labelled dry run. `/readyz` lists the refusal.
- **`compose-store-multinode`**: more than one replica on SQLite. Set
  `HOBO_CD_POSTGRES_URL`.
- **`compose-artifacts-invalid`**: multiple replicas require a shared
  S3-compatible artifact store; configure its endpoint, bucket, region, and
  credential reference.
- **`cd-store-unavailable`**: the journal could not be opened. For SQLite check
  that `$HOBO_HOME` is writable; for Postgres check reachability and version.
- **`cd-kube-fleet-invalid`**: fix the `HOBO_CD_KUBE_FLEET` file (exactly one of
  `ocm`/`karmada`).
- **`pipeline-unknown-camp`, `token-scope-invalid`, an empty `camp list`**: the
  Camps are not in the topology this command read. Pass the Yard or delivery
  module that declares them with `--yard` (or set `HOBO_CD_TOPOLOGY`).
- **`cd-topology-invalid` / `cd-topology-unreadable`**: a `--yard` or
  `HOBO_CD_TOPOLOGY` file has a malformed `yards`/`camps` record or does not
  load; nothing was opened. Fix the named record.
- **`rail-providers-unknown`** on `placement decide`: the Station's active Rail
  has no approved providers this host can read. Declare the Rail beside the
  Camps (`rails` export) or pass the module that does with `--yard`.
- **`runner-host-interface-missing`** on `agent run`: `HOBO_CD_RUNNER_HOST` is
  set, so the runner-host realizer is registered, but this process has no
  source for the controller port (the container engine, or the supervised
  process's control files) or for one of the worker's job ports (leases,
  runner presence, mesh advert, admission gate); the message names each
  `<port>.<method>`. Run it from a composition that supplies them (the
  worker's data directory, `controller: {mode: "process"}` under the
  controller supervisor), or upgrade the host by hand.
- **`runner-host-config-invalid` / `runner-host-camp-unbound`**: fix the agent
  config the variable names, or start the agent with `--camp
  hobo-ci-runners/<its host id>` only. On the Station, `runner-host-camp-unbound`
  also refuses a promotion whose Set plans a runner-host row for a Camp
  outside `hobo-ci-runners/`.
- **`runner-host-image-unresolved` / `runner-host-release-unresolved`**: the
  Set has no runner-host row with the digest-pinned parameter this host
  runs. On the Station, promotion refuses `runner-host-image-unresolved` for
  Freight without a digest-pinned `hobo-ci-worker` image; promote the
  Freight the fleet's source (`hobo-ci-runner-image`) discovered. A process
  host refuses `runner-host-release-unresolved` when that Freight carries no
  controller release: apply the delivery module with
  `HOBO_CI_RUNNER_RELEASE_INDEX` set so each Freight pairs the image with its
  releases. Until a release index is published, a process host is adopted
  by hand once (`HOBO_CI_CONTROLLER_RELEASE` under the controller supervisor,
  packages/internal/providers/ci/gh-actions/README.md); there is no `--adopt` for a runner
  host's first Set (unlike the relay's `--adopt`, apps/relay/README.md), so a
  fresh host stays unplaced until its agent reports against one.
- **`planning-declaration-missing`** on a runner fleet promotion: the Freight
  was ingested by hand, or the fleet's source was redefined after it
  discovered the Freight; the Station plans only Freight whose declaration
  digest is the applied source's. Promote Freight the current source
  discovered.
- **`runner-host-not-converged` / `runner-host-unready`** in a runner fleet
  promotion's verification: the host's agent reported the Set refused (for
  example `runner-host-verify-failed`, restored to the previous digest) or
  the host is not ready. A BLOCKED report fails the host at once
  (`rollout-camp-blocked`, carrying the agent's reasons) instead of waiting
  out the progress deadline; the host's Set is restored to its predecessor
  and the fan-out halts. Fix the host or the image and promote newer Freight.
- **`cd-topology-station-mismatch`**: a Camp record names another Station.
  Leave `stationId` empty or match `HOBO_STATION`.
- **`cd-topology-duplicate-camp`**: two topology files declare the same Camp.
  Drop one.
- **`delivery-module-invalid` / `delivery-module-unreadable`**: the
  `--file` module has an unknown export or a malformed record; nothing was
  applied. Fix the named record and re-run.
- **`agent-jwk-invalid`**: `agent enroll` takes the PUBLIC JWK; a key with a
  private member `d` is refused.
- **`cd-not-found`**: the named Freight, pipeline, Camp or decision does not
  exist; the remediation names the list command.
- Any other code comes from the owning `@hobo/cd-core` module; its remediation is in
  the envelope and in that module's README.

## Recording built applications

Use `hobo deploy freight record --file dist/application.json` from a trusted
build directory. The input lists the finished files to retain. Keep credentials,
signing material and unrelated files outside the output. For example, a static
site with two files uses this manifest.

```json
{
  "schemaVersion": "hobo.application/v1",
  "bindle": "shop",
  "version": "1.0.0",
  "kind": "static",
  "platform": "portable",
  "arch": "universal",
  "entry": "index.html",
  "files": ["index.html", "assets/store.js"]
}
```

Paths are relative to the manifest. Use at most 254 regular, unlinked files
totalling 256 MiB, subject to the artifact store's own limits. Do not modify
the build during recording. Case collisions, traversal, hidden paths and
reserved Windows names fail validation. The release includes the canonical
Bindle declaration, a sorted application index and each file as a separate
SHA-256 artifact. A changed version, entry, platform or file changes Freight
identity. The existing manifest ingestion policy applies.

Use `service` for an interpreted bundle, `native` for an executable,
`static` for a tree with index.html, or one file for `worker`, `lambda` (ZIP),
`oci`, `desktop`, `ios` (IPA) or `android` (AAB). Platforms are `linux`,
`darwin`, `win32`, `ios`, `android` and `portable`. Architectures are `x64`,
`arm64` and `universal`. Recording a package does not start a process,
verify a publisher signature or submit an app to a store.

## Installing an approved application

Declare the destination in a topology file passed with `--yard`. The provider
offers one application resource. For example, use the following JSON.

```json
{"camps":[{"campId":"east/shop","yardId":"east","provider":"hobo-application","envType":"staging"}]}
```

On the operator's host set `HOBO_CD_APPLICATION_TARGETS` to the absolute path
of an operator-owned file outside both the release and the build checkout.
Give the deployment identity exclusive write access to a dedicated, existing
installation directory. Keep the service identity read-only. Replace the
example digest below with the recorded Freight ID. Allow the previous digest
too if the Camp may roll back.

```json
[{"tenant":"local","camp":"east/shop","bindle":"shop","allowed":["sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],"delivery":{"type":"machine","root":"/srv/shop"}}]
```

Use the normal deploy promote and reconcile commands with that Camp and
topology. Check the observation status. A blocked observation can accompany
a successful reconciliation command. The operator file is read on every
pass. An enrolled agent also needs the same declared Camp and access to the
Station's Freight ledger and artifact store. The delivery feed alone does
not transfer the application files.

A static site or native executable is installed into a directory named for
its Freight digest. The host reads `active.json` in the installation root
and uses `active.entry` and `active.freight`. File installation verifies the
retained bytes. A web server or launcher must consume the pointer.
For a static site, the host saves the new active version and its predecessor
together in `active.json`. A retry after an interrupted switch keeps the
previous version on disk for rollback. Reserve space for both versions.

To run a service or native executable, add
`"service":{"name":"shop","port":8010}` inside `delivery`. Install a service
first that reads this pointer on start and reports its loaded Freight ID
in the `X-HoBo-Freight` header on a loopback GET to `/healthz` with status 200.
The host restarts that service through the Linux user systemd manager,
the macOS GUI launchd domain or Windows PowerShell service control.
A readiness failure restores the previous pointer and requests its restart.
An interrupted switch is recovered at the next managed pass. The application
cannot supply service commands, credentials or destination paths.

## Delivering through registered Yards

Pass a trusted operator module with `--yard` on each command, including agent
startup. Use the same module for `pipeline apply --file` when it also exports
the pipeline records. Keep this code, credentials and deployment state outside
the application package. The module runs with the operator's privileges.
JSON exports cannot register an executor.

For example, these imports use two existing configured provider Yards, their
persistent Alchemy state backend and a native Cloud Run connection.
Import the **same Yard objects** into the Station, Junction and delivery helpers.

```ts
import { defineStation } from "@hobo-labs/platform-sdk/orchestration";
import { junction } from "@hobo/junctions";
import { north, south, state } from "./operator-config.js";

const yards = [north, south];
export const station = defineStation("team", { yards, isolation: { tenant: "acme" } });
export const junctions = [junction("express", { yards })];
export const providers = [
  { yard: north, alchemy: { state } },
  { yard: south, native: {
    credentialRef: "owner://GCP_DEPLOY",
    options: { projectId: "shop-prod" },
  } },
];
```

CD uses `parseYardDeliveries(station, { providers, deliveries })` from
`@hobo-labs/platform-sdk/providers/prebuilt` to combine provider discovery
with any explicit deliveries. Server-side SDK consumers can reuse the same
registration or call `discoverYardDeliveries(station, providers)` for the
provider list alone. Supply scope on each registered Yard or in
`native.options`. Conflicting values stop registration. The CLI checks
Junction connectivity and Camp eligibility before routing to a product.

| Native product | Scope | Retained application |
| --- | --- | --- |
| Kubernetes Deployment | `apiServerUrl` (HTTPS origin) | OCI image |
| Cloud Run service or job | `projectId` | OCI image |
| Azure Container Apps | `subscriptionId`, `resourceGroup` | OCI image |
| AWS Lambda | `region` | OCI image from ECR in the execution role's account and region |
| Cloudflare Worker | `accountId` | Single prebuilt UTF-8 module of kind `worker` for `portable` and `universal` |

For Lambda, include `name`, `executionRoleArn`, `memoryMb`, `timeoutSeconds`,
`reservedConcurrency` and `architecture` in the binding's `properties.prebuilt`.
The owner entry supplies JSON with `accessKeyId`, `secretAccessKey` and optional
`sessionToken`. For a Worker, set `properties.prebuilt` to
`{ name: "shop", compatibilityDate: "2026-01-01", workersDev: false }`.
Keep module bytes in the release. Readback checks the script digest and
registered settings against the chosen account and revision.

Use `native.catalog` with `createPrebuiltCatalog([{ providerId, products,
registry }])` to add native products without changing the CLI. A catalog
may be reused across Yards. A plugin reads scope from the registered Yard.
Alternatively supply `native.registry` for a single custom integration.
Use explicit `deliveries` for other trusted executors. Register each product
once. Infrastructure bindings alone do not establish readiness.

Set `HOBO_STATION=team` and `HOBO_TENANT=acme`. Each destination must be a Camp
of a registered Yard in one compatible Junction. The Station and Junction
describe membership. The private `HOBO_CD_APPLICATION_TARGETS` file separately
authorizes each destination. For example, for the production Camp of `south`
replace the example digest with the **Freight ID**.

```json
[{"tenant":"acme","camp":"south/production","bindle":"shop","allowed":["sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],"delivery":{"type":"yard","station":"team","junction":"express","yard":"south"}}]
```

The planner selects a single compatible product in that Yard. Set
`delivery.productId` to the exact bound product when several match. Include
the previous Freight ID for rollback. For `oci`, record one file containing
`registry.example.com/team/shop@sha256:<64 lowercase hex digits>`. The
destination must be able to pull that image. CD verifies the retained descriptor
and compares the observed image digest. For a single binary it checks the file
digest. For a tree it hashes the JSON array of sorted path and file digest pairs.

* For native resolvers use the product's usual binding with
  `properties.prebuilt` containing its resource name and deployment settings.
  For Cloud Run include `name`, `location`, `serviceAccount`, `cpu`, `memory`,
  `minInstances`, `maxInstances` and `concurrency`. HoBo supplies the pinned
  image, digest and owner. The default name includes the first 16 Freight
  hex digits. For a service graph the suffix also incorporates the service owner.
  Kubernetes uses the revision rule below. A provider can
  supply a `prebuilt(binding)` projection for other input formats.
  The resolver must support reconcile and read. Managed plans probe
  the read through an offline transport and hash the HTTPS destination
  with the request. Live calls must stay on the approved resource and
  supported creation or operation paths. Use a dedicated `YardDelivery`
  for providers whose read cannot identify a target through that transport.
* For Alchemy container mappings use binding properties
  `{ primitive: "container", kind: "oci", port: 8080 }`. Other mappings must
  accept `hobo:prebuilt` and can read retained files via `PrebuiltApplication`.
  Entrypoint builds, actions and removals are refused. Use the helper's
  `products` option for existing bindings or provider-specific decoding.
  Set `physicalIdAttribute` for a different ID field and implement `readback`
  if a provider needs another read to prove digest and readiness. An AWS
  task definition alone does not prove which image is serving traffic.

For a Kubernetes Deployment, set `properties.prebuilt.name`, `namespace`
and the Deployment `spec`. Omit `spec.selector`, Pod template labels and
the image. Supply one named container in `spec.template.spec.containers`.
HoBo supplies the approved OCI image and derives a separate revision name
and `cd.hobo.run/revision` selector from the Camp owner, Freight and
configuration. Existing Services using shared app labels therefore keep
their previous targets. Grant read access to Deployments and permission to
list Pods in the selected namespace. HoBo checks ownership, approved fields,
replica readiness and admitted Pod images. A changed configuration creates
a separate revision. A conflicting live object, an extra container or an
init or ephemeral container blocks validation.

An OCI release can move to a bare-metal Yard only with a registered
OCI-capable delivery.
The machine installer handles native files and services separately.

The approval plan pins the Yard provider, product, SDK binding row and a
configuration digest. Changing the binding requires a fresh promotion. A
cross-Yard promotion with `--source-camp` requires a converged source Set for
the same Freight in the same registered Junction. Pipeline sources also
need verification and the required soak for that Camp. Approved hotfixes
and direct sources can enter without an upstream Camp. When upgrading from a
generic application Set, promote the verified Freight again to approve the
specific binding before using that Camp as a source.

Use `hobo deploy logs --camp south/production --format json` to inspect
`trails`. Each managed Yard delivery records a HoBo Trail with the service,
source and destination Sets, gate decision and artifact digest. Names
flagged by secret screening appear as SHA-256 references. A
`trail.Planned` entry records intent. A `trail.Validated` entry requires
a ready provider observation with matching identity and digest. Rollback
records a new transition from the replaced Set. The same Freight can travel
through several Yards. Each Trail identifies the approved binding on its
own route. Data handover and traffic shifts require separate registrations.

For reviewed deliveries, use the [operator examples](#operating-a-completed-release)
to inspect a release with `releases show` and `--json`. The optional `trails`
array covers the last 200 linked events in journal order. Use `plans show`
or `operations show` with the corresponding digest to narrow the history. Compare
`sourceSetId` with `setId` to follow each service through the Station and
Junction. Check the observed traffic share and data authority separately.
A requested shift or a held handover alone cannot establish cutover.

### Multiple services in one application

The primary service is `application`. Give every additional service its own
name and directory relative to the application manifest. Each member sees only
its own files. This manifest starts the API before the web container.

```json
{
  "schemaVersion": "hobo.application/v1",
  "bindle": "shop", "version": "2.1.0",
  "kind": "oci", "platform": "linux", "arch": "x64",
  "entry": "web.ref", "files": ["web.ref"], "dependsOn": ["api"],
  "services": [{
    "name": "api", "directory": "api",
    "kind": "oci", "platform": "linux", "arch": "x64",
    "entry": "image.ref", "files": ["image.ref"]
  }]
}
```

Record `web.ref` and `api/image.ref` with immutable image references.
For different products, replace `delivery.productId` in the grant with
`delivery.products`, an array of `{ resource, productId }` entries covering
every service exactly once. CD checks the complete plan before writing,
waits for each dependency to become healthy and journals each physical ID.
A retry resumes from durable receipts. Keep both releases and their grants
available for rollback.

Set a service's `requirement` to an SDK capability requirement such as
`{"requiredProfiles":[{"profileId":"runtime.container/v1"}]}`. The operator
module can export `selection` entries of the form `{ yard, policy }`.
Use `policy.catalog` for provider definitions, profile registry and trust
policy. Use `policy.budget(scope)` for a per-service ceiling and dated
offers keyed by SDK binding row. The scope names the Camp, Freight,
resource and eligible bindings. Supply the same signed-off quote on retry.
CD filters unhealthy, expired and incompatible offers and checks combined
capacity for services sharing a binding and region. A changed selection
requires a fresh approval. Quoted availability does not reserve capacity.

### Traffic and data changes

For a progressive rollout export `traffic` entries with `yard`, `id`,
`provider`, `resource`, `offerings` and `routing`. The routing function
returns the live Station routing context with the incumbent plan and both
verified physical backends. Configure an explicit verification suite on
the pipeline node. Keep the predecessor running until the rollout settles.
Station must confirm each shift with one unfiltered rule covering all
serving backends. Use static weights when splitting traffic. Return the
actual plan and validation identity on every read. CD reads them again
after authorization and checkpointing. If the plan, target, policy,
validation or rollout changes, CD stops before writing. This also applies
when compensating for a failed health check.

A manual rollback verifies that the active plan belongs to the preceding
Set before changing traffic. CD records restoration once the healthy
stable revision serves all traffic. If the provider response is lost,
restart reconciliation against the same Station journal.
CD observes the pending route without repeating
the write. If it remains unresolved, inspect the active plan and provider
operation before restoring the approved revision.

For reviewed Yard upgrades, register exactly one pipeline node for the
Bindle and Camp with a canary or blue-green strategy. The review pins
the pipeline definition. Use the built-in `hobo:yard-serving` suite to
check each live share against the Station plan and rollout journal. You
can also configure the SDK's verification probes. Keep candidate and
incumbent in separate revisions. The delivery must observe the requested
revision before writing. Returning the incumbent for a new artifact
blocks the write. For the first release the routing reader receives
the same revision as stable and candidate and must report it active at
100 percent. CD never creates that initial route on the provider.

For a stateful move, set `migrationId` on the application manifest. Export
a matching `YardMigration` from `@hobo/cli/cd-yard` in the operator module's
`migrations` array. Register the two Camps on one Junction, both data binding
keys, account and resource IDs, dataset schema, native engines, protected
journal and expected authority generation. Provide a funded Camp lock,
enrolled receiver signer, policy, revalidation and soak decision. Grant
the same Freight to both Camps. Promote to the source first, then use
`--source-camp` for the destination. Trails verifies the copy before
handover. Hold during soak until the operator can authorize finalization
or reversal. After cutover an application rollback requires evidence of
lossless data rollback and restored authority.

For a registered traffic route, CD rechecks that the destination is
serving all traffic before shifting reads, flipping authority or retiring
the source. A reviewed release remains pending during the soak, even
after the rollout succeeds. Completion requires the matching Trails
contract receipt, finalized handover and current destination authority
at the approved generation. A failed soak requires a lossless return to
the source and a reviewed recovery of the application.

An operator can supply a `YardDelivery` for a different prebuilt product.
Its observation must independently report the physical ID, artifact digest
and readiness. Treat executors as trusted code and keep their observation
path read-only. The managed reconciler journals a claim before writing.
A lost acknowledgement requires matching readback before convergence.
Restore visibility of the original deployment before retrying a blocked
Set. Promotion does not grant public ingress or switch an external traffic
alias. Configure those separately when the product requires them.

## Hosted application candidates

A `hobo-application` Camp with `envType` set to `candidate` can use the following
delivery bindings instead of a machine. Give each binding a `name` and an
owner credential locator in `credentialRef`. The agent reads it through the
owner resolver for this Camp. Use an account reserved for candidates.
The target must explicitly allow the Freight ID. Use the same deployment
and observation commands as for a machine.

| delivery.type | Additional delivery fields | Application input and result |
| --- | --- | --- |
| vercel | teamId, projectId | Portable static files in an existing static project. Reads the preview back. |
| netlify | accountId, accountSlug, siteId | Portable static files on an existing site. Creates a draft preview. |
| cloudflare | accountId, compatibilityDate, workersDev | A single portable Worker module in a worker package. The Worker name includes the release digest prefix. Enabling workersDev exposes the candidate on its own URL. |
| aws-lambda | region, executionRoleArn, memoryMb, timeoutSeconds, reservedConcurrency, architecture | An oci package containing one text file with the complete ECR image coordinate pinned by SHA-256. The role, account, architecture and region must match. The function name includes the release digest prefix. |

Use universal architecture and portable platform for previews and Workers.
The static providers check UTF-8 files, up to 1 MiB total, with provider
restrictions on paths and build instructions. A Lambda binding accepts
`arm64` or `x86_64` and needs a structured AWS credential with accessKeyId,
secretAccessKey and optionally sessionToken. ZIP uploads are unsupported.
Use only an approved role and spending limits. Functions and Workers may incur
charges and remain allocated until explicitly retired. These operations do
not switch production traffic. An observed ready state and matching content
digest are both required.

## Desktop updates and mobile test channels

Use a separate candidate Camp for each destination. Bind an approved Freight
digest to a single desktop installer, iOS IPA or Android App Bundle. Build
and sign the binary for the intended platform in CI first. Keep credentials
in the owner resolver. Only the reference belongs in the private binding.

| delivery.type | Additional delivery fields | Effect |
| --- | --- | --- |
| desktop-feed | root, sequence, publicKeyPem, credentialRef | Publish the installer under its SHA-256 name and atomically publish a signed latest.json. |
| desktop-update | root, stateRoot, sequence, publicKeyPem, packageId | On the enrolled destination, verify the mounted feed against retained Freight, install and check the OS package version. |
| testflight | appId, build, internalGroup, uploadHosts, credentialRef | Upload an IPA, verify processing and associate the build with one internal TestFlight group. |
| google-play | packageName, versionCode, track, credentialRef | Submit an AAB to the internal track and look for generated APKs. |

Use a dedicated existing absolute directory per application and platform.
Expose only the installer files and index through the operator's file server.
Pin the Ed25519 public key in SPKI PEM format. The publisher resolves an
Ed25519 PKCS8 PEM signing key for the index. Increase the positive integer
sequence for every change. On macOS, staple notarization before publishing a
PKG or DMG. On Windows, provide the absolute Windows SDK signTool path for
MSI or EXE verification. Linux feeds accept DEB, RPM and AppImage.

For unattended installation, use a DEB, PKG or MSI and grant the enrolled
host the corresponding installer permissions. Set packageId to the Debian
package name, macOS receipt identifier or Windows uninstall key and match
the exact installed version. Mount the feed read-only on the client. Keep
stateRoot private, persistent and separate for each application. Resolve an
ambiguous installation manually before approving a higher sequence. To
restore older bytes, publish them again under a new sequence if the OS allows.

Use short-lived App Store Connect and Android Publisher bearer credentials
with access limited to the intended application. For iOS, specify the numeric
appId, build string, internal group ID and exact Apple upload host names.
Match the application version to CFBundleShortVersionString. For Android,
use a numeric versionCode and set track to internal. Use a dedicated publisher
identity because opening an edit can invalidate an existing draft. Reconcile
again after processing. A committed internal edit and generated APKs do not
prove installation on a device or ongoing track availability. Inspect any
uncertain submission at the store before proceeding. Publish a corrected
build with a new build number or version code for recovery. These targets
do not publish to public app stores.

## Starting an authenticated release host

Run `hobo serve cd` with the non-secret setting `HOBO_CD_RELEASE_HOST=enabled`
and set `HOBO_TENANT` to the selected tenant. Use a persistent journal, a
stable `HOBO_HOME` and the owner's configured store. Leave `--simulate`,
`--yard` and `HOBO_CD_TOPOLOGY` unset. The default listener binds to
loopback. Set `--host` and `--port` for the HTTPS endpoint. Its host and
port must match the public origin. Failed setup refuses startup. Without
the opt-in setting the local server mounts no release actions.

The server reads these entries through the owner store session. Keep the
server's store separate from client and destination credentials.

| Owner entry | Required contents |
| --- | --- |
| `owner://HOBO_CD_OPERATOR_HOST` | A [CdOperatorHost](data-models/cd_operator_host.cue) record with `v` 1, audience `cd-operator`, tenant, HTTPS origin without a trailing slash, and current grants. An empty grant list denies every operator. |
| `owner://HOBO_CD_OPERATOR_TLS_CERT` and `owner://HOBO_CD_OPERATOR_TLS_KEY` | The PEM certificate chain covering the origin and its matching private key. |
| `owner://HOBO_CD_SVID_SIGNING_KEY` | A different RSA private key of at least 2048 bits for the agent issuer. |
| `owner://HOBO_CD_OPERATOR_CURSOR_KEY` | An independent random 32-byte key encoded as 64 lowercase hexadecimal characters. Retain it across restarts to preserve signed read cursors. |

Use one grant per short-lived user session. Bind `actor`, `apps`, and one
role from `reader`, `proposal-agent`, `approver`, `executor` or
`incident-operator`. Use Unix milliseconds for `issuedAt` and `expiresAt`,
with a lifetime of at most 15 minutes. Set `sessionDigest` to the
`sha256:` digest of the exact client token bytes. Use a high-entropy,
URL-safe random token of at least 32 characters. Keep the token in the
client's owner store. Remove the grant to revoke further requests.
Agent feed identities and cookies do not authenticate this listener.

Configure at least one of the following before startup.

* To inspect and adopt, install the owner's [CdProductionInputs](data-models/cd_production_inputs.cue)
  at `$HOBO_HOME/cd/release-inputs.json` with mode `0600` as the host user.
  Use a regular file without links. Include the release record, a unique
  pinned candidate for each source, the trusted Sigstore root, signed
  bundles, workflow and revision constraints, mirror residency and copy
  approval. This file contains public metadata only. A changed or missing
  file revokes access to the enrolled inputs until the host reloads them. Use the source name for both subject and subscription.
  Inspection returns the candidate and release digests in that order.
  Adopt with version 1 and the exact candidate digest. Supported input
  forms include direct HTTPS, [npm, OCI and Git](#private-release-sources),
  immutable GitHub Release assets, versioned Amazon S3
  objects and successful CI journal results. For GitHub Release assets
  use the installed HoBo GitHub App. For S3 bind a read-only
  `owner://HOBO_CD_SOURCE_*` entry to the selected account and prefix.
  Enrollment is a source selection. Verify a successful adoption before
  relying on the bytes or publisher evidence.
* To operate a reviewed destination, set `owner://HOBO_CD_RELEASE_CONTROLLER`
  to a [CdController](data-models/cd_controller.cue) record with either
  one `active` assignment or an ordered `steps` array of 1–32 assignments.
  For repeated delivery to one Yard, you can also use a [Yard profile](#enroll-a-retained-release).
  Match an adopted release and its binding evidence for each member.
  Supply compatibility and recovery constraints, a current cost quote,
  the approved cutover cohort, and current health evidence. Keep the
  destination owner credential separate from source credentials. Propose
  against the release ID at version 0. Have a separate reviewer approve
  or reject at version 1 and a distinct executor execute at version 2.
  The controller rechecks live grants, pricing, the plan, the writer gate
  and the Camp lease. Reuse the command key to retrieve its decision.
  For a pending execution or recovery the service continues from the
  accepted decision, including after a restart. It checks the original grant,
  plan and cutover again before dispatch. Check the operation for readiness.
  If the original session expires or is revoked, the service stops. After
  renewing authority, submit the still-approved plan with a fresh key.

The CLI binds the SDK reviewed delivery controller to the owner store,
provider adapters and Yard runtime. An accepted command may still be
waiting for the worker. Check its operation ID before retrying. If the
controller rejects a stale generation, inspect the newest reviewed plan
for the same tenant and application. A newer accepted generation prevents
an older worker from writing.

Use the first target ID to propose the entire graph. One plan digest binds
all assignments, their order and their policies. Each step must name an
exact release member. Use the same release, tenant, app, generation, expiry,
currency and aggregate ceiling throughout. Both total cost and total
reservations must fit the ceiling. A change to the graph requires a fresh
review.

To replace enrollment, finish installing the owner files and credentials,
then send `SIGHUP` to the authenticated `hobo serve cd` process. It prepares
the replacement before draining active commands and handing over the journal.
Check the reload log and readiness before sending new commands. If the handover
fails after drain, correct the enrollment and reload or restart the host.
Changes to the HTTPS endpoint, TLS material or signing identity require a
restart. Removing an operator grant revokes access without a reload.

Give each step a distinct `stepId`. List earlier step IDs in `dependsOn`
and include compatibility evidence for those dependencies. A required step
on hold stops later work unless the later step is marked `independent`.
Explicit dependencies still apply. Set `required` to false for an optional
destination. Set `originHold` to the exact release digest to pin an origin.
Keep a separate cutover grant for each target. The command receipt includes
the plan digest followed by operation IDs in step order and a decision digest.
An operation ID identifies the reviewed intent even if the step is waiting.

Supply time-ordered sample windows in `history` and the current provider
readback in `observation`. Bind the exact operation ID and revision.
Ordinary probes require at least three successes per window and a minute of
continuous health. For Worker or Lambda weighted rollout, use three required
steps on the same target with `canaryPercent` set to 5, 25 and 100 in order.
For the first `stateVersion` use the current deployment ID or alias revision.
Each successor must depend on its prior step and use `receipt/<priorStepId>`
as its `stateVersion`. The controller uses only that step’s durable provider
receipt for the next write precondition. Keep the binding and cutover grant
identical across the lane. Use error counts for the canary numerator and
provide a matching `baseline` for the predecessor. Each step requires ten
minutes of healthy windows, at least 100 requests per revision per window
and a maximum gap of 90 seconds.

Each graph supports one TestFlight destination, one Play track, one desktop
feed and one Lambda alias. Each Camp supports one Kubernetes target. Use
separate credentials across providers and for cluster inventory.

| Destination | Operation and required evidence |
| --- | --- |
| Netlify | Stage a static candidate, publish a retained draft by ID or restore the previous healthy deployment. Set the resource ID to the HTTPS site alias. |
| Vercel | Promote a staged deployment to its approved production domain or restore the previous healthy deployment by ID. |
| Cloudflare Workers | Shift traffic to an existing Worker version with matching bindings. Pin both versions and the current deployment. |
| AWS Lambda | Shift the alias to an existing published version. Pin the ZIP or image digest, runtime, role, architecture, alias revision and cost. Use a separate owner entry for the scoped AWS credentials. |
| Kubernetes | Change one Deployment container from a pinned image to a pinned image. Supply the ClusterProfile import record as JSON in `selectionJson`, a distinct owner credential for inventory, and the exact access provider path in `cluster.profileRef`. The server, UID and resource version must match. |
| TestFlight | Assign an existing App Store Connect build to the selected internal group using an adoption selection. |
| Google Play | Assign an existing version code to the internal track using a reviewed edit with uploads disabled. Verify the AAB, package name, upload certificate and Play signing certificate. |
| Desktop feed | Publish signed metadata for a verified installer on the candidate channel. Use a single pinned feed key and an approved local publication directory. |

For a Netlify or Vercel recovery, review one required production step for the
same target, member and credential. Use the retained healthy release and its
deployment ID as `revision`. For Netlify also set `deployId` to that ID. Set
`predecessorId` and `stateVersion` to the current deployment ID. In
`selectionJson`, encode an object with the two most recent approved operation
IDs for that target. Set `priorOperationId` to the earlier healthy operation and
`currentOperationId` to the current one. The controller checks the stored
receipts, health history and current assignment. Review and approve the recovery
plan separately, enable the `restore` cohort and use the `recover` action as an
incident operator. Supply fresh health observations for the restored revision.

For TestFlight, Google Play and desktop feeds, encode the destination
selection in `selectionJson`. Google Play and desktop feeds also require
the producer's Ed25519 public key as SPKI PEM in the independent owner
entry `owner://HOBO_CD_RELEASE_PRODUCER_KEY`. Set `signedProof.payload`
to JSON matching `SignedNativeProof` in the controller schema. Bind the
release, member, configuration digest, source evidence, payload digest,
signer and validity interval. The producer signs the UTF-8 bytes of
`planIdentity(["hobo.native-proof/v1", parsedPayload])`. Supply that
signature as standard Base64 in `signedProof.signature`.

This host configuration excludes public store publication, binary
uploads, device installation and Expo channel changes. Keep Expo
inspection read-only where the provider cannot atomically guard both
the channel revision and eligible update heads.

### Private release sources

Configure each `input` in the signed candidate's `outputs` in
`$HOBO_HOME/cd/release-inputs.json`. The repository and workflow at the
top level still identify the trusted producer. Changing where a package
is read does not change who may sign it.

| Kind | Pin | Location |
| --- | --- | --- |
| `npm` | `name`, exact `version` matching the member version (defaults to the release version), signed content digest and registry SHA-512 integrity | Set `registry` to a base such as `https://packages.example.org:9443/team`. Omit it for the public npm registry. The tarball must stay in the package's `/-/` directory. |
| `oci` | `repository`, SHA-256 `manifest`, `artifactType` and signed content digest | Set `registry` to an HTTPS origin such as `https://registry.example.org`. Omit it for GHCR. For a bearer challenge, the token URL defaults to `/token` on the registry. Set `tokenRealm` to the exact trusted HTTPS URL without a query if different. Only the selected repository's pull scope is accepted. |
| `git` | `branch`, immutable `commit`, declaration `path` and independent HTTPS artifact `url` | Set `repository` to the smart HTTP v2 URL ending in `.git`. HoBo checks that the ref still matches the pin. Git credentials stay on the Git origin. |

For an authenticated registry, add `"access": {"credentialRef": "owner://HOBO_CD_SOURCE_TEAM"}`
to its input. Enroll the read-only credential through the owner's store.
By default HoBo uses bearer authentication. Add a public `username` inside
`access` to use the stored value as a Basic password. A separate OCI token
realm receives this credential during the exchange, so enroll only a realm
the registry operator trusts. Never put secrets in URLs or in the enrollment.

For a private GitHub repository, use the installed HoBo GitHub App via
`"githubApp": {"installationId": 90, "repositoryId": "42"}` on the Git
input. Use the actual installation and repository IDs. GitHub and GHCR
reject owner credential overrides.

Use canonical HTTPS locations with no redirects and no trailing slash on
registry bases. By default, all DNS answers must be public. To read from a
private network, enroll the exact HTTPS origin and every permitted private
address on the individual `input` in the owner-only release file.

```json
{
  "kind": "npm",
  "name": "@team/shop",
  "version": "1.0.0",
  "registry": "https://packages.internal:9443/team",
  "access": { "credentialRef": "owner://HOBO_CD_SOURCE_TEAM" },
  "privateOrigins": [
    { "origin": "https://packages.internal:9443", "addresses": ["10.23.4.18", "fd71::5"] }
  ]
}
```

Use the same `privateOrigins` field for `oci`, `git` and direct `https` inputs.
If an OCI token realm or Git artifact URL uses a second private origin,
enroll it separately on that input. Git credentials stay on the repository
requests. GitHub, GHCR and the public npm registry require public routing.

Each entry accepts up to 16 exact RFC 1918 IPv4 or locally assigned IPv6
addresses (`fd00::/8`, excluding `fd00:ec2::/32`). Omit the default port
443. A wildcard, CIDR, IP literal in the URL, metadata endpoint, loopback or
link-local address cannot be enrolled. Arrange DNS, routing and TLS trust
on the host that reads the package. On every connection HoBo requires all
DNS answers for an enrolled origin to match its pins and verifies the
certificate against the original hostname. A public fallback also fails.
Update the pins before rotating addresses, then inspect and adopt the new
candidate. The signed digest and release identity stay the same.

### Reviewed delivery to a Yard

Use `target.provider` set to `yard` for each Yard assignment. Use
`active` for one destination or `steps` to combine multiple Yards with
hosted or native destinations. Each assignment names a retained member.
Use the member version when set and the release version otherwise.
Use explicit dependencies to wait for verified service. A promotion that
pins a source Set cannot overwrite that Camp in the same graph. Keep
recovery in a separate plan with only recovery assignments.

Install the trusted Station module at
`$HOBO_HOME/release-yard.mjs` and the application grants array at
`$HOBO_HOME/release-yard-grants.json`. Both files must be regular files
owned by the host user, mode `0600`, without links. Keep
`HOBO_CD_APPLICATION_TARGETS` and fleet overrides unset. Enroll the
Station, Junctions and prebuilt deliveries as for `hobo deploy`. Keep
the source and destination Camp grants in the same file.

As the local host owner, derive the assignment fields from a retained release
and its member. For example, to inspect the `web` member for a production Camp,
run the following command against the same tenant and CD store as the host.

```sh
hobo deploy camp show south/production "$RELEASE_ID" web --json
```

Review `data.assignment` before using it in the controller configuration.
This command checks both private files and every service binding, reads the
current Set and returns the exact file digests in `selectionJson`. It leaves the
controller and workloads unchanged. Use trusted local enrollment without
`--simulate`, `--yard`, `HOBO_CD_TOPOLOGY` or agent credentials. Set
`HOBO_STATION` on the host to the returned `target.account`. Keep credential
selection, policy, cost, approval, and promotion or recovery intent under
owner control. Repeat inspection after the files or destination Set change.

#### Enroll a retained release

Check the installed shell for enrollment support. If `camp enroll` is unavailable,
use explicit assignments.

Use one local CD home per single-Camp profile. The host owner can enroll
a different retained release for the same app and Camp without copying
assignment fields or changing the grants. For multiple destinations,
promotion from a source Set or recovery of a deployed Set, use the
[explicit assignments](#explicit-yard-assignments) below.

1. Check the Station module and its imports. Independently verify the exact
   SHA-256 digests of the trusted module and grant file before pinning them.
   Use an absolute, owner-controlled `HOBO_HOME` without links or group
   or public write access.
2. In the CD owner store set `HOBO_CD_RELEASE_CONTROLLER` to a
   [YardProfile](data-models/cd_controller.cue) with `v` set to 1, the
   `tenant` and a `yard` object. Set `yard.app`, `campId`, `memberKey`,
   `topologyDigest`, `grantsDigest` and optionally `requireProbe`. Under
   `yard.policy`, supply the schema's `ReleasePolicy` fields for that step.
   These include the destination credential reference, dependencies, budget,
   quote and evidence. Keep them current. A profile is a separate choice
   from an `active` or `steps` record. The command never rewrites the owner store.
3. Preview from the same project, tenant and journal as the CD host.
   Review the proposed release, member, evidence, Station, Junction, Yard,
   environment, file digests and predecessor Set in the output.

```sh
hobo deploy camp enroll "$RELEASE_ID" --json
```

4. Run the exact command in `data.next` after review. It includes
   `data.reviewDigest` as the last argument. Installation requires
   `camp.manage` and rechecks the owner profile, release, service bindings,
   file digests and current Set. If anything changed, preview again.
   Only the public assignment and one prior assignment are kept in the
   atomically replaced `$HOBO_HOME/release-yard-enrollment.json` (mode `0600`).
5. Start or reload the CD host and check readiness. Propose the enrolled
   release for independent approval and execution. Enrollment grants no
   access, builds nothing and does not deploy the package.

To undo one enrollment, preview with `hobo deploy camp enroll restore --json`
and review `data.next` again. The previous release must still qualify under
the current policy. Undoing the first install leaves no active assignment.
Stop the host if it has no other configured inputs. A running workload
continues unchanged. Use the normal recovery review to roll it back.

If a writer stops before the atomic rename, check that no installation is
running and remove only its stale `release-yard-enrollment.json.next` file
in the same private directory before previewing again.

#### Explicit Yard assignments

Set `target.account` to the Station, `project` to its Junction,
`resourceId` to the Yard and `campId` to `yard/camp`. Use the package
version for `revision`. Set `predecessorId` and both gate revisions to
the current destination Set ID, or `none` for an empty Camp. Encode the
following fields as a JSON object in `selectionJson`.

| Field | Value |
| --- | --- |
| `kind` | The retained application kind, one of `static`, `service`, `oci`, `worker`, `lambda` or `native`. |
| `topologyDigest`, `grantsDigest` | SHA-256 of each exact file, including its `sha256:` prefix. |
| `source` | For promotion, an object with the upstream `campId` and converged `setId` carrying the same Freight. |
| `requireProbe` | Set to `true` to wait for a fresh, healthy probe window on the selected operation and revision before advancing. |
| `restoreSetId` | For recovery, an earlier verified Set on this Camp’s history. Omit `source` and select that Set’s retained release. |

For example, to recover A after A → B → C, keep `predecessorId` and both
gate revisions at C, select release A and use A’s Set ID as `restoreSetId`.
Review a new plan with the incident operator. CD verifies A’s service
Trails, current grants, bindings and the intervening Sets. Keep the same
traffic route and retain migration permissions. If write authority moved,
restore the source losslessly and verify its authority before recovering
the application. Recovery appends a new Set after C and preserves A, B
and C with their original approvals.

For a multi-service directory or archive, include `hobo.application.json`
and exactly its declared files. The descriptor must match the reviewed
app, version, primary entry, kind and platform. Keep the full immutable
`registry/repository@sha256:…` reference in each OCI service entry.
Every service needs a compatible binding. The host validates provider
readback and records a Trail per service. Follow the usual proposal and
approval process, then use `execute` for delivery or an incident operator’s
`recover` for a separately reviewed restoration. Recheck rollout state
after the verification window. Reload changed enrollment and review the
new plan before execution.

## Operating a completed release

Use the release commands from an empty directory. The host must have an authenticated
operator mount with a journal, current application grants and adapters for the
chosen operation. The default feed credentials grant no operator access. Connect
the owner-managed store and select the scoped `owner://HOBO_CD_OPERATOR_SESSION`
entry for the current actor. Its value has a trusted HTTPS `origin` and a short-lived
`token`. Do not put these values in arguments, environment variables or a file.
An absent session returns `UNAUTHENTICATED` without opening a prompt.

Start with an existing read-only source connection or a staged provider output.
Give the operator subscription access to published objects and their signed
evidence. Keep the destination credential separate. Inspect the immutable
candidate, publisher, release members and matching destination before adoption.
A mutable label, Git branch or npm script cannot serve as the approved content.
For `BUILD_REQUIRED` select a compatible upstream output. For
`UNTRUSTED_PUBLISHER` obtain valid evidence for those exact bytes.

The host owns the registered source, target and Yard assignments. Use the source name for
`--subject` on inspection and adoption. The subscription defaults to this name.
Review the candidate and release digests returned by inspection. Adoption at
version 1 pins that candidate. Verify the release and each member before proposing.

Use the adopted release ID as the subject through proposal, approval, execution
and recovery. Propose the registered target at review version 0. Have a different
operator inspect the plan and approve its exact digest at version 1. Execute the
approved digest at version 2. These are review versions, distinct from a rollout
generation. Do not increase a rejected version to bypass a stale plan.

The CLI waits up to 60 seconds for an `execute` or `recover` receipt.
The authenticated host returns HTTP 202 once it records the approved
submission and decision in the journal. The service tick applies the first
change after checking authority and plan freshness again. The receipt's
`operationId` identifies the first step. Its `evidenceRefs` list the plan,
each step's operation ID in plan order, then the authorization digest.

Read any of these operations immediately. Before the first tick the operation
shows `running` and `PENDING` without provider evidence. After a restart the
service resumes work from the same journal. If a worker loses its result
after claiming a write, the service holds the operation as `uncertain` after
the claim expires. Reconcile provider evidence before further writes.

Other operator requests have a 15-second limit. A timeout can follow a
successful write. On `UNKNOWN_OUTCOME`, check the operation or replay the
identical request with the original idempotency key before any new write.

Use `operations show` with `--wait` and a limit of 1 to 300 seconds to follow
a pending operation. It polls only that operation and returns one final result.
Exit 3 can indicate pending work at the deadline or an uncertain outcome.
Blocked and uncertain outcomes stop polling immediately. Read the plan to
verify the other steps and their individual operations before further promotion.

The three examples use independent fixture sessions with a cold source catalog.
The identifiers, state versions and operation IDs belong to those fixtures.
For a real release substitute the host's candidate, release, destination,
plan digest, current state version and resulting operation ID. Each command
takes a separate value after a flag. The aliases `--subject-id`,
`--expected-generation`, `plans preview`, `actions` before a verb and
`--format json` are also accepted.

Hosts with verified proposal inventory require a [read-only preview](README.md#review-a-cd-proposal)
before submitting a proposal. In the examples below, first replace
`--idempotency-key KEY --reviewed` on the proposal with `--preview`. Check
the returned digests and use the response's exact key in place of the
example key. Agent proposals require this inventory even if the operator
can submit a proposal without it.

| Step | Actor and expected result |
| --- | --- |
| Inspect | A reader gets `INSPECTED` and scoped evidence references. |
| Adopt and inspect | A proposer gets `ACCEPTED`. Read the release ID, exact member identities and assurance. A provider revision is scoped to its account and project. |
| Propose | A proposer gets `ACCEPTED`. Read the proposed plan and verify its digest, generation, destinations, exposure, predecessors, recovery and expiry. Check approved cost and currency limits separately. An unknown price requires review. |
| Review | The pending plan reports `APPROVAL_REQUIRED` and exits 1. An independent approver reviews it with their own session. A successful decision returns `ACCEPTED`. `--reviewed` confirms intent and grants no authority. |
| Execute and observe | An executor receives `ACCEPTED` and an operation ID. Query that ID and compare `desired` with `observed`, including the target and revision. Only healthy verified readback establishes successful delivery. |

### Published npm distribution to a managed machine

The `npm-static` subscription identifies a finished static distribution. The
operator verifies publisher evidence and retained content before switching
the managed machine. Check that the selected release has `identical-bytes`
assurance and that the active revision is `2.4.0` with healthy probes.
Run the approval and execution lines under the separate roles above.

```sh
hobo cd inspect-source --app checkout --subject npm-static --json
hobo cd adopt --app checkout --subject npm-static --candidate-id sha256:fc8d6ce4da6228007fc19e53b818339aa036052446a89881fe52d8898c3eef15 --expected-version 1 --reason verified --idempotency-key checkout-adopt --reviewed --json
hobo cd releases show sha256:77aacabfe306347c214e6d0bc7edb91e760ea0e393afdb7ce7eb5c3be9475824 --json
hobo cd propose --app checkout --subject sha256:77aacabfe306347c214e6d0bc7edb91e760ea0e393afdb7ce7eb5c3be9475824 --target-id sha256:0bb63eef58ae5565bf38818f440ee8568a5fb826ff35cf3def3b615edc3a2186 --expected-version 0 --reason stage --idempotency-key checkout-plan --reviewed --json
hobo cd plans show sha256:72968b8b07cc10a7c7ae34a8c8f516c838ed11d22f5515564ace31b54eaaf6a3 --json
hobo cd approve --app checkout --subject sha256:77aacabfe306347c214e6d0bc7edb91e760ea0e393afdb7ce7eb5c3be9475824 --plan-digest sha256:72968b8b07cc10a7c7ae34a8c8f516c838ed11d22f5515564ace31b54eaaf6a3 --expected-version 1 --reason checked --idempotency-key checkout-approve --reviewed --json
hobo cd execute --app checkout --subject sha256:77aacabfe306347c214e6d0bc7edb91e760ea0e393afdb7ce7eb5c3be9475824 --plan-digest sha256:72968b8b07cc10a7c7ae34a8c8f516c838ed11d22f5515564ace31b54eaaf6a3 --expected-version 2 --reason deploy --idempotency-key checkout-execute --reviewed --json
hobo cd operations show sha256:03ef78c8ee9fd5a78e487df81a5c219d35a027c8dbe23e11af71528a00d37d08 --wait 60 --json
```

### Staged web revision

The `web-stage` connection exposes a deployment already staged for the
selected Vercel project. Check the account and project before switching
the pointer. Expect `provider-revision` assurance and observed deployment
`dpl_A`. A different deployment requires a new review.

```sh
hobo cd inspect-source --app storefront --subject web-stage --json
hobo cd adopt --app storefront --subject web-stage --candidate-id sha256:bdfa754eda549ca72fbb4fb558c6281ab4bf155415777093fefbdcf3b1cd10db --expected-version 1 --reason verified --idempotency-key storefront-adopt --reviewed --json
hobo cd releases show sha256:0eee699098f90e7c714e53891e3d7a133113ac807822949aec4655f701d089b4 --json
hobo cd propose --app storefront --subject sha256:0eee699098f90e7c714e53891e3d7a133113ac807822949aec4655f701d089b4 --target-id sha256:11e4b0e68126d3110e24f8bcdc40c81da40ab3f7732e745ea581b6b12ad3ab66 --expected-version 0 --reason stage --idempotency-key storefront-plan --reviewed --json
hobo cd plans show sha256:fc294ac0fb4a7afcb1330b8b9748af2a8a5460c73cf66abd3b93f3b4f829f2dd --json
hobo cd approve --app storefront --subject sha256:0eee699098f90e7c714e53891e3d7a133113ac807822949aec4655f701d089b4 --plan-digest sha256:fc294ac0fb4a7afcb1330b8b9748af2a8a5460c73cf66abd3b93f3b4f829f2dd --expected-version 1 --reason checked --idempotency-key storefront-approve --reviewed --json
hobo cd execute --app storefront --subject sha256:0eee699098f90e7c714e53891e3d7a133113ac807822949aec4655f701d089b4 --plan-digest sha256:fc294ac0fb4a7afcb1330b8b9748af2a8a5460c73cf66abd3b93f3b4f829f2dd --expected-version 2 --reason deploy --idempotency-key storefront-execute --reviewed --json
hobo cd operations show sha256:e9f1bb27f75eff126eb56afc4a6438b0cf76a5cab3a78b915d74c047952c115f --wait 60 --json
```

### Existing internal mobile build

The `play-internal` connection selects a previously signed Android build.
Verify the app, signer, version code and internal audience. Expect
`provider-revision` assurance and version code `1042`. Read delivery and
installation counts independently. A store transition does not establish
how many devices installed or started the update.

```sh
hobo cd inspect-source --app companion --subject play-internal --json
hobo cd adopt --app companion --subject play-internal --candidate-id sha256:fad838a645b75e35cf5f73bbe8cd739be7cca9b4e089975bfabd1d70cee861c4 --expected-version 1 --reason verified --idempotency-key companion-adopt --reviewed --json
hobo cd releases show sha256:2c0adc0640c43373c6b688cd65fed5197d62c3a98b95440b8ebe40630618c8ad --json
hobo cd propose --app companion --subject sha256:2c0adc0640c43373c6b688cd65fed5197d62c3a98b95440b8ebe40630618c8ad --target-id sha256:f91df02f4a85b340cfcfde4cf7c09b8c5e3b46815b07baf098f5d4a3718fb003 --expected-version 0 --reason stage --idempotency-key companion-plan --reviewed --json
hobo cd plans show sha256:6c07623fb8c33ea3a917476bda4b7b92043cb0ac905c8069ab97a95fad1646a0 --json
hobo cd approve --app companion --subject sha256:2c0adc0640c43373c6b688cd65fed5197d62c3a98b95440b8ebe40630618c8ad --plan-digest sha256:6c07623fb8c33ea3a917476bda4b7b92043cb0ac905c8069ab97a95fad1646a0 --expected-version 1 --reason checked --idempotency-key companion-approve --reviewed --json
hobo cd execute --app companion --subject sha256:2c0adc0640c43373c6b688cd65fed5197d62c3a98b95440b8ebe40630618c8ad --plan-digest sha256:6c07623fb8c33ea3a917476bda4b7b92043cb0ac905c8069ab97a95fad1646a0 --expected-version 2 --reason deploy --idempotency-key companion-execute --reviewed --json
hobo cd operations show sha256:d9ac87780d435b08a25d85cd4f085e42bfa5b31a46e6e58a8be27ba8fba03539 --wait 60 --json
```

### Lost receipts, expired authority and recovery

If the execution response disappears, query the known operation first. Without
its ID, repeat the exact original command as the same actor with the same body
and idempotency key to retrieve the recorded decision. A changed body can return
`CONFLICT`. A running or uncertain operation exits 3. For `UNKNOWN_OUTCOME`,
stop additional writes. An incident operator needs fresh provider evidence
before resolving the outcome. Retry only after confirmed absence and a safe
retry decision. A rejected request exits 1.

For a policy mismatch or expired approval, read the current plan again. After
`STALE_PLAN`, prepare a new proposal and obtain a fresh independent decision.
After `REVOKED`, renew the scoped session or stop. The repeat read below uses
the same fixture identifiers.

```sh
hobo cd operations show sha256:03ef78c8ee9fd5a78e487df81a5c219d35a027c8dbe23e11af71528a00d37d08 --wait 60 --json
hobo cd plans show sha256:72968b8b07cc10a7c7ae34a8c8f516c838ed11d22f5515564ace31b54eaaf6a3 --json
```

An incident operator can pause additional exposure for a reviewed plan.
If multiple applications are affected, the authorized administrator stops the
affected cohort and drains its writers before reconciliation. Confirm the
stop through the host controls. For the mobile example verify that the store
halted further offers. Devices already updated still need a compatible service
or a separately reviewed, signed corrective build with a higher version code.

```sh
hobo cd pause --app companion --subject sha256:2c0adc0640c43373c6b688cd65fed5197d62c3a98b95440b8ebe40630618c8ad --plan-digest sha256:6c07623fb8c33ea3a917476bda4b7b92043cb0ac905c8069ab97a95fad1646a0 --expected-version 1 --reason halt --idempotency-key companion-pause --reviewed --json
```

For a reversible machine switch, check the signed predecessor, retained bytes,
schema and installed-client compatibility before recovery. In a production Yard,
propose and independently approve a restore selection first. Use that selection’s
release and plan digests for recovery. This fixture starts with recovery authorized.
The incident operator expects `ACCEPTED`, then reads the new operation to verify that
`2.3.0` is healthy. For `RECOVERY_UNAVAILABLE` or `INCOMPATIBLE`, hold
exposure and review a forward correction.

```sh
hobo cd recover --app checkout --subject sha256:77aacabfe306347c214e6d0bc7edb91e760ea0e393afdb7ce7eb5c3be9475824 --plan-digest sha256:72968b8b07cc10a7c7ae34a8c8f516c838ed11d22f5515564ace31b54eaaf6a3 --expected-version 2 --reason restore --idempotency-key checkout-recover --reviewed --json
hobo cd operations show sha256:accf2f76a98cd9a0758a5a2f6a6a2d7f1ac8f2c0f0e1e483f6e800431db489e2 --wait 60 --json
```

## Qualifying reviewed delivery across two Yards

Use a dedicated test Station, a disposable Kubernetes namespace and
a separate bare-metal engine with zero active revisions. Keep the approved
operator module outside the checkout. The module and its topology execute
as code. Review them and make sure imports and inventory reads have no
side effects.

Run the read-only preflight first. It checks release files, registrations,
owner access and both provider identities without starting the controller
or requesting a deployment. A skipped test means enrollment is missing.
A failure reports the stage without exposing private diagnostics.

```sh
HOBO_CD_LIVE_YARD_TRIAL=/absolute/path/to/trial.mjs \
  pnpm --dir apps/cli exec vitest run --config vitest.live.config.ts test/live-cd-yard.test.ts -t 'qualification preflight' --reporter=verbose
```

The following command repeats the preflight and **makes real changes**.
Only run it against the approved isolated targets.

```sh
HOBO_CD_LIVE_YARD_TRIAL=/absolute/path/to/trial.mjs \
  pnpm --dir apps/cli exec vitest run --config vitest.live.config.ts test/live-cd-yard.test.ts
```

Export `trial` according to the [trial schema](test/live-cd-yard.test.ts).
Set `consent` to `isolated-reviewed-yard-promotion-and-rollback`. The older
`isolated-mixed-yard-promotion-and-rollback` mode exercises direct deployment.
Supply two distinct signed Linux amd64 releases of the same Bindle. For each
release provide the OCI manifest and config file paths and the SHA-256
digest of its serving marker. The reviewed path adopts retained content.

Configure [reviewed](test/support/cd-reviewed-host.ts) as follows.

* Use a dedicated `home` with no existing journal. Install the two signed
  inputs, Station module and grants as described above. Start with source
  enrollment alone. Give `inputs` in release order, each with `source`,
  `releaseId` and `memberKey`.
* Configure the host owner store in the module directory. Set `port` to
  match its trusted HTTPS origin at `127.0.0.1`. Use separate client
  project directories in `clients` for `proposer`, `approver`, `executor`,
  `responder` and `administrator`. Keep each actor’s current session in
  its own owner store. The administrator must match the enrolled gate.
  Issue fresh, short-lived grants before each of the four verification
  windows. Keep the original executor session valid for each operation.
  After one execute request the trial waits using reads. Only a replay
  with the original key can retrieve a lost receipt.
* In `enroll(scope)` install one approved Yard assignment for the exact
  release, Camp, predecessor and any source or restore Set. Return true
  from `confirm(plan)` only after independent review of the proposed digest.
  In `authorize(request)` update the cohort grant for the supplied action
  and version. For `compare` provide the prior state and writer evidence.
  For `shadow`, `enable`, `stop` or `resume` install the independently
  approved change and return its approval digest. For `worker` refresh
  the worker grant after activation. The controller checks each transition.

Set `trial.readers.kubernetes` and `trial.readers.native` according to
the [reader schema](test/support/yard-readback.ts). Both modes require
independent, read-only access.

* Supply each API's canonical HTTPS `origin` without a trailing slash.
  Use different hostnames. Supply a distinct `credentialRef` for each,
  such as `owner://HOBO_CD_YARD_OBSERVE_KUBE` and
  `owner://HOBO_CD_YARD_OBSERVE_METAL`. Store JSON containing the exact
  `origin` and a scoped bearer `token` in each operator owner entry.
* Pin `identityDigest` to `sha256:` plus the lowercase SHA-256 hex of the
  raw UTF-8 identity without a newline. For Kubernetes use the namespace
  UID. The selected binding must declare that exact namespace under
  `properties.prebuilt.namespace`. Grant GET on it and its Deployments and LIST on
  ReplicaSets and Pods in that namespace. The reader follows controller
  UIDs to every ready Pod and checks each running image against the
  approved manifest or config digest.
* For the bare-metal Yard pin the Docker engine ID. Use a private,
  authenticated gateway allowing only GET on `/info` and
  `/containers/{id-or-name}/json` for trial containers. Keep the engine
  socket private. The reader checks a running Linux amd64 container,
  health when configured, the launch image and its actual config digest.
* Enroll a distinct fixed `servingUrl` for each service. Use canonical
  HTTPS or loopback HTTP without credentials, queries or fragments.
  A GET must return HTTP 200 and the exact nonempty UTF-8 marker for the
  currently selected release, including any newline, within 64 KiB.

Implement `verifySignature`, `inventory` and `inspect` using independent
provider and publisher evidence. Confirm physical host separation in
`inventory` even when the two reader identities differ. The trial checks
the serving marker, operation, resource identity and Trail again after
restarting the host. The inventory counters must show zero builds,
installs and repackages. Provide idempotent `teardown` that waits for
the isolated resources to disappear even on failure. Keep the readers
available through cleanup so each observed resource can return HTTP 404.
Keep the redacted receipts in the authorized qualification record.

## Inspect a signed Expo snapshot

Sign in as the owner. Replace the sample UUIDs with the EAS project ID
and the ID of an already published update group.

```sh
hobo cd inspect-expo --project aaaaaaaa-bbbb-cccc-dddd-000000000001 --channel production --group aaaaaaaa-bbbb-cccc-dddd-000000000021 --json
```

The response identifies both platform
updates, the channel revision and the observation time. `live: false`
means the evidence comes from an independent snapshot. Promotion and
restoration report `UNSUPPORTED` because this reader cannot atomically
guard the channel revision and both eligible branch heads.

Configure two entries in the owner's secret store.

* `owner://HOBO_CD_EXPO_INSPECTION` holds JSON with the approved
  `plan` matching `#PublishedUpdatePlan`, `keyId`, `signingKeyPem`,
  `observerKeyPem` and `snapshotUrl`. Use SPKI public keys in PEM format.
  The Expo publisher uses RSA with at least 2048 bits. Pin its SHA-256
  digest over SPKI DER in the plan. The independent observer uses Ed25519.
* `owner://HOBO_CD_EXPO_READER` supplies a read-only bearer token
  for the HTTPS snapshot and its sibling `sha256/<lowercase hex digest>`
  objects. The mirror serves original manifest and asset bytes without
  redirects. Use a snapshot URL without credentials, query or fragment.

The mirror returns JSON containing `payload` and `signature`. The payload
contains `observedAt` in Unix milliseconds, the independently observed
`plan`, `served` with the current `ios` and `android` update IDs, and a
`published` array covering both groups. Each update entry contains
`updateId`, `keyId`, `algorithm` set to `rsa-v1_5-sha256`, and its base64
Expo manifest `signature`. The outer signature is base64 Ed25519 over the
UTF-8 bytes of `planIdentity(["hobo.expo-snapshot/v1", payload])`.
Inspection requires a matching snapshot at most five minutes old before
and after verification. A successful inspection gives no evidence of
installation on a device.
