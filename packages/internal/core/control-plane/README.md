# @hobo/control-plane — the Yard control-plane kernel + Planner

Production package for **S2-01** (Yard kernel) and **S2-02** (Planner + Matching).

A coherent vertical: a **Deploy command** becomes past-tense **events**, the pure
**Planner** resolves them to a content-addressed `DeploymentPlan` DAG, and a
**materialized view** (projection) reconstructs deployment state from the log.

## Persistent local volumes

Use `openVolumeStore(absolutePath, authorizedTenant)` from `@hobo/control-plane/recovery` for an operator-owned SQLite blob partition on a private disk. Install the filesystem provider at the composition root. Use the authenticated tenant and a trusted local path. Keep the partition outside the replaceable workload directory. SQLite serializes owner changes and data access on a single machine. Do not place it on network storage.

Call `allocate` with a stable ID, origin, region, exclusive or read-only access, backup policy ID and monthly cost in millionths of a dollar (null if unknown). Repeating the same request recovers an interrupted allocation. `mount` requires the latest retained revision and persistent compute in the same region. Pass the resulting revision and workload to `read` and `write`. Every pause, resume or detach changes the revision and fences older leases. Replace by detaching then mounting on the new workload. Teardown retains bytes and charges. Inspect `inventory()` for ongoing cost and required backup policies. This local adapter tracks adopted partitions without claiming authority over the external source.

To delete a created partition, detach first, display `previewRemoval(id)` to an authorized owner, then pass the separately confirmed digest to `remove(id, confirmation)`. Compare the returned tenant inventory with the retained resources. The ID is retired permanently. This verifies logical removal, with physical erasure and existing backup retention governed separately. Close the store after use. The application-level SQLite restriction is independent of OS disk isolation.

The package typecheck and `test/volume.test.ts` exercise the SQLite port and competing connections. The private tables enforce uniqueness, foreign keys and lifecycle checks without introducing a provider wire format.

Commercial provider pricing catalogs use `pricingCatalogHashFromCommercialRefs` in
`src/commercial-pricing.ts` (sorted product-ref digest) without altering resource
definition `catalogHashOf`.

Each `match.Decided` records the winning definition, ordered ranking, and the inputs
to its audit trail. `catalogContentHash` and `rejectedCandidates` identify the catalog
snapshot and give each excluded definition's ID and reason.

An SDK `b.bucket()` is collected as data with an object-storage paradigm. The
planner lowers it to the durable `objectStore` capability, so provider-owned
bucket implementations can satisfy it without an app selecting a provider.
SDK key-value, queue and topic declarations likewise keep their distinct
capabilities without inventing consistency or message-delivery guarantees.

SDK `b.secret().allow(...)` declarations lower to `secretRef` and preserve
their requested `access` and `put` operations as required capabilities. A
read-only provider cannot satisfy a write request. The SDK/CLI planner tests
cover collection and selection; provider authorization and realization still
require the provider's own conformance and contract evidence.

Before apply or destroy, the resource actor records a fresh operation generation
and the exact program and desired-spec hashes in the deployment stream. It
passes that generation through the generic IaC program to the executor and
only reuses it on crash recovery when the trusted host verifies that the exact
generation cannot overlap or duplicate a prior effect. A changed
in-flight operation, or one without that guarantee, enters reconciliation. A
trusted route issuer must bind the generation to its tenant,
deployment, resource and action, and fence prior uncertain effects before
authorizing a successor.
Destroy records its own generation, distinct from the preceding apply, so a
replayed apply authorization cannot identify the destroy operation.
Deployment transitions use the same stream CAS as resource starts. An active
transition prevents new applies and permits destroys only for its recorded
resource IDs. Unresolved work blocks convergence, and rollback cannot overtake
a pending apply.
The resume verifier is a trusted host boundary: a point-in-time status check
alone is insufficient unless credentials or the provider enforce that fence
through the resumed operation.

