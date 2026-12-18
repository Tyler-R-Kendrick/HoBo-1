# `@hobo/cd-core/promotion` — promotion saga, gate, previews, Trails

Work package WP6
(C9, D2, D11, D12, I7, I13, I16; fleet and policy D20–D25).
`createPromotionService` implements the frozen `PromotionService &
PreviewEnvironments` ports (`src/ports.ts`). Promote means: carry the same
Freight, re-run Matching per target Camp, and apply the result as a Delta
through the gate. Bytes never change (I1); infrastructure may, and the
difference against the source Camp is the Delta's `infrastructure_diff`.

## The saga

One saga per promotion, defined with `@hobo/data-events` `defineSaga`, journaled on
`cd-promotion-<id>`. The forward path advances every target Camp as far as the
journal and the ports allow; the compensation path runs ON_FAILURE hooks and
rolls the environment group back. `tick` resumes any promotion from its
journal, so a crash anywhere resumes by re-reading facts.

`driverOnly: true` marks a promotion whose finalization belongs to one driver.
The journal stores the `hobo.cd/driver-only:` prefix without changing the
promotion id. Its initial request and generic ticks leave it pending;
`tick(ctx, { promotionId, allowDriverOnly: true })` advances only the owning
promotion, so a generic `tick` cannot bypass `AFTER_QUALIFIED` finalization.
Reusing the key with a different `driverOnly` value fails idempotency reuse.

| # | Step (per Camp) | Port | Recorded as |
|---|---|---|---|
| 1 | authorize (`promote`, `rail.promote`, `preview.create`) | `CdAuthorizer` | refusal, or `proposal=true` for proposal-only principals |
| 2 | refuse yanked/retired Freight (I13; checked again every step) | `FreightLedger.isUsable` | refusal / `env.PromoteRejected` |
| 3 | lineage (I16) unless an unexpired `freight.Approved` covers the target | `PipelineController.available` | `lineage-unsatisfied` / `shadow-required` |
| 3a | placed nodes (D21): the governed Camps are the recorded `placement.Decided` Camps (the fan-out's decision, else the node's latest), read through the optional `placed` dep (`placedCampsFrom`); targets outside them are refused, and an unresolvable decision fails closed, also for un-piped promotions | `PlacedCamps` | `promotion-target-outside-node` / `promotion-placement-unresolved` / `lineage-unsatisfied` |
| — | fan-out aggregate (D20) when `fanoutId` is set, before any Camp starts | `FanoutAggregateGate` | `fanout-budget-exceeded` |
| 4 | per-Camp queue: newest queued wins; a Camp past apply holds the queue | journal | `env.PromoteSuperseded` (older), open Delta rejected |
| 5–6 | resolve + open the Delta (`changes`, `infrastructure_diff`) | `SetResolver`, `DeltaLedger.open` | step `resolved` (Delta id) |
| 7 | gate: policy, compat, trust, residency, ownership conflicts, windows, shadow | `DeployGate` | step `gated` (`<effect> <decisionId>`), or `awaiting-window` |
| 8 | approval: proposals, `require-approval`, `approval_required` | `ApprovalPort`, `approve()` | steps `approval-requested`, `approved` |
| 9 | BEFORE_APPLY hooks | `HookRunner` | step `before-apply` |
| 10 | Trails `expand` when the Freight changes data shape | `TrailsMigrations` | step `expanded` (migration id) |
| 11 | apply: Set (sealed with the gate decision) or, for `RAIL`, `CampPolicy.bind` | `DeltaLedger.apply` / `CampPolicy` | step `applied` (Set id / binding) |
| 12 | progressive rollout (workloads only) | `RolloutOrchestrator` | steps `rollout`, `converged` |
| 13 | AFTER_CONVERGED hooks | `HookRunner` | step `after-converged` |
| 14 | verify and require PASS (I5) | `VerificationEngine` or `RolloutOrchestrator` | step `verification` for a fresh run |
| 15 | `freight.Qualified` → AFTER_QUALIFIED hooks → `env.Promoted` | `FreightLedger.qualify` | steps `qualified`, `after-qualified`; `env.Promoted` |
| 16 | Trails `contract` after `required_soak_ms` | `TrailsMigrations` | step `contracted` |

