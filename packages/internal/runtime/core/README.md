# @hobo/runtime-core

The **SDK runtime-primitives package**: app-facing authoring surfaces and the
deterministic-replay library that backs them.

- **Trainable methods (ADR-0025 / ADR-0125)** — `training(fn, opts)`,
  signature-only `training.define()` empty implementations served by a
  contract-derived stub (`defineGrounding()` is the same function under the
  name the registrations call that `hobo stub` generates for an ambient
  `@trainable declare class`, in `src/_generated/declared/<Class>.ts`;
  ADR-0128), the optional `@trainable` class decorator and `@intent` method
  decorator (including projects using `exactOptionalPropertyTypes`),
  the `"use training"` grounding lint, and `applyTrainingArtifact()` for
  apply-at-load promotion. See `src/training/`. The JSON types this surface
  is typed in (`JsonValue`, `JsonObject`, `JsonBag`) are exported from the
  root too, so a generated module whose exports infer `Trainable<JsonValue,
  JsonValue>` compiles with `declaration: true`.
- **Deterministic replay** (`./replay` export) — the replay/divergence/
  equivalence engine (ADR-0086).

## Naming: `runtime` vs `runtimes/`

These are different concerns that share a word:

- **`packages/internal/runtime/core` (`@hobo/runtime-core`, this package)** — the *SDK
  primitives* layer app code imports (`import { training } from
  "@hobo/runtime-core"`); no I/O, no substrate.
- **The other `packages/internal/runtime/*` members (e.g. `@hobo/runtime-local`)** — concrete *runtime
  backends* implementing the durable runtime ports (EventStore, Queue,
  Clock, component host) for a substrate. `runtime-local/src/replay.ts` is
  that backend's record/replay **link mode** (ADR-0076), not this package's
  replay engine.

The glossary's "Runtime" entry records the same disambiguation.

`WorkflowFailure` preserves an omitted step or cause as `undefined` rather than
manufacturing placeholder values.

## Durable messaging component hosts

`@hobo/runtime-core/durable-messaging-host` adapts one host-authorized
`DurableMessaging` port to the generated `hobo:durable-messaging` JavaScript
interface. The caller binds the port to the authenticated tenant and durable
instance; names and operation IDs supplied by a guest are not authorization.
A mandatory host authority checks current access before dispatch and again before
disclosing a response; the host must fence that authorization throughout each
call, including in-flight work that outlives a timeout. Instance-scoped
authorization is required for unfiltered audit events. The host issues a
separate instance-metadata grant for asynchronous `limits()` disclosure only
after authorizing the binding. Revocation is permanent for that grant; each
regrant requires a fresh grant and binding, and the host must propagate revocation
and fence in-flight work across processes. For `ensureSubscription`, the authorizer must authorize the supplied dead-letter
destination write as well as the source group. For `consume` and `nack`, the
authorizer must independently resolve the current subscription and authorize
its dead-letter destination write, including expiry-driven transfer;
source group permission alone is insufficient. Authorization is method-specific:
topic-wide `publish` and `compact` grants cover every subject and message and
all subscriptions affected by those operations. The callback does not receive
message subjects, bodies or attributes and cannot enforce content-level policy.
The adapter bounds and
detaches each request and response, converts WIT `u64`
values only when they fit a JavaScript safe integer, and checks receipt and
lease scope. An invalid operation envelope or malformed mutation input returns
`invalid-request` before dispatch for the current attempt. That result does not
resolve an earlier uncertain attempt using the same operation identity. Invalid
audit reads return `invalid-argument`. A lost reply, timeout, thrown provider call or
contradictory mutation response likewise returns `unknown`; none is treated as a
definite rejection.

Component startup checks the bound host's revocation before invocation and
before reporting a successful start. Revocation during startup yields an unknown
outcome; it does not prove that a component already invoked has stopped. The
bounded `MessagingScopeStartup` model checks those decisions for two independent
hosts and assumes that host revocation is propagated correctly.

`createDurableTopicPolicy` provides a provider-independent allow list for
application topic access. Each grant names a topic, whether publishing is
allowed, and the exact consumer groups and dead-letter destinations allowed
for subscriptions. It denies topic creation, compaction and unfiltered audit
reads. Its `verify` callback receives the current request and the captured
grant on dispatch and disclosure; the host must authenticate the principal and
independently verify the current subscription and dead-letter authority. The
policy snapshots its bounded grants and `revoke()` permanently denies access.
Use its `authorize` function as the host authorizer; revoke the limits grant and
fence in-flight work separately. A denied mutation returns `unknown` for its
operation ID because an earlier attempt could have committed.

`compileBindleTopicGrants` derives those grants from a Bindle application's
topic dependency edges and each topic's declared `publish` and `subscribe`
permissions. Supply one explicit runtime topic binding for every topic edge,
including the consumer groups and dead-letter destinations for subscriptions.
It rejects missing or extra bindings, duplicate runtime topic names and
unconfigured subscriptions. It returns each source resource name alongside its
grant so the host can attest the exact source-to-provider mapping. It does not
provision topics, authenticate the Bindle or verify the provider's state.


```ts
import { bindle } from "@hobo/bindles";
import {
  compileBindleTopicGrants,
  createDurableMessagingWitImports,
  createDurableTopicPolicy,
} from "@hobo/runtime-core/durable-messaging-host";

const shop = bindle("shop", (b) => {
  const orders = b.topic().allow("publish", "subscribe");
  return { orders, web: b.web().dependsOn(orders) };
});
const bindings = compileBindleTopicGrants({
  applicationName: "web",
  resources: shop.resources,
  edges: shop.edges,
  bindings: [{
    resourceName: "orders",
    topic: "orders",
    subscriptions: [{ consumerGroup: "fulfillment", deadLetterTopic: "orders-dlq" }],
  }],
});
const topicPolicy = createDurableTopicPolicy({
  grants: bindings.map((binding) => binding.grant),
  verify: (claim) => host.verifyTopicBindingAndCurrentSubscription(bindings, claim),
});

const imports = createDurableMessagingWitImports(authorizedMessagingPort, {
  lifecycle,
  limitsGrant,
  authorize: topicPolicy.authorize,
});
```

`createBindleTopicWitHost` connects that mapping to the asynchronous WIT host
for any `DurableMessaging` port. Its verifier receives the exact port, Bindle and
application names, resource binding, request and, for subscriptions, the configured group and
dead-letter destination. The trusted host must independently authenticate the
application, mapping, port and current provider state; a callback that simply
returns true does not establish those facts. Revoking the returned host policy
does not cancel an in-flight provider operation or revoke other processes.
The returned immutable `bindings` identify the runtime topic for each declared
resource, so a host can supply the mapping to the authenticated application.

```ts
import { createBindleTopicWitHost } from "@hobo/runtime-core/durable-messaging-host";

const topicHost = createBindleTopicWitHost(authorizedMessagingPort, {
  bindleName: shop.name,
  applicationName: "web",
  resources: shop.resources,
  edges: shop.edges,
  bindings: [{
    resourceName: "orders",
    topic: "orders",
    subscriptions: [{ consumerGroup: "fulfillment", deadLetterTopic: "orders-dlq" }],
  }],
}, {
  lifecycle,
  limitsGrant,
  verify: (claim) => host.verifyTopicBindingAndCurrentSubscription(claim),
});
// Expose topicHost.host to the authenticated asynchronous component instance.
// Call topicHost.revoke() when its authority is revoked.
```

For JavaScript application logic, the authenticated host can pass
`topicHost.topic("orders")` as the application's topic capability. The client
uses the declared runtime topic and configured dead-letter destination; the
application supplies a permitted consumer group and cannot substitute either.
Its asynchronous inputs and outcomes use the WIT types, including `bigint`
operation expiries. Create a distinct operation for each logical mutation and
reuse it only when retrying that mutation.

```ts
import { durableMessagingOperation } from "@hobo/core";

const orders = topicHost.topic("orders");
const operation = durableMessagingOperation(host.expiryMs, host.randomNonce);
const result = await orders.publish({
  operation: { id: operation.id, expiresAtMs: BigInt(operation.expiresAtMs) },
  message: { id: "order-1", subject: "created", payload: new Uint8Array([1]), attributes: [] },
});
// result.tag is committed, rejected, unknown or expired.
```

```ts
import {
  createDurableMessagingLifecycle,
  createDurableMessagingLimitsGrant,
  createDurableMessagingWitImports,
} from "@hobo/runtime-core/durable-messaging-host";

// Create these only after the host authenticates and authorizes the instance.
const lifecycle = createDurableMessagingLifecycle({ maxInFlight: 128 });
const limitsGrant = createDurableMessagingLimitsGrant();
const imports = createDurableMessagingWitImports(authorizedMessagingPort, {
  lifecycle,
  limitsGrant,
  authorize: (request) => host.verifyMessagingAccess(binding, request),
  timeoutMs: 30_000,
});
// On revocation, call limitsGrant.revoke() and revoke the host authority.
// A JS component host supplies `imports` for the authenticated binding.
```