An IaC provider can mark an error `requiresReconciliation` when a financial
claim or provider operation may have taken effect. The executor records the
operation and any reservation ID. The resource actor persists
`ReconciliationRequired`; the orchestrator returns `needs-human` without
retrying or compensating, including after replay. The deployment view exposes
the affected resources and reservations, and drift remains unknown until the
outcome is reconciled.
That guard also follows resources removed from a later deployment plan.
Nonterminal resource and deployment events cannot clear an unresolved outcome
from the actor, deployment view, or topology view during replay.
An unclassified error after the executor invokes apply or destroy is also
uncertain. A retryable pre-effect denial must carry both
`requiresReconciliation: false` and `executionOutcome: "not-started"`;
the host must only inject providers that can substantiate that assertion.

`resolveResourceReconciliation` records an operator's verified outcome against
the exact uncertain event. The host authorizes the operator and supplies separate trusted verifiers for
provider outcome and financial disposition. One verified recovery fact records
the terminal apply, destroy, or no-effect outcome; unrelated delayed resource
facts cannot clear an uncertainty. A no-effect resolution requires the
reservation to be settled or released, or independently verified as absent.
It restores the last verified resource state and its outputs and spec; if no
prior state is recorded, the host must independently verify an absence claim.
Recovery itself never releases or settles funds. The event includes the
verification references, reservation, and a digest of the complete claim;
matching retries are idempotent and conflicting evidence is rejected.
`resource.Reconciled` is a host-owned fact: the event store must restrict its
writers to trusted control-plane code. An unauthenticated generic event writer
must not be allowed to append recovery facts directly.

## Budget-aware hosting placement

`plan(bindle, { deploymentId, objective: "maximize-credits", hostingBudget }, registry)`
consumes pinned `HostingPlanningInput` evidence from `data-models/hosting_planning.proto`.
It normalizes declared billing units against bounded usage and an explicit horizon,
then filters unaffordable offers before the existing deterministic matcher ranks them.
Expected cost ranks offers; conservative exposure, including fixed and transition
charges, consumes available allowance. One planning pass accounts for shared credits
and provider-account ceilings across every selected resource. Planning never reserves
money or calls a hosting provider.

For budgeted hosting, the planner compares whole configurations. At each
resource it considers the eligible definitions with the highest specificity
and then highest priority. It keeps the existing deterministic region and
binding choices. Each alternative starts from fresh accounting for the same
snapshot. The lowest total expected cost wins among complete eligible plans.
Equal totals retain the first path in local price and definition order.
The registry and capability checks must be deterministic across replays.

The search visits at most 128 paths, including rejected branches. If more
remain, the planner returns `budget.search-incomplete` without a commitment.
Narrow placement criteria to reduce the search space. This result says
nothing about whether an affordable deployment exists.

After building the package, run `node model/check-shared-allowance.mts`
with Z3 4.15.4 on PATH. It checks the two-resource shared allowance model,
80 bounded comparisons with the compiled planner and the search limit.

A `provider.cost` constraint requires a financial snapshot for its named payer.
The planner adds that account's settled spend, commitments, unresolved exposure
and recovery reserve to the bounded charges for all selected resources. The
payer's funded period must cover its complete quoted liability. The issued
commitment expires with the earliest applicable quote, credit or ledger window.
Returned quotes and commitments are snapshots that can be retained across placements.

Every fixed or transition charge names its actual billing account and cost class.
Source egress, destination overlap, cleanup and retention can therefore consume
separate account ceilings. Credits apply only to their account, financial period
and eligible classes; an empty class list covers primary usage only. Itemized
component credits require explicit class eligibility. A component without a credit
remains payable even when usage is promotional. The planning corpus under
`contracts/hosting-budget-fixtures` is executed through both the generated runtime
parser and real CUE (`hosting-budget-schema.test.ts`).

