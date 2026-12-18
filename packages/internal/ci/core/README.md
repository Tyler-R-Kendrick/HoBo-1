# HoBo.CI

HoBo CI is a sibling SDK family in the HoBo monorepo:

The product CLI exposes repository setup and run commands through `hobo ci`;
see [CLI setup and Vercel command parity](../../../../apps/cli/CI.md). This package and the
Actions client package include public package metadata and MIT licenses so the
published CLI can resolve its CI dependencies. No registry publication follows
from changing that metadata.

| SDK | State |
| --- | --- |
| `@hobo/ci-core` | Portable pipelines, allocation routing and durable budget reservations |
| [`@hobo/ci-gh-actions`](../../providers/ci/gh-actions/README.md) | The relay (one core, with its Node service host for `hobo ci serve` and the container image), tenant API, repository installer and JIT-runner host |
| [`@hobo/relay`](../../../../apps/relay/README.md) | The Vercel host of that same relay, and local execution of Vercel CI-tagged Turbo checks |
| [`@hobo/ci-dagger`](../../providers/ci/dagger/README.md) | Native Dagger CI checks on local/self-hosted engines and portable SDK adapter |
| [`@hobo/ci-cf`](../../providers/ci/cf/README.md) | Implemented native Cloudflare CI adapter |
| [`@hobo/ci-ado`](../../providers/ci/ado/README.md) | Local command checks and self-hosted Azure Pipelines configuration |

`@hobo/ci-core/app` exports the provider-neutral SDK Bindles for the CI relay and its
cache, configuration and runner peers. GitHub App and GitHub Actions runner
declarations (`ciGithubAppBindle`, Actions relay routing, and `runs-on` parsing)
live in `@hobo/ci-gh-actions`; `@hobo/iac-alchemy/domain/ci`, `@hobo/ci-core/cluster`,
`@hobo/iac-alchemy/host/ci`, `@hobo/ci-core/app`, and non-GitHub CI adapters (`@hobo/ci-ado`,
`@hobo/ci-cf`, `@hobo/ci-dagger`) remain provider-neutral (`RunnerLabel` and
`"hosted"` tier) and are verified by `test/github-boundary.test.ts`. The relay
declares a project, an object-store member, its API, queues and repair schedule
in dependency order. A host places each peer in its provider's Yard and connects
it through a Junction; the Bindles do not choose a provider or authorize a
deployment. The repair schedule's declared cadence publishes to the relay's
repair queue, not a separate endpoint.

CI quotes runner-minute allocations using `@hobo/economics-pricing/allocation`; sandbox reservations and usage use generated CI records.

A Sandbox offer requires a trusted current rate card for CPU, provisioned
memory, creation, network, proxy, bootstrap and any host charges. The quote reserves
resource usage for the maximum runtime using integer microdollars; optional
`SandboxAllowance` values represent verified remaining free CPU vCPU-ms,
memory MB-ms, egress bytes, creation count, proxy bytes and proxy sessions.
When an isolated proxy VM is required, the quote includes both VMs' CPU,
provisioned memory and network, two creations, a bounded number of metered
control-plane calls, and explicit bootstrap estimates. Both VMs must use the
same Vercel project, region and published rate card to share an allowance. The
plan's vCPU and session-duration limits are checked before reserving. The proxy's
public ingress, DNS, TLS and other platform overhead are not bounded by the
application quota. Each dimension is reserved across concurrent jobs and settled
against observed usage. An omitted allowance means zero, not an inferred provider free tier.
`observedAt` must describe the inclusive provider snapshot; a rate or allowance
change needs a newer timestamp. Network headroom and proxy rates are configured
estimates: Vercel's billed TLS, DNS, Function CPU, memory, request and transfer
charges are not completely measured by the payload proxy. The trusted publisher
must set nonzero per-resource rates and a separate nonzero `bootstrapFixedMicros`
estimate for fetching and uploading the 228 MB runner archive on every launch. Actual spend may exceed
the reservation. HoBo records overruns and blocks subsequent unaffordable work;
this estimate is not a hard billing cap or proof of the globally cheapest price.
A publisher must obtain and refresh provider-specific rates and free balances;
no live Vercel inventory or price verification is built into this package.

## Event cursor

Every lease and job change is appended to the partition's event journal inside
the transaction that makes it, so the journal is already the record of what
changed. `eventsSince({accountId, after, limit})` on `LeaseStore` and
`SqliteCiStore` reads it as a change feed: an account's
events after a journal position, oldest first, with the position to read after
next (`CiEventPage`, each event a `SequencedCiEvent`). Without `after` it
returns the account's newest events. `leaseEvents({accountId, leaseId, limit})`
reads one lease's newest events by the lease's id, through the lease index
(`events_lease_type`, which the statement names, so the read fails if the
index is missing and never walks the journal instead).
Both are projections over the journal, not a second bus.

- **Exact.** A read returns exactly the account's events, whatever other
  accounts have journalled. It goes through an index on the account each
  event names, so it touches the account's own rows and none of anybody
  else's: `events_account_seq (json_extract(body,'$.accountId'), seq)`. The
  statement names its index, as the lease read does: without it the read
  fails and never walks the journal, which would stop a single-threaded host
  for as long as the journal is long.
- **Order.** The position is the journal's own key (`seq`). A journal has one
  writer at a time, so `seq` order is commit order and a cursor never skips
  an event.
- **Scope.** An event belongs to the account it names, and the query selects
  by that name. A job event recorded before or apart from a lease
  (`ci.JobQueued`, `ci.JobWithdrawn`, `ci.JobExpired`, `ci.JobCompleted`,
  `ci.JobAssignmentCleared`) is written with the account whose connection
  holds the job's repository and installation at that moment (`jobAccountId`
  in `src/event-log.ts`), so it stays that account's however the connection
  moves later. The journal transaction captures that ownership.
  When a job has no connected repository and installation, its event has no
  account and appears in no account feed. `isJobEvent` tells job events
  apart for a reader, such as the account API's snapshot, that lists lease
  events only. Partition events such as `ci.ConfigurationChanged` name no
  account and are never returned.
- **Bounds.** The only bound is the page: at most 500 events, and never more
  than `limit`. `more` is set when a cursor read filled its page and the
  account has events after it; `truncated` when a read of the newest events
  filled its page and the account has events older than it. Neither is ever
  set because of what another account wrote.
- **Cursor.** A page's `cursor` is the position of its last event. A read that
  finds nothing hands back the position it was given (zero for a read of the
  newest events). So a cursor is always a position of the account's own, and
  it does not move while only other accounts journal.

The index is on the expression, built once when the store first opens an
existing journal, and an event that names no account has no key in it.