Ports with an accessor-backed `limits` field are rejected by default without
running the accessor. A trusted embedding host can instead create a
`createDurableMessagingPortMetadataGrant` for one exact port and a detached
limits snapshot, with a synchronous verifier that independently authenticates
the port, the entire snapshot and the current metadata authority. Pass that
grant as `portMetadataGrant` when constructing the WIT host. The verifier is
checked before metadata disclosure, before dispatch, and after provider work
and disclosure authorization. Revoking the grant permanently closes that
binding; a false or throwing verifier fails closed. Revocation must also be
propagated to the provider's own metadata capability and other processes.
The verifier is trusted host code, not proof of its own source, and cannot
replace a held cross-process ownership fence, bounded stream disclosure or an
independent watchdog for blocked synchronous callbacks.
A synchronous metadata verifier must not return a promise. An ordinary native
promise is observed and refused; exotic or proxied promises are refused without
reading their thenables or constructors. The caller remains responsible for
handling any rejection from an exotic promise.

The host must isolate the JavaScript realm and its globals before loading the
bridge and throughout its lifetime; the bridge captures selected intrinsics,
but does not make an adversarial shared realm safe.

Timeouts do not cancel provider work. An in-flight slot remains occupied until
that work actually settles, even if the guest has already received `unknown`.
Retry only the same operation against the same independently authenticated
journal. After receipt expiry, fencing and draining previous attempts alone
cannot establish noncommit: a separately authenticated noncommit proof is also
needed before replacing the operation. Audit gaps or absent events do not prove
failure. Hosts must enforce the port's durable receipts, authorization and clock
requirements; validating the shape of a response cannot prove durability.
A consume receipt may replay an already expired or superseded lease. Before a
fenced handler effect, the host must independently verify current authorization
and lease ownership; the bridge checks their shape and scope only. The embedding
host must also bound component memory, call resources and serialized input
before JCO materializes JavaScript values. Share a single lifecycle across all
bindings for the authenticated instance in one process; `maxInFlight` applies
to that lifecycle and is not a fleet-wide quota. A trusted durable host authority
must enforce the corresponding cross-process fence and prevent a new lifecycle
from bypassing unresolved work. Creating a new in-memory lifecycle does not prove
old starts, calls, or executor credentials were fenced. Before replacement the
host must independently fence and drain old executors and reconcile unresolved
work, using authenticated noncommit evidence where noncommit is asserted.

`composeDurableMessagingWitHosts` combines explicit topic-to-host routes for
one component. Each source host must be branded and share the same lifecycle;
duplicate routes, revoked hosts, and mixed lifecycles are rejected. Supply
original hosts in a single flat list; nested compositions are rejected so
revocation of every source remains visible. Requests
still pass through the selected host's authorization. Revocation of any source
withholds in-flight results and disables the combined host. Limits are available
only when all sources report the same bounds within the 30-second combined
deadline. A failed, non-finite, or backwards clock read makes limits unavailable. Timed-out
checks retain their capacity until in-flight source work settles. Instance-wide event reads and
administration are unavailable. The caller supplies the mapping and must bind
each topic to its verified source.
The bounded `TopicHostComposition` model covers two sources, construction
checks, revocation, in-flight disclosure, and one sequential limits check with
a timeout or clock failure. It abstracts source implementations and is not a
proof of the TypeScript code.

For JCO components, `instantiateDurableMessagingAsync` links the native
`hobo:durable-messaging/messaging@0.1.0` asynchronous ABI using JSPI
suspension. It refuses a runtime lacking `WebAssembly.Suspending` and
`WebAssembly.promising`; Node 24 requires `--experimental-wasm-stack-switching`.
The trusted verifier must independently bind the component digest, its complete
import list, the supplied factory, its core Wasm modules and the exact branded
host binding, including its principal, instance and grant epoch. The host must
keep those artifacts and the binding immutable. Verification is a trusted,
bounded, nonblocking synchronous callback; the start timeout cannot interrupt it and begins after verification.
The adapter checks that the exact versioned interface is
present before passing JCO's short alias solely to that verified factory.
Configure JCO's JSPI transpiler to mark all nine imports and each
guest entry point that can call them as asynchronous. For example, a host that
has already identified the component and its factory can pass its independent
verification capability:

```ts
import {
  createDurableMessagingWitHost,
  instantiateDurableMessagingAsync,
} from "@hobo/runtime-core/durable-messaging-host";

// Reuse the instance lifecycle and limits grant from the authorized binding.
const messaging = createDurableMessagingWitHost(authorizedMessagingPort, {
  lifecycle,
  limitsGrant,
  authorize: (request) => host.verifyMessagingAccess(binding, request),
});
const start = await instantiateDurableMessagingAsync(messaging, {
  component: hostComponent,
  verify: (candidate, bindingHost) => host.verifyComponentAndBinding(candidate, bindingHost),
  timeoutMs: 30_000,
});
if (start.status === "started") {
  const app = start.value;
  // The host may invoke the verified component here.
} else if (start.status === "busy") {
  // This attempt did not start; the shared lifecycle is already in use.
} else {
  // Start effects are unknown; fence and reconcile before replacement.
}
```

A timed-out or failed start, or a factory that finishes while an import remains
active, returns `unknown` and permanently fences all bindings sharing that local
lifecycle. In-flight operations remain counted until they settle; late
verification cannot dispatch after the start deadline. The host must maintain an
independently authenticated complete record of start-time operation identities
and attempts, including those still in flight, or reconcile the whole fenced
instance and journal before replacement. `started` only means the factory
returned and no import remains active: it does not reconcile an import that
already returned `unknown`. The guest and host must retain and reconcile such
operations even when the factory ignores that result. A same-thread timer cannot
interrupt synchronous JavaScript or Wasm that never yields. Run untrusted
components under an independently enforceable worker or process watchdog with
CPU and memory limits; after termination, fence the executor and reconcile any
prior effects. The monotonic deadline detects an eventual late return but cannot
produce a result while the event loop is blocked.

This JCO/JSPI path executes native async WIT components. The existing Wasmtime
subprocess and JSON-only local component host do not yet link this interface;
this adapter does not enable those hosts by itself.

## Durable workflows

Fresh workflows claim a new journal atomically before user steps execute. Generated IDs use random UUIDs; a host that needs the ID to recover after a crash can pass `{ runId }` to `start` and persist that ID first. A duplicate ID is rejected, assuming the event store enforces its expected-sequence compare-and-set.

Workflow input must be an ordinary JSON tree. The engine captures a detached
input before the first asynchronous operation and passes that capture to the
workflow on start and resume, so later caller edits cannot change journal-bound
work. Values such as `undefined`, `NaN`, `-0`, `Date`, `BigInt`, maps, shared
or circular references, sparse arrays, proxies, accessors, hidden properties,
and frozen or non-extensible objects are refused. Objects and arrays must have
their standard prototypes and ordinary writable, enumerable, configurable data
properties; arrays must have only their indexed elements. Validation inspects
properties without invoking getters. Convert other inputs to explicit JSON values
before starting or resuming a run.

The input-capture model explores 18 states and 34 steps. This five-state
projection hides 22 same-label steps, including caller edits, and assumes the
JSON conversion and equality check correctly identify reproducible values.

```mermaid
stateDiagram-v2
  s0: Workflow input received
  s1: Input captured
  s2: Unreplayable input refused
  s3: Journal bound to input
  s4: Captured work executed
  [*] --> s0
  s0 --> s2: capture and validate input
  s0 --> s1: capture and validate input
  s1 --> s3: bind or read journal input
  s3 --> s4: execute captured input
```

An explicit run ID must be a nonempty primitive string for `start`, `resume`,
and `journal`. Omitting the ID on `start` generates one; explicitly passing
`null`, an empty string, a number, or an object is refused. This keeps the local
execution-fence key and the journal stream identity consistent.

The run-identity model checks 13 states and 20 steps for a running string ID,
another string ID and several invalid values. Its projection hides 13
same-label steps and assumes the two executions share the same local fence.

```mermaid
stateDiagram-v2
  s0: Run ID received
  s1: Distinct run admitted
  s2: Active run refused
  s3: Invalid ID refused
  s4: Distinct run may execute
  [*] --> s0
  s0 --> s3: validate and check local fence
  s0 --> s1: validate and check local fence
  s0 --> s2: validate and check local fence
  s1 --> s4: start execution
```

`resume` requires an existing `run.Started` and the original JSON-normalized input. Every `run.Started` must contain the input and a nonempty workflow name and seed; a record missing any of them, or carrying an unknown field, is refused. Workflow and agent names, run IDs and engine or replay seeds are `WorkflowName`, `WorkflowRunId` and `WorkflowSeed` brands; `workflowName`, `workflowRunId` and `workflowSeed` refuse an empty string, and `test/workflow-identity.type-tests.ts` checks that an unparsed one does not compile. Start, resume and replay adapters capture the definition's name, callback, tool bindings and capabilities before waiting, although the application callback and its external state remain trusted. Completed journaled steps are reused; a recorded `run.StepFailed` replays as failure without re-running the step. An external effect can repeat if the host crashes after the effect and before recording its completion. See the [workflow replay verification skill](../../../../.agents/skills/verify-workflow-replay/).

`replayRun` requires the recorded input, workflow name and seed and checks
them. An explicitly supplied seed must match the recorded seed. Replay captures input, options, and callback references
before waiting for the journal. Workflow callbacks and the journal remain
trusted; a callback can still read mutable application state, and a matching
workflow name does not identify a specific code version. The replay report
contains the resulting state digest but does not automatically compare it with
the recorded terminal result.

The replay-binding model explores 42 states and 76 steps. This five-state
projection hides 50 same-label steps, including caller edits, and assumes the
journal observations and snapshot operations are truthful.