Quotes require source, currency, account identity, freshness, and a liability end
inside the funded period. Calendar-month rates require their exact billing duration.
Catalog ranking compares exact, nonnegative plain decimal amounts. An explicitly
verified zero ranks as free. Missing or invalid prices rank behind every known price
at equal specificity and priority, and prevent a cheapest-placement claim. Cost objectives with
incomparable raw units require normalized evidence; unsupported objectives fail with
structured remediation. An approved capability manifest supplies port and feature placement. A resource
with a Yard profile requirement also needs a provider-declared product, an admitted Yard
binding, and matching trust evidence. Declared financial policy requires pinned funding
evidence for either form of placement.
Cost selectors require a valid, available price. Without hosting budget evidence,
unpriced candidates are not ranked as free and the decision states that its cost
optimum is unclaimed; this planning result does not reserve a budget. Catalog
prices use canonical decimal strings of at most 128 characters and compare exactly.
After eligibility filtering, the planner orders candidates by specificity, then
priority, then price. With hosting budget evidence it uses expected incremental
cost after shared entitlements; without it, it uses available catalog prices and
states that budget was not evaluated. The decision rationale reports this order.
Budget eligibility during planning does not itself create a reservation.
Each `match.Decided` event exposes `financialRouting` with the pricing source,
the ordered ranking criteria, and the IDs of unpriced or unparseable catalog
candidates. `budgetEvaluation` is `eligibility-checked` for hosting quotes and
`not-evaluated` for catalog-only routing; `budgetReservation` is `not-created`
at this stage. `costOptimumClaimed` is false because specificity and priority
precede price. Admission and durable reservation are separate deployment steps.
`CatalogRoutingDisclosure` checks a bounded abstraction of that ordering and
disclosure; it does not prove the TypeScript implementation.

Effectful `deploy()` accepts `config.budgetId` and requires an injected
`SharedHostingBudgetAuthority` with `persistence: "durable-cas"`. The authority resolves
tenant-scoped evidence and atomically reserves the whole plan before the gateway
publishes `deployment.Planned`. Its `hosting.BudgetReserved` fact records both the
deployment artifact hash and the commitment digest through the authoritative reservation.
Identical completed requests return their recorded result; foreign-tenant or changed
payload retries fail. An interrupted admission retains its reservation for reconciliation.
The `(planHash, commitmentHash)` pair binds deployment geometry and financial approval.

The shared `hobo.budget-policy/v1` language is authored at
`Manifest.policy.budgetPolicy`, the same policy record used by CI. The trusted
`HostingPlanningInput.budgetPolicy` must pin its complete canonical content.
Tenant, budget, period, revision, funding window, objective and the lower of
the scoped budget and cost-availability profile ceilings are checked before placement. The policy remains in the
commitment evidence and digest. Hosting supplies `work.cost` in `USD.micros`,
`work.duration` in `ms` through the latest quoted liability, and `provider.cost`
in `USD.micros` targeted by the actual billing account, including source egress.
Applicable metrics without authoritative measurements, including
`work.concurrent`, are refused. Strict policies can be planned with conservative
estimates; production admission still requires the native liability proofs below.

The planner is deterministic and greedy in resource-name order; it does not claim a
globally optimal graph assignment. A refusal means this pass could not construct a
funded placement. Actual provider admission, quote revalidation, settlement, and
cross-process races remain the shared authority's responsibility. Provider billing
and live-cloud behavior require separately configured adapters and acceptance evidence.

## Reviewing charges after a placement

Pass the authorized account’s recorded offer, measured usage, dated charges and
final statements to `reconcileCost({period, baseline, asOfMs, notifyAboveMinorUnits})`.
Use integer currency minor units, inclusive start and exclusive end timestamps
and opaque references. A line ID is unique per provider. Discounts and refunds
are signed reductions. Include a discount’s inclusive creditStartsAtMs and
exclusive creditExpiresAtMs to verify eligibility at the effective time, even
if posted later. Replay the projection with the complete ledger after a
correction. Never sum its reports across revisions.

Statement counts and amounts must match. Each expected charge requires a
line in the same category. Supply an explicit zero for an included service
or an unused allowance. Unmatched lines include the reason
and currency. A comparison needs complete nonoverlapping periods for the same
deployment, service level, currency, duration and measured workload. A positive
savings figure means the newer period cost less. The opt-in alert is a decision
for the owner’s notification layer. This pure in-process projection neither
sends messages nor changes a provider or persistent contract.

Run `node model/check-placement-review.mts` with Z3 for the signed ledger
induction step, duplicate suppression, savings guard and strict notification
threshold. Three mutations must produce counterexamples. These obligations
assume unique provider line identities and truthful signed amounts. The
TypeScript projection uses the existing reconciliation input and output
types. The consumer tests in `test/cost-reconciliation.test.ts` exercise
two providers, the grant boundary, late lines and partial statements. The
projection introduces no Protobuf or CUE transport change.

## Durable hosting movement

