# @hobo/economics-routing

This package plans routing over named paths in a directed network. One
request describes a single currency and accounting horizon. A resource
is a network link or a processing step. Use a self-loop to represent work
on one node. Reuse the same resource ID across paths to share capacity and
fixed costs. Domain IDs name correlated failures such as a power supply,
a transit link, or a provider control plane.

Run `pnpm codegen` after editing the CUE and Protobuf network contracts.
Run `pnpm test:schema`, `pnpm build` and `pnpm verify` here. The manual
verification requires Z3. The checker translates the emitted integer
instructions and compares each with its SMT definition on arbitrary
integers. A transition model checks majority intersection, monotonic
fencing epochs, lag and dwell under a successful restore. It assumes
the underlying store enforces fencing and membership.

Call `route(network)` with a parsed Network. The executable Pact under
`contracts/pacts` shows the full wire format. Each demand is indivisible.
Split traffic into multiple demands for finer allocations. Paths list a
complete ordered walk from the source, including necessary dependencies.
Repeated hops consume capacity on each visit. Candidates are supplied by
the caller, so only declared walks compete. All destinations offered to
one demand must provide the same capability.

The first event is normal operation. Events form an explicit joint
distribution in basis points. Add required zero-weight stress events for
failures that must be tolerated regardless of probability. Domain outages
remove all dependent hops and voters. Capacity and latency multipliers
model derating and congestion. Each traversal costs its base delay plus a
linear queue penalty on aggregate load. Supply conservative measured
bounds for jitter, retries and tail delay. A service deadline applies
end to end in every served event. The recovery bound is detection plus
serial recovery time of the path. All timestamps are seconds, delays
milliseconds. Future or expired telemetry returns unknown.

Reserve every used resource once across scenarios, including voting
members. Variable and migration prices are per-event, in integer micros.
The budget is enforced in every event. The solver minimizes expected
micros, worst served latency or outage probability and reports the
nondominated alternatives. Optional events can shed all traffic within
the availability allowance. Resubmit observations to adapt. Set an
incumbent and lock expiry to suppress voluntary baseline movement.
Writer demands require one stable electorate, an available strict quorum,
a newer fencing epoch, fencing evidence and replication lag within RPO.
Use one demand per writer. Only one scenario executes at a time.

An exhausted search returns feasible with a partial frontier if there is
a witness, otherwise unknown. Only exhaustive results claim optimality
or infeasibility. The package plans changes. Adapters must verify live
fences, leases, capacity reservations and health before serving traffic.

Use `pathsBetween(resources, source, target, limit)` to discover simple
directed paths. A work limit stops discovery with an error rather than
returning an incomplete candidate set. Use explicit paths for round trips
or self-loops. `quoteNetwork(network, comparison)` binds calculator estimates
by resource ID as fixed reservation charges. Supply usage for the full
reservation horizon and keep marginal link charges separate. Prices must
use the budget currency and be representable in whole nonnegative micros.

`summarize` takes weighted p95 and p99 over event maxima, counting outages
after all served samples. `simulate` replays ordered snapshots, carrying
forward optimal stateless assignments under a minimum dwell interval.
Writer epochs always come from the host. Feed fresh snapshots for new
capacities, health, prices and latency. Simulation assumes successful
stateless cutovers. It cannot establish availability outside modeled events.

Run `node model/prove.mts network.json` to certify a completed request.
The checker interprets the same instruction sequence twice, using bigint
and symbolic operations. The operations are verified on the built JavaScript.
For a supplied network a separate path formula checks all assignments for
disagreement on admission, reservation, latency, outage mass and cost.
Z3 must find each reported witness and exclude improvements, dominated
frontier members and missing trade-offs. It must refute all feasible
assignments for infeasible reports. Partial searches certify only the visited prefix. Stale inputs require an
exact unknown response with the affected resource IDs. Solver
timeouts fail certification. The parser, traversal, solver, observations,
provider terms and execution environment remain trusted. These are
per-network proofs and universal arithmetic laws.