```mermaid
stateDiagram-v2
  s0: Replay requested
  s1: Input and callbacks captured
  s2: Recorded context refused
  s3: Recorded context verified
  s4: Captured workflow replayed
  [*] --> s0
  s0 --> s1: capture request
  s1 --> s2: compare journal context
  s1 --> s3: compare journal context
  s3 --> s4: replay captured work
```

`assertReplayEqualsLive` synchronously runs a fold with different `Date.now`
and `Math.random` values, then restores their original property descriptors,
including if setup or the fold throws. Those temporary overrides affect any
synchronous code called by the fold. They cannot detect all nondeterminism,
such as `new Date()` or reads from external state, and callbacks must not make
the intrinsic properties impossible to restore.

Replay sequence vectors retain stream IDs such as `__proto__` and
`constructor`; an explicit target vector uses only its own string entries,
including non-enumerable ones. The harness captures their values once before
filtering events and captures the supplied events before running either fold,
so caller edits during a fold cannot change the reported boundary or read set.
Event sequence numbers and target limits must be non-negative safe integers;
replay refuses an unsafe journal sequence before calling workflow callbacks.
Replay report parsing also rejects unsafe positions. The values remain trusted
as observations of the underlying event store.

Stream IDs must be nonempty primitive strings, and report run IDs and seeds are branded;
parsed evidence also requires primitive strings in its other string fields.
Resume, replay and journal reads refuse records returned for a different
run's stream before using them. This checks the reader's returned identities;
it does not authenticate the journal or prove that its contents are complete.

Replay reports and divergence records use locale-independent UTF-16 ordering
for keys and event identifiers, so equivalent JSON objects do not acquire
different digests when the machine locale or insertion order changes.

Use `parseReplayReportProtoJson` or `parseReplayDivergenceProtoJson` for
protobuf JSON, and `parseReplayReportBinary` or `parseReplayDivergenceBinary`
for protobuf bytes. These adapters restore omitted empty arrays, accept exact
safe `uint64` sequence positions, and apply the same domain checks as the
strict parsers. The binary adapters also reject overflowing varints and
deprecated protobuf groups. Unknown ordinary binary fields remain allowed.
The adapters capture inputs before validation; JSON accessors, proxies, cycles,
sparse arrays and nesting deeper than 100 are refused, while frozen ordinary
JSON values are accepted. Binary decoding uses a detached copy of the bytes.
JSON numeric values are checked as received; a number already rounded before
the adapter receives it cannot be recovered, so use protobuf JSON strings for
large integer positions. These checks do not authenticate the evidence.
Replay reports freeze their fields, sequence vectors and entries. Divergence
records also capture and freeze their order arrays, so later caller changes
cannot alter the evidence. Their TypeScript fields are readonly.

Within one loaded runtime module, `start` and `resume` refuse another active
execution with the same run ID and the same `EventStoreWriter` object, even
when different engine instances share it. If a parent exits with a durable
command still running, the local fence remains until that command settles;
an indefinitely pending command therefore keeps the run unavailable in that
process. Different writer objects, workers and processes still require
host-side fencing, even if they address the same database. Direct effects
outside the tracked workflow commands are not covered.

Within one execution, journal appends are serialized even when workflow steps
run concurrently. If an append fails or its result is uncertain, later appends
in that execution fail with the same error; use a fresh `resume` to reread the
durable journal. An effect already authorized before the failure may still be
running, and separate executions are not fenced by this queue. The local
execution fence described above covers shared writer objects only. A journal at
`Number.MAX_SAFE_INTEGER` cannot accept another event until its sequence format
is migrated; invalid or exhausted sequences fail before the next step runs.

The local-execution model explores 16 states and 40 steps. Its four-state
projection hides 16 same-label steps and assumes the attempts share the same
writer object and loaded runtime module.

```mermaid
stateDiagram-v2
  s0: Run available for execution
  s1: Execution owns local fence
  s2: Execution has an active command
  s3: Parent exited while command is pending
  [*] --> s0
  s0 --> s1: claim run
  s1 --> s0: parent exits
  s1 --> s2: start durable command
  s2 --> s1: command settles
  s2 --> s3: parent exits
  s3 --> s0: command settles
```

Workflow and step results must be ordinary JSON trees or top-level `undefined`.
Dates, non-finite numbers, shared or circular references, accessors, proxies,
sparse arrays, frozen objects and other values that cannot be faithfully
replayed are refused. Results are captured before storage waits, so later edits
to the original do not change the first returned value. An unsupported result
raises a workflow failure; an unsupported step result also records a step
failure. A journaled `run.StepFailed` replays by rethrowing that failure without
re-running the step effect. Convert other values to explicit JSON.

The [workflow replay verification skill](../../../../.agents/skills/verify-workflow-replay/)
includes statecharts and bounded models for input and result capture. They
check 18 input states and 15 result states, including start and resume input
isolation (mutation checks on those capture sites), edits around journal
writes, and restarts. A 16-state model checks run-ID validation.

A missing earlier step outcome is accepted only when that step was scheduled;
this permits recovery when parallel steps finish out of order. Replay validates
the recorded name before running the unfinished step and reuses later saved
outcomes. A workflow may catch a step failure, perform compensating steps, and
complete. Replay rethrows the saved failure into the workflow so it can take
the same path. The workflow cannot record either terminal state while a prior
outcome remains unconsumed. The bounded models check these paths and guards.

Resuming a completed or failed run returns its recorded terminal outcome without
calling the workflow or appending another event. An unawaited step
aborts the execution before a terminal fact is written, so it cannot corrupt a
sealed run. A journal with multiple
terminal facts is rejected before returning an outcome. Before execution or replay,
a journal must start with exactly one `run.Started`, have contiguous
safe-integer sequences beginning at one, have no record after a terminal
outcome and contain no unknown reserved `run.*` records. That reserved set
includes `run.HookResumed` and `run.SleepDeadlineSet`. A `run.Started` fact
may also carry `commandTreeVersion: 3`; readers ignore that field and refuse
any other version. When `run.SleepScheduled` records no deadline, the matching
`run.SleepDeadlineSet` fact supplies it. The command tree is
validated and missing completion evidence is refused. A damaged history may need reconciliation;
`journal()` remains available to inspect it when the stream identity matches.

The journal-history model checks 298 bounded states. This projection hides 144
internal steps that do not change a displayed state.

```mermaid
stateDiagram-v2
  s0: Journal received
  s1: History validated
  s2: Damaged history refused
  s3: History used
  [*] --> s0
  s0 --> s2: check visible history
  s0 --> s1: check visible history
  s1 --> s3: resume or replay
```

Application `ctx.emit` event types cannot begin with `run.`; those names belong
to the workflow engine. New journals include command identity in each emitted
event's metadata. Resume and parent retries reuse a committed event and return
its original sequence, including when the write response was lost. Changed
event type, payload, or order aborts the execution. The event store must
preserve this metadata and provide atomic expected-sequence writes. SQLite
normalizes a null event payload to `{}`; the metadata preserves the original
command value for recovery.

The journal and its writer are trusted: records written by another writer
cannot be authenticated retroactively. A truncated tail or records that a
reader has removed and renumbered cannot be detected from the visible prefix
alone.

The event-recovery model explores five distinct states. Its projection hides one
internal transition that does not change the displayed state.

```mermaid
stateDiagram-v2
  s0: Event not yet recorded
  s1: Stopped before event commit
  s2: Event recorded
  s3: Event committed, response lost
  s4: Original event sequence returned
  [*] --> s0
  s0 --> s1: host stops or write response lost before commit
  s0 --> s2: write event or lose response
  s0 --> s3: write event or lose response
  s1 --> s0: resume and read journal
  s2 --> s3: host stops
  s2 --> s4: return recorded sequence
  s3 --> s2: resume and read journal
```

The journal-authority model explores 10 distinct states. Its projection hides
five internal transitions that do not change the displayed state.

```mermaid
stateDiagram-v2
  s0: Workflow running
  s1: Terminal evidence recorded
  s2: Terminal result returned
  s3: Terminal evidence damaged
  s4: Invalid history refused
  [*] --> s0
  s0 --> s1: record runtime outcome
  s1 --> s2: validate and resume
  s1 --> s3: history damaged
  s3 --> s4: validate and resume
```

Replay checks each recorded sleep in order and refuses missing, changed, or
unused sleep records and unused completed steps. Existing sleep records without
an index are read in journal order; indexed records must also match their
position. Resume checks previously recorded step and sleep commands before
continuing, and a changed or shortened history aborts the execution even if
application code catches the error.

Journals record the parent of each step or sleep, including across
concurrent step bodies. Resume matches commands in order within each parent,
reuses completed nested steps and sleeps, and replays recorded step failures.
Retries of a parent reuse completed child commands. Replay can use a completed
parent when nested steps have outcomes and nested sleeps have completion facts;
it refuses children that were unfinished when the parent ended. Histories also
include `ctx.emit` commands in each parent's ordered history. A step or sleep
recorded without a parent belongs to the root.

Await `ctx.step`, `ctx.sleep`, and `ctx.emit` before returning from
their parent. If a parent finishes with one of these commands still pending,
the execution aborts without writing a terminal result and refuses further
queued journal writes. A callback that retains a closed asynchronous parent
scope cannot start another command. A storage write or external effect already
in progress may still finish, so the host must account for it before resuming.
These checks do not control arbitrary effects performed directly by workflow
code or callbacks invoked from an unrelated asynchronous context.

The nested-resume model explores 72 distinct states. Its projection hides 111
internal transitions that do not change the displayed state.