`createHostingTransitionCoordinator` turns an approved placement into journaled
prepare, shift, verify, retire and settle operations. Each mutation is claimed by
CAS before I/O and uses one attempt. A lost acknowledgement retains its financial
hold and schedules independent observation; loading a journal performs no effects.
The adapter contract must prove operation idempotency or writer fencing, and every
mutation rechecks authoritative policy and the funded execution window.

Production adapters set `requiresDestinationLiabilityProof`. Every destination
resource then needs an approved `destinationLiabilities` record that binds the
provider, account, resource artifact, native evidence reference, maximum charge,
and expiration. Only a provider-funded zero-cost entitlement or an enforceable
finite native term qualifies. Instance limits, forecasts and a local cleanup
timer do not bound provider billing. The term must fit inside the funded horizon
and cover a prepare or shift operation's deadline. The production adapter verifies
all resource proofs before the first mutation, and progress requires independently
observed records matching the approval.

Source retirement alone cannot release the destination's financial exposure.
Settlement additionally requires `destinationLiabilityFinalized`: a surviving
target is provider-funded or its entire finite term has been finally paid.
An unfinished metered term keeps the reservation across process restarts until
final evidence arrives. A deployment without a native bound is refused before
allocation; the coordinator does not imply an unlimited operating entitlement
from a completed migration.

Existing source exposure is also immutable approval data in `sourceLiabilities`.
The production adapter checks every source resource against its actual provider,
account, artifact and native term before preparation or decommission retirement.
An optimistic retirement deadline cannot bound a source that keeps billing after
a lost response. Source and destination maximum charges together must fit the
same financial reservation; duplicate source resources and proof reuse across
resource incarnations are refused. Each account's combined exposure must also
fit its own pinned payer allocation; global headroom cannot fund another account.
The source's `sourceIncarnationId` pins its original lifetime, while the target's
transition ID names its new lifetime. Recreating identical content cannot reuse
an old lifetime's native names or authorize a delayed deletion of the replacement.
An initial deployment may declare an empty
source inventory, and the adapter contract commits whether source proof is
required. Previously unbounded source spending cannot retrospectively acquire
a hard cap from a migration request.

`intent: "decommission"` is a separate funded lifecycle for `down`, including
after a previous move settled. It requires explicit interruption approval and
trusted quote resolution with decommission intent and the incumbent plan/lifetime.
Approval may declare a zero availability floor. It runs retire → final usage → settle,
with no fictitious healthy destination or routing shift. Fresh scoped source
retirement is required; an absent source has no serving latency or capability
to report. Cancellation before retirement stops destructive I/O and retains the
hold for unused-liability reconciliation. Once retirement was dispatched,
cancellation continues observation and settlement and cannot recreate the source.

Incomplete idempotent provider operations can use the explicit
`resumeMutation(transitionId)` command. Approval must set
`maximumMutationResumes` (default zero, maximum ten), and the adapter must expose
the same durable `ResourceMutationJournal` that guards its non-idempotent HTTP
substeps. A fresh independent pending observation, current funding/policy and
owner fence are checked before another single attempt. Operation ID, digest and
financial hold stay fixed; the resume counter and deadline are journaled, with
the deadline bounded by quote expiry and the funded horizon. Native creates
cannot be repeated after an uncertain claim. Restart only observes a saved
resume intent; it never silently repeats the mutation. Mutation effects include
storage/event emission for the write journal, while observation's storage effect
is read-only.

The coordinator can adopt the gateway's existing hold through
`existingReservationId` and `financialPlanHash`. Adoption requires `targetPlanId`
to equal that original gateway DeploymentPlan's immutable `sha256` artifact hash;
a hold cannot fund a different target artifact. The shared authority atomically
binds that hold to one execution digest, so another transition cannot reuse it.
Cancellation between operations schedules compensation; cancellation during an
uncertain mutation keeps observing. Definitive absence means the adapter proved
no matching operation can still apply, and leads to compensation rather than a
mutation retry. Restored service retains outstanding target costs until cleanup
and final usage are positively observed and settled by the financial authority.