When changing routing dependencies, let pnpm format the workspace lockfile.
Source MCP hosts compare it byte for byte with the installed lockfile and
start a fresh install on any difference, including whitespace.

The writer promotion predicate in the emitted executable is translated to
SMT and compared with the transition model for arbitrary legal membership
counts and epochs. Writer locks apply across contingencies unless the
incumbent is down. A fresh epoch describes one hypothetical transition
from the observed assignment. Never promote multiple scenario winners
from the same observation. Read the assignment again after each change.

The certificate constructs the mixed-radix rank of every assignment from
the parsed demand widths. It checks the claimed completion status against
the product of widths and restricts optimality to ranks below the work
limit. Reported reservations, service flags, route identities, recovery
times, cash and objective values must agree with independent SMT witnesses.
The checker never calls the executable plan projector. Equal score triples
have one frontier representative. The checker verifies rejection identity
and order. Run the manual proof after the package build.

Every search visit must have the next mixed-radix rank. The solver checks
the visit count before claiming completion. Once the product exceeds the
limit it is already a sufficient upper-bound witness for truncation.
Search.smt2 checks the compiled rank extension and completion function,
carry arithmetic, and the dominance relation used to discard an alternative.
Transitivity preserves coverage when a front member is replaced. Pointwise
inequalities preserve all three objective minima.

Run `node model/discovery.mts network.json source target` to certify simple
directed paths. The checker verifies each returned walk and asks Z3 for a
missing simple walk of up to vertex count minus one edges. Parallel edges
need distinct resource IDs. A work-limit refusal cannot certify completeness.
This check does not add undeclared paths to a routing request.

Run `node model/prove.mts --trace 10 first.json second.json` for a replay
with a ten-second dwell. The checker reconstructs each incumbent by reading
prior optimal outcomes backward and certifies every resulting decision.
Removing a demand or changing it to a writer ends its simulated history.
Dwell expiry must fit the network timestamp range. Scenario summaries
require all events. The checker validates percentile ranks by bounding the
mass strictly below and at or below each answer, with outages ordered last.

Run `node model/quote.mts observation.json USD` after building the calculator
and routing packages. Use the engine observation shape with network and
pricing fields. This manual audit requires a complete set of same-currency,
same-instant offers, one per resource. It invokes the existing calculator
proof, translates decimal costs to micros independently, compares every
resource with the actual quote binding, and checks the resulting plan.
The JSON output includes the decision and status alongside the obligation counts.
An unknown decision with stale resources has zero routing obligations.
A comparison budget, if supplied, must equal the network ceiling. The
certificate API in model/certify.mts also accepts an external decision
for independent auditing. None of these tools load in production.

ExactMicros.smt2 checks the audit conversion against aligned decimal budgets at every schema scale. The proof reads the conversion factor from the certificate, verifies the divisibility and quotient steps, and requires a counterexample when fractional micros are silently truncated.

### Register induction

The manual proof admits the emitted program builder and interpreter only
when their syntax trees match the append-only register machine. Operator
names, operands and fold seeds come from that tree. Instruction meanings
are linked to the emitted arithmetic by model/instructions.mts. Unsupported
syntax stops verification.

For any well-formed instruction sequence, registers below the current
index have the specified values. The empty prefix has no such registers.
Induction.smt2 chooses an arbitrary prefix length, a previous register
or the new destination, and arbitrary earlier operands. Every instruction
preserves old values and stores the specified result. This also proves
the empty and successor cases of the sum and product folds. Inputs are
integer choices inside their declared widths. Literal conversion assumes
valid integer operands. The proof concerns successfully constructed
programs and is independent of any particular network or search limit.
Run pnpm build and pnpm verify after changing the machine.

### Search induction