```mermaid
stateDiagram-v2
  s0: No child results recorded
  s1: Parents recovering or running
  s2: History divergence stops execution
  s3: One child result recorded
  s4: Both child results recorded
  [*] --> s0
  s0 --> s1: enter or retry parent
  s1 --> s0: host stops parent
  s1 --> s2: recorded child differs
  s1 --> s3: finish parent after child or host stops parent
  s3 --> s1: enter or retry parent
  s1 --> s4: finish parent after child or host stops parent
  s4 --> s1: enter or retry parent
```

The command-lifetime model explores 14 distinct states. This projection hides
11 internal transitions that do not change the displayed state.

```mermaid
stateDiagram-v2
  s0: Scope open
  s1: Scope completed
  s2: Command outstanding
  s3: Scope aborted
  s4: Command finished
  [*] --> s0
  s0 --> s1: finish scope
  s0 --> s2: schedule command
  s2 --> s3: finish scope
  s2 --> s4: finish command
  s4 --> s1: finish scope
```

`ctx.sleep` records its deadline before waiting, rechecks the clock after
each wake-up, and records completion after the deadline. If a host stops, an
explicit `resume` uses that same deadline and reuses a completion that was
committed before a response was lost; time spent offline counts toward the delay.
New-format replay rejects missing, duplicate, or early completion evidence. A
running host uses Node timers by
default. Tests and other hosts can supply `clock` and `wait` to the workflow
engine; the clock must report accurate nonnegative integer milliseconds and
the waiter must eventually return. The host must arrange recovery and call
`resume`: this engine does not automatically discover or wake stopped runs.
Concurrent resumes through separate writers or processes require host-side
fencing.

The sleep-completion model explores 12 distinct states. Its projection hides nine
clock and other transitions that do not change the displayed state.

```mermaid
stateDiagram-v2
  s0: Waiting for deadline
  s1: Host stopped before completion
  s2: Completion committed, response lost
  s3: Completion recorded
  s4: Sleep returned
  [*] --> s0
  s0 --> s1: host stops
  s1 --> s0: resume and read journal
  s0 --> s2: record completion or lose response
  s0 --> s3: record completion or lose response
  s2 --> s3: resume and read journal
  s3 --> s2: host stops
  s3 --> s4: return after completion
```

Every `run.SleepScheduled` record carries its scheduled time and deadline; a
record without them is refused.

The terminal-outcome model explores 15 distinct states and 18 transitions.
The verification runner also checks that a resume which writes a second
terminal fact violates the model's invariant.
This projection hides ten transitions that do not change the displayed state;
it shows the modeled flow, rather than a trace of one execution.

```mermaid
stateDiagram-v2
  [*] --> Running
  Running --> Completed: record terminal outcome
  Running --> Failed: record terminal outcome
  Completed --> ResultReturned: return recorded outcome
  Failed --> FailureReturned: return recorded outcome
```

The timer replay model explores 120 distinct states. This projection hides 53
transitions that do not change the displayed state.

```mermaid
stateDiagram-v2
  s0: Checking recorded sleeps
  s1: Matching sleep consumed
  s2: Replay rejected
  s3: Recorded sleeps match
  [*] --> s0
  s0 --> s1: compare next sleep
  s0 --> s2: compare next sleep or check for remaining sleeps
  s0 --> s3: check for remaining sleeps
  s1 --> s2: compare next sleep or check for remaining sleeps
  s1 --> s3: check for remaining sleeps
```

The sleep-deadline model explores 22 distinct states. The projection hides 20
clock or wake-up transitions that do not change the displayed state.

```mermaid
stateDiagram-v2
  s0: Sleep requested
  s1: Waiting for deadline
  s2: Host stopped
  s3: Deadline reached
  [*] --> s0
  s0 --> s1: record deadline
  s1 --> s2: host stops
  s2 --> s1: resume with recorded deadline
  s1 --> s3: recheck deadline
```

### Durable topic provisioning

The asynchronous messaging host provisions each declared topic and its
dead-letter journals through a provider-neutral administrative port. It checks
the full bounded request before dispatch and returns completed, uncertain and
unattempted work explicitly. Callers must persist operation identities and
reuse them when reconciling uncertain outcomes. The finite provisioning model
assumes that the selected provider honors idempotent replay.
Its retry transition abstracts replay of previously confirmed operations before
the operation whose outcome is unknown.

A scoped topic host is exposed only after all of its declared journals are
confirmed. Rejected or uncertain provisioning leaves the host unavailable.
`prepareBindleTopicWitHost` performs that preparation using the caller's
persisted operation identities. The host and provisioner use the same validated
binding snapshot if caller-owned input changes during preparation.

`createBindleTopicPreparation` shares concurrent and synchronously reentrant
preparation attempts. Retries reuse the captured operation identities, which the
caller must persist across restarts.

The durable messaging boundary captures its array mapping intrinsic before
processing Bindle graphs and provider results. Later changes to
`Array.prototype.map` cannot change the grants or mapped message data.

The async topic WIT interface returns `available` or `unavailable` for limits.
Malformed requests return `invalid-request` before provider dispatch. This
outcome describes the current attempt only; it does not settle an earlier
uncertain attempt with the same operation identity. An uncertain dispatched
mutation retains its operation identity. The finite `TopicInterfaceOutcome` model checks those distinctions
under abstract validation, authorization and provider assumptions; it does not
prove the implementation or provider.

`createDurableQueueWitHost` in `@hobo/runtime-core/durable-queue-host` exposes the
asynchronous queue component interface around a `DurableQueue` provider. It
checks and copies component requests and provider responses, returns an explicit
`invalid-request` for invalid input before dispatch, authorizes dispatch
and disclosure, and reports an uncertain outcome when a call times out, access
is denied, or a response cannot be trusted. Work that outlives a timeout keeps
its per-host capacity slot until it settles; a repeated in-flight operation is
not dispatched again by that host. Deadline observation and the in-flight guard
use captured intrinsics; result variants have no inherited `then` property. The
host does not dispatch if its timer cannot be armed or has already expired, and
releases that unused capacity. A timer cancellation failure does not discard a
completed result. The same timer rules apply to topic, job and schedule
mutations and SQLite queue-store operations. The finite `MessagingOperationTimer` model checks these cases and
capacity retention after dispatch; it does not prove the hosts or their providers.
The provider must durably bind operation IDs to exact requests, fence leases, and
supply idempotent replay across hosts and
restarts. The host creator must authenticate and scope the queue binding, attest
the limits, supply a trusted clock and authorization callback, and bound the
number of host instances. A synchronous blocked callback cannot be interrupted
by the deadline. The bounded queue model describes a single-dispatch abstraction;
it does not prove this host or the provider's replay and durability assumptions.
An `invalid-request` outcome describes only the current attempt and cannot
settle an earlier uncertain attempt with the same operation identity. The finite
`QueueInputOutcome` model checks that distinction and unknown outcomes after an
uncertain dispatch; it abstracts validation and provider
behavior. The host does not itself implement or map a cloud queue.

`createSchedulerWitHost` accepts identified interval and cron registrations.
Cron requests use a bounded five-field ASCII expression; the selected provider
validates the expression's semantics. A provider without cron support returns
`unsupported`. A timeout or an unverified response after dispatch returns
`unknown` with the schedule identity, and occupied capacity remains held until
the provider operation settles. The finite `SchedulerOutcome` model covers
interval, expression and job outcomes, including grant withdrawal between the first
check and dispatch and throwing, non-finite, or backwards clock readings before
or after dispatch. The model abstracts
the clock, timer, authority and provider; it does not prove their implementations.
Timer setup and timeout failures are covered separately by `MessagingOperationTimer`.

