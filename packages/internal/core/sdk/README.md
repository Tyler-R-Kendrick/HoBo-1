# @hobo/sdk

The operator SDK for platform, security, DevOps and SRE authoring. App-facing
Bindles live in `@hobo/bindles`; the WIT contract remains `hobo:sdk` (ADR-0072).
Declarations are immutable authoring input. The execution APIs below consume
that input, perform the actual work, observe its outcome, and write durable
facts to the operator's `@hobo/core` EventStore. No hosted broker or relay is
required for direct self-hosted execution.

## Shared engines

- `dispatcher(options, runners)` lowers runner declarations onto the existing
  `@hobo/economics-dispatcher` registry. Feed the registry to `decideDispatch`, then pass
  the selected concrete runner port to `executeRemoteRunner`, or run a direct
  local job with `executeLocalRunner`.
- `policyPack` / `rule` compile the existing `@hobo/contracts` policy evaluator's
  rules. Execution records the evaluator's actual `policy.Decided` data rather
  than inventing a second policy decision shape.
- `defineResource` produces the existing `@hobo/control-plane` ResourceDefinition that
  registry Matching consumes. `definePlugin` wraps the core plugin manifest;
  `assertPluginExports` checks the module actually implements its advertised
  extension exports.

`defineResource` reports missing cost as `pricingStatus: "unknown"` with no
numeric price. Declare an explicitly unpriced resource with
`cost: { pricingStatus: "unknown" }`; estimates and verified zero prices require
all cost terms. The returned cost is a discriminated type. Supply cost terms
for price-based placement; use
`pricingStatus: "verified-zero"` only when a zero price is supported by the
provider's evidence. Complete positive terms default to `"estimate"`; a zero
without that explicit status and any incomplete terms report `"unknown"`.
Unknown prices are emitted without a marginal price and with unavailable units
normalized to `"unknown"`; an independent quote can price the declared work.
Complete prices must be nonnegative canonical decimals of at most 128 characters;
malformed prices and contradictory `verified-zero` declarations are rejected.
Unknown and unverified zero prices cannot be used as free offers by the broker.
Units are limited to 128 UTF-16 code units. Empty units and `unknown`, ignoring
case and surrounding whitespace, make the price unknown.

## Waiver execution

`waiver(decisionId, spec)` authors a time-bounded exception.
`createWaiverService({ store, tenant, actor, actorRoles, actorScopes, now })` exposes `request`, `approve`,
`evaluate` and `revoke`. The control plane supplies authenticated actor roles/scopes; approval arguments
cannot fabricate another authenticated principal. Independent approver identity, existing base access,
resource/action scope, policy fingerprint and expiry are checked before a
waiver changes a denied decision. Mandatory policy ceilings remain binding.
Expiry is checked synchronously on authorization and emitted once as a durable
fact; it does not rely on a best-effort timer. `replayWaiver` rebuilds the state
from persisted approval/revocation/expiry events after restart.

## Runbook execution

`runbook(name, spec)` authors diagnosis and remediation.
`executeRunbook(declaration, options)` resolves the named read-only diagnosis
implementations and action implementations supplied by the owning control
plane. Each action has both `execute` and `verify`: successful return alone is
insufficient. The executor applies the actual policy evaluator, requires the
host to verify approvals for gated actions, runs effects, checks observed
postconditions, and writes a snapshot after completion.

Effect arguments follow core `JsonValue`/`JsonObject`, matching the Protobuf
`args_json` wire field. Authoring parses and independently freezes nested JSON;
cycles, non-finite numbers, functions and undefined argument values are refused
before any effect runs. The argument record has no prototype, so a parsed
`__proto__` argument stays data. `test/runbook-arguments.test.ts` pins this boundary.

Completed executions replay without applying fixes again. If an effect started
but its completion record was lost, retry observes its postcondition first and
refuses to repeat an unverified possibly committed effect. Execution identifiers
are bound to declaration and incident identity. The real SQLite-backed tests
apply a filesystem failover and prove approval blocking, policy denial,
verification, persisted facts and retry behavior.

## Chaos execution

`executeChaosExperiment` consumes `chaos(name, spec)` against an isolated target,
policy pack, and executable invariant checks. `createFetchChaosTarget` owns a
private fetch fault membrane. `createCampChaosTarget` binds a bounded Camp group
of private members and refuses requests outside it. Tests observe requests fail
under injected faults and recover after cleanup, including abort/throw paths.

The target port can be implemented by the runtime that owns the real workload.
The built-in fetch target changes its own calls; it never claims to have changed
an external provider's infrastructure. Facts distinguish observed fault,
invariant outcome, cleanup and experiment completion. `replayChaosExecution`
rebuilds the durable result without injecting faults.

