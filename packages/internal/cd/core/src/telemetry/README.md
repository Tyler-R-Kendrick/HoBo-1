# `@hobo/cd-core/telemetry` — DORA, CI/CD semconv, fleet metrics, OTLP export

Owner: WP19 (ADR-0182: C13, D17). Export: `@hobo/cd-core/telemetry`.

## What is here

| File | Role |
|---|---|
| `STANDARDS.lock.json` | Pinned OpenTelemetry semantic-conventions release (**v1.41.0**, R8). `semconv.ts` and the test registry snapshot must name the same version. |
| `semconv.ts` | Attribute keys (`cicd.pipeline.*`, `cicd.pipeline.run.*`, `cicd.pipeline.task.*`, `cicd.pipeline.result`, `deployment.environment.name`, `hobo.freight.id`, `hobo.camp.id`, …), metric names (`cicd.*`, `hobo.cd.*`). Wire contract. |
| `spans.ts` | Promotion → spans: a pipeline run `RUN <pipeline>` (SERVER) and one task run `promote <campId>` (INTERNAL, type `deploy`) per target Camp. Plus `cicd.pipeline.run.duration` / `.errors`. |
| `dora.ts` | DORA four keys and reconcile lag: the pure definitions plus the journal projection. |
| `fleet.ts` | `hobo.cd.fanout.camps{state}`, `hobo.cd.failover.count{state}`, `hobo.cd.compliance.noncompliant_ratio`, `hobo.cd.policy.shadow_divergence`, `hobo.cd.camp.condition`, `hobo.cd.camp.taint`. |
| `otlp.ts` | OTLP/HTTP JSON encoding (`ExportTraceServiceRequest`, `ExportMetricsServiceRequest`). |
| `sink.ts` | `createTelemetrySink`: OTLP/HTTP JSON exporter over `HttpTransport`. No SDK. |
| `telemetry.ts` | `createCdTelemetry`: `dora`, `reconcileLagMs`, `health`, `collect`, `export`. |
| `alerts.ts` | `CD_ALERT_RULES` and `CD_SLOS` (vendor-neutral data; WP21 documents them). |

## Architecture

- **Projection over the event store.** `createDoraProjection` is a
  materialized view: it reads `readAll({ tenant, after: cursor })`, so each
  refresh reads only new events. The cursor is the view's snapshot; the
  in-memory facts are its read store. It folds `freight.Recorded`,
  `env.Promoted`, `env.PromoteRolledBack`, `set.Created` and
  `deployment.Converged` events. Bodies are parsed with the generated
  protobuf schemas (`fromJson`, unknown fields ignored); a body that does not
  parse is skipped, never trusted (parse, don't validate: the derived
  `DoraFacts` type only exists after parsing).
- **Queries are commands-free.** Projection reads cannot append events or change delivery.
- **Deterministic (I8).** Decisions use the injected `now`. Span ids are
  hashes of the promotion id; timestamps are recorded event times. A replay
  yields byte-identical spans.
- **Fleet metrics read the frozen ports** (`FanoutController.list`,
  `FailoverController.list`, `CampInventory.list`, `PostureService.compliance`,
  `CampPolicy.binding`, `PostureSeriesReader.shadowDivergence`), not other
  owners' stream bodies. Every builder emits a full gauge set (zeros
  included), so an emptied state is visible.

## Incident recovery and follow-up

Bind `createIncidentRecovery` to the original release monitor, alert binding
and incident digest. Use opaque owner, repository and policy digests. The
host must authenticate the caller, authorize every operation and resolve
evidence against that exact scope. Resolve an action from its verified
policy decision and receipt. Resolve an independent verification only
after the regression check passes for the same receipt and recovered
window digest. Supply distinct authenticated actor digests.