`createBindleQueueWitHost` in `@hobo/runtime-core/bindle-queue-host` binds the
named queues used by one application in a captured Bindle graph. Each queue
requires a distinct supplied port, limits and a bounded host configuration. The
host enforces that queue's declared enqueue and dequeue grants; lease settlement
requires dequeue. Other resource kinds can coexist in the graph. Its verifier
receives the Bindle, application, grant, actual port and operation at dispatch
and disclosure. The caller must attest that each named port really addresses the
intended queue; different wrappers may still alias the same backend. Revocation
denies later dispatch and disclosure, but cannot undo a dispatched operation.
An unknown outcome must be reconciled using its original operation ID.
Queue grant capture and lookup use bounded indexed traversal and captured
intrinsics, so changes to array helpers cannot broaden a declared grant.
`compileBindleKvGrants` in `@hobo/runtime-core/bindle-kv-grants` captures the
named key-value dependencies and their declared get, set and delete operations
using the same graph validation. It rejects missing or duplicate edges, empty
or unsupported grants, and resource dependencies on a key-value declaration.
It does not provide a key-value transport, enforce the grants at runtime, or
implement the synchronous WASI key-value store.
`createBindleKvScopeFromWit` binds an asynchronous WIT key-value host to those
grants. It forwards get, set and delete and preserves denied and uncertain
mutation outcomes; its verifier must attest the selected port and authorize
dispatch and disclosure.
The bounded `BindleKvGrants` model checks two stores and all combinations of
the three operations, with counterexamples for missing, broadened and extra
grants. It models graph capture and does not prove the TypeScript implementation.
`compileBindleBucketGrants` uses the same bounded graph capture for named bucket
dependencies and their read, write and delete grants. It does not itself provide
object storage, blob events, presigned URLs, or an application binding. The
`BindleKvGrants` model has the same three-operation capture structure; it does
not prove bucket storage behavior.
`createBindleBucketScope` in `@hobo/runtime-core/bindle-bucket-host` builds an
asynchronous object store on a host-supplied byte store. It scopes named read,
write and delete operations, checks content digests and metadata, and preserves
unknown mutation outcomes. Bodies are limited to 20,480 bytes, names to 512
UTF-8 bytes, and content types to 512 ASCII bytes. Object keys include the
bindle and bucket identity. The host must attest that this byte-store namespace
is isolated from raw key-value clients and other tenants; prefixes alone do not
provide authority or tenant isolation. The underlying store must atomically
replace a single value and support at least 32,768 bytes per value. Blob events,
presigned URLs, streaming and the synchronous WASI blobstore interface are not
implemented. The bounded `BindleBucketObjects` model checks abstract two-bucket
key separation; it does not prove the hash, byte encoding, implementation or
provider behavior.
The bounded `ObjectWitOutcome` model checks pre-dispatch denial and uncertain
mutation results. It assumes each provider correctly distinguishes pre-dispatch
errors from a lost response; it does not prove the adapter or provider behavior.
It replaces the AWS-specific `AwsS3WitOutcome` model, and HoBo Pricing CI
checks it once for every object host.
The scope also exposes a `hobo:blobstore/store@0.1.0` async WIT host. The host
preserves unknown mutation identities, validates object size and digest, and
returns an unavailable denial for an unreadable object.
`instantiateBindleBucketAsync` applies the same verified startup, timeout and
scope fencing as the key-value starter, using the bucket's exact async import.
The `BindleKvStartup` model covers the shared abstract lifecycle; it does not
prove the implementation, object encoding, verifier or provider behavior.
`instantiateBindleStorageAsync` can instead start one verified component with
both scoped key-value and bucket imports. If either scope is unavailable,
busy, or still has work in flight, startup does not publish an instance. A
failed or timed-out startup revokes both scopes. The finite
`BindleStorageStartup` model checks four-scope storage and operation-host
combinations under abstract authority and provider assumptions; it does not
prove the implementation.
`createBindleKvScope` in `@hobo/runtime-core/bindle-kv-host` wraps one
host-attested asynchronous byte store with the named grant. It checks authority
at dispatch and disclosure, copies byte values, limits outstanding calls, and
returns an unknown outcome for a mutation that may have been dispatched when a
reply is lost, malformed, delayed or no longer authorized. A timeout retains
capacity until the underlying call settles. A synchronous exception, invalid
promise or nonsynchronous authority quarantines that slot for the life of the
scope because the host cannot observe whether associated work has stopped.
Provider calls must return same-realm native promises without an own
constructor override; other promise implementations are refused and quarantine
the slot.
The host must verify the port's identity and storage isolation and reconcile
unknown mutations before retrying. A provider's bounded reconciliation identity
is preserved when supplied; a host timeout may have no identity. The scope
does not interrupt synchronous callbacks or implement a WASI component host.
The finite `BindleKvScope` model checks one call with all three operations,
revocation, timeout, late settlement and quarantined capacity. It does not prove
the implementation, provider, callback authority or storage isolation. The scope also exposes a
`wit` host for `hobo:keyvalue/store@0.1.0`; its async operations preserve denied
outcomes and explicit unknown mutation outcomes. `instantiateBindleKvAsync`
connects this host to a factory after the caller independently verifies the
captured component digest, import list and factory. It requires JavaScript
Promise Integration, serializes startup with the scope's outstanding calls, and
returns `unknown` and revokes the scope if startup times out, fails, or returns
with operations still outstanding. The host must reconcile uncertain mutations
and create a new scope before retrying. A caller must not use the scope from
another component during startup. The bounded `BindleKvStartup` model describes
startup fencing, not component identity, provider behavior or a proof of the
implementation. For a component with both key-value and bucket imports, use
`instantiateBindleStorageAsync` with both independently verified scopes.
`instantiateBindleStorageQueueAsync` adds a scoped queue to the same verified
startup and fences all three scopes if startup fails or times out.
`instantiateBindleMessagingStorageAsync` additionally binds the async topic
host and fences all four scopes together. If revocation or the startup deadline
occurs while the component factory is running, startup returns `unknown` and a
late result cannot publish an instance. The host must reconcile any uncertain
provider effects before retrying with new scopes. `instantiateBindleQueueAsync`
starts a queue-only component under the same identity, import, deadline and
outstanding-operation checks.
`createBindleRemoteQueueWitHost` accepts asynchronous WIT transports instead of
local queue ports. It checks the remote limits and verifies the actual transport
as well as the named grant before dispatch, and validates remote responses.

The finite `BindleQueueHost` model checks two queues and all queue operations,
assuming correct port attestation. It checks dispatch grants and binding
identity, and uses counterexamples to test the strength of its invariants. It
does not prove the TypeScript implementation or the port attestation.

The atomic queue transition function records bounded operation receipts, message
idempotency, lease generations, and explicit capacity, identifier exhaustion and
delivery exhaustion outcomes. Exhausted messages remain retained until a trusted
owner redrives them. There is no dead-letter operation, so a finite queue can
require operator reconciliation.

`createAtomicDurableQueue` from `@hobo/runtime-core/atomic-durable-queue` connects the
transition function to an injected atomic store. The store must provide durable,
linearizable reads and compare-and-swap over one exclusively owned, epoch-fenced
record. The provider reconstructs state from a versioned log, checks its revision
and declared limits, and returns unknown on an ambiguous write. Factory-backed
inspection identifies the exact store and captured limits for host binding; it
does not authenticate the storage service or prove its semantics. All writers
must use the same monotonic clock. The log allows at most 512 state-changing operations
between checkpoints and 256 KiB for the entire record, including its checkpoint.
New operations return unknown when either bound is reached.

`createSqliteAtomicQueueStore` from `@hobo/runtime-core/sqlite-atomic-queue-store`
implements that record using SQLite statements and a host-supplied asynchronous
SQL executor. Queue keys are limited to 128 ASCII letters, digits, dots, colons,
underscores and hyphens; state is limited to 256 KiB. Each store admits at most
32 outstanding calls and waits at most 10 seconds per call. The executor may
return SQLite blobs as byte arrays or `Uint8Array` values. Timed-out calls
retain capacity until the executor settles. A failed or ambiguous write returns
`unknown`, including a revision conflict; callers must reconcile it by reading
the durable record. The host must provide durable SQLite storage, exclusive
ownership and epoch fencing, and bound the number of queue keys and disk usage.
The bounded `AtomicQueueCas` model assumes linearizable compare-and-swap; it
does not prove SQLite or the host. This store does not configure an IaC provider
or bind an application to a queue.

A trusted owner may call `compact()` to atomically checkpoint messages, lease
counters and unexpired receipts and prune expired receipts. It returns
`compacted`, `empty` or `unknown`; an unknown compaction may have committed and
may be retried. Compaction consumes storage reads and writes and is not exposed
through the component queue interface. It does not reclaim retained messages, and
may itself return unknown if the checkpoint does not fit. The owner must authorize
compaction, fence old writers and preserve the record across restarts; deleting it
destroys receipts and idempotency history. The checkpoint codec checks structure,
limits, identities, lease references and delivery content, but cannot prove the
history of an externally forged record. The log version must change when replay
semantics change.

The queue runtime exports request snapshot helpers so hosts can copy and validate
a complete operation before invoking authorization callbacks. Factory inspection
identifies the exact store and captured limits; the host must still authenticate
that store and its authority.

Queue checkpoints accept strictly increasing message identities with gaps, so a
future authorized reclamation can preserve the monotonic next identity. Live
receipts must still refer to a retained message.

A trusted owner can call `reclaimCompleted()` to remove completed messages once
all unexpired committed receipts that reference them have expired. It atomically
checkpoints the survivors with a revision fence; an `unknown` response may have
committed and can be retried. Reclamation ends message-key deduplication for each
removed message, so a later enqueue with the same key creates a new message and
the owner must choose its retention window accordingly. Active and exhausted
messages are never reclaimed by this operation. This does not provide a
dead-letter operation.

A trusted owner can call `redriveExhausted({ operation, messageId })` after the
last lease and all live committed receipts for the message expire. It requeues
the same message and key, resets its delivery attempt count, and keeps the lease
sequence monotonic. The operation ID must be persisted and reused after an
unknown response; a replay returns its recorded result without redriving again.
A rejected operation is final for that ID: use a new ID after resolving the
reason for rejection. The operation does not move data to a dead-letter queue.

A trusted owner can call `inspectExhausted()` to obtain at most `batchSize`
exhausted messages whose final lease has expired, including copied payloads and
attributes. `nextPage` contains the message-ID cursor, revision, and observation
time; pass it to the next inspection to continue the same snapshot. The queue
returns `changed` if the revision differs, so restart the scan. Lease expiry
between pages does not change the observation time; start a new scan to include
messages that became eligible later. The returned revision and observation
time describe a snapshot, which can become stale immediately. Inspection reads
the store twice to recheck authorization and revision before disclosure. Hosts must
revalidate and fence ownership before acting, protect payloads, and use an
idempotent destination when exporting data. The component queue does not expose
this inspection API.

