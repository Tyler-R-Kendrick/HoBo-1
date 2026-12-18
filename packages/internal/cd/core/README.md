# @hobo/cd-core

HoBo.CD: the delivery sibling of `@hobo/ci-core`. It discovers or accepts immutable
**Freight** from any registry, Git host or CI, moves it through a pipeline graph
of Camps under policy, makes each Camp converge by **pull** through fenced
reconcilers on every platform, exposes it progressively, verifies it
deterministically (failing closed), and rolls it back as a Delta. Fleets are
targeted by deterministic Placement, fanned out under a failure budget, and
failed over only as a governed saga. Rails are delivered like software (INFORM,
then ENFORCE) and observed continuously as posture.

- Runbooks: [`docs/runbooks/cd/`](../../../../docs/runbooks/cd/index.md)
- Operator surface (`hobo deploy`, `hobo serve cd`, `hobo incident`): `apps/cli/CD.md`

## Verify a completed application archive

Pass the published ZIP, tar or gzip-compressed tar bytes to `readArchive`
from `@hobo/cd-core/artifacts`. Supply that reader to
`normalizeApplicationRelease` from `@hobo/cd-core/ingest` together with
the declared release member and the tenant artifact store. Keep the original
archive digest and the normalized file index digest for later verification.
The reader never invokes a package manager or a build command.

A content member may pin its own `version` when several services ship on
different schedules. If omitted, the member inherits the release version.
The member version is part of the release identity and retained application
index. The published bytes and their digest stay unchanged.

The default limits are 512 MiB downloaded, 1 GiB expanded, 64 MiB per file,
10,000 members, 240 bytes per path and a 100-fold expansion ratio. If the
reader rejects a path, a link or a limit violation, correct the distribution
upstream and publish a new immutable artifact.

## Layout

Each subpath export is one module with its own `README.md` (architecture,
typed failures and a **Runbook** section; `konsistent` enforces the README).

| Subpath | Module | Owns |
|---|---|---|
| `@hobo/cd-core/freight` | `src/freight/` | Freight ledger, aliases, qualification, approval, retention (D2, D18) |
| `@hobo/cd-core/ingest` | `src/ingest/` | OIDC trusted publishing and attestation ingest (D3) |
| `@hobo/cd-core/sources` | `src/sources/` | Pull discovery: OCI, Git smart-HTTP, packages, HTTP index, HoBo CI, HoBo Rail (D3, I15) |
| `@hobo/cd-core/artifacts` | `src/artifacts/` | Content-addressed artifact store and blob retention (D18) |
| `@hobo/cd-core/provenance` | `src/provenance/` | in-toto/SLSA via `@hobo/registry`, Sigstore bundles (D3) |
| `@hobo/cd-core/sets` | `src/sets/` | Deployment Sets, Deltas, desired-state fold (D2, D5) |
| `@hobo/cd-core/pipelines` | `src/pipelines/` | Pipeline graph, availability, lineage (D4, I16) |
| `@hobo/cd-core/windows` | `src/windows/` | Change windows and overrides (D10, I17) |
| `@hobo/cd-core/promotion` | `src/promotion/` | Promotion saga, gate, previews, Trails sequencing, rollback (D4, D11, D12) |
| `@hobo/cd-core/reconcile` | `src/reconcile/` | Reconcilers, realizers, drift, retained fields (D5, D6, D22, I2–I5). `RESOLVER_*` and `realize-failed` observations export generic operator text only; release Freight blocked verdicts add stable codes plus structured credential-scope fields authored by the release script. |
| `@hobo/cd-core/verification` | `src/verification/` | Verification engine and health sources (D9, I5) |
| `@hobo/cd-core/rollout` | `src/rollout/` | Capability lowering and the rollout orchestrator (D7, D8) |
| `@hobo/cd-core/feed` | `src/feed/` | Delivery feed for agents (D5) |
| `@hobo/cd-core/agent` | `src/agent/` | Reconciler enrollment over `@hobo/fleet-core` (a fleet DEVICE with role RECONCILER), double opt-in, agent transport (D5, D19, I24, L19) |
| `@hobo/cd-core/service` | `src/service/` | Service host, tick loop and `/v1/cd/` read API |
| `@hobo/cd-core/boundary` | `src/boundary/` | CDEvents, CloudEvents webhooks, the neutral-core scan (D17, I11) |
| `@hobo/cd-core/telemetry` | `src/telemetry/` | OTel CI/CD semantic conventions, DORA, alert rules (D17) |
| `@hobo/cd-core/authz` | `src/authz/` | `CdAction` authorization (D15, I10). Agent grants and subject members are read as own properties, so a principal or member named `constructor` or `__proto__` is data, not an inherited value. |
| `@hobo/cd-core/inventory` | `src/inventory/` | Camp status, conditions, claims, taints, Camp sets (D19) |
| `@hobo/cd-core/placement` | `src/placement/` | Deterministic Placement and score snapshots (D20, I18, I19) |
| `@hobo/cd-core/fanout` | `src/fanout/` | Fan-out controller (D21, I20) |
| `@hobo/cd-core/failover` | `src/failover/` | Failover and rebalance sagas (D23, I21) |
| `@hobo/cd-core/posture` | `src/posture/` | Policy bindings, shadow decisions, posture service (D24, D25, I22, I23) |
| `@hobo/cd-core/compose` | `src/compose/` | Composition used by `@hobo/cli` |
| `@hobo/cd-core/testing` | `src/testing/` | Reusable in-process doubles for CD boundaries |

