# @hobo/cd-vercel

HoBo.CD on Vercel. Root directory of the Vercel project `hobo-cd`. Its Yard
is `deploy/yard.ts`; the Bindle it realizes is the CD project's
(`apps/cd/src/bindle.ts`). It is the CD counterpart of the relay's
`apps/relay`.

| Bindle resource | Here | Vercel |
|---|---|---|
| `cd-api` | `api/cd.ts` | A Function: `/healthz`, `/readyz` and the `/v1/cd/` mount (read API, agent delivery feed) |
| `cd-tick` | `api/tick.ts` | The `hobo-cd-tick` schedule (every five minutes), delivered to the `hobo-cd` queue topic: one bounded pass per delivery |
| `cd-journal` | (`@hobo/cd` `placement.ts`) | The Neon journal fleet `hobo cd up` provisions; not a Vercel resource |
| `cd-config` | (`@hobo/cd` `placement.ts`) | The owner's secret store; not a Vercel resource |

The tick is a schedule on a private queue trigger, not a cron path. Nothing
public needs a secret to call it.

## How it starts

Each instance composes CD once, on its first request or delivery
(`src/compose.ts`):

1. It reads the store binding bundled with the deployment
   (`deploy/secret-store.binding.json`, ids only; the coordinates live only in
   the owner's secret store and the file is never committed) and opens the owner's store. It signs in with the deployment's
   own Vercel OIDC token (Infisical OIDC Auth), so no token is kept in Vercel's
   environment or in a file.
2. It reads the journal fleet `hobo cd up` keeps in that store: the roster in
   `HOBO_CD_SETTINGS`, and a connection string per member.
3. It opens the CD runtime on that fleet, then the CD host (`composeCdHost`
   from `@hobo/cli/cd-platform`, the same host `hobo serve cd` runs).

A function has no disk worth a journal. A store with no fleet is therefore
refused (`cd-journal-not-provisioned`) rather than falling back to SQLite. A
composition that fails is forgotten, so the next request tries again.

`/healthz` answers 200 and names the build's commit whatever CD's state;
only GET (or HEAD) is allowed on the probes. `/readyz` answers 200 once
CD has composed with no refusals, the journal holds a durable record of
a fully successful pass within the readiness window, and a live journal
probe succeeds. Until then it answers 503 with a `code`:

- `cd-non-production-deployment`: `VERCEL_ENV` is not `production` (preview,
  development, or unset); it never opens the production journal.
- `cd-store-binding-missing`: no binding is bundled with this deployment.
- `cd-store-binding-invalid`: the bundled binding is malformed.
- `cd-journal-not-provisioned`: the owner's store holds no journal fleet.
- `cd-store-unavailable`: the journal could not be opened.
- `cd-no-managed-camps`: the topology declares Camps but none are
  MANAGED, so the pass has nothing to reconcile.
- Otherwise, the CD runtime's own refusal code.

Readiness is fleet-wide: whichever instance completes a pass appends a
`host.PassSucceeded` event to the journal's `<tenant>:cd-host-pass` stream, so
the `cd` function and the `tick` function — separate, short-lived
instances — agree on readiness without sharing process state. A pass
counts only when the composition has no refusals, every managed Camp
reconciled ok, and the journal store is healthy; the record decays after two
pass deadlines.

Unexpected request failures return a generic `cd-serve-error` response without
exposing internal error details to HTTP clients.

A deployment chooses which Camps CD manages with `HOBO_CD_TOPOLOGY`, a
comma-separated list of topology files relative to the function. They are
non-secret declarations.

## Status

`hobo cd up` delivers this directory as a prebuilt build of the current
commit to the `hobo-cd` project's **production** (`createCdVercelUpCommand`),
because CD opens its journal only on a production deployment
(`productionDeploymentRefusal`; a preview answers `/readyz` with
`cd-non-production-deployment`). Before it deploys, it makes the CD workload
identity (`@hobo/cd` `workload-identity.ts`): an Infisical identity that
trusts this project's production OIDC tokens
(`owner:<team>:project:hobo-cd:environment:production`). It then builds the
checkout of the current commit once (`vercel pull`, `vercel build --prod`,
`vercel deploy --prebuilt --prod --skip-domain`, the CLI `HOBO_VERCEL_CLI`
names), with the store's coordinates written from the owner's store session to
`deploy/secret-store.binding.json` just before the build and removed once it is
staged, and promotes that exact build (`createCdPrebuiltProvider`, the relay's
prebuilt path). Deliveries from one checkout stage one at a time, so a second
`hobo up` waits rather than removing the first one's binding or `.vercel`
output mid-build. The coordinates are never Vercel variables, never committed and
never printed. Without the owner's store session `hobo cd up` stops with
`HOBO_CD_UP_STORE_SESSION_REQUIRED`; outside a git checkout, with
`HOBO_CD_UP_NO_CHECKOUT`; from a project with no `packages/internal/providers/cd/vercel` beside
it, with `HOBO_CD_UP_NO_DEPLOYABLE` (it never falls back to a deployment that
could not start). A detached checkout is fine: the build is of its commit. A deployment without the bundled binding answers
`/readyz` with `cd-store-binding-missing`.

The scheduled pass (enqueued every five minutes) reconciles the managed Camps and runs one service
tick (including its retention steps); the fleet pass lease makes the
queue's `maxConcurrency: 1` a second layer, so a backlog of deliveries
waits its turn instead of overlapping passes. A permanent refusal — a
missing or malformed store binding, an unprovisioned journal fleet, a
non-production deployment — is logged with its stable `reason` code and
acked, never retried forever.

Each pass that holds the fleet pass also ticks the journal fleet once
(`CdRuntime.maintainJournal`): copies to the standbys, and a backup when
the fleet's backup catalog says one is due. It runs whatever the Camps
did, so the copies keep the schedule's cadence (every five minutes) even
when no instance stays warm; a warm instance's own timer only adds ticks
between passes, and both share one tick at a time. The pass logs the
outcome as `journal` (`maintained`, `failed` with `journalDetail`, or
`none` off a fleet). A failed tick does not fail the pass or `/readyz`:
read the `cd.pass` log for the journal's recovery point.

Sign-in spans two OIDC majors: the Vercel project's OIDC token (issued
by Vercel) is exchanged with Infisical OIDC Auth for the CD workload
identity, and the journal fleet's Postgres members are reached with the
connection strings the owner's store holds.