After an owner has independently confirmed a durable external dead-letter export,
it can call `confirmExhaustedExport({ operation, messageId, expectedRevision,
exportReceipt })` with the inspection revision and a bounded destination receipt.
The queue records that receipt and marks the exhausted message completed using a
conditional write and verifies the historical revision when replaying the log.
It does not send or verify the external export: the trusted
host must authenticate the receipt, ensure destination durability and idempotency,
and reconcile unknown sink and queue outcomes. A stale inspection or uncertain
queue write returns `unknown` with the same operation ID. Retry the same request
first; if the queue changed, inspect again and reconcile the sink before issuing
a new operation. Completed-message reclamation is separate and waits for live
receipts to expire.

`@hobo/runtime-core/durable-topic-reducer` exposes the bounded topic state
transitions independently of a hosting provider. It does not persist state,
serialize concurrent transitions, issue operation receipts, authenticate a
caller or provide a messaging transport; a host must supply those guarantees.

`@hobo/runtime-core/durable-topic-journal` provides a SQLite receipt journal for
the reducer. The supplied database must serialize isolated transactions and
atomically commit state and receipts, and the host must enforce ownership,
authorization, clock and semantic identity. An unknown outcome requires
reconciliation using the same operation identity before its original expiry.
An `expired` result does not establish whether an earlier attempt committed.
If authorization is revoked after commit, the journal withholds the receipt;
an authorized owner can reconcile it before the original expiry.

`@hobo/runtime-core/atomic-topic-port` provides an asynchronous durable messaging
port over an atomic compare-and-swap store. Set `topic` and `additionalTopics`
to the complete shared bus, including dead-letter destinations. Each port is
scoped to its primary topic; ports can share a store when their complete topic
set, scope and semantic digest match. The port initializes the declared topics
together and pins that set into the journal semantics. It supports publishing,
subscriptions, consumption, acknowledgements, negative acknowledgements and
compaction. Event reads require an `authorizeEvents` callback for the complete
bus because an audit page can include every declared topic. A revoked grant or
uncertain read returns `unavailable`; without the callback, event reads are
unsupported.

The atomic journal stores state and operation receipts together in one 256-KiB
snapshot. An oversized snapshot, conflicting write, revoked grant or uncertain
storage response yields `unknown`; retry the same operation and request before
expiry to recover a committed receipt. The host must provide a strongly
consistent store, fence other writers, authorize each operation and maintain a
truthful clock. The bounded atomic-journal model checks two concurrent writers
and treats compare-and-swap as atomic; it does not prove a storage provider or
the implementation.

The bounded topic and declared-topic models live alongside the provider-neutral
runtime. They assume transactional persistence, a truthful clock, ownership and
authorization; they do not prove the implementation or those host guarantees.

The bounded `TopicJournal` model covers retries, authorization at start and
disclosure, digest changes, expiry, and unknown results before and after an
effect. It explores at most three attempts for one operation and assumes atomic
transactions and truthful host authorization. Its start step abstracts an
authorized operation after the transaction clock check; it does not prove the
code or provider behavior.

`@hobo/runtime-core/atomic-topic-journal` adapts a host-provided atomic store to
the durable topic journal. Each update reads a revision and conditionally swaps
the complete journal snapshot, including operation receipts. The snapshot is
bounded to 256 KiB. A concurrent revision change or an uncertain store response
is reported as an unknown journal outcome; retry the same operation identity
and reconcile before its expiry. The host must provide a linearizable
compare-and-swap store, enforce exclusive ownership and account for storage.
The bounded `AtomicTopicJournal` model explores two competing writers and lost
acknowledgements under those store assumptions; it does not prove the store or
runtime implementation.

The bounded queue actor capacity model checks concurrent admissions, timed-out
calls with SQL still pending, and prevention of new SQL after return. It models
three calls with two slots; runtime tests check the adapter against that behavior.

`createRemoteDurableQueueWitHost` wraps an asynchronous WIT queue transport with
the same bounded host interface. Before dispatch it checks that the remote limits
exactly match the configured limits; unavailable or mismatched limits make the
operation unknown. It validates remote receipts, copies message data, and holds
capacity for timed-out work until the transport settles. The host authorization
callback must verify the intended remote endpoint and caller scope.
The bounded queue grant model also checks that declared verbs are unique and
match the actor's permissions, and that lease settlement requires dequeue
permission. It covers both permission subsets and all supported queue actions.

`createBindleExternalScope` captures the declared external HTTPS endpoints for
an application's dependency edges. The host keeps the returned scope and gives
only its `access` capability to application code; captured claims remain on the
host scope. `access.external(name)` returns `unknown-resource` for an
undeclared name and `unavailable` when the host verifier denies access, the
scope is revoked, or authorization cannot be confirmed. Authorization is
checked on each access; a reentrant check cannot disclose a nested binding.
The captured endpoint configuration contains no credentials, query strings or
fragments. The verifier must bind each claim to the intended external service
and the host's financial inventory. The scope neither checks reachability nor
admits requests against a budget.

The `verify-bindle-external-scope` model checks host-claim separation and bounded
authorization, revocation and reentrancy scenarios. It assumes the host verifier's decisions accurately
represent the intended service and does not prove an external service's state.

## Actor placement requirements

Call `resolveActorPlacement` with parsed `actorRequirements` and the
capability evidence for the injected hosts. Placement selects the configured
family first and verifies that family's evidence before returning the host.
A missing or incompatible descriptor produces a refusal. Experimental
capabilities require explicit opt-in. A host still has to be supplied for
each selectable backend.

### WebSocket session lifecycle

`createWebSocketSessions` manages bounded, process-local connection handles and
subscriptions over an injected transport. An adapter attaches a transport after
its provider accepts an upgrade and detaches the handle on close or failure.
An adapter can reserve a connection slot before an upgrade and release it if
the upgrade fails; pending reservations count against the connection limit.
Reusing an ID creates a new handle; a stale handle cannot act on the replacement.
The host must re-establish sessions after a process restart.

A send reports `accepted` only when the transport confirms it accepted a frame,
not when the peer receives it. Rejection or a deadline after dispatch is `unknown`: the frame may
have been sent, so a caller cannot assume a retry is safe. An unresolved send
continues to occupy its bounded in-flight slot until the transport settles.
Broadcast takes a subscription snapshot and returns a separate outcome for every
recipient; concurrent sends have no ordering guarantee. The session registry
alone does not implement an HTTP upgrade, an outbound connection, or a provider
binding.

`createWebSocketWitHost` binds those sessions to the asynchronous component
interface. Its caller supplies an activation scope that is unique across host
restarts and an explicit set of allowed operations. Each admission consumes a
fresh generation, including an admission that is later abandoned. Stale and
foreign references are rejected. Outbound connect requires a supplied driver,
endpoint verification, and installed listeners; otherwise it is rejected. A
granted close is dispatched only when the selected transport supplies a close
operation; otherwise it is unsupported. The host rejects invalid close codes
and reasons before dispatch. A dispatched close prevents further sends and
membership changes on the connection, and an uncertain result does not claim
the peer closed. The connection remains occupied until its lifecycle adapter
delivers the close callback and detaches it. `instantiateBindleWebSocketAsync`
starts a verified component against this host, and `instantiateBindleAsync`
can compose it with selected storage, messaging, job, notification and scheduler
hosts. Startup refuses occupied hosts, blocks new admissions while starting and retires the host if
startup times out or fails. The provider invokes the guest callbacks when socket
events arrive.
For a composed component, `bindStartedWebSocketApplication` accepts callbacks
only from the current verified start for that host. A stale start, a start for
another host, or a retired host cannot install callbacks.

`instantiateBindleAsync` selects one host of each kind. For multiple resources
of the same kind, generate named imports from the canonical WIT and bind each
name to a separately scoped host:

```ts
import { renderNamedBindleImports } from "@hobo/runtime-wit/named-bindings";
import { instantiateNamedBindleAsync } from "@hobo/runtime-core/bindle-named-component";

const witImports = renderNamedBindleImports([
  { name: "email-job", kind: "job" },
  { name: "report-job", kind: "job" },
]);
const world = `package example:jobs@0.1.0; world app { ${witImports} export run: async func(); }`;
const component = await host.compileAndAttest(world);
const started = await instantiateNamedBindleAsync({
  "email-job": { kind: "job", host: jobs.job("email") },
  "report-job": { kind: "job", host: jobs.job("reports") },
}, {
  component,
  verify: (candidate, bindings) => host.verifyComponentAndBindings(candidate, bindings),
});
```

The component's declared imports must be exactly the named bindings, and each
host must have the declared kind and a distinct lifecycle. The verifier must
authenticate the compiled component, confirm each named interface has the
canonical type for its declared kind, and bind each name to its intended
resource. The runtime does not infer interface types from the import names.
Failed or uncertain startup retires all selected hosts.
Successful startup claims them as one component: revoking one host retires the
group. When the owner stops the component, call `retireNamedBindleComponent`
with the start result to retire the whole group.
Individual operation outcomes still describe only their respective provider
effect; an unknown result requires reconciliation. Component binding does not
perform budget admission; the host's financial policy controls admission and
must account for the bound resources.

`model/WebSocketClose.tla` checks a bounded local-close abstraction, including
unknown outcomes, late completion and callback ordering. It assumes the
adapter reports native events and successful local effects accurately; it does
not prove the transport or the implementation.
The topic and WebSocket integration test starts one component with both
verified hosts and checks that an import without its selected host is rejected.

The bounded WebSocket models cover admission, startup, callback outcomes,
session reuse, the shared dispatcher limit, connect admission, local close and
outbound event delivery with capacity, ordering and close-gated delivery.
Their checkers run on the pricing-models CI lane. They abstract transport and
guest behavior; they do not prove a network delivery or provider implementation.