`src/adapters/` is a flat folder of single-file adapters onto other HoBo
packages, each owned with the module that uses it: `planning`, `gatekeeper`,
`approval`, `trails`, `hooks` (promotion); `orchestrator`,
`hosting-transition` (reconcile); `harness`, `traffic` (rollout). Vendor and
platform types may appear only in `adapters/` and `verification/sources/`
(I11).

Frozen contract files (changed only with an ADR-0182 amendment):
`data-models/cd.proto`, `src/events.ts` (event names, streams, refusal codes,
`CD_DEFAULTS`), `src/ports.ts` and `src/index.ts`. Generated code is in
`src/_generated/`.

### Shared test journal

Feed and reconciliation suites use `test/journal.ts` for clock control, append fencing and checkpoints. Feed tests also collapse duplicates in a batch and reject late renewal. Reconciliation can interrupt an append to exercise races.

### Testing notification delivery

Use the recording CDEvents sink with the real notification port to exercise
CD's event construction without a webhook or external service:

```ts
import { createNotificationPort } from "@hobo/cd-core/boundary";
import { createRecordingCdEventSink } from "@hobo/cd-core/testing";

const sink = createRecordingCdEventSink();
const notifications = createNotificationPort({ channels: { ops: sink }, source: "/test" });
await notifications.notify(
  { channel: "ops", subject: "promotion", body: { state: "PROMOTED" } },
  { tenant: "example", principal: { kind: "service", id: "test" }, now: () => 0 },
);
await notifications.drain();
expect(sink.events[0]?.subject.content).toMatchObject({ channel: "ops" });
```

Each sink is isolated; `events` returns copies and `clear()` resets its history.
Pass a `delivery` result to exercise failure handling. This double does not
persist dead letters or simulate webhook transport, retries, or a notification
provider.

Event corpus bodies built from entries keep keys such as `__proto__` as data.

## Boundaries

`@hobo/cd-core` is a layer-3 package. It composes `@hobo/control-plane`, `@hobo/contracts`,
`@hobo/identity-core`, `@hobo/registry`, `@hobo/stations`, `@hobo/policy`,
`@hobo/economics-dispatcher`, `@hobo/data-events`, `@hobo/fleet-core`, `@hobo/manifest-trust` and `@hobo/core`, and imports
no `provider-*`, `iac-*`, `runtime-*`, `ci*`, `broker`, `cli`, `hobo` or
`resolver-components` package (I11). Adapter packages around it:
`@hobo/cd-gitops` (publisher), `@hobo/cd-kube-fleet` (Kubernetes fleet
transport and inventory), `@hobo/cd-resolver-components` (WASM resolver host) and
`@hobo/data-eventstore-postgres` (multi-node journal).

## Runbook

Start with the symptom index in [`docs/runbooks/cd/`](../../../../docs/runbooks/cd/index.md).
Every refusal carries a `ReasonRecord` with `code` and `remediation`; the code
names the owning module, whose README has the detailed procedure.