## Architecture rules (AGENTS.md)

- **PACT at the boundary:** `contracts/cd-probes.pact.json` records what
  `hobo cd up`'s verification reads from `/healthz` and `/readyz`.
  `contracts/cd-probes.consumer.test.ts` holds the function's own entry to it.
- **Protobuf and CUE:** `data-models/cd_vercel.proto` defines the bundled
  store binding and the probe bodies; `data-models/cd_vercel.cue` constrains
  them.
- **Parse, don't validate:** the bundled binding is parsed once into a
  derived type, `CdStoreCoordinates` (a parsed Infisical binding plus an
  identity id that OIDC Auth's own parser accepted). A malformed binding is
  refused by name and never quoted. Nothing downstream re-checks it.
- **Event architecture:** this package holds no state of its own. Every
  command and event goes to the CD runtime's event store, the journal fleet
  (one writer, fenced commits). The conductor is the actor that claims each
  managed Camp under a lease. The read API answers from the CD runtime's
  projections (its materialized views, the read store), and the fleet's
  copies and backups are its snapshots. A function instance only composes
  these and forwards to them.

## Deployment topology

Operator-enabled mounts serve a read-only topology at
`/v1/cd/dashboard?pipeline=<name>`. It reads the same CD projection as
`/v1/cd/pipelines/<name>` and shows upstream sources and stages, current
Freight, and current Sets by Camp. The public Vercel entry denies operator
reads by default. Enable operator reads only on a host with its own
operator authentication.

### Review an application release

Open `/v1/cd/dashboard?view=releases` with an authorized session. Select a
version to compare requested exposure, observed revisions, health evidence
and recovery choices for each target. Refresh a stale page before acting.

For reviewed Yard deliveries, open **Migration history**. Expand **Route and
evidence** to check the Station, Junction, service dependencies and digests.
**Go to source Set** links to the earlier Set when it appears in the latest
200 events. Compare confirmed traffic shifts with the recorded data authority
before deciding whether recovery is complete.

When the host enables reviewed commands, open `/v1/cd/dashboard/review`.
Check the exact member revisions, target, exposure and cost before confirming.
An accepted operation has an ID. Follow its observations to verify delivery.
Review a changed selection again. If the outcome is unknown, reconcile the
provider record before another write.