## Runner execution

`runner.selfHosted()` selects direct execution. `behind: "relay"` is an explicit
optional transport choice, not a prerequisite. `executeLocalRunner` runs an argv
vector with no shell, only the declared child environment, an execution timeout,
and an output bound; its result reflects the real exit status. Timeouts, signal
termination and output overflow produce failed receipts, including when the
operating system reports no numeric exit code.
`runner.hosted(adapter)` uses the imported adapter’s id as the dispatcher candidate.
`executeRemoteRunner` invokes the existing selected provider's runner port and
checks correlated provider/job identity and terminal status. Neither path turns
a submitted or unfinished job into a successful receipt. Duplicate execution
claims are refused before repeating effects.

## Provider generation and loading

Generated HTTP providers refuse dot-segment traversal, backslashes and encoded
path separators before sending a request, including in caller path parameters.
This preserves the declared operation path when forwarding scoped credentials.

`generateProvider(docsUrl)` authors the request.
`executeProviderGeneration(request, options)` fetches documentation and compiles
an executable HTTP provider from OpenAPI. Prose documentation uses the explicitly
configured OpenAI-compatible synthesis endpoint; it can be self-hosted. The
returned specification is parsed and every generated operation must pass a real
conformance request against the compiled artifact before its executable bytes
are SHA-256 digested and signed
with the operator's Ed25519 key. Actual execution stages identify deterministic
compilation versus model synthesis. Provider target origins default to the
documentation origin; use `allowedOrigins` to explicitly authorize additional
origins before conformance requests.

`createGeneratedHttpProvider` invokes the generated operation adapter.
Generation retains `provider.ts` for audit and strict compilation, and esbuild
emits a self-contained `provider.mjs` for execution. The signed receipt
`sourcePath` names that JavaScript file, so plain supported Node needs no
TypeScript loader.

`loadGeneratedProvider(receipt, trustedPublicKey)` reads the JavaScript bytes
once, verifies their digest and an operator-trusted signer, then imports exactly
those verified bytes through a data URL. It does not reopen the artifact path
after verification. The receipt
is evidence of tested operations, not authorization to register an arbitrary
provider or bypass deployment policy. The composition root owns registration and
realization using its existing registry/IaC ports.

## Contracts and verification

`data-models/sdk.proto` and `sdk.cue` describe declaration, execution-fact,
runbook-result, runner-job/result and generated-provider receipt records. Core
EventEnvelope owns tenant/actor/sequence metadata; SDK facts carry execution and
step identity plus effect-owner evidence. Stream identifiers encode tenant and
execution identifiers as tuples so separators cannot collide across tenants.
Factories follow parse, don't validate: derived domain types clone and freeze
accepted declaration values, and runner job and receipt views derive their
fields from the generated protobuf records. Execution functions reject invalid
process bounds and untrusted artifact bytes before effects.

Operator commands run as authenticated actors against the supplied event-store.
Waiver and runbook projections replay durable events; the event stream is their
read store. Completed runbooks also write snapshots, while recovery checks the
event history and observed action postconditions before repeating work. Chaos
replay reads its recorded terminal result without injecting another fault.
Existing wrapped engine types remain
owned by their engine packages. The package opts into Protobuf generation with
`data-models/buf.yaml`; `#Sdk` valid/invalid fixtures exercise its CUE gate,
including refusal of a failed process reported as successful.

`test/runbook-execution.test.ts` executes the message PACT fixture
`contracts/pacts/sdk-execution-boundary.pact.json` against real durable facts.
`test/waiver-chaos-execution.test.ts` covers real EventStore lifecycle/probes.
`test/provider-runner-execution.test.ts` runs real processes, real loopback HTTP,
generated provider compilation/loading, signature checks, configured model HTTP,
and the existing runner-provider adapter. The authoring tests continue to check
parsed declarations, policy/dispatcher composition and resource/plugin contracts.

The older declaration-submission PACT file documents the authoring wire shape;
it does not by itself implement a hosted `/v1/declarations` service. Execution
uses the SDK APIs and operator-owned services described above.

## Share one deployment

Use `resourceAccess(context)` from the operators SDK. Resolve the authenticated
principal and tenant from the session. Resolve the owner and exact project,
environment and resource from your trusted resource inventory. The caller
must never choose its own identity, policy pack or ownership record. Pass a
shared durable EventStore and an authoritative UTC clock to every client.