Recurring change windows accept the weekday codes `MO` through `SU` in `BYDAY`;
unknown or incomplete weekday codes are refused.

- **A promotion is stuck.** `hobo deploy status` shows its state. `AWAITING_WINDOW`
  means a closed Change window (override with `hobo deploy window override`, a
  governed action); `lineage-unsatisfied` means upstream has not qualified or
  soaked; a pending approval needs `hobo deploy freight approve`.
- **A Camp does not converge.** `hobo deploy camp show <camp>` lists conditions
  and taints. `LEASED=false` or `REACHABLE=false` means no reconciler holds the
  Camp's lease: check the agent (`hobo deploy agent run` logs) or the conductor
  (`hobo serve cd` `/readyz`). The automatic taint `hobo.cd/member-inactive`
  (NO_PLACE) means the fleet member backing the Camp is suspended, revoked or
  missing: each Camp of a Yard with a fleet is backed by the member named after
  the Camp id's last segment in the fleet named after the Yard (a `DEVICE` when
  a reconciler serves it, else a `TARGET` the Station declares). Check it with
  `hobo fleet member list`; `hobo fleet member resume` lifts a suspension.
  Reachability still comes from the signal sources, except that a reconciler
  device the fleet sees as LOST makes its Camp `REACHABLE=false`
  (`fleet-member-lost`).
- **Rollback.** `hobo deploy rollback --camp <camp> --reason <text>`. A refusal
  past a completed Trails `contract` names the compensating `expand`.
- **Fan-out halted.** `hobo deploy fanout show <id>`, fix the cause, then
  `fanout resume` or `fanout rollback` (both governed).
- **Store.** SQLite for one node; more than one `hobo serve cd` replica needs
  `HOBO_CD_POSTGRES_URL` (PostgreSQL 16 or newer).

Fan-out catch-up still waits for all mandatory Camps before scheduling other
Camps. A mandatory failure stops new starts in both normal and catch-up modes;
already in-flight work may still finish. A slot absent from a scheduler input is
treated as pending when checking completion, as it is when selecting candidates.
The normal journal fold initializes a slot for every Camp. See the
[fan-out verification skill](../../../../.agents/skills/verify-cd-fanout/)
for the checked models, generated cases, and their limits.
The skill also executes four isolated implementation mutations, four TLA+
mutations, and three induction mutations so every stated guard must produce a
reproducible counterexample when removed.
Its maintained baseline records the exact reviewed commit used for those checks.

This projection shows the modeled scheduling decision, not an execution
trace. TLC explored 256 states and 256 steps; the chart hides 128 steps that
remain within a displayed state. Production is eligible only after the
mandatory pilot succeeds.

```mermaid
stateDiagram-v2
  [*] --> Evaluate
  Evaluate --> PilotEligible: evaluate gates and slots
  Evaluate --> ProductionEligible: evaluate gates and slots
  Evaluate --> PendingOrMissing: evaluate gates and slots
  Evaluate --> NoEligibleWork: evaluate gates and slots
```

### Continuing a reviewed operation

A host can pass `advanceReviewedRelease` to the CD service. Use
`createReleaseContinuation` with the application's durable store and existing
controller. Record pending execution or recovery before returning the command
decision. Only a committed acceptance enables subsequent observation. Each pass
revalidates the original grant, release identity, revision and budget. A changed
plan, expired grant, refusal or uncertain result stops the continuation.
Inspect the operation before requesting another execution. Never persist a bearer
token or rebuild artifacts to resume delivery.

### Recovering a hosted web deployment

For a production static publication or staged revision, review one target at
a time with `createReviewedDelivery`. Supply `hostedRestore.priorOperationId`
and `hostedRestore.currentOperationId` for the two latest accepted assignments
on that target. Set the recovery revision to the last healthy deployment.
Use the current deployment ID as both the predecessor and the state version.
The host reads the original receipts through `hostedReceipt`. The controller
checks their hashes, the retained release, target, deployment and rollout
history before review and again during dispatch.

Approve the recovery plan separately and enable the `restore` capability for
the target. An incident operator runs `recover`. A failed health check allows
recovery from the affected deployment. Only a healthy deployment can be the
destination. Keep observing the restored revision until its health gate passes.