Feed one aligned positive-traffic sample per minute before and after
detection. Use a monotone clock. Accept observations within 30 seconds.
Record an alert for each distinct breach reference. A sustained recovery
requires five consecutive intervals within the service threshold and
the allowed drift from the mean of five healthy pre-incident intervals.
Missing baseline data blocks recovery. A stale source, new action,
recurrence or direct human reopen invalidates a closure recommendation.
Improvement is the signed difference between the worst alert and recovered
mean in metric units, with positive values indicating improvement. It
does not establish causality.

Only explicit record, reopen and proposal commands append incident facts.
`postmortem` reads the journal without repeating release or issue actions.
Protect the audit envelope containing the caller identity. The report
uses hashes for run and release labels. Use the authorized release index
to resolve them. The regression proposal requires a private repository
in the same tenant and current issue permission. Recheck these controls
and obtain separate publication approval in the issue adapter. Reconcile
by the stable incident marker before sending. Related alerts and human
reopens reuse that marker. This module never publishes or closes an issue.

## DORA definitions

Window `(now − windowMs, now]`, optionally filtered by Camp.

- **Deployment**: an `env.Promoted` for a Bindle (Rail promotions excluded).
- **Deployment frequency**: deployments per day in the window.
- **Lead time** (p50): `env.Promoted` time − the Freight's `freight.Recorded`.
- **Change failure rate**: deployments followed on the same Camp, before
  its next deployment, by an `env.PromoteRolledBack`, ÷ deployments.
- **Time to restore** (p50): rollback time − failed deployment time.
- p50 is the nearest-rank median; empty samples are 0 (never NaN).

Reconcile lag: from the latest `set.Created` for a Camp to the first
`deployment.Converged` of that Set, or to `now` while pending.

## Exporter

- POST `<endpoint>/v1/traces` and `/v1/metrics`, `Content-Type:
  application/json`, default endpoint `http://localhost:4318`, timeout 10 s.
- Batches of ≤ 512 items per request.
- Retries 429/502/503/504 and transport errors: backoff 1 s × 2ⁿ capped at
  30 s, honouring `Retry-After` (capped), up to 5 attempts. No jitter.
- Non-retryable statuses fail at once. Partial success is surfaced.

### Failure modes (`TELEMETRY_FAILURES`)

| Code | Meaning | Remediation |
|---|---|---|
| `otlp-endpoint-invalid` | Endpoint not an absolute http(s) URL, or has a query/fragment/credentials. | Fix configuration; credentials go in `headers`. |
| `otlp-rejected` | Non-retryable status (400, 401, 403, 404, …). Batch dropped. | Check collector auth and the OTLP/HTTP JSON receiver. |
| `otlp-retries-exhausted` | Collector unavailable for every attempt. Batch dropped. | Check collector health and capacity. |
| `otlp-partial-success` | Collector rejected some items. | Read the collector's message (attribute limits, invalid values). |
| `telemetry-tenant-mismatch` | Query for another tenant. | Use that tenant's telemetry. |

Telemetry is advisory: every CD module swallows sink errors, so an outage
never fails a delivery command. Advisory emitters return promises that fulfill
after sink failures are contained, so callers can await emission without
handling exporter errors. `stats()` and `health()` make an outage visible.

## Metrics emitted

DORA gauges `hobo.cd.dora.{deployment_frequency, lead_time, change_failure_rate, time_to_restore}`
(window attribute `hobo.cd.dora.window`), `hobo.cd.reconcile.lag{hobo.camp.id}` (s),
fleet and policy gauges above, `hobo.cd.telemetry.export_failures`,
`cicd.pipeline.run.duration` and `cicd.pipeline.run.errors`.
Authorization metrics (`hobo.cd.authz.*`) are named here and emitted by
`@hobo/cd-core/authz`.

## Alert rules and SLOs

`CD_ALERT_RULES` (thresholds from `CD_DEFAULTS` and R12/R13):
`CdReconcileLagHigh`, `CdChangeFailureRateHigh`, `CdFanoutFailuresPresent`,
`CdFailoverInProgress`, `CdInformNoncompliantRatioHigh`, `CdShadowDivergence`,
`CdCampUnreachable`, `CdCredentialExpiring`, `CdAuthorizationUnrecorded`,
`CdTelemetryExportFailing`, `CdPipelineRunErrors`. `CD_SLOS`:
`reconcile-convergence` 99 %, `promotion-success` 95 %,
`authorization-recorded` 99.9 %, `telemetry-export` 99 %.