For each visited prefix, the frontier starts empty, consists of feasible
pairwise incomparable points and covers every feasible point seen so far.
A skipped candidate already has a witness. Otherwise the new candidate
covers every witness it removes and all points those witnesses covered.
Reverse deletion preserves all lower indexes and shifts the retained suffix
by one. The new candidate is incomparable with each survivor. Equal triples
therefore keep the earlier plan. The final reduction retains the earliest
minimum among survivors, and dominance preserves every objective.

The manual checker binds these cases to the emitted search loop, including
its imports, score order, comparison direction and status codes. Frontier.smt2
also proves that stopping multiplication above the limit preserves the
visit count and the distinction between partial and exhaustive results.
These conclusions assume positive widths and limit, consecutive ranks and a
normal return. The solver checks rank and visit counts before reporting.

### Network compilation

The compiler proof recognizes the traversal and bindings of the emitted
compiler and translates its register expressions into Z3. The traversal
grammar fixes the collection sources, key lookups, defaults, guards and
iteration order. Scalar obligations cover arbitrary nonnegative inputs
with Boolean registers restricted to zero and one. Collections.smt2 uses
the translated expressions in induction steps over paths, hop occurrences,
resources, checks and scenarios. An arbitrary probe key sees every selected
hop occurrence in its load. Reservations instead accumulate a union across
hops, voters and events. A prefix of probability mass carries that fraction
of the shared fixed bill. Normalization therefore charges it once.

These obligations assume admitted immutable data, unique identifiers,
the standard semantics of JavaScript collections and successful allocation.
The grammar is a trusted part of the translation. The SMT queries do not
verify the JavaScript runtime, the schema generator or external telemetry.

### Discovery and price binding

Expansion.smt2 partitions any simple continuation by its first edge.
The target can occur only on the last edge of such a continuation.
Unique edge IDs distinguish parallel alternatives. Each nonterminal
extension preserves the visited set invariant and shortens that witness.
The initial prefix contains just the source. Each completed expansion
strictly decreases twice the unused work allowance plus the pending
count. An overrun throws before a partial list can be returned. The
argument covers finite graphs with distinct endpoints and successful
host operations. Discovered paths exclude self-loops. Explicit manifest
paths may include them.

The same checker verifies exact micro conversion at every admitted decimal
scale for arbitrary coefficients, and the keyed update for a quoted price.
Unquoted resources retain their original fixed price in quoteNetwork.

Routing and calculator proofs share the syntax matcher in calculator/model/bind.mts.

### Simulation and projection

Simulation.smt2 checks the first cumulative crossing for positive ranks
in a normalized sorted sample list, including zero-weight events. It also
checks the emitted projection of Boolean registers, risk and bounded
recovery time. For a retained stateless demand, effective dwell is the
later of its stored and requested deadlines. An optimal path change
replaces only that demand's deadline. The proof checks arbitrary keys,
chronology and overflow. Writer state is supplied by each snapshot.

### Global minimum

Optimality.smt2 uses arbitrary arrays of feasibility bits and score
triples indexed by configuration rank. It checks the empty prefix and
successor split, the witness retained on a skip or removal, and reduction
of the selected objective. At exit it instantiates frontier coverage at
an arbitrary rival rank and feasibility at the returned rank. Exhaustive
success excludes every strictly better feasible rival. Exhaustive failure
excludes any feasible rank. A shorter prefix guarantees a minimum only
among visited assignments. The solver must exhibit a cheaper unseen
assignment on some limited search. Removing either witness coverage or
winner feasibility must break the proof.

Reduction.smt2 derives both premises above from witness preservation and
an induction over the ordered survivors. Equal scores retain the earlier
visit rank. The checker extracts both premises directly from Optimality.smt2
and requires their conjunction at the end of the reduction.

The result is conditional on correct lowering of the network to those
arrays. The per-network audit checks lowering
against independent formulas for a supplied input.

### Assignment ranks