A completed 100% all-at-once rollout can supply the PASS for step 14 when
its promotion, Camp, Freight, applied Set and verification policy match.
The same Set must still be current and observed as converged, and the PASS
must be at most one verification window old. An AFTER_CONVERGED hook
requires a fresh run after the hook. Qualification records the evidence ID
in either case.

A port that throws is transient: nothing is decided, the step is retried on
the next tick, and `hobo.cd.promotion.step_error` counts it. A typed refusal
from a port fails the Camp. A failure before apply rejects; after apply it
fails and compensates (zero exposure through `RolloutOrchestrator.rollback`,
then a Delta to the predecessor Set through the same gate — D12, I7). In a
multi-Camp promotion (an environment group) every applied member is rolled
back and every other member is marked compensated.

### Rollback

`rollback({ campId })` zeroes exposure of any in-flight rollout, then opens a
`rollback` Delta to the predecessor Set (or `toSetId`), gates it (rollback is
allowed in windows unless a freeze forbids it), and applies it with origin
`SET_ORIGIN_ROLLBACK`; `env.PromoteRolledBack` records it on its own promotion
stream. It is refused past a completed Trails `contract`, naming the
compensating `expand`. For a Camp whose latest promotion was a Rail, rollback
calls `CampPolicy.restore` (the previous enforced digest).

### Previews