### Release objectives and multi-window burn

The service owner chooses the per-minute threshold. The environment's
on-call SRE owns the objective, severity, destination, maintenance schedule
and noise review. The following 28-day objectives in `CD_SLOS` are starting
points. Apply them only after validating the local signal aggregation.

| Objective | Good minute | Target |
| --- | --- | --- |
| `release-availability` | Infrastructure probe success at least 99.9% | 99.9% |
| `release-errors` | Failed requests at most 1% | 99% |
| `release-latency` | Application p95 at most 500 ms | 99% |
| `release-saturation` | Resource use at most 90% | 99% |
| `reconcile-convergence` | Reconciliation lag within the unreachable threshold | 99% |
| `collection-freshness` | Independent observer sees complete paired telemetry no older than 90 seconds | 99.9% |

To enable burn detection for a release error watch, use `limit: 0.01` and
`burn: { objective: 0.99, multiple: 14.4, shortMinutes: 5, longMinutes: 60 }`.
Without `burn` the existing two-latest and three-of-five rule applies.
Each paired minute over the threshold consumes one bad minute regardless
of request volume. For success metrics, a minute below the threshold is bad.
Both windows must have a bad fraction strictly above
`multiple × (1 − objective)`, with at least two bad short-window minutes
and three bad long-window minutes. This example needs at least two and
nine respectively. Use whole minutes, a short window of at least two,
a strictly longer window of 5–1440 minutes and a multiple above one that
keeps the required fraction below one.

Begin evaluation after five paired minutes and continue every minute.
Warm-up stays pending until the long window fills. Missing pairs, zero
traffic or evaluation gaps longer than the five-minute comparison history
reset the window and signal missing coverage. Recovery requires a complete
window, five clean paired minutes and a short-window rate within budget.
Maintenance suppresses delivery while counting observations. Route missing
coverage separately even after escalation. Keep durable receiver
deduplication across process restarts.

For an illustrative two-minute and five-minute policy at 99% and 20×,
independent 1% per-minute false exceedances yield
`0.01² × (1 − 0.99³)` per eligible window, about 0.128 flagged windows per
30 days before deduplication. Correlation and missing coverage invalidate
this estimate. Replay representative traffic and track false alerts per
environment before paging. From a separate scheduler, check the latest
evaluation time, last complete pair, export failures and receiver
acknowledgments. Alert on a missed tick, stale pair or rejected delivery.
Run a periodic synthetic alert through the receiver with inference off.

## Runbook

- **`CdTelemetryExportFailing` / `health().checks.exporter.ok = false`.**
  Read `sink.stats().lastError.code`. `otlp-rejected` with 401/403: rotate the
  collector credential in the composed `headers`. `otlp-retries-exhausted`:
  the collector is down or saturated; delivery continues, telemetry is
  dropped (not buffered) until it recovers.
- **`CdReconcileLagHigh`.** Check the Camp's `camp.condition` gauges:
  `reachable=false` means the agent stopped polling (see the feed runbook);
  `leased=false` means no reconciler holds the Camp lease. If both are true,
  inspect `deployment.ReconcileBlocked` on `cd-camp-status-<camp>`.
- **`CdChangeFailureRateHigh`.** Query `dora({ windowMs, campIds })` per
  Camp to find where rollbacks cluster; inspect the verification results
  of the rolled-back promotions.
- **`CdFanoutFailuresPresent` / fan-out halted.** The fan-out halts at its
  failure budget (I20); resume or roll back with `fanout.resume` /
  `fanout.rollback` (both authorized).
- **`CdFailoverInProgress`.** A governed failover is still replacing after the
  grace period; check the replacement Camp's verification. The source is
  kept until the replacement qualifies (I21).