Rank.smt2 connects configuration coverage to arbitrary rank witnesses.
The empty assignment is the sole rank in a space of size one. For any
positive next width, the emitted appendDigit operation preserves order
and is injective on the product. Division and remainder recover an
in-range predecessor and digit for every rank in the enlarged space.
Induction therefore gives a bijection for every finite list of positive
widths, including dimensions with only one choice. A missing digit and
a decoder that always chooses zero must each admit a counterexample.

### Parser checks

The verification command applies the calculator's parser proof to the
routing package's own emitted runtime, validator module and CUE coverage
inventory. All generated definitions must have a matching check and parse
binding. The proof checks that an admitted plain JSON network retains
its data through validation, cloning and recursive freezing.

The same command checks routing.cue against the generated schema objects.
It compares the network and all nested record shapes and applies Z3 to
each integer range, including probability, capacity and visit limits.
Open lists of voters and failed domains allow omission on the wire and
are interpreted as empty in the routing compiler.

### Quoted routing costs

QuoteCount.smt2 counts unpriced resources over an arbitrary prefix.
Initially each resource contributes one. Inserting a previously unseen
bound offer removes exactly one contribution because resource IDs are
unique. A missing resource implies a positive count. QuoteKeys.smt2
tracks writes to the price map and the complementary count. Under the
actor's equal-length check, distinct offer IDs and successful binding of
every offer, no original fixed price can survive through the fallback.
Direct callers may still supply partial quotes.

QuoteComposition.smt2 substitutes the compiled scale conversion into the
translated reservation, unit, movement, scenario, budget and expectation
terms. At all seven accepted scales it compares the resulting bill with
an independent rational amount, including exact budget equality and a
one-micro overrun. Normalized scenario weights charge the fixed component
once. This proof starts at an estimated calculator row and assumes its
cash can be represented as nonnegative integer micros.

The verification-only export `solverContext` supplies the compiled
rank, comparison, outcome and frontier definitions and their prefix
hypotheses to downstream proofs. It stops before the optimality
postcondition. All four solver outcomes must remain reachable so that
consumers cannot prove dispatch safety by excluding partial searches.

Witness.smt2 labels each frontier entry with its visit rank. The forward
scan records the first blocking member. Reverse deletion filters a suffix,
preserving the relative order of survivors by the splice index lemma.
Absent ranks leave both scans unchanged. The insertion step transfers
each removed witness to its dominator, keeping a feasible representative
for every feasible rank and preserving pairwise incomparability.

Eligibility.smt2 composes the emitted resource liveness, lock and path
predicates with the actual promotion arguments and the compiled admission
term. A selected writer must retain a live locked incumbent, obtain a
majority of the configured membership, advance the epoch and satisfy the
fence and recovery point constraints. Witness queries cover retention,
failure during the hold and stateless rerouting in secondary scenarios.

NetworkFold.smt2 substitutes emitted terms for a path, final hop, resource
and scenario into the prefix equations. It compares the feasibility bit
and the cost, latency and risk registers with independent mathematical
expressions, including capacity, movement, recovery, reservation and
availability. NetworkResult.smt2 specializes that relation at both the
returned rank and an arbitrary rival. Each of the eight result bindings
must be necessary. Exhaustive success gives an admissible optimum and
exhaustive failure rules out any admissible rank. The partial case covers
only visited ranks.

PlanProjection.smt2 checks the scale of rendered cost and latency after
trimming trailing fractional zeroes. It derives safe recovery and risk
conversion from the compiled constraints and proves that filtering
allocations yields one route per served demand and none during outage.

The entry point check follows every emitted import and re-export. It
compares the reachable files with the parser inputs and the modules
read by the verification commands. The calculator dependency must resolve
to the same workspace package that supplies the pricing proofs.

HopAppend.smt2 checks every position in an extended path against an
array update at the old length. A legal extension visits a new vertex,
so it cannot reuse an earlier edge and there is room for one more hop
within the resource count. The emitted operation constructs an array
without passing one function argument per hop. The proof also checks
the work counter through the first failing increment at the safe
integer limit.