```ts
const access = resourceAccess(ownerContext)
const invitation: AccessInvitation = {
  recipient: {kind: "user", id: "on-call"},
  role: "viewer",
  actions: ["read"],
  purpose: "Inspect the failed rollout",
  expiresAtMs: Date.parse(ownerContext.now()) + 3600000,
}
const preview = await access.preview(invitation)
```

Show the owner `preview.summary`. After confirmation call
`access.invite(invitation, preview.grantId)`. The named recipient calls
`resourceAccess(recipientContext).accept(preview.grantId)`. Use
`access.audit()` to check status and `access.revoke(preview.grantId)` to end
access. Recompute previews after any intervening write. Invite purposes enter
the digest but stay out of the event log and audit projection.

Every grant is an explicit subset. Viewers can read. Operators can also
deploy, configure and restore. Service and agent automation can read and
deploy. Only the resource owner can export, delete or share. Station policy
and authenticated scope restrictions can narrow these permissions. Indirect
jobs must authenticate in their own right. Check `authorize(action)` on each
read. A previous decision cannot authorize a future write.

The TypeScript service folds resource.Invited, resource.Accepted and
resource.Revoked facts per exact scope on each request. Concurrent updates
compare the stream sequence. The protobuf grant uses the CUE parser generated
from `sdk.cue` at replay. `test/resource-access.test.ts` exercises the
consumer and durable SQLite provider with negative and cross-client cases.

Run `node --import ./scripts/lib/ts-loader.mts packages/internal/core/sdk/proof/check.mts`
at the repository root. Z3 proves the same grant-window predicate used by
the authorizer accepts exactly the non-revoked interval from issuance
through the instant before expiry for arbitrary integer times. A mutation
that ignores revocation must have a counterexample. Authentication, clock
accuracy and store durability remain host assumptions. The invitation Pact
is replayed against the SQLite event in the focused suite.

## Operate a deployment

Construct `resourceCommands(host)` in the trusted host for each authenticated
caller. Resolve the owner and the exact deployment scope on the server.
All callers for a deployment share a durable event store with atomic
expected-sequence writes. Pass the effective actor scopes for restricted
sessions. Never derive a host, grant, owner or policy from command JSON.
The same function is the SDK client and the command handler for the other
transports. Its input is closed JSON. For example, a reader sends
`{"intent":"diagnose"}` to see a verified fact and proposed next step.
An unknown incident returns a redacted escalation containing the scope,
revision and evidence reference. Use opaque identifiers, never raw logs,
credentials, signed URLs or provider error text, in the observation.

1. Read `status` or `diagnose`. The host's observation must remain stable
   for a given probe, including its timestamp. A new probe invalidates
   outstanding plans. Observations and approvals have a five-minute horizon.
2. Send `{"intent":"propose","request":{"action":"retry","target":"v1","budgetMicros":0,"expiresAtMs":1893456000000}}`
   with a current expiry in Unix milliseconds. Retry, renew-certificate,
   expand-volume and refresh-binding require the corresponding verified
   incident and its revision. Promote needs a different target. Restore
   requires the rollback reference. Cleanup targets the current revision.
3. Review the outcome, executor, maximum charge, expiry, rollback pointer
   and digest with the owner. For a read-only requester the planned executor
   is the owner. Forward the returned approval object unchanged to the owner.
   The owner sends `{intent:"approve",approval}` in their own session. Sending
   a digest alone grants nothing. Approval and execution both require the exact active grant that named this executor. The owner may cancel before execution.
4. The named executor sends `{intent:"execute",operationId}`. Use
   `{intent:"inspect",operationId}` for the audit sequence and result.
   A durable claim precedes dispatch. A concurrent delivery can observe
   `started`. After a crash, reconcile that state with the provider using
   the operation ID before planning a new change. Replaying a claim never
   invokes the effect again.

Register only supported drivers. Each supplies a side-effect-free upper
bound in the deployment billing currency's millionths, an execution
function and an independent postcondition. A driver must pin the resource
and revision, enforce the budget and expiry at the provider, and use the
operation ID as the idempotency key. The service checks the bound at
proposal, approval and execution. After an attempt the host must take a
new probe. Recovery requires a distinct healthy fact measured between
dispatch and verification, inclusive, and a postcondition that returns
the boolean `true`. A thrown error, missing result or malformed verdict
records a failed operation. The service validates the completion before
appending it. Inspecting or replaying that result preserves the failure
without invoking the driver again.
For cleanup the probe must establish the health of the retained deployment
or environment and the driver must verify removal of the target. Keep
irreversible operations disabled when their safety conditions cannot be
verified. A missing driver returns `unsupported`.