- **`CdInformNoncompliantRatioHigh` / `CdShadowDivergence`.** The candidate
  Rail will not qualify under R12. Identify the failing controls in the verification results, fix the Rail or acknowledge the expected
  divergence in its node's `VerificationSpec`.
- **`CdCredentialExpiring`.** An agent's SVID is not refreshing; check the
  agent's clock and its reach to the Station feed.
- **`health().checks.journal.ok = false`.** The event store is unreadable;
  DORA and lag queries throw until it recovers. Check store health.
- **Upgrading semantic conventions.** Bump `STANDARDS.lock.json` and
  `SEMCONV`, regenerate `test/telemetry/semconv-registry.ts` from the new
  tag, and keep the golden tests green.

### Verify collector acknowledgements

Use an OTLP/HTTP JSON receiver returning HTTP 200 and an export response
object. A full acknowledgement can be `{}`. For a partial acknowledgement
send a nonnegative integer or decimal integer string in
`partialSuccess.rejectedSpans` for traces or
`partialSuccess.rejectedDataPoints` for metrics. The sink subtracts those
items from the exported count and records them as dropped. It never replays
partially accepted batches. A malformed response, a count over the batch
size or a rejection count for the other signal leaves delivery unconfirmed.
The sink counts that batch as dropped and reports `otlp-rejected`. Check
receiver logs before resending anything. Collector diagnostics stay local.

### Opt in to local release observations

Construct one `createReleaseMonitor` per authorized service, target and
signal in a trusted collector. Resolve placement and both release identities
from the deployment ledger. Bind each producer to its own cohort callback.
Keep the factory and callbacks private. Expose only the authenticated read
operation to an incident investigator.

```ts
const monitor = createReleaseMonitor({
  tenant: ctx.tenant, project, service, environment, deployment,
  layer: "application", metric: "errors", exporter,
});
const condition = await monitor.candidate({
  atMs: minuteEnd, traffic: requests, value: errors / requests,
  unit: "1", attributes: {},
}, ctx);
const evidence = monitor.compare(ctx);
```

Feed the baseline from its own trusted probe. For infrastructure use
`infrastructure/health` with the fraction of successful checks. For control
use `control/reconciliation` with elapsed seconds. Latency, network and
reconciliation use seconds, other signals use fractions in [0, 1]. Traffic
counts requests or attempts in the preceding UTC minute. Deliver the actual
bucket end within 30 seconds after close. Never substitute the query clock.
Five consecutive completed buckets on both sides are required. An observed
result contains paired measurements, with no judgment about health.

Correlation v1 keeps resource identity outside metric labels. Configure the
collector to disable promotion of resource fields into labels. Use the tenant,
project, region, Camp, revision and cohort together to scope a lookup, then
follow the promotion trace and Camp span IDs within that scope. Never use a
trace ID alone as authorization. Without a deployment, register only the
candidate callback for basic service metrics. Release attribution stays unknown.

For optional export, inject a registered HTTPS endpoint, tenant-scoped headers
resolved from a credential reference, and a TLS-verifying transport that
allows only the registered route and rejects redirects. Never accept these
options from a probe or agent. Budget per monitor is ten retained values,
two requests per minute total, one in flight per cohort, five seconds per
request and a 1 MiB response limit. Observe the returned export condition
separately from local coverage. Busy, refused, unavailable and partially
rejected exports are dropped without retry. Omit the exporter to disable
network traffic. Detach callbacks and discard the monitor to stop collection
or rotate a target, revision or credential.

The fixture in `test/telemetry/observations.test.ts` uses an in-process OTLP
receiver. This collector does not perform external provider discovery or
query Prometheus, CloudWatch, New Relic, Datadog or HTTP JSON directly.
Untimestamped metering and posture query results cannot establish coverage.

### Investigate a candidate and watch a release