VoterFold.smt2 derives the strict majority premise from the emitted
membership check. It counts live voters in two scenarios and retains
a witness whenever a voter belongs to both live sets. Each member can
increase the two counts by at most one in total unless it contributes
to the intersection. Consequently two quorums of the same writer share
at least twice the quorum threshold minus the membership size in voters.
AdmissionSets.smt2 checks nested domain union and the voter intersection
count. A second induction scans the first voter list before and after
adding one distinct voter to the other list. A new match increases the
intersection by one and keeps it within the first list’s size.
With unique voters, equal cardinality and no missing member imply
equal sets. This avoids flattening the domain lists or serializing voter
identifiers. The proof uses the membership equality and unique identifiers
checked at compilation. Whether a voter actually enforces a fencing
token remains a property of the provider.

DwellHistory.smt2 tracks the last stateless cutover time across ordered snapshots. A repeated assignment preserves the deadline. Writer and absent demands drop stored state. LatencyRank.smt2 checks the compiled outage comparator and proves that a percentile is at most a given threshold exactly when cumulative weight through that threshold reaches the rank. The proof includes ties and zero weights and assumes native sorting honors the comparator.

The quote certificate uses integer divisibility with the compiled micro conversion factor. ExactMicros.smt2 compares it with decimal alignment and budget order for every scale in the pricing schema. A 300 micro budget padded to 36 places now verifies, while adding one unit in the last place fails the exactness check.

For each admitted decimal scale, appending a zero preserves the whole micro value, exactness and budget decision while multiplying the remainder by ten. At six or more decimal places, adding a final one to the padded representation of any exact amount creates a fractional micro. The checker mutates the numerator, divisor and final digit at both precision boundaries.

NormalizedMicros.smt2 checks the emitted quote conversion after calculator normalization. Accepted coefficients give the unique nonnegative micro amount. Above six decimal places, the denominator is ten million times an integer, so matching it would require a trailing zero in the normalized coefficient. The proof permits every integer product of the proposed charge and that extra factor.

Rejection.smt2 checks first occurrence under the compiled failure guards. For a search with no plan the certificate replays visited ranks, proves a first failing position for each reported rule and excludes any occurrence of an omitted rule within the prefix. Removed and reordered diagnostics fail verification. Incomplete searches retain unknown status.

RejectionRank.smt2 connects first failures to the flattened order of configuration visits and rule checks. Empty check lists have no positions. For each nonempty list, the order is strict, starts at zero, and remains consecutive when the next visit starts. Position arithmetic uses bigint even when the product exceeds the safe number range.

Witness.smt2 strengthens frontier coverage with a rank bound whenever the representative and represented point have identical scores. The routing certificate excludes earlier equal triples, requires increasing visit order, and selects the first minimum among surviving entries. A second route through the same resources exercises the equal-score substitution check.

FrontierOrder.smt2 proves that each reverse splice has a monotone inverse on surviving positions and leaves unvisited slots untouched. Appending the current visit preserves strict rank order, including an empty frontier.

For unique comparison identifiers and a parsed network, QuoteAdmission checks the compiled quote guards over arbitrary normalized decimals. The induction step preserves the first immediate error, including when it supersedes a pending 40-digit wire overflow. It proves exact nonnegative micros on success and exercises both sides of the generated schema limit. The key coverage argument remains in QuoteKeys. The routing verifier and strict model typecheck passed.

QuoteFold combines arbitrary prefixes and suffixes around a quoted resource. It checks that successful admission requires every segment to succeed and preserves immediate errors ahead of deferred wire validation. The engine can reuse the checked quote context at dispatch. Routing verification, strict model typechecking and five mutation controls passed.

The quote verifier now returns either a priced network or the expected rejection. Schema and observation guard failures precede calculator checks. For a completed comparison it checks price representability by integer division, defers oversized amounts to the final network parser and matches the compiled failure. The CLI exits with status 1 on rejection. Routing checks and a batch covering duplicate, missing, fractional, oversized, unbound and malformed quotes passed.