## Durable topic codecs

`@hobo/runtime-core/durable-topic-codec` supplies the bounded record, operation, message and delivery decoders for the atomic port and Rivet client. Each caller supplies its own invalid-value error. Attributes and payloads are copied before handoff.

## Message ordering

An actor processes one message at a time. A rejected handler leaves the mailbox available for later messages. A queued message checks the lease again before delivery.

## Provider-neutral agent roles

Register each trusted role and version with `registerAgentRole`. Pass the existing
workflow engine, a clock in Unix milliseconds, an authorization and context
resolver, and a reasoning function. The authorization port must verify the
current tenant, owner, delegation, repository or environment, immutable revision,
policy, evidence provenance and budget before releasing an evidence reference.
The reasoning adapter must honor the abort signal and enforce the token ceiling.
The reference runner allows one attempt and a maximum timer of 2,147,483,647 ms.
Keep prompts, model transcripts, tokens and raw evidence outside task streams.
Only opaque identifiers and digests belong in these contracts.

`submit` and `resume` use the task digest as the workflow run ID. Concurrent
submissions in one registration share the pending promise. The engine replays
terminal outcomes and completed steps. An interrupted, unrecorded reasoning
step may be repeated. `cancel` signals the local active attempt. `inspect`
reads the journal. Authenticate callers before exposing those methods. A
proposal completes reasoning and grants no write authority.

Use `initialAgentCheckpoint` and `advanceAgentCheckpoint` to project lifecycle
facts, comparing the supplied cursor to the stored head. Persist with an
expected-sequence write. Suspension requires fresh authorization and increments
the epoch. Cancellation wins until execution begins. After dispatch the only
safe path is verification. Under fair scheduling a terminal outcome requires
the verifier to eventually establish a destination result.

Call `executeAgentOperation` outside workflow replay with an independently
authenticated decision. The host's synchronous authorization callback must
recheck reviewer authority, lease, policy, revocation and resource revision
before dispatch. Require the destination to enforce the expected revision,
lease epoch and operation digest as an idempotency key. One expected-sequence
append reserves a tenant and target. The next confirms a matching receipt.
An ambiguous write or lost acknowledgement blocks further dispatch for that
target. After lease expiry use reconcile with the original approval and a
read-only destination lookup. Missing evidence leaves the reservation pending.
A new worker may fence an old receipt with a higher sequence. Do not clear
the reservation or resend on timeout.

### Supervised operation authority

Observation grants read access only. A suggestion stays private. Applying a
suggestion always requires human approval of that specific proposal. The
host authenticates the agent separately from the owner. Neither identity
can review the proposal. The independent verifier must differ from all
three. A deny, missing authority or lower ceiling always wins. Never infer
authority from a model response, a login session or a published suggestion.

| Operation role | Allowed action |
| --- | --- |
| `ci-publisher` | `publish-review` or `publish-issue` |
| `ci-queue` | `queue` only, with no workflow edits or merge |
| `sre` | `reverse` through the supervised deployment path |
| `ci.review`, `cd.rollout`, `sre.response` | Existing supervised private `report` only |

Bind private report handlers only to internal reports. Register no wildcard
dispatch. Every external effect requires `AgentOperationPorts.authority`
in addition to host authorization. Its trusted adapters must do the following.

1. Resolve an authenticated snapshot in `current` for the exact tenant,
   target, role version, agent, owner and revision bound by the task digest.
   Bind the environment through the task context digest. Publish one proposal
   head per resource. Persist `withdrawAgentAuthority` with a monotone time
   whenever proposals conflict, policies change, confidence falls or an
   operator stops the agent. Carry that invalidation time into replacement
   grants. Require fresh evidence and a new reviewed head to resume.
2. In `verify`, authenticate the human decision and independently verify
   the proposal digest, environment and a tested reversal. Restrict the grant
   to a maintenance window with an expiry, per-window action cap and cooldown.
3. In `consume`, atomically compare the complete live snapshot and operation
   lease, consume the approval once and update the durable count and last
   claim time across workers. Never reset usage when replacing a proposal.
   Return false on any conflict. Enforce the same fence at the destination.
4. In `verifyReceipt`, read the destination independently and attest its
   operation, proposal and receipt digests. An unverified receipt leaves
   dispatch fenced. Reconciliation can verify an old operation after expiry.

Break-glass access belongs only to the human incident owner through the
existing audited operator process. To roll back, withdraw current heads,
disable writes, lower ceilings to observation and reconcile outstanding
effects by lookup. No agent can grant itself a bypass or perform a merge,
general infrastructure edit or destructive recovery.

| Input | Compatibility |
| --- | --- |
| v1 binary task | Generated Protobuf bindings preserve additive unknown fields on binary round trips. |
| v1 JSON task | Generated CUE parsers reject unknown fields. Explicitly project supported fields before admission. |
| Operation history | Only contiguous agent.operation.v1 events are accepted. Unknown versions block writes. |

Deploy readers before writers. Retain the original binary when forwarding
new fields. Introduce a new namespace for changed digest semantics. Use a
shared store with atomic expected-sequence append for multiple workers.
The in-memory store is for single-process tests. Recovery reads all operations
for one target and uses memory proportional to its confirmed keys. Restore
the full ordered stream including outstanding reservations, verify it with
read-only lookup and retain deduplication keys for the entire retry horizon.
Encrypt the store and separately control retention of referenced evidence.

### Durable worker dispatch

Use `createAgentDispatch` per authenticated tenant and project. Supply a
shared core event store with atomic expected-sequence writes, the host
actor, a monotone Unix millisecond clock and the current fleet authority.
Resolve `enrollment` from verified unexpired fleet membership and heartbeat
observations. Bind generation to the member key generation. Return nothing
for revoked members. Never accept capabilities from a caller. The host
authorizer checks each caller, worker identity, task, trigger and billing
route before access. Refresh `providerReady` from live provider health.
Separate developer and dedicated single-owner workers from shared metered
workers and target-local workers. Each registration matches one exact target,
role version, provider and billing lane.

1. On an authenticated event, immediate request or scheduled submission,
   put the unique trigger ID in the task and call `submit(work)`. Set a
   lower owner limit than the total queue limit to reserve room for other
   owners. A duplicate task digest cannot allocate another slot.
2. On each outbound worker poll, call `claim(worker)`. The least recently
   served eligible owner gets the next turn. Urgent work wins ties before
   availability time and insertion order. A claim returns a task-bound
   checkpoint from the host and a lease limited by heartbeat and deadline.
   Sign the v1 delivery and use the existing fleet transport. Resume from
   the checkpoint. For verify mode perform only read-only reconciliation.
   An empty result permits a later poll. No resident scheduler is required.
3. Check `current(delivery)` before releasing work or results. Enforce the
   live lease generation and epoch atomically at publication. An earlier
   read alone cannot protect a later write. Call `settle` for completion,
   retry or permanent failure. Expired leases consume attempts. The original
   retry delay survives restarts. On a sequence conflict reload before
   retrying. Never repeat external effects after an uncertain commit.
4. Stop advertising readiness before draining. Cancel queued or running
   work by digest and propagate the cancellation to the worker. Use
   `drain(true)` to cancel all local attempts and invalidate write guards.
   Review `deadLetters()` before authorized recovery with a new task and
   `submit(replacement, oldDigest)`. Recovery retains the old tombstone.

The stream contains task references and routing metadata. Restrict reads
to the scheduler and protect storage at rest. Reuse a dispatcher across
polls where possible. Cold starts replay the full stream. Warm reads verify
the previous head and fold only newer rows. The event store must implement
inclusive sequence reads, immutable history and atomic expected-sequence
appends. A changed or missing head blocks progress. A matching head alone
cannot prove that older rows were never rewritten.

The projection keeps active and unresolved dead-letter records, one turn
per owner and a digest per retired task to prevent duplicate submission.
Retired task bodies are released. Keep ordered history across failover
and the full deduplication horizon. Dimension retention for unique tasks
and review unresolved dead letters regularly.

### Single-process budget and worker controls

Construct one `createAgentBudget` pool per accounting window and inject
`budgetedAgentReasoning` as the role's reasoning port. Policy must authorize
the exact provider and billing mode and set tenant, target, role, task and
provider ceilings. Reserve worst-case usage. The adapter must enforce those
bounds while executing. Settle from trusted usage reports. Missing reports
charge the full reservation and release the worker slot. A task changing
billing mode must also pass the policy's explicit `consent` check. Carry the
authorized source across windows in the host policy.

Throw the original HTTP Response on 429 or 5xx to honor Retry-After seconds
or dates, or throw `AgentProviderFailure` with a reason, absolute retry
time and trusted partial usage. Without a retry time the pool pauses the
provider for 60 seconds on rate limits or 30 seconds on outage. Quota
exhaustion pauses just that tenant, provider and billing mode until the
specified instant or the end of the window. Use `throttle` to extend a
provider pause. Generic errors are redacted and charged as unknown.
Adapters must stop on the supplied signal. A cancelled or timed-out call
holds its slot until the adapter settles, and late proposals are discarded.

Supply `queuedAtMs` from the trusted scheduler for each attempt. Read
`pool.measures(role, route, targets)` at window close with the previous
window's baseline and the operator's thresholds in micros per successful
inference and milliseconds per queued attempt. Platform economics owns
the thresholds. Compare the same role, provider and billing mode. The
numerator includes failed attempts. Subscription use, any missing receipt
or no successful inference leaves cost unknown. Absent queue timestamps
are excluded from the mean and the sample count is returned. Export
aggregates only. Pools retain keys for the window. Drain all work before
replacing one. A shared worker fleet needs a shared transactional quota
authority.