Use `createReleaseInvestigation(options, subject, dependency)` for an
ephemeral, in-process candidate trace and log index. Feed authenticated
spans and log events via their separate service callbacks. The index
discards all free text and attribute values. Only trace and span identifiers,
timings, severity and registered service names survive. It retains 256
events per registration for up to 15 minutes of query history. Expired
events are pruned on access. Call `clear()` on revocation. A five-minute
search returns up to 16 records, ordered by local sequence. Use the last
sequence as the exclusive offset on that same authorized reader. Sampling
and eviction mean an empty page cannot prove absence of errors.

Use `createReleaseWatch(options, policy)` in the deterministic collector.
Feed the two cohort callbacks as above. Call `evaluate(ctx)` each minute
after collection. The environment owner supplies the threshold, maintenance
calendar, initial severity and a bounded notification receiver. A health,
routing, dependency, business or deployment success fraction has a lower
bound. Other signals have upper bounds. Breaches require both of the last
two intervals and three of the last five. One noisy sample cannot trigger
a breach. Missing coverage raises a separate alert. A continuing alert
escalates after five minutes. Recovery requires five clean minutes.
Maintenance suppresses delivery. A failed delivery is eligible for retry
on the next tick. Resetting a process also resets deduplication.

The watch exposes `health` for the MCP `monitoring-health` projection.
Register this read function alone for the authorized tenant, subject,
working directory and Camp. Readers receive at most 25 of the last 60
evaluations per page. Each has a digest of the scoped decision inputs.
Monitor the last evaluation timestamp independently to detect a stopped
collector. Measure noise against historical service traffic before routing
pages. No production false-positive rate has been established.

### Run an independent availability check

The environment's on-call team owns the target, threshold, maintenance
window and receiver. Register two distinct deployment-specific HTTPS
health URLs supporting HEAD, an exact host and path allowlist, and a
transport that enforces timeouts and refuses redirects. Construct
`createAvailabilityProbe(options, policy, route)` at the trusted target.
Pass only its health reader to MCP. Keep endpoints, notification routing
and collector credentials out of reasoning inputs.

Call `tick(ctx)` once near the start of each UTC minute. Allow five
seconds for the probes and another five for optional OTLP export, within
the 30-second sample window. Both probes run concurrently. A 2xx counts
as one success and a 5xx as one failure. Other responses and transport
errors leave gaps. The service threshold applies to each one-probe bucket.
Route missing coverage separately and suppress notifications for the
first four buckets only during an explicit warm-up window. A successful
test of the route alone cannot establish application health. Track tick
age and export and delivery outcomes externally, even during maintenance.
To roll back, stop scheduling ticks and withdraw the route and credentials.

The loopback receiver test in `test/telemetry/observations.test.ts` runs
without model access. It maps registered test origins to an ephemeral HTTP
socket and verifies OTLP and notifications. It does not verify production
TLS, on-call delivery or real traffic thresholds.

### Resume durable dispatch

For replacement workers pass `{ store, actor, queueName }` in place of
`enqueueOnce`. Use one tenant-scoped queue with atomic event and queue
commits and stream head support. The service identity needs append access
to the bound observer stream and enqueue access to that queue. A worker
must authorize the binding before consuming a queue item and deduplicate
its key before requesting inference. No endpoint credentials are queued.

Start each dispatch with `after: 0`. The journal controls progress.
Each commit advances the cursor, retains any open incident and consecutive
recovery count, and queues up to the requested transition limit. Retry a
conflict or lost acknowledgement by starting another dispatch. Schedule
bindings round-robin. A discontinuity in observed minutes escalates a gap
on the next evaluation. Missing history cannot reconstruct unseen
transitions. The MCP read methods still project only the retained window.

Stop ticks, abort pending reads, drain committed effects and apply the
environment's retention policy to its journal before removing the binding.

### Dispatch SRE work independently

Run `createIncidentDispatcher` on the target beside its SQLite journal.
Use one private observer queue per deployment binding. Register the
authenticated tenant, expected binding, queue name, on-call outbox
destination and scoped `reviewOnce` adapter from trusted configuration.
Only the matching observer may publish to that queue. Digests correlate
evidence and do not authenticate the writer. Keep the enrolled deployment
agent and its credentials separate.