The quoted-network verifier now reports the first semantic error after successful pricing. It checks the route exception against an independent scan with bigint probability mass and voter set comparison. NetworkAdmission checks nine emitted compiler guards, safe accumulation over array lengths and preservation of the first error through arbitrary prefixes. All 18 constant-guard mutations failed as expected. Strict model type checking and the routing proof suite passed.

The checker accepted equivalent costs with extra leading zeros and reports containing fields from incompatible outcomes. PlanProjection now proves uniqueness of the reduced decimal representation over all five supported powers of ten. The verifier checks canonical strings, integral recovery values and every supplied result against the executable after checking the independent model. The routing proof suite and both engine audits passed after rebuilding the engine and its dependencies.

HopFold checks arbitrary visit counts to each resource. Each selected traversal contributes demand units, while a reservation remains a single bit. Each occurrence uses the final shared load for queue delay and adds recovery time. Detection is charged once per path. Seven mutations produced counterexamples. The verifier also requires witnesses for repeated visits at both deadlines, an unselected path and a one-unit violation.

Pareto combines the compiled dominance and objective comparisons with the insertion and reduction invariants. Each discarded feasible assignment has a surviving improvement or an earlier identical score vector. The winner is the earliest surviving minimum and cannot be dominated by any visited assignment. Nine missing premises produced counterexamples. A limited search can still miss a better route.

EventFold.smt2 checks the empty accumulator, arbitrary prefix extension and normalized result against emitted routing terms. It holds reservation prices fixed across events and tracks expected spend, worst delay, failed probability and constraint failures independently. Witnesses include a zero-weight event over budget and a one-point availability miss.

Tape iteration preserves the prefix of every fixed sequence of defined register values. The proof checks the emitted append length, read bounds, iterator condition, position update and index, including positions above the safe integer limit.

IndependentFolds.smt2 extends usage, movement, eligibility and recovery, shared rental or final latency one entry at a time. The empty relation and preservation proof cover unequal collection lengths and arbitrary interleavings of the summaries with final loads and reservations. Ten emitted term mutations must break agreement.

The emitted selector extends a partial route list at the demand position. Each served demand contributes exactly its selected path in input order. Unserved scenarios emit no routes, even at the maximum demand count.

Instructions and evaluated registers use matching bigint positions. Tape.smt2 proves termination, address uniqueness, and the read after append law by descent through base 256 digits. Separate child and value arrays permit a terminal slot and a longer path to share a digit. The verifier binds the emitted traversal, append and iteration to the register induction and checks mutations.

The compiler folds checks into validity as it writes them to the register tape, visits voters and hops separately, and adds cost and timing subtotals. GroupedFolds.smt2 checks these identities and proves that at most one selected path per demand reaches projection. Only the selected paths share an output array.

The public choices field contains nonzero digits in increasing slot order. Each entry carries a decimal slot string and an integer digit. An omitted slot means zero. Input widths use the bigint tape. SparseDigits.smt2 proves prefix decoding, cardinality bounded by visited rank and the capped search product. The witness checker reconstructs every slot and rejects extra entries.

The first matching slot reconstructs the selected digit at every prefix. The verifier checks the emitted storage guard, strictly increasing slots, zero for absent slots and the exact visit count after capping.

Each rejection identifies its compiled rule and retains the original event, demand, path or resource fields. Budget failures carry the scenario index. The solver records each check once at its first failure. Rejection.smt2 checks that ordering and RuleReceipt.smt2 bounds the number of checks and proves the split into ordered subranges. Read rejected through journalEntries from the calculator for both arrays and large receipts. Summary reservations are arrays so delimiter characters cannot merge identifiers.

The rejection verifier replays the first failure of each compiled check into a separate tape. Empty receipts use the array representation. For larger receipts, each split preserves the position of an arbitrary entry and the range reaches a leaf within 98 splits.