Deploy the runtime with a host-owned verifier and an outbound transport.
Create one `createAgentWorker` per registration. The verifier must check
the signature on a v1 delivery binding the task digest, worker, epoch and expiry,
as well as current enrollment, tenant and lease ownership. Keep signing keys
out of the worker. On authenticated connection set connected and advertise
readiness. Limit queue delivery to spare capacity. Writes start disabled.
Supply the worker's `current` callback to enable writes. For each call,
read fresh fleet membership, policy, generation and provider state, then
check the delivery through the dispatcher against the current journal.
Never reuse a request snapshot. Capture `publicationGuard` when granting
a claim. Await its result immediately before each effect and require
literal true along with independent operation authorization. Never
recreate guards for older claims after a stop. Missing authority, errors
or a three-second timeout deny the write. The destination must still
atomically enforce its own lease and idempotency checks.

On lost heartbeat set disconnected, which cancels local work and invalidates
write guards. Require fresh signed claims and explicit write enablement on
reconnect. On planned rotation or upgrade drain, rotate verification material
and enrollment, then replace the process. Restore the prior compatible worker
with the same journal for rollback. Reconcile pending operations by lookup
before opening writes. For removal revoke enrollment, drain, revoke destination
access and remove local credentials. Keep deterministic CI and monitoring
outside the worker readiness check.

### Checkpoint recovery and approval fencing

Use `createAgentHistory` with a durable event store that provides linearizable
expected-sequence appends. Keep one writer authority for each partition.
The authorizer checks the authenticated caller against tenant, owner, role,
revision and current policy separately for inspect, advance and consume.
The stream key hashes the complete task. Sequence one is the deterministic
queued checkpoint. One append publishes each subsequent checkpoint and
its outbox entry together. Persist the last consumed cursor only after
durable acknowledgement and deduplicate by event digest. A read or replay
does no I/O beyond the journal and the authority check.

Restore events in sequence. Version one puts the fact digest in the
checkpoint and the chain digest in the envelope ID. Version two stores the
fact digest in metadata and repeats the chain digest in the checkpoint.
Upgrade readers before writers. After the first version two write the reader
rejects older records in the suffix. Preserve the complete prefix on restore.
Restore the high-water mark from independent trusted storage and compare
the projected head before resuming. A digest chain alone cannot detect
truncation or malicious replacement of the entire stream.

Size for one envelope per transition plus the operation ledger, multiplied by
retained tasks and replicas. Reads validate the complete stream in memory.
Bound task duration, retry count and total journal bytes at admission. Store
only digests here. Encrypt evidence separately and erase its keys at the
tenant retention deadline. Compact only closed streams after all consumers
acknowledge the terminal checkpoint and a verified archive exists. Retain
operation receipts across retries and restores. On an uncertain append,
read the journal again before advancing. After a crash or an expired
reservation, take over with a read-only lookup. Escalate unknown results to
an operator. An ambiguous attempt cannot authorize another send.

For resource operations, inject `AgentOperationPorts.watermark` on every
writer and reconciler. Without it, an older complete snapshot can hide an
earlier send. Keep the marker in a separate, strongly consistent store
outside the journal's restore domain. Fence older clients before enabling
the port. Provision `initialOperationWatermark(tenant, target)` exactly once
for a new, verified empty stream. For an existing stream, freeze submissions
and verify the full ledger against a trusted archive and destination receipts
before backfilling the marker. Keep the stream disabled without that evidence.

- `matches(expected)` must compare the stream, sequence and digest together.
  Missing or unreadable records must fail closed. Never provision on read.
- `advance(expected, next)` must perform a durable atomic compare-and-swap.
  Return true only to the writer that made the change. An already matching
  next value cannot authorize a second sender. The digest chains the previous
  digest, decimal sequence and canonical v1 operation protobuf bytes.
- Each journal append precedes its marker update. A reservation must pass
  both writes before dispatch. If acknowledgement is lost, reread both
  stores. With matching heads, replay a confirmed receipt or reconcile
  an expired reservation by lookup. An interrupted reservation can have
  no receipt. Keep unknown outcomes fenced.
- On any mismatch, stop all writers for the stream and retain both records.
  Verify the original log and independent receipt history, restore missing
  journal entries and compare the heads again. A journal ahead of its marker
  needs independent review of the unmatched suffix before an authorized
  operator advances the marker by compare-and-swap. Never reset the marker,
  retry a send to test it, or omit the port to resume operations.

The operation model explores one approval and two worker epochs. It checks
send count, authority and stale confirmation at the reachable fixed point.
The reservation append serializes competing roles. Destination acceptance
is the effect boundary. Receipt append establishes local confirmation.
Cancellation wins before reservation. Deadline expiry blocks fresh
execution but permits verification. After suspension, restart authorization
with a new epoch. A valid receipt converges in at most two progress steps
assuming fair scheduling, eventual authorized lookup and durable writes.
There is no liveness guarantee when the destination cannot prove the outcome.
The mutation witnesses and generated checkpoint transitions run with the
authoring tests. This finite model does not prove a remote store's consistency.

Hosts can bind the journal to a durable core EventStore with
`createAgentEventStore(store, { tenant, actor, project })`. Supply trusted
host authority and any required fencing options. The adapter stores
`agent.CheckpointAdvanced` v2 and `agent.OperationRecorded` v1, retaining
the logical event ID in metadata. After an ambiguous append, recover
from the stream before deciding whether to retry.

### Outbound agent supervision

Use `createOutboundWorker` with a fresh disconnected worker per enrollment.
Keep the raw worker private. The service supervisor must survive terminal
closure. Resolve enrollment from the trusted fleet store. Bind the heartbeat
adapter to that outbound authenticated channel, check the remote signature
and tenant, and supply the current verified credential generation. The
adapter must honor cancellation, enforce provider eligibility and reject
replayed responses. Never send provider credentials over this channel.

Call `pulse` at startup and before the current heartbeat expires. Schedule
renewal every 10 seconds for a 30-second grant. Respect `retryAfterMs` on
failure. A request has five seconds to complete. Grants are at most one
minute. The wrapper fences active writes and cancels active tasks on loss
of authorization or heartbeat. Reconnect read-only. Enable writes only on
an independent operator decision. Route signed deliveries through
`receive`, verify their issuer and epoch in the worker verifier, and check
the awaited `publicationGuard` plus the authoritative destination lease immediately before
any effect. A delivery cannot outlive its heartbeat grant.

| Host | Installation and renewal |
| --- | --- |
| Developer | Install as the enrolled user's service. Pause on device session expiry until owner sign-in. |
| Dedicated subscription | Pin the approved owner, account and provider. Drain on loss of eligibility. |
| Shared workload | Bind a workload identity and a metered route. Keep personal profiles off the host. |
| Target-local | Install in the approved environment with outbound access. Retain deterministic probes and alerts during disconnects. |

For each host use the fleet agent signed release procedure. Disable writes
before maintenance. Call `stop` and wait for drain. Revoke the old generation
before rotating credentials. Stage the new verified bundle or restore the
last compatible bundle with a fresh generation. Reconcile incomplete
operations by receipt and check read-only health before authorizing writes.
To retire, revoke enrollment and destination authority, stop the service,
remove scheduled restarts and retire keys under retention policy.

### Supervise a single worker slot

Use `startAgentWorkerService` in the installed host process to manage the
pulse and delivery loop. Supply a fresh worker with capacity one, a durable
workflow journal and the same clock as the supervisor. Keep the enrollment,
task lookup and signature verification in trusted adapters. The example
uses the host's verified transport and shutdown signal.

```ts
const service = startAgentWorkerService({
  worker,
  generation: enrollment.generation,
  nowMs: Date.now,
  signal: supervisor.signal,
  heartbeat: request => transport.verifiedHeartbeat(request),
  async next(signal) {
    const offer = await transport.claim(signal)
    if (!offer) return
    const task = await catalog.resolve(offer.delivery.taskDigest, signal)
    return [task, offer.delivery, offer.signature]
  },
  async settle({ delivery, result, signal }) {
    await transport.recordReceipt(delivery, result.status, signal)
  },
})
await service.done
```

The service polls once after each successful pulse when idle. It waits
one second between healthy pulses and limits each transport exchange to
five seconds. Use a 30-second heartbeat grant. Failed exchanges back off to
30 seconds. The host must honor request cancellation. A failed pulse or
expired task lease cancels reasoning and fences pending settlement.
Call `service.status()` for health. Abort the supervisor or await
`service.stop()` to stop intake and drain.

The example records an idempotent receipt without publishing. For an
approved writer, enable `service.setWrites(true)` after connection and
before admission. Inside settlement, await the supplied `guard()` and
check destination authority immediately before a separately approved
effect. A reconnect requires a fresh write decision. Keep the destination
receipt keyed by task digest and epoch. A process suppresses duplicate
admissions through the original lease, including a lost acknowledgement.
After failure, reconcile durable receipts and resume with a fresh epoch.

## Boundary mock matching

`isSubsetMatch` compares a recorded boundary example with a call by reading
only the call's own members, so an example key such as `__proto__` or
`constructor` never matches an `Object.prototype` member. For the same
reason, training metadata is sorted from its own entries and declared
grounding inputs are collected into a null-prototype record.