Workload `EffectSpec` and `ResilienceProfile` declarations are hashed into approval
independently of movement topology. A stateless service may perform irreversible
external actions; that does not itself mean storage is being moved. Declared
replicated or single-writer movement requires checkpoint/checksum evidence, and
single-writer movement additionally requires fencing and ownership epochs.
Once a destination accepts writes, reversal requires a proven safe reverse transfer.
Positive source retirement evidence prevents reactivation even when its surrounding
operation reports a failure. The adapter Pacts describe consumer expectations;
these tests do not attest behavior of a live cloud provider.

## Continuous Delivery plane (attested apply)

`src/cd/` is the **workload-attested, secret-free-by-construction** apply path
over a Gatekeeper-approved resolved Deployment Set — not an Argo-style controller.

Both **`mode: "simulate"`** (offline equip) and **`mode: "live"`** (injected
`IacProvider` / `Executor`) share the same contracts: attestation, short-lived
scoped credentials, Executor sandbox, secret-free status/diff, progressive
composition, and failure disposition.

1. **Resolved Set** (`createResolvedDeploymentSet`) — post-Matching plan + Gatekeeper allow.
2. **Attested apply worker** (`createAttestedApplyWorker`) — SVID + launch measurement;
   short-lived scoped credentials per resource, revoked after each step; no ambient keys.
   Live mode fails closed without injected IaC/Executor.
3. **Secret-free status/diff** — references only (`secretRef:` / `valueRef:`); closes
   ServerSideDiff-class leaks. Status after apply returns recorded scrubbed projections.
4. **Progressive composition** via Harness OpenDelivery (flag ramp ± gateway weight ±
   auto-rollback on SLO/Golden). Rollback zeros flag percent, gateway weight, and
   activates kill-switch. Optional residual analysis adapters (Flagger/Argo-shaped HTTP)
   are complete fail-soft ports.
5. **Failure path** — Incident → default **A2H** handoff (typed package + deadline
   obligation); opt-in self-heal only inside an ADR-0076 lane, proposing a Delta that
   re-enters Gatekeeper + Harness (never baseline mutation). Unknown blast radius
   fails closed to A2H.

```ts
import {
  createContractAssertedCdFixtures,
  createContinuousDeliveryPlane,
} from "@hobo/control-plane";

const fx = createContractAssertedCdFixtures({ tenant: "acme" });
const plane = createContinuousDeliveryPlane({ mode: "simulate" });
const result = await plane.deliver(fx.set);
// result.apply.principal.attestationState === "attested"
// result.apply.secretFree === true
// result.apply.activeCredentialsAfter === 0
```

CLI: `hobo deploy status|logs|rollback`, `hobo incident status|open` — each drives
the shipped plane (real deliver events for logs; real A2H/self-heal dispositions).

## Architecture

- **Gateway** (`src/gateway/`) — command ingress. Authenticates + authorizes the
  principal, turns a `Deploy` command into facts, and serves read models.
  Commands are never stored; only past-tense events are appended.
- **Store** (`src/store/`) — the core **EventStore** port (an append-only event
  store) backed by runtime-local's sqlite engine in tests (Decision D6). The
  aggregate write path runs as a single-writer **actor** via the ActorHost lease.
- **Projections** (`src/projections/`) — built on `@hobo/data-cqrs`'s `defineProjection`.
  The **DeploymentView** read store rebuilds from zero; a **snapshot** is only a
  cache, never a source of truth. Emits `projection.*`.
  The **credential-audit** projection folds `identity.Issued`, `identity.Rotated`
  and `identity.Revoked` with the token, session and connection families; an SVID
  revocation lands on the correlation timeline and counts toward `revokeCount`.
- **Registry** (`src/registry/`) — a catalog **projection** over provider
  `capabilityManifest()` publications (Decision D2), plus the `PlannerRegistry`
  the Planner consults. Manifest installs append `resource.DefinitionRegistered`
  and `resource.DefinitionUpdated` beside the provider snapshot in one journal
  write. An update names the prior definition hash. A change to the
  port, or removal of an advertised feature or region, requires a new definition
  alongside the old one. Historical provider registrations replay as before.
  Provider approval still gates matching, and `match.Decided` records the
  catalog hash after applying compatible revisions.
- **Planner** (`src/planner/`) — the pure function
  `plan(bindle, config, registry) → DeploymentPlan` (6 steps): lower manifest IR →
  `ResourceIntent`; collect bind-edge DAG; resolve a Resource Definition per
  resource (recording `match.Decided`); capability negotiation via the provider
  `Capability.satisfies`; region/colocation; min-cost objective ranking with a
  stable tiebreak. Unsatisfiable resources emit `deployment.PlanRejected` with a
  machine-readable remediation.

