# @hobo-labs/engine

Evaluate policy, compare hosting offers and price workloads.

```ts
import { evaluateAgentGuardrail } from "@hobo-labs/engine";
```

[Package exports](https://github.com/Hobo-Labs/HoBo/blob/main/packages/engine/package.json) define the public entry points. The [release build](https://github.com/Hobo-Labs/HoBo/blob/main/scripts/release/bundle-distribution.mts) bundles their private dependencies.

## Browser estimates

Import the calculator directly from the browser entry point to keep server-side
policy, catalog hashing and provider dependencies out of a static site.

```ts
import { compareProviders, parseComparisonRequest } from "@hobo-labs/engine/calculator";

const snapshot = parseComparisonRequest(JSON.parse(workloadAndOffers));
const rows = compareProviders(snapshot);
```

Each row identifies the offer and its status. For an estimated row, display
`cash`, `currency`, `withinBudget`, itemized `lines`, `purchases` and `remaining`
balances. Refresh the snapshot when rates, usage or eligibility change.
[Calculator examples and scope](../internal/economics/calculator/README.md)
cover usage bands, credit bundles, conditional adjustments and verification.

Use the workspace pnpm version to update the engine lockfile. The CLI checks the installed lockfile byte for byte before loading SDK dependencies.

## Routing observations

Import `routingActor` from `@hobo-labs/engine/matching/routing`. Create one
mailbox per fleet and budget currency. Feed a full, consistent observation
after a change to price, usage, connectivity, health, capacity or policy.
The engine snapshots each message before queuing it. A partial feed must
be joined by the caller before submission. Revisions increase across
restarts. Time is in Unix seconds, with exclusive quote expiration.

```ts
const actor = routingActor("checkout", "USD", {
  journal,
  now: () => Math.floor(Date.now() / 1000),
  apply: submitCutover,
})
const result = await actor.receive({ revision, network, pricing, expires })
```

Obtain journal from routingJournal inside the Alchemy RoutingSignals layer.
Keep it in scope for the whole mailbox lifetime. The Alchemy aggregate owns
serialization across processes. A hold consumes the revision. Invalid
snapshots fail before admission. Journal rejection prevents dispatch.

Provide one calculator offer per resource, with the same timestamp, currency,
workload and accounting horizon. Optional pricing budget must equal the
network ceiling in currency units. Each offer estimates the fixed reservation
charge once. Network unit charges remain marginal. Do not duplicate shared
credits across independent offers. The optimizer considers the supplied
paths and joint distribution. Only a complete optimum may be dispatched.
A writer additionally requires an eligible fenced fleet transition.

Apply the baseline only. Revalidate expiry and use fleet ID and revision as
an idempotency key at the target. Enforce assignment compare-and-swap and
fencing at the provider. Echo the revision and evidence with applied or
refused only after a definite result. Submitted leaves the action pending
for asynchronous cutovers. A thrown exception or mismatched receipt leaves
it pending too. After checking provider state, submit a settle message
with the original evidence and success flag to the same journal.
Never infer failure solely from timeout.

The executable routing Pact exercises the in-process port over the existing
calculator and routing CUE and Protobuf payloads. No transport is added.
Build the package, then run `node model/check-routing.mts` for the finite
trace check over optimizer results, clock changes, journal refusals and
provider outcomes. This check covers representative observations and does
not certify external provider behavior.

### Auditing a signal

After building the engine and its workspace dependencies, run
`node model/check-observation.mts observation.json USD 100` with the
expected currency and the observation processing time in Unix seconds.
The file is a RoutingObservation, as in contracts/pacts/routing.pact.json.
With no arguments, the audit exercises that Pact and variations including
a fenced writer, a mismatched epoch, an expired quote and a truncated search.

The manual checker executes the built mailbox with an accepting journal
and a recording provider. It verifies the pricing and decision certificates,
then compares the actual provider arguments, receipt and action order to
the authorized decision. This does not contact a provider. It assumes a
trusted fleet policy produced the candidate list. Review actual provider
enforcement and delivery separately from this per-observation certificate.

FleetPaths.smt2 checks every final hop before fleet approval. A mismatched path rejects even when it is outside the optimal route. The actor leaves the journal unchanged and never dispatches on this error. Expiry, a missing writer fence and a multiple-demand veto take precedence. The observation audit checks these ordering rules against the compiled actor.

ActorCompletion.smt2 distinguishes fourteen possible outcomes after solving, including the precedence of holds and invalid paths, acknowledgement loss, unmatched receipts, expiry between reservation and application and asynchronous submission. Each outcome has a witness. The solver checks clock reads and journal attempts against the emitted mailbox guards and the single-exchange journal relation.

ActorInterrupt.smt2 extends the compiled mailbox and journal step to interrupted calls. It distinguishes a failed first clock sample or fleet read before the initial write from a failed second sample or action copy after acknowledgement. The latter leave the reservation pending without contacting a provider. The proof uses one invocation without intervening writes.

### Signal safety proof

The routing trace command also requires Z3. It reads the emitted actor,
checks the mailbox sequencing and extracts its clock, admission and receipt
guards. Mailbox.smt2 checks both time samples and every outcome, including
a failed reserve, a failed settlement and an unconfirmed provider result.
Each invocation starts only after its predecessor resolves or rejects.

Journal.smt2 proves the initial and inductive cases of the RoutingSignals
safety invariants with no revision or trace bound. An arbitrary revision
can be newly issued only by a fresh reservation. Its only settlement is
from pending. The outstanding set is exactly the pending revision or empty.
The proof instantiates the previous invariant at the probe, incoming and
current revisions. Stuttering preserves the invariant unchanged.

This uses the journal contract for atomic admission and matching evidence,
standard Promise sequencing and plain data snapshots at receipt delivery.
Provider enforcement, eventual response and clock accuracy remain assumptions.

### Solver and actor composition

Dispatch.smt2 combines the routing solver's prefix hypotheses and emitted
outcome definition with the actor's translated guards in one Z3 query.
It derives the minimum at dispatch for an arbitrary rival, including a
check of the selected rank's feasibility. A shorter visit prefix, a stale
input or an empty feasible set cannot reserve. The deadline induction
uses an arbitrary resource and proves that later observations in the
same snapshot cannot extend its expiry. A confirmed application requires
matching revision and evidence. The proof admits both a fenced writer
dispatch and an unresolved submission.

This uses the frontier coverage and winner invariants from the routing
proof. Feasibility and objective values refer to the compiled network.
The caller still supplies the observations and provider evidence.

### Invoice to dispatch

The routing verification command composes the calculator's translated
cash and adjustment operations with the routing compiler's fixed,
marginal, scenario and budget operations and the actor's dispatch guards.
InvoiceDispatch.smt2 chooses an arbitrary resource and scenario in the
winning assignment. Other fixed and variable charges are arbitrary
nonnegative totals. The budget check is one factor of the compiler's
validity product. The proof checks that the resulting bill equals the
independent decimal bill and stays within the ceiling on dispatch.

For each accepted scale there must be witnesses for an exact-budget
dispatch with a negative line adjustment, an active discount and a
dispatch that leaves an expensive resource unused. The proof uses the
invoice prefix invariant, the quote key and conversion laws, and the
solver's frontier hypotheses. It concerns the action sent to the
provider. Actual provider billing and execution are outside the model.

ResourceExpiry.smt2 instantiates the actor's emitted minimum cutoff and
the routing compiler's stale predicate. For each prefix it proves both
that every resource bounds the expiry and that the chosen expiry comes
from the original deadline or a specific resource. A stale result retains
a witness. These invariants imply the exact freshness premises consumed
by Dispatch.smt2 and the safe millisecond range at station dispatch.

Observation.smt2 checks the emitted revision, expiry, currency, time
and count guards. It instantiates decimal alignment at every scale allowed
by the pricing schema, including fractional micros. An accepted explicit
budget and the network ceiling agree on every integer bill. When the
pricing request omits the budget, the network still enforces its ceiling.

JournalCardinality.smt2 computes the difference in issued and settled
counts through an arbitrary revision prefix. A fresh reservation adds
exactly one issuance even when revision numbers skip. The only new
settlement closes the pending revision. Neither set loses a member and
the count difference always equals the pending bit.

FleetDispatch.smt2 combines the emitted backend admission predicate, actor guards and route optimality proof. A dispatched writer requires a matching target, incumbent, observation second and successor epoch with lag covering the reported loss window. A maximum epoch cannot advance. The proof assumes truthful candidate evidence and external enforcement of fencing.

A dispatched writer failover must have an eligible candidate whose observed lag matches the explicit loss window. The actor checks cover absent and understated loss, evidence split across candidates, a genuine zero, and planned switches. The provider still enforces fencing.

Receipt classification is checked before commitment. Only matching revision and evidence with a submitted outcome can return pending. After dispatch, settlement requires a matching final receipt.

The actor reads the receipt outcome once before settlement. Mailbox.smt2 checks that an arbitrary later provider mutation cannot change the returned outcome or contradict the journal success bit. The old implementation admitted a counterexample where settlement recorded success and the caller saw refusal. The compiled actor checks exercise both mutation directions.

Appending any number of signals preserves readiness and release for existing entries. Among new arrivals only the first can immediately start, and only if the previous tail has already released.

Queue.smt2 binds the predecessor, completion promise and both recovery handlers from the compiled actor. For arbitrary prefixes only the next queued invocation can begin, after the previous invocation settles and its continuation runs. A rejection releases the queue just like fulfillment. This safety property requires standard Promise semantics. It does not guarantee a provider response or scheduler fairness.

Reserve the JSON representation of the payload sent to the provider, including the full quoted network and any fleet authorization. Previously a maxAge change could preserve the evidence. ActionEvidence.smt2 checks the emitted payload projection against an arbitrary receipt and rejects eight field mutations. The compiled actor also rejects a receipt reused across freshness policies. Evidence follows JSON data semantics with omitted optional values and trusted plain fleet data. Treat stored evidence as sensitive operational data because it includes topology and fleet decisions.

The actor checks each JSON field before reserving. Nonfinite projections, transformed values, sparse arrays and exotic objects cannot silently change the evidence. Undefined optional object fields still mean absence. EvidenceData binds the emitted callback to field and child validity, assuming standard structured clone and JSON traversal on finite data. NaN and both infinities reproduced the lost projection and now fail before journal or provider effects. The routing and observation verifiers passed.

FleetWitness lifts the compiled candidate predicate to a scan over arbitrary indexed records. The prefix invariant keeps the first qualifying index or the prefix length if no candidate qualifies. FleetDispatch checks that authorization uses that record, including lag and eligibility on the same candidate during writer failover. Truth of observed telemetry and provider fencing remain external. The routing and observation checks, mutation controls and strict model typecheck passed.

InvoiceDispatch now uses the routing batch predicate before the actor can issue an action. It derives the nonnegative coefficient, admissible scale and wire range for each resource, then checks the actual converted micros against the adjusted invoice and plan budget. A comparison exception or failure anywhere in the batch prevents issue. Strict model typechecking, observation and actor checks passed including mutations that skip comparison, prefix or suffix rejection.

The observation verifier now checks the first pricing or envelope rejection against the compiled actor. All twelve rejected observations produced no clock reads, journal writes or provider calls. Controls cover overlapping schema failures, quote scope, duplicate identifiers, precision, overflow and deferred validation. A valid observation still applied. Strict typechecking, observation checks and 1,728 abstract actor traces passed.

JournalDispatch combines compiled mailbox guards with JournalPort for one actor exchange. A lost reservation acknowledgement leaves a pending record and prevents dispatch. A lost settlement acknowledgement can leave a durable success without an applied response. The model covers undelivered calls, expiry, refusal, uncertain receipts and the final safe stream position. It assumes atomic storage, truthful acknowledgements and no independent settlement during the exchange. Ten mutations, actor traces and observation checks passed.

JournalRaces extends a reservation through any finite sequence of competing journal writes. The first matching settlement consumes the revision. Subsequent actor receipts cannot replace its outcome or overwrite a newer revision. An applied response requires the actor to win settlement and receive its acknowledgement. The model permits conflicting verdicts to test exclusion. Provider truth and fencing are external. Nine mutations, five reachability checks, strict typechecking and actor verification passed.

The actor audit now checks semantic network failures after pricing and before reading the clock, writing the journal or contacting a provider. InvoiceDispatch composes the first network error with quote and mailbox admission. Six mutations bypassing admission or changing error precedence produced counterexamples. Strict model type checking, 1,728 actor traces and the observation audit with twelve additional rejection cases passed.

InvoiceDispatch now carries schema admission and compiled observation guards through quotation, routing and provider dispatch. For all 259 budget and price scale pairs, Z3 excludes disagreement between the declared budget and the routed bill and finds a positive invoice exactly at the ceiling. Removing the clock, invoice, ceiling or admission link yields a counterexample. Both actor suites and strict model type checking passed.

EvidenceTree uses the compiled evidence guards to check the induction step for arbitrary object keys and array positions. Missing optional properties stay absent, null stays present and other fields survive each extension. Nine changes to omission, addressing, counts, child validity or value preservation produced counterexamples. The actor suite passed. The proof uses native JSON scalar round trips and structured clone on finite data trees with ordinary properties.

For each already queued signal the number of outstanding starts, finishes and releases drops by one on every productive step and stays fixed on later arrivals. Under fair scheduling and eventual resolution or rejection of each awaited operation, later arrivals cannot starve it. This counts steps, not elapsed time or provider settlement.

JournalOnce counts reservations and provider calls for an arbitrary revision in a single atomic journal. Every dispatch requires its own acknowledged reservation. Revision monotonicity prevents a second call even after a lost acknowledgement, competing settlement or newer observation. Seven mutations produced counterexamples. A single call can still have an uncertain provider outcome.

JournalDelay.smt2 separates the acknowledgement of an optimal reservation from the resumed provider call. The saved evidence and expiry follow the suspended invocation across intervening writes. There is at most one dispatch per revision. A checked race allows a settled revision to resume after another is admitted. Providers must atomically reject superseded revisions at application time.

JournalSnapshot.smt2 tracks the chosen objective and an arbitrary alternative from reservation until the provider call resumes. A suspended action retains its original eligibility, approval, evidence and sample age bounds even when another observation changes the journal. The optimum is relative to the reserved observation. External providers still need to fence superseded revisions.

JournalEncoding.smt2 carries a field at an arbitrary position through the emitted evidence checks and journal transition. A failed encoder or invalid field prevents reservation and delivery. A reservation with a lost acknowledgement remains pending. The proof treats native JSON completion as an external outcome and checks both outcomes, including a valid value that cannot fit the runtime string representation.

EncodingCapacity.smt2 proves the exact issue and dispatch conditions for encoded evidence. Holds can consume the last safe journal position. A reservation leaves room for settlement and cannot issue against a pending row or a stale revision.

DispatchCoverage.smt2 links the emitted duplicate offer guard to the number of reachable keys. Each unseen offer can add at most one key, so a repeated key leaves too few remaining positions for full coverage. A dispatched resource must obtain its own quote at every supported budget scale.

DispatchBinding composes the price map update with the calculator invoice and the emitted reservation charge across all seven accepted price scales. Writing a new key establishes exact micros for that resource and preserves every preceding amount. An arbitrary prefix of reservations therefore totals the corresponding invoices for used resources. DispatchCoverage checks that a duplicate in any prefix leaves a permanent shortfall in distinct keys. This uses the host sort preserving the input rows.

EventDispatch binds a calculator invoice to the selected event at each quote precision. It derives budget compliance, weighted cash and optimality against every feasible rival from the compiled event folds and actor gates without assuming a validity bit for the invoice. A cheaper rival can remain undiscovered in a partial search, which cannot issue.

ActorHandoff combines both promise reactions with completion, interruption and journal advancement. At every finished queue position the successor can proceed after fulfillment or rejection. An unresolved reservation retains its evidence and blocks later observations until settlement. A new observation cannot rewind a committed revision or timestamp. The proof covers this actor in isolation, with external writes covered separately by JournalRaces.

SharedQuote projects the winner and any competing plan over the same price table with independent reservation choices. Extending both cost prefixes preserves the exact expected currency amounts and budget checks. A resource used by both cancels from the fixed cost difference. Cost minimization excludes cheaper feasible rivals. A latency minimum may cost more.
