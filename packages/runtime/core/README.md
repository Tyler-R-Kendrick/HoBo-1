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

- **`packages/runtime/core` (`@hobo/runtime-core`, this package)** — the *SDK
  primitives* layer app code imports (`import { training } from
  "@hobo/runtime-core"`); no I/O, no substrate.
- **The other `packages/runtime/*` members (e.g. `@hobo/runtime-local`)** — concrete *runtime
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

`resume` requires an existing `run.Started` and the original JSON-normalized input. Every `run.Started` must contain the input and a nonempty workflow name and seed; a record missing any of them, or carrying an unknown field, is refused. New definitions and engine seeds require nonempty primitive strings. Start, resume and replay adapters capture the definition's name, callback, tool bindings and capabilities before waiting, although the application callback and its external state remain trusted. Completed journaled steps are reused; a recorded `run.StepFailed` replays as failure without re-running the step. An external effect can repeat if the host crashes after the effect and before recording its completion. See the [workflow replay verification skill](../../../.agents/skills/verify-workflow-replay/SKILL.md).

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

Stream IDs, report run IDs and seeds must be nonempty primitive strings;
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

The [workflow replay verification skill](../../../.agents/skills/verify-workflow-replay/SKILL.md)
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
provider must durably bind operation IDs to exact requests, fence leases, and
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
`BindleStorageStartup` model checks the four-scope lifecycle under abstract
authority and provider assumptions; it does not prove the implementation.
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
host and fences all four scopes together. `instantiateBindleQueueAsync` starts
a queue-only component under the same
identity, import, deadline and outstanding-operation checks.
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