`createPreview` mints an ephemeral Camp `<source>--pv-<hash>` (planned and
gated with its source Camp's topology, labelled `hobo.cd/preview=true`),
records `env.Cloned` and promotes with intent `preview`. `expirePreviews`
applies a teardown Delta (intent `down`, `SET_ORIGIN_TEARDOWN`) through the
gate once the TTL passes and records `env.Expired`.

For a completed application release, pass a `ReleasePreviewHost` as
`previewHost` to `createPromotionService`. Use `releasePreviews.open(head, ctx)`
with the canonical
repository, pull request number, full revision and source Camp. The host
reviews the selected member and binds synthetic data, private or team access,
configuration, an approved domain and a finite TTL using
`previewConfigDigest`. Supply only owner-session references for secrets.
Forks cannot use them.

The service returns a URL after the provider proves that the revision is
ready. A newer ready revision retires its predecessor. An adopted
`existingId` stays under external ownership. Call
`releasePreviews.close(head, ctx)` for the exact revision on cancellation.
`expirePreviews` also runs the release sweep. Check
`releasePreviews.list()` for leases still closing, their outstanding
resource IDs, expiry and reserved budget. Keep authorization for the
reviewed `retire-preview` action available during cleanup.
`test/promotion/release-preview.test.ts` exercises races and restart
recovery using the provider boundary.

### Intents and subjects

`PromoteRequest.intent` selects the Delta intent and the Set origin: `promote`,
`config`, `topology`, `failover`, `depart`, `posture-remediate`, `up`,
`down`, `preview`, `drift-remediate`. Freight with subject `RAIL` writes the
binding (`INFORM` candidate or `ENFORCE`) through `CampPolicy.bind` instead of
a Set, and moves no traffic.

An `up` request may specify `deploymentMode`: `incremental` keeps previously
resolved resources omitted from the new declaration, while `complete` removes
them through the normal gate and reconciler. The request records the mode so
retries and restarts resolve the same desired state; an idempotency key cannot
be reused with another mode. Requests without a mode use the resolver's
default.

## Journal schema (`cd-promotion-<id>`)

| Event | Body |
|---|---|
| `env.PromoteRequested` | `PromotionRecord` (state `QUEUED`) |
| `saga.Started` | `@hobo/data-events` saga fact; `name` = `cd.promotion/<intent>` |
| `saga.StepEmitted` | `step` = `<campId>\|<step>`, `emittedType` = the step's handle |
| `env.Promoted` / `env.PromoteRejected` / `env.PromoteSuperseded` | `PromotionRecord` with `targetCampIds = [campId]` |
| `env.PromoteRolledBack` | `PromotionRecord` (state `ROLLED_BACK`) |
| `env.Cloned` / `env.Expired` | `PreviewEnvironmentRecord` |
| `saga.Compensated`, `saga.Completed` | `@hobo/data-events` saga facts |

Approval requests and decisions (from `approve()`, the A2H approver or the
webhook callback) are `saga.StepEmitted` facts on the same stream, scoped
`<campId>` or `<campId>/<stage>`. Ids are deterministic digests of the tenant
and idempotency key (`promo_`, `rollback_`, `preview_`), so a repeated command
returns the recorded promotion (I12). New promotion requests persist a
fingerprint in the `env.PromoteRequested` envelope metadata, binding the
Freight, targets, intent, deployment mode, pipeline, node, source Camp,
strategy, proposal flag, fan-out, and preview TTL. Target order is retained
because it is the saga's execution order. A different request is refused,
including when another writer wins the initial append. The store must preserve
event metadata and enforce atomic stream appends. Upgrade all
promotion workers before relying on this binding: older workers do not check
it. Historical records without the fingerprint are checked against their
available fields; a retry with an ambiguous inferred strategy or proposal may
be refused and needs a new key after the prior result is inspected. Preview
retries also compare their recorded inputs and return the persisted expiry.
This binding does not fence concurrent executions of the same request.
CUE constraints: [`data-models/promotion.cue`](../../data-models/promotion.cue).

The maintained verification skill executes five isolated implementation
mutations, four TLA+ mutations, and one induction mutation. Every weakened
guard must produce its expected counterexample before the baseline advances.

New rollbacks snapshot their inputs and claim a separate
`cd-rollback-claim-<rollback-id>` stream before effects. The claim binds the
Camp, reason, requested Set, and current Set; the result stores the request
fingerprint. Conflicting requests using the same key are refused. A second
durable claim binds a unique execution token to that request and Set. Only the
attempt that observes its own returned and stored token may start rollback
effects, including Rail restoration. An overlapping retry sees a conflict, or
returns the recorded result if it has finished. This requires an atomic,
durable event store that preserves claim metadata and unique tokens.

A claim whose result is unknown must be inspected and reconciled before new
work. A crash, lost acknowledgement, denied operation after the execution
claim, or result-append failure can leave such a claim even when no effect
occurred. An unfinished legacy claim predating execution fencing is also
refused; completed historical results are returned only when their binding
can be matched. A changed current Set is refused for reconciliation. The
rollback rechecks its base before preparing a Delta, and the desired-state
port must atomically enforce that base through apply. Different rollback keys,
other concurrent Camp changes, external provider behavior, and recovery of an
effect whose result was not recorded require separate coordination.

## Parse, don't validate

Inputs cross one boundary each and become parsed derived types the saga
never re-checks:

- `PromoteRequest` → a `PromotionRecord` (`env.PromoteRequested`) only after
  authorization, the usable-Freight check, lineage and the fan-out aggregate.
- Journal facts → `PromotionView` (`foldPromotion`): unreadable bodies and
  foreign saga scopes are skipped, never trusted; `parseStep` is the only
  reader of `<campId>|<step>`.
- Approval subjects → `ApprovalSubject` (`parseApprovalSubject`); a malformed
  subject is refused before any write.
- Ids are branded (`PromotionId`, `DeltaId`, `RolloutId`, `VerificationId`)
  and minted only by `ids.ts` or the owning port.
- Resolved sets → `sealResolved`: the pre-gate candidate becomes an applied
  set only with the gate decision that admitted it.

## Event architecture

- **Commands**: `promote`, `rollback`, `approve`, `createPreview`,
  `expirePreviews`, `tick`. Each appends past-tense **events** to the
  **event store** (`DurableEventStore`) with stream-head CAS and an
  idempotency key, so a repeated command dedupes.
- **Actor**: one saga per promotion (`defineSaga`), single-writer per
  `cd-promotion-<id>` stream by CAS; one in-flight promotion per Camp is
  enforced by the per-Camp queue, and the Camp's spec stream is written only
  through `DeltaLedger` (one writer per Camp, I4).
- **Projection / materialized view**: `foldPromotion` rebuilds each
  `PromotionView` from its stream; a catch-up index over `readAll` orders
  promotions for supersession and `list`. There is no separate **read store**
  and no **snapshot**: promotion streams are short (tens of facts), and the
  event store is the read store. A snapshot can be added behind `load`
  without changing a port.

## Adapters (`src/adapters/`)

| File | Implements | Notes |
|---|---|---|
| `planning.ts` | `SetResolver` | `@hobo/control-plane` `plan(declaration, config, registry)` — the `pureplan` path. Verifies the declaration digest equals the Freight's `declaration_hash` (fail closed). `down` = empty plan; `depart` keeps data ports (ORPHAN_DATA). `diffResolvedSets` is the rule `DeltaLedger.apply` checks. |
| `gatekeeper.ts` | `DeployGate`, `FanoutAggregateGate` | `evaluateGatekeeper` with the Camp's enforced Rail pack (binding, else Station Rail, else permissive default); can-deploy fails closed on unknown running versions; unverified provenance and stale trust evidence deny; residency over declared Yard regions; ownership conflicts (I22); windows passed through; candidate Rail evaluated in shadow and recorded through `ShadowRecorder` (D24). |
| `approval.ts` | `ApprovalPort` | A2H handoff (NotificationPort) decided by an authorized human; CloudEvents webhook approver with an HMAC-SHA256 signed callback; the decision records the authenticated caller principal, and the body's `approver` only as an `unverified-approver=` claim. Subjects `promotion:<id>/<scope>`. |
| `trails.ts` | `TrailsMigrations` | Bound to `@hobo/trails` `executeDataMigration` by composition; label `hobo.cd/data-migration`. |
| `hooks.ts` | `HookRunner`, `NotificationPort` | RUNBOOK → `RunbookExecutor` (`createRunbookExecutor` in `@hobo/cli`), SUITE → `VerifyPort`, NOTIFY → CloudEvents structured mode. NOTIFY is best-effort. Hook failures forward only codes declared by `HOOK_REASON` and the fail-closed unconfigured runbook/suite codes; unregistered codes are filtered. |

## Contracts and proofs

- PACT: [`test/promotion/promotion.pact.json`](../../test/promotion/promotion.pact.json)
  (pipelines, fan-out and operators → promotion; webhook approver; NOTIFY),
  verified by `promotion.pact.test.ts`.
- Protobuf: `PromotionRecord`, `PreviewEnvironmentRecord`, `ObligationRef`,
  `PromotionState` in `data-models/cd.proto` (frozen); CUE in
  `data-models/promotion.cue`, vetted against real bodies by `cue.test.ts`.
- Upcaster corpus: `PROMOTION_EVENT_CONTRACTS` pins the v1 bodies of every
  `env.*` event the saga appends;
  `test/promotion/fixtures/promotion-corpus-baseline.json` is append-only
  (`event-contracts.test.ts`).
- Promoted proofs: `can-deploy-compatibility-gate-contract` (`gate.test.ts`,
  "can-deploy (promoted proof)") and `champion-challenger-promotion-contract`
  (`promoted-proofs.test.ts`).

## Metrics (`TelemetrySink`)

| Metric | Kind | Attributes |
|---|---|---|
| `hobo.cd.promotion.requested` / `refused` | counter | intent, subject, proposal / reason |
| `hobo.cd.promotion.step` / `step_error` | counter | step, camp / error |
| `hobo.cd.promotion.promoted` / `failed` / `superseded` / `compensated` / `rolled_back` | counter | camp, reason |
| `hobo.cd.promotion.lead_time` | histogram (ms) | camp |
| `hobo.cd.preview.created` / `expired` | counter | source |
| `hobo.cd.gate.decided` / `shadow_diverged` | counter | camp, intent, effect, window |
| `hobo.cd.hook.run` | counter | kind, point, outcome |
| `hobo.cd.approval.requested` / `decided` | counter | approver, outcome |

A failing sink never fails a command.

## Runbook

| Symptom (reason code) | Meaning | Action |
|---|---|---|
| `promotion-placement-unresolved` | The node uses a `placement` and no recorded decision resolves its Camps (or no placement reader is composed). | Decide the placement for the node first; compose `placed: placedCampsFrom({ fanout, placement })`. |
| `lineage-unsatisfied` | The Freight is not available to the node (not qualified upstream or not soaked). | Promote it through the upstream node, wait for `required_soak_ms`, or record an expiring `freight.Approved` hotfix for the Camp (`FreightLedger.approve`, governed `freight.approve`). |
| `shadow-required` | A Rail is promoted to ENFORCE without a qualified INFORM node upstream. | Bind it in INFORM first and let posture verification qualify it. |
| `promotion-superseded` | Newer Freight was queued for the Camp before this one applied. | Nothing; the newest proceeds. |
| State `AWAITING_WINDOW` (`window-closed`) | A freeze is active; nothing applies (I17). | Wait for the window, or record a governed `window.Overridden`. |
| State `AWAITING_APPROVAL` | A proposal, a `require-approval` gate effect, or `approval_required`. | Approve through `PromotionService.approve` (the `deploy` verb surfaces it; a human or granted principal), answer the A2H handoff, or the webhook approver's callback. Unanswered requests expire after 24 h. |
| `promotion-gate-denied` | The gate denied; the following reasons name the gate (`policy`, `contracts`, `residency`, `trust`, `posture`). | Fix each named cause; for `unknown-running-versions` rebuild the Camp's running-contract snapshot. |
| `ownership-conflict` | A posture rule contradicts a Set-owned value and the Delta keeps it. | Change the declaration of the named resource, or retire the rule. |
| `fanout-budget-exceeded` | The fan-out's Camp count or summed cost quotes exceed the Rail/entitlement/Station budget. | Narrow the placement or raise the budget; nothing started. |
| `promotion-verification-failed` | Verification ended FAIL or INCONCLUSIVE; the Camp was rolled back. | Inspect the verification checks named in the promotion's reasons; promote fixed Freight. |
| `rollback-past-contract` | Trails already contracted the old data shape. | Run the compensating Trails `expand` named in the remediation, then roll back. |
| `rollback-no-predecessor` | The Camp has no earlier Set. | Exposure was zeroed; promote known-good Freight or tear down with `hobo down`. |
| `promotion-trails-unavailable` | The Freight names a migration but no Trails sequencer is composed. | Compose `createTrailsMigrations` (WP18 does this in `hobo serve cd`). |
| `promotion-delta-refused` / `delta-overlap` | Another Delta is open for the Camp. | Find it with `DesiredStateReader`; a promotion that died mid-flight is resumed by `tick`; reject an abandoned Delta. |
| `hobo.cd.promotion.step_error` rising | A port is throwing (transient). | Check the named dependency (orchestrator, verification, approval endpoint); promotions resume on recovery. |
| `approval-signature-invalid` (401 on the callback) | The callback token was not signed with the configured secret. | Check the approver uses the token it received; rotate the secret ref if leaked (old tokens then fail closed). |
| `preview-teardown-refused` | The gate refused a preview's teardown. | Fix the gate causes; `expirePreviews` retries each sweep. |

The [promotion verification skill](../../../../../../.agents/skills/verify-promotion-verification/)
checks these request bindings alongside verification and qualification. This
projection of the request-binding model is not a production trace. TLC
explored 28 states and 70 steps; 59 same-label steps are hidden.

```mermaid
stateDiagram-v2
  [*] --> WaitingForClaim
  WaitingForClaim --> RequestRecorded: claim or observe journal
  RequestRecorded --> MatchingRequest: check recorded identity
  RequestRecorded --> DifferentRequestRefused: check recorded identity
```

The rollback-retry model assumes the effect changes the current Set and the
check and effect are atomic. TLC explored five states and nine steps; five
same-label steps are hidden. The separate execution claim covers overlapping
attempts using one rollback key; the model below does not represent that claim.

```mermaid
stateDiagram-v2
  [*] --> NotClaimed
  NotClaimed --> Claimed: record original Set
  Claimed --> Reconcile: another change advances the Set
  Claimed --> ResultUncertain: apply rollback
  ResultUncertain --> ResultRecorded: record result
```

The execution-claim model considers two attempts using one rollback key,
including a lost or mismatched acknowledgement and an unfinished legacy
claim. Its atomic journal and distinct token assumptions are described in the
verification skill. TLC explored 74 states and 184 steps; this projection hides
158 same-label steps, including competing and forged responses.

```mermaid
stateDiagram-v2
  s0: Waiting for execution claim
  s1: Legacy claim requires reconciliation
  s2: Claim response lost and needs reconciliation
  s3: Claim response mismatched
  s4: Execution token recorded
  s5: Rollback effect started
  [*] --> s0
  [*] --> s1
  s0 --> s2: claim response lost
  s0 --> s3: mismatched response
  s0 --> s4: claim token
  s4 --> s5: start rollback effect
```

### Restarting between promotion hooks

The composed runner records a successful hook as a step on the promotion
stream before starting the next one. Each receipt is scoped to the tenant,
promotion, Camp, Freight, point, position and hook definition. A new runner
skips recorded steps without persisting their arguments or responses.

A host can receive the same call again if it completes an external operation
and the process stops before the journal write. Runbooks and notifications
receive an idempotencyKey in their arguments or body. Suite runners receive
it with the input. Use that key to deduplicate the external operation. Failed
steps have no success receipt. The normal failure and compensation policies
still apply and notification delivery remains best effort.

## Review a pull request

Handle authenticated branch, build, close and cancel notifications with
`reconcilePullRequest` from `@hobo/cd-core/promotion`. Feed it the PR number and
an optional completed build (commit and immutable Freight ID) or failed build.
Run a single controller for each PR and send a reconciliation after each status
change. The host must read the current PR from the trusted repository, even on
replay. Only a trusted open head with the recorded repository, full commit and
`refs/pull/<number>/head` may start. The response includes the commit, Freight,
absolute expiry, measured residual cost in micros, cleanup state and a URL only
after promotion and provider readiness.

Create a host with `createPreviewHost(store, provider, ctx)` and pass that same
host as `previewReservations` to `createPromotionService` for the existing CD
expiry sweep. Use a tenant-wide limit across all workers. The tenant journal
`cd-preview-budget-<hash>` folds `preview.Reserved` and `preview.Released` on
each operation. It retains prior allocations during replacement, refuses
conflicting ownership and holds the full quote until teardown confirmation.
An exhausted compare-and-append retry budget returns a conflict. Retry the
same notification after rereading the branch.

The provider owns a hard lifetime spend limit for each reservation and
must support idempotent operations keyed by Camp. Before provisioning,
`bindSynthetic` registers dedicated planning inputs under the allocated Camp.
Its environment is the first DNS label of the assigned hostname. Use only
synthetic data and credentials scoped to the assigned namespaces. The planner
rejects inheritance for these Camps. `publishIfCurrent` must atomically check
the live trusted head, lease, readiness and expiry and switch the route.
A replacement requires both explicit publication and independent observation
of a ready, published route before expiry. An inconsistent observation returns
`publication-unconfirmed`. Retry reconciliation with the same pull number.
The previous route remains allocated while the new publication is unconfirmed.
Malformed head or observation records fail parsing. Send JSON booleans for
trust and publication and a nonnegative safe integer for residual micros.
Only a positive authorization decision with proposal mode explicitly off can
control previews, and Freight attestation must return the boolean `true`.
`release` must return draining while any owned resources remain, even when a
route has already disappeared. The sweep retries expired residuals after a
restart. Reconcile a closed PR again if cleanup is outstanding.

## Release the reviewed version

Run `reviewArtifactRelease` first for staging, then for production. Supply a
single-artifact SHA-256 Freight and distinct preview, staging and production
Camps. Select an applied pipeline for the same Bindle using `pipeline`,
`stagingNode` and `productionNode`. Each target must belong to its own
canary node with at least one stage below 100 percent and explicit
verification checks. Revision readiness alone cannot verify a canary.
For example, use a probe with a 60 second interval and the default ramp.
The service checks lineage, traffic capability and suite availability
before admission. The driver requires a verified healthy predecessor at
the target.
The route observer must independently attest the active Set and digest,
measurement time and consecutive healthy samples. Return no evidence when
the route cannot be measured. Preview evidence stays valid through release.
The review lists environment differences and resource changes. Approval
through the configured human approver covers those differences, exact prior
Set, validated sources, compatibility decision, thresholds, deadline and
the selected canary node. The approval shows its name, stage percentages
and a digest of its configuration. Reapply the pipeline and request a fresh
review after changing a check, hook, stage or target.
An irreversible data change requires a separate restore decision.

Submit the same review to `deliverArtifactRelease` after approval. The driver
checks the live plan again and runs the existing driver-only canary saga.
Keep the wait function cancellable and the route observer bounded. The first
half of the wait budget is for the canary. The remainder allows rollback
through the ordinary gate to the exact predecessor and a fresh route check.
Retry with the identical review after a restart. Receipts report the approver
and a conservative exposure bound from promotion request to observation.
Only a measured healthy route counts as restored. A refused or unverified
rollback requires operator attention. An invalid canary yields
`unverified-canary`. A changed approval binding yields `unapproved-drift`.
If the configuration changes during the gate and the candidate is never
applied, the receipt reports `canary-not-applied`.

## Verification boundaries

`review.proto` and `review.cue` own reservations, policies and provider observations. The
generated TypeScript parsers reject malformed input before admission. The
promotion tests exercise journal replay, controller retries, isolation,
expiry, compensation and drift through the actual saga and synthetic ports.
These package-local calls introduce no HTTP or PACT interface.
Run TLC on `proofs/ReviewLifecycle.tla` with its sibling configuration. The
bounded model covers two owners, three revisions, a capacity of three, atomic
reservation and release, and a measured rollback step within three ticks.
It checks allocation bounds, readiness before publication, at most one active
route per owner and restoration to the prior route. Two valid canary
configurations and an unavailable configuration can replace one another
between approval and admission. The model checks that the applied choice
equals the approved choice and that both were valid. It assumes atomic host
publication and timely provider operations. It cannot attest external routing,
provider billing or concurrent changes outside the controller.

Run `z3 proofs/Portfolio.smt2` from the package root. The five unsatisfiable
counterexamples cover admission within a limit, a stale reservation after
another writer advances the sequence, credit only after confirmed release,
the allocation of time between measurement and restoration, and withholding
the prior route's budget until both publication and teardown are confirmed
during replacement. Only integer one represents affirmative publication
evidence in the model. The final satisfiable query witnesses admission using
reclaimed capacity. Use a wait budget of at least two milliseconds and
representable timestamps. The time proof assumes bounded observation and
rollback operations. It cannot promise that a deployment will meet either
time limit.

The provider must return `draining` until it has reclaimed all owned resources
and permanently fenced every pending `bindSynthetic` for that Camp. Before
returning `released`, persist a Camp tombstone that survives provider restarts
and rejects all late writes, including work already in flight. A compensating
call after the ledger closes cannot guarantee cleanup of a late binding.
The ledger rechecks ownership after binding and requests cleanup of late
results. During replacement the controller retires the displaced published
routes independently of the new lifetime.

The release driver reads the exact applied Set ID from the promotion journal
and requires that Set, tenant, Camp, plan hash, predecessor and Freight.
Rollback authorization and claim both bind the expected current Set.
A different promotion using the same artifact is left untouched.