**Observers.** `CiObserver` is a store as something that only watches reads
it: configuration, a lease, an account's leases, pending jobs, quarantined
deliveries, the journal's head and the two event reads. `SqliteCiStore`
satisfies it directly; the hosted relay's
[cache store](../../providers/ci/gh-actions/README.md#relay-cache-store) through
`observer()`.

The shared store contract (`packages/internal/providers/ci/gh-actions/test/ci-store-contract.test.ts`)
holds the store to this behaviour: exact pages and a cursor that stands still
while a neighbour journals. It reads the plan of both event reads and drops
the index to show the read fails without it.
`test/event-log.test.ts` covers the page arithmetic, ownership at write time
and a SQLite journal written before the index existed. The relay's MCP server is the consumer: see
[`@hobo/ci-gh-actions`](../../providers/ci/gh-actions/README.md#mcp-server).

## Lease stores

`SqliteCiStore` (`@hobo/ci-core/sqlite`) is the durable lease store: one file, one
writer, used by `hobo ci serve` and the box worker. The hosted relay keeps no
durable state; its store is the [cache store](../../providers/ci/gh-actions/README.md#relay-cache-store) in
`@hobo/ci-gh-actions`. The PostgreSQL store (`PostgresCiStore`), its schema and
migrations were removed in phase 7 of that design. The rules below hold for
both stores.

The budget-authority tests in `test/shared-budget*.test.ts` run against a real
PostgreSQL server (pg-mem cannot prove row locks). `HOBO_TEST_POSTGRES_URL`
names one; when it is unset, the Vitest global setup
(`test/support/postgres-global-setup.ts`) starts an ephemeral local cluster from
PostgreSQL 16+ server binaries on a private Unix socket and removes it after the run.

The signed webhook body is hashed independently of GitHub's unsigned delivery
ID and event headers. Exact byte-identical bodies for one installation received
within 24 hours are acknowledged as duplicates without creating another inbox
row, even if their delivery IDs differ. Such bodies represent the same signed
payload; different payload bytes remain distinct. At ingress, the event header
must agree with the authenticated body shape before this check. The first
accepted delivery retains its ID and fingerprint, including for an authenticated
but unconnected installation; a duplicate alias is not stored as a new ID.
Completed delivery IDs stay as tombstones for seven days by the store's own
clock (the `now` option, `Date.now` by default), recorded when each delivery is
accepted. The receiver's `receivedAt` stamp still drives the rate window and
body replay check, but a delivery stamped ahead or behind cannot age
tombstones out. Their age is measured against a persisted prune clock. In
production the store clock and the receiver stamp read the same host clock, so
the prune clock moves only when the store clock is at most a day ahead of it.
Time further ahead starts a candidate clock, which replaces the prune clock
only after it has itself run for seven days with no gap longer than a day. A
clock that jumps forward, once or several times, therefore cannot age a
tombstone out before seven real days have passed. Each delivery's accept
time is recorded as no earlier than the prune clock, so a clock that jumps back
cannot age a fresh tombstone out either. While deliveries arrive less
than once a day, tombstones are kept rather than pruned. Inboxes created before
the accept-time column start their retention one rate window before the store
opens, so backfilled rows never count as recent.

Admission is limited to 600 distinct bodies per installation per rolling minute
10,000 outstanding deliveries and 64 MiB of outstanding payloads per installation. A limit refusal does not
acknowledge an unrecorded delivery; GitHub delivery repair and monitoring must be
operational, and operators should review these ceilings against expected load.
These controls do not replace signature validation or GitHub-side access control.

A verified in-progress assignment records the exact repository, job and attempt
against its runner lease. It suppresses stale queued demand and cancels only an
unlaunched duplicate reservation. Launched or ambiguous hosts retain their
budget until reconciled. A job may be released for requeue only after a fresh
GitHub job read proves it is queued and the assignment owner still matches.

A sandbox byte quota can be bound to a verified account, lease, session and
configuration revision. Each successful reservation commits before forwarding;
ambiguous writes are not refunded. This primitive requires an authenticated
proxy and a trusted policy-derived ceiling before it can enforce an egress cap.
Verified sandbox charges can exceed reservations and are recorded as actual cost
with a `ci.BudgetOverrun` event; such a reservation is not a hard spending cap.

Sandbox offers do not use runner-minute free balances. A trusted, current provider
observation may instead supply remaining CPU, memory, network, creation and proxy
resource allowances. Admission subtracts held reservations and usage settled
since that observation. Each lease freezes its reserved quantities; settlement
records measured consumption no greater than those quantities, so a later job
cannot reuse the same credits. Missing allowance evidence counts as zero free
units. An observation is only as reliable as its publisher; this accounting
alone does not verify vendor entitlements or billed usage. The package root exports the isolated-retirement
transition check (`isIsolatedRetirementTransition`) and the webhook envelope
parser (`parseWebhookEnvelope`, `isWebhookDeliveryId`), so a store outside this
package, such as the hosted relay's
[cache store](../../providers/ci/gh-actions/README.md#relay-cache-store), applies the same
rules as `SqliteCiStore`.

The GitHub Actions target keeps the original workflow and its logs, artifacts,
permissions, environments, dependencies and status checks. After one-time repository
connection, user workflows select `runs-on: hobo`.

Routing considers only enabled, acknowledged provider offers owned by this account.
It reserves the complete host timeout, including startup, under a durable transaction.
The default `min-cost` objective chooses the lowest complete projected paid cost.
Explicit `maximize-credits` first prefers offers consuming usable measured free
allocation, then minimizes their paid remainder. `@hobo/economics-dispatcher` applies
deterministic tie-breaking. A partial free allowance can leave a paid remainder
that costs more than a fully paid alternative.
A job stays on its selected machine until it finishes.
Provider budgets and concurrency limits can cause another eligible provider to win.
If none qualifies, the job remains durably queued. Allocation must remain valid for
the entire reserved host duration, as must pricing evidence, for an offer to qualify.
Sandbox evidence also covers any extra reserved proxy VM duration.

Unknown balances are zero. Offers require an observation time, expiry/freshness
limit and evidence URL. Prices are account-supplied integer USD microdollars per
minute, including applicable platform fees; this package ships no vendor price
catalog or assumed marketing allowances. One microdollar is $0.000001. Each provider
account entitlement has one account/offer owner; there is no cross-tenant pooling.
The public router can also receive an account directly, without the configuration
parser. If multiple offers report the same provider account and any reports free
runner minutes or a sandbox allowance, those offers are ineligible: the router
cannot establish which allocation snapshot is authoritative. Other providers
remain eligible. This rule applies even when the duplicate reports agree; publish
a single current offer to restore that provider account's availability. Duplicate
cash-only reports use the greatest reported exposure.

`Offer.freeMinutes` is measured in **minutes on the selected runner SKU**, not
in the provider's shared base-unit minutes. Blacksmith's x64 free balance and
Depot's included balance are measured in 2-vCPU Linux equivalents, so a 4-vCPU
runner consumes two base minutes for each runner minute. Convert a freshly
measured balance before publishing the offer:

```ts
import { providerFreeRunnerMinutes } from '@hobo/ci-runner-catalog';

const freeMinutes = providerFreeRunnerMinutes({
  provider: 'blacksmith',
  runsOn: 'blacksmith-4vcpu-ubuntu-2404',
  remainingBaseMinutes: 100,
}); // 50 runner minutes
```

The helper recognizes the documented x64 Linux Blacksmith and Depot labels only,
rejects unknown SKUs, and rounds fractional conversions down so it cannot grant
more allocation than observed. Its conversion rules are based on the [Blacksmith
runner documentation](https://docs.blacksmith.sh/blacksmith-runners/overview)
and [Depot runner types](https://depot.dev/docs/github-actions/runner-types).
It does not fetch, authenticate or independently verify vendor balances or prices;
the trusted observation publisher must do that and supply an evidence timestamp
and expiry. Pricing and entitlements may change. The single-offer-per-provider-
account rule prevents double-spending the shared entitlement, but means switching
SKUs requires replacing that offer after its active leases have settled.
Depot measures usage by the second; the host's whole-minute settlement is a
conservative estimate, not a replacement for a vendor invoice.

Publish each usage balance together with its observation time. The router adds
local completions at or after `Account.usageObservedAt` to `Account.spentMicros`.
It applies the same rule to each offer's paid spend and remaining free minutes
using `Offer.observedAt`. A completion on the same clock tick counts locally
until a strictly newer observation covers it. Outstanding reservations continue
to hold their full allocation. Settlement uses the provider’s actual completion time,
including fractional seconds, to check the receipt window and credit expiry. If the account
watermark is omitted, its spend is an external-only baseline and every local
settlement is added; do not combine that mode with an inclusive account total.

There is no automatic invoice ingestion or monthly budget rollover. Start a new
budget-period partition only after reconciling all active leases; retain the old
journal for audit.

Contracts are generated from `data-models/ci.proto`; CUE constraints and valid/invalid
fixtures are exercised by schema-tools. `parseConfiguration` is the configuration
boundary. Routing is pure over the account, persisted leases and injected time.
The relay owns the `ci.*` command/event lifecycle and SQLite projection.

## Allocation and lease semantics

`@hobo/ci-core` removes offers that fail budget, freshness, capability/readiness or
concurrency eligibility, then calls the existing Dispatcher. A ranking score
never authorizes spend. Routing has no network effects: the durable actor commits
`ci.LeaseReserved` and its outbox projection in one SQLite transaction before any
external launch.

- **Money** is a finite, nonnegative, safe-integer count of USD microdollars.
- **Durations and free balances** are runner minutes; provider settlement rounds
  up to a whole host minute.
- **Execution class**: homogeneous Linux x64, with one account policy per
  repository.
- **Reservations** include startup time and are upper bounds, not an invoice
  guarantee. Provider rate changes, external usage, discounts and platform fees
  need entitlement feeds and invoice reconciliation before a billing claim holds.

Protobuf records are authoritative for configuration, job commands, leases, events
and snapshots, and generated TypeScript is used directly. The GitHub integration
parses its GitHub JSON subset at the HTTP boundary and converts queued jobs to the
generated `Job` command before routing. Configuration constructors parse protobuf
JSON into domain types before the routing decision; callers do not mutate them
afterwards. Portable pipeline constructors deep-freeze executable fields and
return a branded parsed type, so a reservation digest cannot diverge from the
commands later executed.

Portable execution owns sequencing, fail-fast behavior, UTF-8 output bounds,
artifact integrity and cancellation normalization. A backend session close must
acknowledge that work stopped. Synchronous and asynchronous allocation failures
are treated as equally uncertain, and promises that reject while aborting are
drained. The Node pipeline scheduler filters capability/backend compatibility
before ranking and reserves through the shared SQLite actor;
`ci.PipelineStarted` and `ci.BackendRefused` complement the lease events. A lease
stores a canonical input digest and its final result, which snapshot and
read-store projections replay. Each side-effecting run gets a new logical
execution identity, so Dagger caches are not reused across them; a replay keeps
its original identity and never invokes another provider. Native pipeline IDs are
distinct from repository-scoped GitHub job keys.

Control-plane policy and setup operations use the generated `ConfigurationState`,
`ControlRecord`, `AccountState`, `RepositorySetupRequest`, `ReconcileRequest` and
credential-binding messages. The SQLite actor commits configuration CAS and audit
events together, and rebuilding projects all three record families. Active
leases fence identity changes. `transition` callbacks receive a `LeaseProgress`
whose payer, reservation, price, allowance and posted-charge fields are
read-only, so a progress update that rewrites them does not compile; the run-time
identity check still guards settled and stored leases. `repinRun(id, fromRunId,
toRunId, at)` is the only way to move `originalRunId`: it changes that field
alone, records `ci.RunRepinned`, and refuses a settled, inactive, pipeline or
shared-budget lease and a `fromRunId` that is not the lease's run. Usage snapshots are inclusive and count physical
completion, not delayed reconciliation. Budget routing persists account
signal-cycle and crossed-state maps in the same policy transaction, so a
configuration change cannot discard or regress a cycle. Station owns the Broker
subscription and maps the highest active threshold to eligible offers; financial
accounting and the reservation ledger stay in CI.

The hosted relay differs from `hobo ci serve` and box workers, which keep the
SQLite actor and `SqliteCiStore`:

- its in-flight job state lives in a Redis-protocol cache with TTL and
  compare-and-set, rebuilt from GitHub and Vercel by deterministic lease names
  when lost; it keeps no event journal, terminal tombstones or partition lock;
- its configuration is read-only, held in a separate config service written by
  `hobo ci`, and each lease keeps the configuration revision and identities it
  was admitted under;
- its budgets are declared caps checked against provider usage pulled on its tick
  plus holds of in-flight leases; the Station budget-signal bridge does not reach
  it, and Broker budget-policy accounts are unsupported there.

Validation: `pnpm --filter @hobo/ci-core build`, `pnpm --filter @hobo/ci-core test`,
`pnpm codegen --filter packages/internal/ci/core`, and
`pnpm codegen:check --filter packages/internal/ci/core`.


## Local development machines

A relay slip can select an enrolled local box (`hobo-local-host`) for a workflow.
Automatic dispatch requires a current slip. Operators can pin a runner for a run
or in committed policy. [RUNNER-QUEUE.md](RUNNER-QUEUE.md).

`selectRunnerVerification` keeps that runner order and can select an opt-in
local signoff only after all enabled runner tiers are known unavailable. It
waits on unknown capacity when no runner is available, and always waits on
malformed or contradictory observations. This is a separate
verification path, not a `runs-on` label or an Actions job completion.
In the HoBo checkout, after verifying the live policy as described in the
[runbook](RUNNER-QUEUE.md#sign-off-without-an-actions-runner),
`pnpm ci:attest fleet --local-signoff --policy-current` can apply that choice
to a local run and publish its covered statuses with `gh-signoff`.
The coordinator confirms an unpinned fleet slip against recent pickup evidence
for its exact label; a failed queue read leaves availability unknown.

An account can offer its own development machine with `provider: "local"`,
`backend: "gh-actions"`, `runsOn: "hobo-local-host"`, and `concurrency: 1`.
The workstation has zero provider runner-minute price and zero free-minute
credits; its explicit `observedAt`, `validUntil`, HTTPS `sourceUrl`, and
`bridgeAcknowledged` evidence remain mandatory. Do not invent an allocation
balance to make an offline workstation eligible. Disable the offer when the
machine is unavailable and refresh its observation before expiry.

This uses the existing trusted-private-repository workflow bridge on Linux x64.
The persistent dev runner hosts the bridge on `hobo-local-host`; the bridge
claims a single-use ephemeral `hobo` runner for the reserved original job.
Giving the persistent runner the `hobo` label would bypass lease admission and
is unsupported. Public repositories, fork jobs and untrusted pull requests
retain the bridge's existing refusal. The developer machine is shared execution
with access to its files and Docker; it is not an isolated runner offer.

A local-only account can run with a zero monetary budget. Cloud offers still
follow the documented free-allocation-first ordering; enable only the local
offer in a dev policy when execution must stay on the workstation. One active
or uncertain lease occupies the workstation slot; additional jobs stay queued
until verified host completion and runner cleanup release it.

The existing protobuf Offer/Policy strings carry this provider without a wire
format change. CUE local-offer fixtures, `test/local-provider.test.ts`, and the
relay's local-provider bridge contract cover dependent constraints, budget-free
admission, queuing, OIDC/JIT attribution and cleanup. The connected `act` corpus
also executes the original workflow for a local-provider reservation; live
GitHub assignment remains separate evidence.

## Swap execution backends

`parsePipeline` constructs a deeply frozen command plan. `executePipeline` accepts
that exact plan and any `PipelineBackend`: `createActionsBackend({workspace})`,
`createDaggerBackend({sourceDirectory,image,connect?})`, or
`createCloudflareBackend({context,terminate,verifyShutdown?})`. Source workspaces
are bound by the host integration, rather than embedded host paths in pipeline
authoring. The shared subset includes sequential argv commands, relative cwd,
per-step environments, exact exit/stdout/stderr, tracked-file changes, bounded
binary file artifacts and acknowledged cancellation. The same fixture corpus
executes real local commands through every shipped adapter.

```ts
import { parsePipeline, executePipeline } from '@hobo/ci-core';
import { createActionsBackend } from '@hobo/ci-gh-actions';

const boundBackend = createActionsBackend({workspace: process.cwd()});
const pipeline = parsePipeline(JSON.stringify({
  id: crypto.randomUUID(), accountId: 'my-account', timeoutSeconds: 300,
  steps: [{id: 'test', argv: ['npm', 'test'], cwd: '.', env: {}}],
  artifactPaths: [],
}));
const result = await executePipeline(boundBackend, pipeline);
```

`HOBO_CI_EXECUTION_ID` is reserved metadata set to the logical execution ID on
all three backends. In Dagger it also prevents a new logical execution from using
a prior command's cached side effects. A pipeline ID is an idempotency key for
one logical run and source revision: use a run/attempt/revision-derived ID or a
UUID for a new execution, and reuse it only to replay that execution. Rebinding
a different source directory/revision while reusing an old ID does not request
a new run. Relative workspace paths are portable; host absolute paths and
provider-specific toolchain/environment defaults are not part of this contract.

## Test routing and budget decisions

From the repository root, build with `pnpm --filter @hobo/ci-core... --filter @hobo/commands... build`, then
run `pnpm test:oracles`. This checks routing objectives, quote comparison,
fleet eligibility, payer identity, lease accounting, budget signals, hosting
charges, settlement receipts, catalog price ranking, profile decision receipts
and the deployment authority for an existing hosting reservation. A failing
generated case prints a seed for replay.
The package test suites run the generated laws alongside their examples.
Run `pnpm lint:oracles` to check the oracle tests and hand-written package sources
with the TanStack presets. The root `verify:extended` command runs the lint and gap checks. A failed baseline,
a reported gap or a mutation without an owning oracle fails the command.
The gap check mutates temporary copies of the source and reports which changes
the tests detected. To run a repeatable sample, use
`pnpm test:oracles --sample 5 --seed 4728`.
`@hobo/ci-core/testing` provides `createScriptedPipelineBackend` for tests of the
same `PipelineBackend` interface. Supply a backend kind and optional handlers
for opening a session, running steps, producing artifact bytes, closing, and
observing final usage. The returned `port` can be passed to `executePipeline`
or `PipelineScheduler`; `calls` is a copied history of operation names and
identifiers, and `clear()` resets that history. Each factory call has its own
history. Its `mocked` fidelity is compatible with HoBo's test-harness
convention. A session aborts pending work and waits for it to settle before close
completes, so asynchronous handlers must respond to their abort signal.
Unscripted steps succeed with empty output; an unscripted artifact is missing.
Tests that alter a parsed policy or relay message change a typed protobuf
clone or a null-prototype copy, never a spread of `JSON.parse` output.

The scripted backend executes no commands and contacts no provider. Its
results, artifact bytes, allocation behavior and usage observations are test
inputs; they do not establish provider compatibility, real cancellation,
durability or billing finality.

## Apply routing and budgets

The Node coordinator `PipelineScheduler` from `@hobo/ci-core/scheduler` uses
`LeaseStore` from `@hobo/ci-core/store`. The Actions relay uses the same ledger
(its SQLite store, `SqliteCiStore` from `@hobo/ci-core/sqlite`, wraps `LeaseStore`, and providers use `LeaseStore` directly rather than wrapping it),
so its reservations and native
pipelines cannot spend the same balance.
Bind eligible account offer IDs to real, account-scoped backend contexts;
construct `new PipelineScheduler(store, account.id, bindings)` for that account.
The scheduler rejects another account even if its offer IDs are identical.
Every offer declares its execution backend. Native pipeline bindings support
`gh-actions`, `dagger`, `cf`, and `ado`. Sandbox and isolated-container offers
run through their respective hosts.
The scheduler excludes missing/incompatible backend bindings from selection while
retaining their payer measurements for all-of budget constraints. Ranking follows
the authored objective. Native reservations cover the bounded runtime rounded to a
minute plus account startup allowance, within the account maximum.
The store derives the reservation digest from the complete pipeline input.
Starting work requires the same account and input. A mismatched start leaves
the original reservation available to its owner.

Admission, reservation, execution intent, completed results and replay commit
through the actor journal. A completed identical request returns the stored
result without another charge. A changed command plan with the same ID is
rejected. After launch, exact native bindings and command results are idempotent.
A final command result fixes its status, steps and artifacts; resolving an uncertain
result or posting a native invoice preserves that command history. Only a definitive `BackendUnavailableError` before allocation permits
automatic fallback; unknown launch, interrupted execution or unconfirmed stop
retains an `uncertain` reservation. Ordinary command failure never retries
side effects on another provider. On process startup call `store.recover()`
with current ISO time before accepting commands.
Recovery cancels native reservations that never recorded launch intent so they
can be admitted against current policy; interrupted running leases remain uncertain.
The persisted queue deadline is exclusive. Allocation can proceed one nanosecond
before the cutoff and is refused at the cutoff, including after asynchronous
provider preflight. Both stores retain the fractional precision of the original
receipt and any earlier authored deadline. A claimed financial hold
is retained until native final usage or valid unused-release evidence resolves it. Once GitHub reports a job running on a host,
that host keeps its reservation even if the original demand expires or is assigned
to a different runner.
The persisted queue deadline is exclusive: allocation is refused at or after that
instant, including after asynchronous provider preflight. A claimed financial hold
is retained until native final usage or valid unused-release evidence resolves it.
For a shared fixed-window budget, the full approved work duration is checked
again after both the parent reservation and execution claim return, including
time spent waiting for the store. The trusted allocation coverage check is
also repeated at return. If the window can no longer fund the work, the result
is refused and the committed hold remains for evidence-based reconciliation.
That post-commit failure is not a pre-commit denial eligible for offer fallback.
Callback errors that use the admission-denial type are converted to a
reconciliation error once the hold has committed. A financial authority must
itself use that denial type only for definitive refusals before an admission
write; an uncertain commit or transport failure must use a different error.

The root entrypoint and scheduler target Node. Cloudflare Workers import the
portable `@hobo/ci-core/execution` entrypoint, which has no Node ledger or Dispatcher
imports. Budget admission belongs to the authenticated control plane before
the Worker pipeline starts. Native adapters execute inside their explicitly
bound engine/workspace; the Node relay does not become a vendor runner.

Run `pnpm --filter @hobo/ci-gh-actions act:install --directory /tmp/hobo-ci-tools`
and `pnpm --filter @hobo/ci-gh-actions test:act --act /tmp/hobo-ci-tools/act`
for actual local workflow execution. See its `act/README.md` for evidence and
boundary details. The ordinary test lane includes the cross-backend command
corpus, budget policy regressions and the SDK protocol contracts.

## CI budget routing

For the hosted relay, publish the desired policy with
`createCiRelayClient().putDesiredPolicy(policy, {revision})`. Set its thresholds
in the SDK policy, then connect a scoped observation publisher to Broker:

```ts
import { createCiRelayClient } from "@hobo/ci-gh-actions/client";
import { createHostedCiBudgetRoutingBridge } from "@hobo/ci-core";

const bridge = createHostedCiBudgetRoutingBridge({
  accountId: "acme",
  tenantId: "acme",
  client: createCiRelayClient({
    origin: "https://ci.example.com",
    accountToken: () => readObservationToken(), // observations:write
  }),
});
// Deliver Broker's {type, data} facts and acknowledge only after success.
await bridge.accept(JSON.stringify({ type: signal.type, data: signal.data }));
```

The hosted bridge retries revision conflicts up to five times. Replaying an
already applied fact is idempotent. Policy thresholds and enabled providers
remain operator-owned; the signal publisher cannot change provider balances or
operator intent. The subscriber must retain and retry failed facts.


## Runner order

A runner order is the preference a person writes down: an ordered list of
runner types (the HoBo fleet, connected machines, GitHub-hosted, and the
hosted providers Blacksmith, Depot, Namespace, WarpBuild, Ubicloud, Boat and
RunsOn), with an included-minutes limit on `github` and a monthly spend limit
on a provider. A request names the label the job would ask each type for, and
`decideRunnerRoute(order, request, facts)` walks the order and returns a
`RunnerRouteDecision`: the label to run on, the label to queue on when every
runner that fits is busy, or one sentence saying why nothing can take the
job. Every step passed over is recorded with its reason. GitHub-hosted routing
accepts only the known standard GitHub labels; an arbitrary label beginning
with `ubuntu-`, `windows-`, or `macos-` is not treated as GitHub-hosted.
Allocation routing above ranks published offers by cost; a runner order is
walked as written.

```ts
import { decideRunnerRoute, parseRunnerOrder } from "@hobo/ci-core";

const order = parseRunnerOrder(
  '{"steps":[{"key":"machine"},{"key":"github","minutesLimitPercent":80},{"key":"depot"}]}',
);
const decision = decideRunnerRoute(order, request, facts);
```

The model, the skip reasons, machine sharing, provider health and automatic
retries are in [RUNNER-ORDER.md](RUNNER-ORDER.md). The command family is
`runner.route.Requested` → `runner.route.Decided`; the decision record is the
event payload, so a projection of "where did this job run, and why" replays
from the journal without re-walking anything.

## CI insights

`@hobo/ci-core/insights` holds the reports that turn a repository's runs into
answers. They are pure functions over plain run, job and step values
(`InsightRun`, `InsightJob`, `InsightStep`); whoever reads GitHub or a relay
journal parses into those types first.

| Report | Answers |
| --- | --- |
| `ciSignals(runs)` | Where time or money went that did not have to: `no-concurrency`, `same-commit`, `short-jobs` (cost); `queue-waits`, `slowest-job`, `flaky-jobs`, `runner-failures` (speed); `docs-changes`, `wide-fanout` (complexity). A signal is `shown` once it covers 30 minutes and 1% of all job minutes |
| `runnerTimes`, `jobTimes`, `workflowTimes` | Per runner: jobs, share started, median wait, median and p90 run time, success rate. Per job: the same by runner, the fastest runner, and the speed-up against a baseline |
| `diagnoseFailure({ job, logTail, annotations })` | The first failed step, a log excerpt ending at the last error, a kind (`infra`, `config`, `lint`, `build`, `test`, `flaky`, `unclear`) and whether a re-run is likely to pass. Terminal controls and bidirectional overrides are stripped from quoted evidence. The pattern tables are exported; nothing is sent to a model |
| `checkPullRequestTitle(title)` | Whether a title is a Conventional Commits title, with the reason when it is not |

A re-run is only ever called likely to pass for a runner or network failure.
A failed test with a timing hint is `flaky` with the outlook left `unknown`.
`hobo ci signals` and `hobo ci diagnose` print these reports from GitHub's
own run history ([CLI](../../../../apps/cli/CI.md#signals-and-diagnosis)).

Insight timestamps are epoch milliseconds. Wait and run durations are absent
when their required timestamps are missing and are clamped at zero when clocks
are out of order. A completed billed job is charged in whole minutes with a
one-minute minimum. Runner labels are trimmed and sorted without regard to case
before reports group them.

## Persistent platform policy

`LeaseStore.configure(configuration, expectedRevision, at)` commits generated
`ConfigurationState` and its audit event with compare-and-swap semantics. Active
leases prevent destructive provider or repository identity changes. Configuration
publication must preserve the selected payer and runner label, including the first
publication after a standalone reservation. GitHub repository names match without
regard to case. Configuration and generated control-operation records are replayed
with the lease projections.
While leases are active, the same transaction rejects expanding a connection's
event or branch allowlists or enabling all pull requests. Narrowing these
allowlists remains available to revoke authority during in-flight checks.
The GitHub relay exposes account-scoped policy/repository APIs over this actor.

Publish account and offer usage snapshots with separate observation times.
Each snapshot covers local usage whose completion time is strictly earlier.
`Lease.usageCompletedAt` records actual completion independently of late
reconciliation, so a refresh recognizes which local charges it already covers.
Snapshots must be complete, fresh and from the account's trusted platform
publisher; this SDK does not invent vendor balances or invoice accuracy.

Connections permit public repositories only with explicit
`publicRepositoryAcknowledged` and the existing repository-wide trust contract.
No new demand may use a connection revoked while asynchronous validation awaited.
An `isolatedOnly` connection has no workflow bridge and reserves only isolated
runner offers, including for private pushes. It requires explicit
`acceptAllMatchingRepositoryJobs` and `publicRepositoryAcknowledged` consent,
and must have empty event and branch filters: every matching job may run.
Changing that isolation mode
requires draining active leases. The local workflow-bridge store leaves such
jobs queued rather than selecting a shared host. If isolation is required after a
runner was reserved, the relay cancels the unused lease and requeues
the demand. A shared financial hold remains in place until an independently
verified unused-evidence reference is supplied to `releaseUnusedSharedBudget`
after that cancellation is durable; an unknown or claimed effect cannot be
released merely because the local lease was cancelled.


The Station adapter publishes each scoped Broker `BudgetSignal` through the signal API. The relay stores
per-threshold cycle/crossed maps on `Account`. The journal rejects discarded or
regressed watermarks and same-cycle state changes; replay preserves ordering.
Inclusive monetary snapshots remain independent of routing signal state.


The relay application exposes database and bucket cache Bindles in `@hobo/ci-core/app`. Call `ciDatabaseCacheBindle(name)` or `ciBucketCacheBindle(name)` with the deployment name you want to retain. The stock relay adapter exports its existing cache Bindles from `@hobo/ci-gh-actions`.

## Author CI policy

`defineCiPolicy` constructs a frozen, generated desired-policy record without
performing network requests or embedding provider credentials. Connection refs
name Station-owned bindings; they are resolved and authorized by the host at
apply time. The policy cannot contain spent amounts, free balances, signal
watermarks or lease records. The parser accepts only the existing trusted Linux
x64 `hobo` pool, explicit runner labels, USD microdollar account caps and a
manual budget period; it rejects automatic rollover until that is implemented.
Use camelCase field names and JSON numbers for limits, capacities, and thresholds.
Omit unused provider controls. An empty threshold `allow` array pauses routing while the threshold is active.

```ts
import { defineCiPolicy } from '@hobo/ci-core';
import { githubCiProviders } from '@hobo/ci-runner-catalog/provider-contracts';

const policy = defineCiPolicy({
  accountId: 'acme', tenantId: 'acme',
  pool: { label: 'hobo', os: 'linux', architecture: 'x64' },
  providers: [
    { id: 'github', kind: 'github', connectionRef: 'github-ci', runsOn: 'ubuntu-24.04', enabled: true },
    { id: 'blacksmith', kind: 'blacksmith', connectionRef: 'blacksmith-ci', runsOn: 'blacksmith-2vcpu-ubuntu-2404', enabled: true },
    { id: 'isolated', kind: 'vercel', location: 'vercel', connectionRef: 'vercel-ci', runsOn: 'sandbox', enabled: true },
  ],
  budget: { scope: 'ci-account', currency: 'USD', limitMicros: 100_000_000, period: 'manual', timeZone: 'UTC' },
  routing: { strategy: 'min-cost', noEligibleProvider: 'queue', unknownAllocation: 'zero' },
  budgetPolicy: {
    schemaVersion: 'hobo.budget-policy/v1', tenantId: 'acme', budgetId: 'ci',
    periodId: 'manual-1', revision: 'r1', workloads: ['ci'], currency: 'USD',
    limitMicros: 100_000_000, objective: 'min-cost', enforcement: 'conservative',
    periodKind: 'manual', constraints: [],
  },
  thresholds: [{ fraction: 1, allow: [] }],
}, githubCiProviders);
```

Configured runner pools in [`.hobo/ci.json`](../../../../.hobo/ci.json) participate only when policy, capacity and financial admission permit them. Paid or unclassified pool capacity requires a verified, scoped funding claim; public hosted capacity is admitted only when its public repository identity is verified. The queue and pool rules are described in [RUNNER-QUEUE.md](./RUNNER-QUEUE.md).

The second argument registers the adapters this Station accepts. Pass the same provider registry to the configuration parser, router and lease store; unregistered kinds fail validation.

Authoring does not itself create provider Connections or publish policy. A
managed host must authorize each Connection, store operator intent separately
from dynamic budget/health eligibility, and expose a server-side desired-policy
write boundary. Policy contracts, CUE fixtures, the
`desired-policy` Pact and `test/policy.test.ts` cover authoring.
The `vercel` declaration must match a separately provisioned Sandbox offer; its
`runsOn` value identifies that offer and is not a GitHub runner label. Public
repository and pull request jobs currently require an isolated Sandbox offer.

## Azure Pipelines and shared workspace execution

[`@hobo/ci-ado`](../../providers/ci/ado/README.md) provides local command preflight and generates
Azure DevOps Services YAML for an explicitly named self-hosted Linux agent pool,
with native Pipeline Artifact publication and downstream download/hash verification.
It uses the same portable Pipeline
contract. Full Azure YAML execution remains with Microsoft's official agent.
Scheduler hosts can bind `createAdoBackend({ workspace })` as backend `ado` with
an authorized `provider: "azure-devops"` offer. Provider/backend pairing is checked
at the configuration boundary; desired policies accept `kind: "azure-devops"`.
The binding executes its host workspace directly and retains the scheduler's
durable lease/result replay. It does not install agents or queue remote pipelines.
Account prices and entitlements require authorized observations.

The Node-only `@hobo/ci-core/workspace-backend` entrypoint owns shared POSIX process,
path, cancellation and bounded-file artifact handling for Actions and ADO. It
inherits only host plumbing and explicit step environments. The Worker-safe
`@hobo/ci-core/execution` entrypoint remains free of Node process/filesystem imports.
Before reporting a command complete, the workspace backend kills its process
group and waits for runnable members to exit. It refuses to confirm shutdown if
that cannot be established within the deadline; on Linux, unreaped zombies do
not count as runnable processes. The Linux check reads at most 32 kernel process
records before yielding to the event loop. A process disappearing during the
scan is harmless. Other read failures prevent shutdown confirmation.

## Runner routing

Choosing a runner *provider* by tier and cost is routing, not a fleet, so it
lives here under `src/runner-routing/` with `Runner` names:
`balanceRunnerProviders` ranks every connected provider for a job (eligibility,
then the price the pricing engine quotes, then the budget policy) and gives a
coded refusal for the rest; `runnerProvidersFromAccount` builds the providers
from an account's offers and leases, and reads the hobo provider's health and
active jobs from the hobo fleet's `FleetCapacity` when the caller passes
`hoboCapacity`; `selectRunnerTier` and the other helpers in `tiers.ts` order the
hobo fleet, ARC, a local box and GitHub-hosted. `memoryAdmitHeadroom` and
`memoryAdmitParallelCount` (`src/admission/memory.ts`) answer whether a job's
memory fits a host now. The generated parts of the docs site's runner routing
pages come from `scripts/runner-routing-docs.ts`.

The compute mesh that used to live here (`@hobo/ci-core/mesh`: ranking, claiming,
reliability, reports and the hand-edited trusted-key list) is gone. Ranking,
claims, observation and member identity are `@hobo/fleet-core`'s; the hobo fleet's
verdict replaces the repository variables the relay used to publish.

## HoBo's own builds as Freight

HoBo delivers itself through HoBo: when HoBo CI builds `main`, each
deliverable leaves the run as Freight that a `HOBO_CI` Freight source in
[`@hobo/cd-core`](../../cd/core/src/freight/README.md) reads (`src/freight.ts`).

| Deliverable (`HOBO_DELIVERABLES`) | Bindle | CI output path | Kind |
| --- | --- | --- | --- |
| `relay` | `hobo-ci-relay` | `relay/bundle` | `FUNCTION_BUNDLE` |
| `runnerImage` | `hobo-ci-runner-fleet` | `runner-fleet/image` (the OCI image manifest; its sha256 is the image digest) | `OCI_IMAGE` |
| `cli` | `hobo-cli` | `cli/tarball` | `PACKAGE` (npm) |
| `sdk` | `hobo-sdk` | `sdk/tarball` | `PACKAGE` (npm) |
| `site` | `hobo-site` | `site/bundle` | `STATIC_ASSETS` |

The relay and runner-fleet rows are the Bindles and paths `hoboSelfDeliverySources`
in `@hobo/cd-core` subscribes to. For each deliverable a build emits three CI
outputs (`ciFreightOutputs`):

- its bytes at the output path;
- `<path>.freight.json`, a `hobo.freight-manifest/v1` document. It is the same
  canonical document `@hobo/cd-core`'s `writeFreightManifest` writes, byte for
  byte (`test/fixtures/relay-freight-manifest.json` was written by
  `@hobo/cd-core`). `@hobo/ci-core` cannot import `@hobo/cd-core`: `@hobo/cd-core` depends on
  `@hobo/stations`, which depends on `@hobo/ci-core`, so the schema is the contract
  and not a shared module. `writeCiFreightManifest` refuses what the `@hobo/cd-core`
  parse boundary refuses, with the same codes (`freight-manifest-invalid`,
  `freight-secret-in-record`), and never redacts;
- `freight/provenance.intoto.json`, one in-toto Statement v1 with an SLSA
  provenance v1 predicate over every deliverable of the run. Each manifest
  references it by digest. It is unsigned, so the reference says
  `verified: false` and names no verifier: a source with `requireProvenance`
  refuses it until a sigstore or `hobo-jwt` signer signs it.

The declaration hash is sha256 over the deliverable's canonical declaration
(Bindle, output path, kind, ecosystem, media type), so a declaration change
with the same bytes is new Freight. Every build is bound to one commit; a
build without a 7-64 hex commit is refused.

A `@hobo/ci-core` pipeline exposes the outputs with `ciFreightPipelineArtifacts`:
they become `PipelineArtifact`s of a passing result, which the store journals
as `ci.PipelineResultObserved`, the event a `HOBO_CI` source's `CiEventReader`
reads. An output over the one MiB artifact limit is refused, not truncated.
The event only triggers: the source re-reads each output and checks its
sha256 before it records Freight (I15).

On GitHub Actions the outputs are files. After a green push to `main`, the
**Main full gate (finish)** job packs the SDK and the CLI and runs
`node packages/internal/ci/core/dist/freight-cli.js --out <dir> --deliverable sdk=<tgz>
--deliverable cli=<tgz> ...` (`src/freight-cli.ts`), then uploads `<dir>` as
the `hobo-freight-<sha>` run artifact. `<dir>/ci-result.json` is the passing
`ci.PipelineResultObserved` lease shape (`ciFreightResult`). The job uses no
credential and records nothing in CD. Deliverables the workflow does not build
(relay bundle, runner image, site bundle) are printed as
`skipped <id>: not built by this run`; nothing is invented for them. Reading
GitHub run artifacts as a `CiEventReader` is not built yet: today a `HOBO_CI`
source reads the `@hobo/ci-core` store.

## GitHub Actions fabric (Hobo-Labs/HoBo)

Production workflows live under [`.github/workflows/hobo-ci.yml`](../../../../.github/workflows/hobo-ci.yml)
and [`.github/workflows/examples-e2e.yml`](../../../../.github/workflows/examples-e2e.yml).
They run on self-hosted **`hobo`** JIT runners and declare `merge_group` for
GitHub's native merge queue on `main`. Optional local signoff (`gh-signoff`,
Basecamp) does not replace the authoritative CI gate. Third-party actions pin
full commit SHAs (catalog: [`.github/action-pins.env`](../../../../.github/action-pins.env);
enforced by `pnpm run actions:lint`).
Changes to the relay host template or bootstrap account for its embedded
`relay-assets.ts` output only; unrelated generated files still need their own
source or generator change.
Every action a workflow or in-repo composite action runs, direct or
transitive, is also locked in
[`.github/workflows/actions.lock`](../../../../.github/workflows/actions.lock) by
`gh actions-lock` (`gh extension install github/gh-actions-lock`). Same-repo
actions use the self-repository `uses: $/.github/actions/<name>` form (runner
2.336.0+), so the lockfile covers what they call; `actions:lint` accepts
both forms, and the workflow tests under `scripts/test/` expect `$/`. Workflows keep full-SHA `uses:` pins, and the lockfile keys those
entries by the same SHA with the release tag recorded as `ref`, so a run is
pinned whether or not lockfile enforcement is on. The `actions-lock` workflow
runs `gh actions-lock --verify` on every pull request and merge group, as a
required status check on `main`; when it fails it uploads
the patch the tool would write as the `actions-lock-patch` artifact. [`.github/CODEOWNERS`](../../../../.github/CODEOWNERS) assigns the lockfile
an owner, so its changes need code-owner review when the `main` ruleset
requires it. Dependabot
([`.github/dependabot.yml`](../../../../.github/dependabot.yml)) proposes npm, Actions
and Docker version updates only after a 7-day cooldown and regenerates the
lockfile with each Actions bump. The state-machine verification job in
`hobo-ci.yml` and the pricing model checks in `pricing-ci.yml` install Temurin
Java 21 with `actions/setup-java` v6.3.0
(`d1374f8ac74474200d16ef8ecee22c7ae7a51880`), pinned in both workflows,
`actions.lock` and `scripts/checks/action-pin-allowlist.json`. Secrets are scanned with Betterleaks (pinned
in `mise.toml`, config `.betterleaks.toml`, which extends Betterleaks' default
rules and allowlists test fixtures, contract pacts and reviewed historical placeholders): staged changes in the pre-commit
hook (`pnpm run secrets:staged`), history in the main gate, which starts from the
last scanned `main` commit recorded in `.github/betterleaks-main-baseline.sha`.

One-time org transfer steps:

1. Re-register self-hosted **`hobo`** runners against **Hobo-Labs/HoBo** (runners tied to the old personal repo do not follow a transfer).
2. Enable the merge queue on `main` branch protection and require the HoBo CI check names. **Main full gate** runs after merge (push to `main`), not on `merge_group`; to make it a required queue check, add `merge_group` back to its `if:` first, or the queue waits for a check that never reports.
3. The workflows read `TURBO_TEAM` and `TURBO_TOKEN` (Vercel remote cache; fork PRs write read-only remotely) from a repository variable and secret when present. Agents never create them ([AGENTS.md](../../../../AGENTS.md#repository-rules-for-every-agent)); without them each runner keeps its local Turbo cache.

If CI runs stay **`queued`** with no runner name, see **[RUNNER-QUEUE.md](./RUNNER-QUEUE.md)** (relay webhook, isolated onboarding, Sandbox host, JIT label contract).

Probe the production relay (default `https://hobo-ci.vercel.app`):

```sh
node scripts/ci/verify-relay-dispatch.mts
```

Manual runner acceptance: [`.github/workflows/hobo-ci-acceptance.yml`](../../../../.github/workflows/hobo-ci-acceptance.yml) (optional `dagger_acceptance` input).

`#Offer` guards every `backend` comparison behind `backend != _|_`: CUE 0.14 rejects references to an absent optional field, so unguarded `if backend == …` clauses broke `cue vet` for offers without a backend.

CI routing counts the largest reported exposure among offers for the same
provider account when applying both offer budgets and shared-policy limits.
The configuration parser rejects duplicate provider-account offers; this
check also protects direct calls to the public router with unvalidated data.
An unknown observation time cannot prove that completed local usage was
included, so that usage remains counted. See the
[CI budget verification skill](../../../../.agents/skills/verify-ci-budget-routing/)
for the model, generated tests, and assumptions.
The skill also runs weakened models, a weakened proof, and broken scratch
implementations, then restores and reruns the generated routing properties.
Bounded TLC models disable deadlock checking on intentional terminal stutter.
Provider snapshot aggregation ties broken on equal reports via the recorded order index.

The following projection of the provider-observation model is not a runtime
trace. TLC explored 36 states and 36 steps; the chart hides 18 steps that
remain within a displayed state.

```mermaid
stateDiagram-v2
  [*] --> ReadObservations
  ReadObservations --> Admitted: highest exposure fits
  ReadObservations --> Refused: highest exposure exceeds budget
```

The [CI budget-window verification skill](../../../../.agents/skills/verify-ci-budget-window/)
models the post-claim time check. This projection hides 13 same-label steps
from 24 modeled steps.

```mermaid
stateDiagram-v2
  [*] --> Fits
  Fits --> Claiming: claim the financial hold
  Claiming --> Committed: claim commits
  Committed --> Allowed: work still fits the window
  Committed --> Refused: work no longer fits the window; hold retained
```

The reservation projection also hides 13 same-label steps from 24 modeled
steps. A refused committed reservation retains its hold and cannot be treated
as a pre-commit fallback denial.

```mermaid
stateDiagram-v2
  [*] --> Fits
  Fits --> Reserving: reserve the financial hold
  Reserving --> Committed: hold commits
  Committed --> Accepted: work still fits the window
  Committed --> Refused: work no longer fits the window; hold retained
```

## Relay job seams

The records, frozen names and ports a relay job is answered through, and
`answerRelayJob`, the one function a relay node calls
are described in [RELAY-JOB.md](RELAY-JOB.md). In-memory fakes of
every port and their conformance functions are exported as
`@hobo/ci-core/runner-order/testing`.

## Route journal and activity

The route journal keeps every relay job a node was asked and every answer it
gave (`runner.route.Requested` and `runner.route.Decided`), so "where did this
job run, and why" can be read after the run (ADR-0183).
`SqliteRouteJournal`, exported as `@hobo/ci-core/runner-order/journal-sqlite`, is
the `RouteJournal` port on SQLite (ADR-0135):

- It takes the store's existing `DatabaseSync` handle as a constructor
  argument and adds one `route_journal` table, so the journal sits in the
  store's one partition with its one writer. It never begins a transaction of
  its own; each write is one statement.
- It is append-only. A redelivered event (the same account's same relay
  job's same event type, held in separate columns under one unique key) keeps
  the first entry.
- It keeps entries for 90 days (`ROUTE_JOURNAL_RETENTION_MS`), measured
  against a clock passed in as `nowMs`. Older entries are hidden from reads at
  once and deleted on the next write or `prune()`.
- It passes `routeJournalConformance` from `@hobo/ci-core/runner-order/testing`
  when given a clock near the conformance events, such as
  `{ nowMs: () => 10_000 }`; under the system clock those events are past
  retention and are dropped on record.

`activityFeed(events, filter)`, exported from `@hobo/ci-core`, reads journal
entries back as one entry per relay job: where it went (`runner`, `step`,
`machineId`), the outcome (`routed`, `waiting`, `none`, or `pending` when it
was asked and has no answer yet), one sentence saying why, and every step the
walk passed over in words, including steps the relay named that the order
leaves out. It is a pure projection, so a feed rebuilt from the stored journal
equals the one built from the same events as they happened. Like the journal,
it keeps a job's first answer when the answer is redelivered.

- Filters: `repository` (case ignored), `outcome`, `step` (the order step that
  took the job), `machineId` and `sinceMs`.
- Pages run newest first, 50 entries by default and at most 500. A page's
  `next` cursor is passed back as `after`; it holds its place when newer jobs
  arrive.
- `journalActivity(journal, accountId, filter)` reads one account's entries
  through the `RouteJournal` port, narrowed by repository only (a job asked
  before `sinceMs` and answered after it keeps its request time), and
  builds the page from at most `ACTIVITY_JOURNAL_READ_LIMIT` (20,000) of them.

## Machine registry

A connected machine is kept in a machine registry (ADR-0183). The rules are in
`src/runner-order/machine-registry.ts`; `@hobo/ci-core/runner-order/machine-registry-sqlite`
keeps them in the host's SQLite file (ADR-0135).

- A machine signs each advert with its machine identity key (Ed25519,
  `generateMachineIdentity` and `machineIdentityFromPem` in `@hobo/ci-core`), and the advert names that key. The key is pinned
  on first use (TOFU); no trusted-key set vouches for it. An advert for the same id under
  another key, or from another account, is refused and gives a
  `machine.taken_over` event; it stays refused until the owner removes the
  machine. The SQLite store refuses such a move inside its own write.
- The advert's account and owner (GitHub user id and login) must be the ones
  the sender authenticated as, and a renewal keeps the owner the machine
  connected with; otherwise it is refused as `wrong_account` or `wrong_owner`.
- An advert not renewed for 90 seconds is offline, and the walk passes the
  machine over. An advert dated ahead of the reader's clock is kept at the
  reader's clock.
- Pause and sharing are the owner's settings. A renewal from the machine never
  undoes them. A paused machine takes no new job; its running jobs finish.
- `machineCandidates` turns adverts into the walk's `MachineCandidate` values.
  Whether each owner can read the job's repository is an argument, so a machine
  shared with `anyone` still serves only repositories its owner can read.

`hobo ci machine status|pause|resume|share|remove` acts on one account's
machines. By default that is the SQLite file a local node keeps under
`HOBO_HOME` (`ci/machines.sqlite`, or `HOBO_CI_MACHINE_REGISTRY`), account
`local` unless `--account` or `HOBO_CI_ACCOUNT_ID` names one. Each change is
safe to repeat, and `--json` gives the result and the machine event as data.

## Limit readers and provider health

A runner order's two limits and its provider-health rule need measurements
from outside the walk (ADR-0183,
[`docs/ci/runner-order.md`](../../../../docs/ci/runner-order.md)).
These readers supply them. Each answers "unmeasured" rather than throwing when
it cannot read, so a missing measurement never blocks a step.

- **Minutes.** `GithubMinutesReader` in `@hobo/ci-gh-actions` reads an owner's
  Actions usage this month from GitHub's billing usage API
  (`/organizations/{org}/settings/billing/usage`, then the `/users/` form) and
  sets it against the compute the owner's plan includes. GitHub lists included
  compute in dollars per plan, so both sides are counted in minutes of the
  standard Linux runner at $0.006 a minute: Free 2,000, Pro and Team 3,000,
  Enterprise 50,000 (read from GitHub's Actions billing page on 2026-11-17).
  The burn over the last two hours comes from the relay's own job facts
  (`githubBilledMinutes`), because the billing API reports by day. A refused
  read, an unknown plan or a reply in another shape is unmeasured; only a 404
  moves on to the `/users/` form. One reading is reused for five minutes.
  Used minutes come from each item's gross amount, which overcounts an owner
  with public-repository CI: GitHub does not charge that usage against the
  plan, but a usage item carries no repository visibility and the included
  allowance is reported as the same discount, so it cannot be subtracted
  here. Such an owner reads closer to its limit than it is.
  `contracts/github-billing-usage.pact.json` in `@hobo/ci-gh-actions` holds
  the plan and usage reads, the 404 fallback and the 403 refusal, and a
  consumer test drives the reader through each of them.
- **Spend.** `LedgerSpendReader` sums this calendar month (UTC) per hosted
  provider: settled leases first, at what the ledger charged; then each
  finished job no settled lease covers, at its label's list rate for the
  minutes it ran (`listPriceOfJob`). A label with no list rate adds nothing.
- **List prices.** `HOSTED_LIST_PRICES` in `@hobo/ci-runner-catalog/runner-financial-catalog` gives every
  routable hosted provider a per-minute rate for each size the runner-order
  catalog routes to, with the vendor page, the day it was read and how long it
  holds. RunsOn has none: it charges a yearly licence and AWS bills the
  machines to the owner, which the entry records as its reason. These rates
  price spend only; they do not take part in runner balancing.
- **Provider health.** `SqliteProviderHealthStore`
  (`@hobo/ci-core/runner-order/provider-health-sqlite`) keeps one
  `ProviderHealthRecord` per runner type in a SQLite file, so a tripped type
  stays tripped across a restart. `feedProviderHealth` records a start when a
  runner took a job, or a miss when the job sat queued past ten minutes, for
  each hosted label the job asked for; each job counts once per label and
  outcome, so a redelivered webhook or a poller seeing the job again does not
  count twice. While a type is tripped, only the trial job's miss doubles the
  back-off: a miss of a job queued before the trial was let through was routed
  before the trip, so a burst of misses leaves the first back-off. A start or
  a miss older than the newest outcome or the trip is a late report (a poller
  backfill, a job list read newest first): it neither clears the record nor
  counts towards a trip, and the trip window runs from the earliest to the
  latest miss, whatever order they were reported in. Marking the outcome counted and writing the record are one
  SQLite transaction.
- **Command.** `hobo ci provider-health` lists the kept records with their
  state, misses and next trial; `hobo ci provider-health clear <provider>
  <label>` forgets one so the next job may use it. Listing reads the file
  read-only and never creates it. The file is `--db <path>`,
  else `HOBO_CI_PROVIDER_HEALTH_DB`, else
  `$HOBO_HOME/ci/serve/provider-health.sqlite`.

Wiring these into a relay's route facts is the relay answerer's work; until
then they are built and tested against the in-memory fakes and a stand-in
GitHub, not proven against a live account. Nothing in the relay calls them
yet, and no relay writes the provider-health file today. The wiring, in
`cli-serve-entry`'s `StoreRouteFacts`:

- open one `SqliteProviderHealthStore` at
  `$HOBO_HOME/ci/serve/provider-health.sqlite` (the path the command reads,
  or `HOBO_CI_PROVIDER_HEALTH_DB`), and let only that process write it.
  The command's listing opens the file read-only and creates nothing
  (`readProviderHealthRecords`); `clear` is the one sanctioned write from
  outside the relay, a single delete made through SQLite's own locking
  (busy timeout, WAL), so it never runs as a second writer alongside a
  transaction (ADR-0135);
- call `feedProviderHealth(store, jobFact, now)` from the `workflow_job`
  webhook handler and from the job poller, for every queued, started and
  completed job, and take `unhealthy` from `store.unhealthy(now)`;
- build `GithubMinutesReader` with the App's installation token, `plan`
  undefined (it is read), and `recentMinutes` summing `githubBilledMinutes`
  over the relay's finished job facts for the owner since the window start;
- build `LedgerSpendReader` from the ledger's settled leases and the same
  finished job facts.

## Alchemy Domain: `CiFleet` (`@hobo/iac-alchemy/domain/ci`)

`@hobo/iac-alchemy/domain/ci` models multi-tier CI runner balancing as an `@alchemy.run/domain` bounded context with branded Effect schemas (`StationId`, `RunnerPoolId`, `JobDispatchId`, `SlotId`, `NonNegativeMicros`, `PositiveConcurrency`, `PositiveMinutes`, `PositiveSeconds`, `PositiveAttempts`) and discriminated tagged-union states:

- **Aggregates**: `StationFleet` balances traffic across `local`, `hostinger`, `agent37`, `boat`, and `github` runner tiers by role, lowest utilization ratio, lowest cost per minute, and deterministic tier priority while enforcing station and payer budget ceilings (`BudgetCeilingExceeded`, `BudgetCeilingBelowExposure`); `JobDispatch` enforces immutable start-binding (`StartBindingConflict`) and queue expiry through typed command/event transitions.
- **Saga & External System**: `DispatchJob` executes multi-tier failover across tiers through the `RunnerBackend` `Domain.ExternalSystem` with compensation-safe slot release (`ReleaseBalancedSlot`) on provisioning or bind failures.
- **Views & API**: `StationCapacityView`, discriminated `RoutingAuditView` (`Unobserved | Queued | Bound | Completed | Failed | Expired`), and `CiFleetApi` expose materialized views and projections, snapshots, and read store queries alongside in-process and HTTP command dispatch.
- **Superseded persistence removed**: `PostgresStrictFleetStore` and its Testcontainers harness were removed from `fleet` in favor of the `CiFleet` domain model.

## Portable & Rivet Hosting (`@hobo/iac-alchemy/host/ci`)

`@hobo/iac-alchemy/host/ci` composes `CiFleet` onto portable runtime platforms outside `src/domain/`:

- **Rivet Durable Objects** (from `@hobo/iac-alchemy-rivet/host/ci`): `createCiFleetRivetLayer` hosts every `CiFleet` aggregate, view, policy, and saga instance on `@alchemy.run/domain/Rivet` (`DomainRivet.layerDurableObjects`) with per-actor SQLite event store and alarm scheduling.
- **RivetKit Lease Actor** (from `@hobo/iac-alchemy-rivet/host/ci`): `createCiStationLeaseRegistry` defines the `stationLease` RivetKit actor backed by embedded SQLite, live `leaseUpdated` event broadcasts, and scheduled lease expiry verified via `rivetkit/test` (`setupTest`).
- **Portable Hosts**: `createCiFleetInMemoryLayer` (`Domain.InMemory`) and `createCiFleetSqliteLayer` (`@hobo/data-eventstore-sqlite` `createSqliteDomainPlatform`) run identical command/event, snapshot, and materialized view behavior locally and over HTTP (`Domain.protocolHttp`).

## Effect Cluster Fleet Coordination (`@hobo/ci-core/cluster`)

`@hobo/ci-core/cluster` coordinates multi-tier runner fleets using `effect/cluster`:

- **`StationFleetCoordinator` Entity**: serializes allocation per station shard (`concurrency: 1`) with `ClusterSchema.Persisted` RPCs (`ConfigureBudget`, `RegisterPool`, `DispatchJob` keyed by `jobId`, `CompleteJob`, `ReapExpiredLeases`) and `StationSnapshot`.
- **`createFleetLeaseReaperSingleton` (`Singleton.make`)** and **`createFleetHealthSweepCron` (`ClusterCron.make`)**: run single-active lease reaping and non-overlapping scheduled fleet sweeps.

## Fleet store decisions

SQLite and PostgreSQL apply the same admission, assignment, claim and settlement rules from `src/fleet/fleet-decisions.ts`. Each store owns the transaction, read order, clock, fences and writes. The fleet store conformance suite exercises those boundaries on both engines when Testcontainers is enabled.

### Allocation consistency

Runner routing, reservations and catalog conversion share the
`@hobo/economics-pricing/allocation` implementation. The CI subpath is a
re-export. It keeps a single rounding rule across the free-minute estimate
and the persisted reservation. The [calculator](../../economics/calculator/README.md)
owns the Z3 projection and integer settlement proofs. Run `pnpm build` and
`pnpm verify` there. CI's protobuf, CUE and PACT checks cover the surrounding
lease contracts. A charge outside the safe JSON integer range fails closed.

## Review a repository build

Use `buildReviewedDelivery` from `@hobo/ci-core/reviewed-build` on the authenticated side of a GitHub App integration. Enroll the repository through the CI connection flow and read its installation ID, repository ID, branch allowlist and configuration revision from the configured fleet. Keep the reviewed branch policy, pipeline and measured builder bindings server-side. Bind the immutable workspace to the measured source digest. The event must come from the authenticated installation. Never let an event supply its own policy, account, workspace, cache or resolver.

Pass a resolver that reads the current branch tip and complete changed-path set from the installed App, checks out that immutable revision and independently measures the source tree, lock and settings. Return `complete: false` on truncation or uncertain evidence. The resolver runs before admission and again before return. Only a boolean `true` counts as complete. The reviewed-build tests exercise malformed verdicts from untyped resolvers before a lease starts and before handing off artifacts. Only consume artifacts when the result is verified. Recheck the branch tip as part of any subsequent release transaction. Reconfigure the branch to invalidate outstanding reviews, remove the connection to revoke it, or reconnect and review against the new configuration revision.

The scheduler only receives the selected current, compatible local, dedicated or hosted offer. Production hosts are refused. A verified cache entry comes from a completed lease in the same account, installation, repository, environment, branch, path scope, policy revision and builder context with identical source, lock, toolchain and pipeline digests. Received bytes are hashed again. The receipt measures returned artifact bytes, elapsed milliseconds and the coordinator process high-water RSS in KiB. Source upload and provider memory require separate provider telemetry.

Control records bind delivery, actor and commit before allocation. Replays and concurrent claims are ignored. Use a fresh dispatcher-authorized manual delivery after a failure or an interrupted claim. A manual delivery can reuse a completed matching artifact. The returned artifact digests are the delivery handoff. The operation accepts no public webhook HTTP request directly.

The pipeline, configuration and control records use the existing CI protobuf and CUE contracts. Run `test/reviewed-build.test.ts` to exercise a local workspace build with the connection fixture, duplicate admission, cache invalidation, revocation and refusals. Run TLC on `proofs/ReviewedBuild.tla` with its matching configuration for a two-revision model of claim, late completion and revocation. Its safety properties assume atomic claims and authoritative head observations. It does not verify provider authentication, remote timing or the implementation of the resolver.

For a manual dispatch, pass the verified GitHub run ID as `runId` and
`runAttempt: 1`. The manual claim is unique per installation, repository,
run and attempt. A second transport ID cannot replay the same dispatch.
Receipts retain the transport ID, actor, run, attempt and pipeline execution
ID. A new authorized dispatch after a failed or cancelled execution gets a
fresh execution ID under the same cache key. A successful retry becomes
the reusable result. A reserved, running or uncertain lease needs
reconciliation before any further execution for that key.

Run `z3 proofs/Dispatch.smt2` from this package. Three unsatisfiable
counterexamples and a satisfiable failure witness check transport-independent
claims and retry admission. The model assumes a partition of previous outcomes,
atomic control-record claims, distinct keys and verified run identities.
The scheduler tests exercise real failed, active, uncertain and successful
leases through the SQLite store.