### Records: parse, don't validate

Records, messages, data shapes, and objects are defined in protobuf
(`data-models/cloud.proto`) with CUE constraints (`data-models/cloud.cue`). The
TypeScript domain types are **parsed derived types** (parse, don't validate): the
constructors in `src/plan-types.ts` are the only way to build a plan value, so
downstream code never re-validates a raw record.
Merged Yard binding realization parameters are a null-prototype record, so a
parameter named `__proto__` stays data.

### Event catalog

`deployment.Requested` · `match.Decided` · `deployment.Planned` ·
`deployment.PlanRejected` · `provider.Registered` (per-resource subjects like
`match.Decided:<resource>` are carried in the fact body, since the core envelope
type pattern forbids a colon in the type string).

## Gates

```sh
unset NODE_OPTIONS
pnpm --filter @hobo/control-plane run build      # tsc
pnpm --filter @hobo/control-plane run test       # vitest
pnpm run architecture:guard              # boundary/records/PACT evidence
```

This workspace is internal to HoBo.

## Replaying provider behavior

Use `featureMatcher({ port, features })` from `@hobo/core/provider-mapping` for declarative negotiation. A provider with custom matching supplies a versioned `implementationId` such as `acme/compute/v1`. Pass installed providers to `createEventBackedRegistry({ store, streamId, implementations })`. Replay requires one matching implementation with the same provider, version and catalog definition. An unavailable or ambiguous implementation keeps the provider held. Events contain only data. Existing registrations without implementation IDs retain feature negotiation.

Executable registrations retain a digest of the published documents alongside each implementation ID. A changed bundle or a missing digest leaves that provider held even if the version and ranking facts still match. Declarative providers continue to replay their recorded feature lists.

## Review a Compose application

Use `planCompose(text, authority)` from `@hobo/control-plane/release`. Pass a JSON export with at most 64 services and 256 KiB. Choose tenant, project and environment in the authenticated controller. Its registry and placement policy select destinations. The trusted `roleFor` inventory must confirm each name and immutable image digest as web, worker or database. Never take this decision from an uploaded file. Confirm exclusive durable storage with `acceptsVolume` for the selected destination and region. Keep planning free of shell execution, provider calls and secret resolution.

The supported subset uses one published TCP port per web service and private workers and databases. Every database requires a named mount. Declare volumes with empty settings. Declare owner-store names as external secrets and reference them by name on services. Dependency conditions may require start or health. Resolve every rejected field before applying. Compare two reviews with `changedComposeResources`. An image revision changes the approval digest while the store keeps its tenant, project, environment and volume identity.

The existing Bindle and deployment-plan contracts carry the graph. CUE generates the leaf validators from `data-models/release.cue`. This is an in-process transform with no additional wire or event family. Run `node model/check-release-order.mts` with Z3. The SMT obligations establish the base, extension and no-cycle steps for paths whose edges strictly increase rank. Weakening strictness admits a self-loop. The placement test checks all 64 directed, loop-free, three-service graphs against actual returned ranks. That bound does not prove the TypeScript implementation for arbitrary inputs.

## Start or stop a reviewed application

Use `reconcileRelease(controller, text, authority, approval, action)` from `@hobo/control-plane/release`. Save the same reviewed JSON and placement inputs for retries. Approval binds the plan digest, an immutable generation slug and the publication expected at the destination. Derive the actor and tenant from the authenticated session. The controller's authorization decision must cover the exact action, deployment, generation, plan digest and expected publication. Grant inspection separately. Keep credentials in the owner store.

1. Start with `apply` and the approved generation. The release acquires a deployment lease and records a plan in an attempt-specific EventStore stream. It records intent before each private operation. Key service instances by attempt and resource. Key durable stores by their stable volume ID. Run probes in dependency order. A negative probe leaves any previous route in place.
2. Use `readReleaseProgress` to display recorded facts. A recorded publication is historical. Read the current dispatch table for live routing. After disconnection, repeat the same apply. It reconciles an uncertain publication from the host, resumes outstanding work and checks already published resources. A changed digest or altered predecessor requires fresh review.
3. Review `previewReleaseCleanup`. Abort an unpublished candidate with `abort`, remove a superseded generation with `retire`, or stop the active generation with `stop`. Supply the current publication each time. Stopping requires the exact generation's publication ID. Cleanup works in reverse dependency order, resumes on interruption and retains volumes and external references. Review retained charges with the provider.

Before withdrawing a route or discarding a service, cleanup records the first affected service as `removing` in the release journal. Once this intent commits, an interrupted cleanup can resume and the same generation cannot be applied again. A crash between recording intent and withdrawing the route can leave the previous route active. Check live routing and repeat the approved cleanup. Start a new generation to redeploy. Journal entries from older releases without explicit removal intents remain readable.

Run `node model/check-release-cleanup.mts` to check the cleanup invariant and four weakened variants. The model assumes a durable ordered journal, fenced effects and authorization for the exact release attempt. It covers one generation and allows a lost publication acknowledgement.

For a single SQLite station, `openReleaseStation(db, review, host)` returns the driver and `route(publishedPort)`. Dispatch only a non-null result to its exact attempt, service and target. Synchronous host callbacks materialize or discard local records using the same connection. Use their supplied owner and the service name for identity. Keep network calls outside transactions. The station retains each observed fencing token even after a failed effect, probes again during publication and atomically swaps all routes. Use `station.releaseLeases(journal, clock)` with a durable CQRS actor lease journal and the same advancing UTC clock that the journal uses. The host must guarantee exclusive ownership for the grant lifetime. A new epoch fences prior controllers even after restart. A clock reversal, expiry or release invalidates the current grant. Retry with the same approved generation if the 30-second grant expires. A remote driver must independently enforce fences and publication compare-and-swap, isolate pending resources from traffic and active data writes, and remove only matching inactive ownership. The local exercise establishes no cloud-provider availability.

The controller reuses `deployment.Planned`, `resource.Provisioning`, `resource.Provisioned`, `deployment.Deployed`, `resource.Destroying`, `resource.Destroyed` and `deployment.RolledBack` with the existing event contracts. The planned event carries the prior publication in envelope metadata. Replay checks tenant, version, sequence, execution and approved plan. SQLite tables are private to this adapter. `test/reconcile-release.test.ts` exercises the controller, journal and station contracts, including every interruption in initial apply and stop. Run `node model/check-release-isolation.mts` with Z3 for inductive preparation, probe and publication safety and four counterexamples under weakened conditions. The model assumes atomic host operations and correct lease fencing.

For stations with `@hobo/control-plane/recovery`, scope the volume store to the authenticated tenant. Match each retained resource's `volumeId` and region to an allocated or adopted exclusive volume with a reviewed backup policy and charge estimate. Before mounting, confirm the volume revision and supply the persistent workload identity. Keep the same volume and workload IDs on image-only changes. Refuse an overlapping writer. Perform storage operations outside the dispatch transaction and verify their results during the private probe.

## Connect private consumers

Use `openPrivateDatabase(db, review, database, authority)` for the in-process `binding.sqlite-private/v1` adapter. Require an authorized management session and explicitly confirm a private path for each consumer before provisioning. The database must have no public route. Only directly dependent web and worker services at the same provider and region can bind. Recheck the trusted execution identity and deployment at each read and write. Give a consumer its session only. Keep the manager, connection and authority in the station.

Call `rotate(null, healthy)` to enable a new store, then supply the current generation to rotate again. The typed capability references identify individual consumers. The SQLite write/read probe and both consumer checks must succeed in one transaction. A failed check restores the old grants. Pass the reviewed generation to `disconnect` to revoke access while retaining records. Reconnect with a new grant. No connection string is issued. This local profile does not establish a private network between hosts.

The existing manifest capability-binding parser owns the in-process profile and endpoint shape. SQLite grant and record tables are private implementation state. `test/private-database.test.ts` checks scoped access, revocation, stale consumers, rollback and retained data. `node model/check-private-rotation.mts` uses Z3 to verify revocation, failed-rotation stability and subject isolation against four mutations, assuming distinct generations and authentic identity.

For a release change, call `transfer(previousPlanHash, currentGeneration, healthy)` on the new manager. Require an explicit `canTransfer(deployment, database, from, to, generation)` approval. The old revision immediately loses management access to the successor grant. Transfer grants inside the station's synchronous `transition(next, previous)` callback on the same SQLite connection. Check the candidate references passed to the health callback under the corresponding execution identities. Return true only after storing the replacement references. Throwing from the transition rolls back both the grant change and the route swap. Disconnect in the same callback when stopping.

## Run a daily worker

Use `openWorkerSchedule(db, review, spec, host)` on a private worker. Supply a distinct schedule name, worker name, service identity, IANA time zone and a 24-hour `HH:mm` time. The trusted host supplies a HoBo queue, clock with timers, and authorization for the plan and execution identity. Reserve each schedule's queue for this controller. Reopen with the same settings and plan after a restart. Use a new name for a replacement after stopping the original.

Call `tick(run)` on timer delivery and reconnect. Offline time coalesces to the latest due wall day. A missing spring-forward time is skipped. The two fall-back times share one local date key. Runs cannot overlap. Preparation receives the stable occurrence key and an abort signal. Limit preparation to repeatable work. Return a synchronous function that commits the effect on the supplied SQLite connection and returns true. An exception rolls back the effect. A 30-second deadline and two retries spaced a minute apart bound the work. A stale attempt cannot commit. For outside systems write an outbox record in this transaction and require destination idempotency on the same key. The commit guarantee only covers this database.

Use `view()` for executor, previous result, attempts, redacted failure, recovery action and next wake in epoch milliseconds. Use `cancel(day)` for a single occurrence or `stop()` to retire the schedule. Late callbacks cannot commit. The timer port offers no deletion primitive. A cleanup wake at lease expiry drains remaining queue deliveries without running a stopped worker. A reopened scheduler checks shared ownership every 200 ms while preparing and immediately before committing. Cancellation signals are cooperative. Terminate uncooperative execution in the host.

The adapter uses existing kernel timer and queue contracts. Its SQLite cursor and effect receipts are implementation state. `test/scheduled-worker.test.ts` covers clock discontinuities, interruption and ownership of one effect. `node model/check-worker-occurrence.mts` checks all reachable states for one occurrence with three attempts, four mutants and a successful last-attempt witness. The model checks an armed retry for every outstanding delivery lease and abstracts actual timer dispatch, wall-clock conversion and the worker implementation.

## Review settings before restart

Use `openReleaseSettings(db, review, authority)` for one deployment. Stage project defaults as a snapshot for this environment, then apply environment and service overrides. A declared external reference in the Compose service supplies a runtime service default. Use an explicit service change to replace it. Each edit has a level, an optional service at service level, a name, a build or runtime phase and an `owner://NAME` reference. A null reference removes the override and exposes the next inherited default. Build and runtime use separate names and origins.

The trusted owner-store adapter returns only the permitted deployment and monotone version for each consumer and phase. It must never resolve values here. Missing references and grants for other deployments block apply, including production references in previews. Preview the edits with `preview(changes)`. Review affected services and reasons, then approve the returned digest. `apply(changes, digest)` rechecks the plan, previous revision, reference versions and authorization under the writer lock. A build change requires a rebuild. Runtime-only changes need a restart. Preview an empty edit list to capture owner rotations, or pass `"undo"` to restore the previous set of reference identities at currently permitted versions.

Use `deliver(service, activate)` to write the service's activation request in the same SQLite transaction. Return true after recording it. Pending changes coalesce at the latest approved revision and a rebuild takes precedence. The controller checks the canonical snapshot against its approval digest on replay and before delivery. The trusted handler receives reference metadata only. Use the deployment, service and revision as the downstream idempotency key. A refused or failed handoff remains pending.

This in-process controller reuses the CUE owner-name rule from the release plan. Configuration history and pending work are adapter-local SQLite state. `test/release-settings.test.ts` checks activation, stale review, scoped inheritance, rotation, undo and canary redaction. `node model/check-settings-approval.mts` checks revision exclusion, scope isolation and override precedence against four mutants. Digest collision resistance and the authority's metadata are assumptions.

The release consumer test exercises the complete in-process flow from a reviewed settings change to dispatch, a worker commit, web read, retry and stop. It verifies one route, a revoked reader, retained records and no pending jobs.