The proof command also checks the approval claim model and a mutation
that omits compare-and-swap. The model assumes a linearizable append with
strictly increasing sequence and a single approved snapshot for an ID.
SQLite tests separately exercise concurrency, revocation, edited arguments,
probe failure and replay. Provider behavior and identity verification are
outside that proof.

The generated Protobuf and CUE records are in `data-models/access.proto`
and `data-models/sdk.cue`. The typed `ResourceCommand` input requires an
explicit intent, including singleton intents which a schema emitter can
represent as defaults. `ResourceOutcome` always includes a status. Neither
a missing intent nor an edited approval can select a write.

For bounded temporal validation, run from this package's `model` directory
with a local TLC installation.

```sh
java -cp "$TLA2TOOLS" tlc2.TLC -workers 1 -config ResourceOperation.cfg ResourceOperation.tla
```

The model covers two delivering clients and one viewer on a single
operation. It explores acceptance, cancellation, revocation, re-invitation,
stale facts, claim races and both health outcomes. An operation can remain
started after a crash. There is no liveness assumption about a provider.
The claim checks the exact executor grant and the service checks it again before dispatch. Setting `VerifyExecutor = FALSE` must violate `LiveExecutor`. Setting
`CompareSequence = FALSE` must violate current approval. Adding
`INVARIANT NoRecovery` must produce a witness for the recovery path.
The outcome model groups verifier responses into success, rejection
and malformed results. Setting `StrictVerdict = FALSE` must violate
`ExactOutcome`. Adding `INVARIANT NoMalformed` separately must reach
a malformed result. The SQLite consumer test checks the actual SDK
against 15 JavaScript values, including nonserializable verdicts.
The Z3 claim check separately requires a witness after removing the age
bound on the observation. It also proves the recovery window on integer timestamps using the production predicate, with a negative control that permits probes acquired before dispatch.

### Retry a local station release

Use `stationRetryHost` with the control plane's Compose release module.
This driver resumes a pending generation after a failed private health
probe. It supports a local `self` catalog with explicit verified-zero
prices and no reserved liability. Paid offers and uncertain costs fail
closed. A missing route after cleanup, a superseded attempt or a missing
failure signal returns an unknown condition.

The deployment scope's resource must be the exact station deployment ID
formed by joining tenant, project and environment with `:`. The release
controller and the authenticated operation host use the same actor and
event store. The station and release controller remain server-side.

```ts
import * as release from "@hobo/control-plane/release";
import { resourceCommands, stationRetryHost } from "@hobo-labs/platform-sdk/operators";

const review = release.planCompose(source, authority);
const station = release.openReleaseStation(db, review, provisioner);
const controller = {
  actor: access.actor,
  store,
  leases: station.releaseLeases(store.journal(), clock),
  driver: station.driver,
  authorize: authorizeRelease,
};
const operations = stationRetryHost(access, {
  release, controller, station, source, authority, generation,
  previous, port, probe: readLatestVerifiedProbe,
});
const result = await resourceCommands(operations)({ intent: "diagnose" });
```

Supply the reviewed Compose source and trusted placement authority. Use the
same UTC clock for the store and the lease host. Read the latest persisted
probe for this generation. Its revision is the generation, its rollback
reference is the previous generation or `unpublished` when `previous` is
null. Keep its timestamp stable until another probe runs. Use the published
port for the deployment. The provisioner must record a fresh health probe
when checking the retried workload.

The owner reviews and approves the proposed retry in a separate request.
An approval alone cannot call the driver. The durable claim, exact executor,
live grant, plan, catalog, expiry and controller policy must still permit
the retry inside the release lease. Success requires all dependencies to
pass their probes, a publication record, the expected station route and a
fresh healthy observation. An interrupted attempt requires reconciliation.

The focused station test replays recorded release progress before and
after a failed web probe on a database, volume, worker and web deployment.
It enumerates 576 combinations of route, publication, cleanup, two resource
states and probe result. The consumer replay does not test provider leases.

## Inspect and operate an application release

Create `releaseOperator` with the application name in `app`, a deadline in
`deadlineMs`, an abort signal and an authenticated `transport(path, init)`.
The transport supplies the session. Keep actor and tenant fields out of action
requests. Set `minimumAssurance` to `identical-bytes` when a provider revision
alone is insufficient.

Use `list` to select a release, then `release` and `plan` to inspect the
evidence and proposed changes. After an accepted `action`, pass
`response.operationId` to `operation` to follow its progress. An
`UNKNOWN_OUTCOME` means the service may have received the request. Reconcile
the original request with the operation history before retrying.