RouteTraversal.smt2 imports the emitted calculator continuation, successor and exhaustion conditions and the routing rank and outcome functions. At every digit, the last open branch is absent exactly at the maximum rank. Advancing that branch increases the rank by one even through a suffix of unit widths. The final visit agrees with both the capped routing product and calculator exhaustion, including an exact tie with the limit.

RouteCarry.smt2 binds path deletion, required depth and the successor to an arbitrary replay position. It proves that carrying through the maximal suffix leaves earlier digits unchanged, resets later digits and increments the rank by exactly one.

DiscoveryStack proves that each fresh edge increments the count of used resources exactly once. This supplies the strict hop bound for HopAppend. After the initial pop, pending prefixes and emitted paths together fit the work already spent. A linked stack preserves depth-first order even beyond array capacity. Discovery raises incomplete path discovery if another output would exceed the array limit or the host cannot encode its JSON hop ID. No partial set reaches the caller. The routing verifier checks the compiled operations and exercises mutations of the stack, edge count and output guards.

DiscoveryCoverage tracks one arbitrary simple source-to-target path across a complete discovery. Either a pending prefix matches, the active scan still owes its next edge, or exactly one output matches. Array update equality checks the next hop against its unique resource ID. The compiled skip, finish, work and output guards preserve the count at each successful scan step. Popping transfers the matching prefix into the scan. Exhausting both scan and stack leaves exactly one occurrence. Parallel edges retain distinct IDs and an interrupted search returns no list.

EventResult instantiates the compiled event fold for the winner and an arbitrary rival. Independent cash, delay, failure mass and admission formulas flow through the solver invariant for complete, exhausted and partial searches. Ten mutations exercise both sides of the comparison.

EventPivot isolates one event for the invoice proof. At the marked position the full accumulator equals the prefix extended by that event. Each subsequent step preserves the same relation with the marked event applied last. All nine compiled and reference registers agree, including the hard budget check at zero probability. The projection operates on evaluated events of a fixed plan and leaves assignment order and diagnostic positions unchanged.

FrontierRanks connects a reverse scan of dense array slots to the original sparse search ranks. Each splice preserves relative order, retains exactly the intended members and leaves the next lower slot unchanged. Appending the new rank preserves order and fits the declared visit limit. This supplies the ordered traversal used by the earliest minimum proof.

ProjectionText connects the calculator decimal formatter and the route projection to the certificate reader. For any nonnegative coefficient at the emitted scale, the unique maximal zero suffix and optional point removal preserve the whole prefix and produce canonical digits. Padding recovers the exact coefficient and agrees with the plan divisor. The induction pairs the reader accumulator with successive native decimal quotients from the empty prefix to the last whole digit. It checks all five legal suffix lengths. This uses native base-ten BigInt conversion and the standard semantics of the two anchored replacements.

BaselineRank follows the first choice through every appended mixed-radix digit. In an admitted network the first event is required, so its first demand supplies the first choice slot. Dividing the winning rank by the product of the remaining widths recovers the selected path index, including an omitted zero digit.

BaselineProjection uses the emitted baseline rejection guard, path choice and projection predicates. Across every prefix of an admitted demand group it proves the first retained demand and path match the selected index and the completed group contains exactly one assignment. Witnesses include the first and last possible pick at maximum array length.

DwellReplay binds the trace verifier and instantiates the emitted baseline choice at the last path of an arbitrary demand group. For any later scan state, reading one more snapshot and then its prefix recovers the same path and start time as the forward update. Empty histories, reset boundaries, skipped decisions, repeated assignments and external locks are covered.

AdmissionReplay binds the independent network rejection scan to the nine emitted admission predicates. Prefix induction checks repeated identifiers, remaining probability, and the first failure. Integer majority by division agrees with the compiled doubled threshold even at the largest odd and even voter counts. The proof checks the nonempty identifier and positive quorum schema constraints.