A scheduler calls `dispatch(signal)` when work is pending. Each call leases
one item per target for up to eight targets, advancing round-robin across
at most 128 registered targets. An empty queue never triggers reasoning.
For more than eight targets the scheduler sorts queues by name and uses
one SQLite actor lease per registration set as a durable turn counter.
The key and holder are digests. The reservation increments the counter
and releases the lease before reading any queue. Keep that row across
worker replacements. A change to queue membership, tenant or binding
starts a new rotation. Retire the old counter with the registration set.

Custom journals for more than eight targets must implement
`acquireActorLease` and `releaseActorLease` with atomic, consecutive,
positive fence tokens that survive release. Retry a failed reservation
after one second. A crash during reservation can delay the next turn
by that lease interval. Work in an unclaimed batch stays queued until
the next rotation. Queue leases and their authority remain independent.

Use one active scheduler per registration set with a unique lease ID
and increasing lease fence. Replacement workers may reclaim unfinished
leases after 30 seconds. The journal records the result before queue
acknowledgement. A crash after external acceptance but before commit
can retry, so the adapter must honor the supplied idempotency key and
stop when its signal aborts.

The five-minute cooldown groups a repeated transition by tenant,
deployment, incident and suspected layer. A new incident bypasses
cooldown. An ambiguous signal, missing provider, rejection or ten-second
deadline routes redacted evidence to the on-call outbox in the same
commit. Invalid queue input goes to quarantine with a digest only.
Operate and monitor an outbox sender independently of inference. Retry
delivery with its idempotency key. An outbox receipt proves local
persistence only.

Stop the producer before retiring a deployment. Call `retire(binding)`
to persist withdrawal and cancel the local review. Close other workers
and drain committed pages before deleting queues under the retention
policy. Use `close()` alone for a rolling worker replacement.

### Replay incident transitions

Construct `createReleaseObserver(application, infrastructure, control, enqueueOnce)`
from three watches sharing tenant, target, release pair, subject and working
directory. Supply error fraction, infrastructure success fraction and
reconciliation duration in that order. Bind the read methods as follows.

| MCP source | Injected read |
|---|---|
| `monitoring-health` | `application.health` |
| `monitoring-incidents` | `observer.incidents` |
| `monitoring-releases` | `observer.releases` |

Do not expose `dispatch` as an MCP read. Call it after all three collectors
have evaluated the same closed bucket. Store its returned sequence only
after the queue acknowledges delivery. The queue must deduplicate the event
key durably before requesting analysis. Retry from the last acknowledged
sequence on failure. One worker reads at most three pages per signal per
invocation. The in-memory watches have a 60-evaluation recovery horizon.
For restart recovery, inject authorized readers over the same retained
history. Reconcile older outages against the incident journal before
resuming. An empty history supplies no proof of health.

Signals are correlations. Concurrent breaches and gaps call for human
escalation. Five consecutive joint clean evaluations after the rolling
thresholds have cleared request recovery verification. A regression check
is a proposal only. Require a responder to verify recovery on the running
release and authorize the CI destination before publication.

## Incident diagnosis

Bind `createIncidentDiagnosis` to the trusted candidate release, incident ID,
owner and authenticated subject. The host supplies the complete evidence list
for that incident, never a model-selected subset. Its resolver must authorize
each digest for the exact scope and subject before returning a normalized
observation. Return undefined to deny access and throw on source outage.
Raw messages, credentials and unrecognized conditions stay out of the report.

The host may submit up to 64 references over five minutes. Two independent
sources observed within the last 30 seconds after deployment can suggest
one read-only check. The timeline retains contrary evidence. Missing,
conflicting or stale readings escalate to the incident owner. Stop on the
first denied or missing sample or after one minute and page the owner.
This advisory path cannot change traffic or invoke a deployment.
