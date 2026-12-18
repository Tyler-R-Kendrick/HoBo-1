# @hobo/economics-calculator

The calculator compares one workload across provider offers. Use decimal strings for quantities, balances and cash. The comparison pact contains a synthetic example with a graduated token tariff and a two-purchase credit promotion.

The commercial primitives are meters, rate bands, ordered adjustments, grants and bundles. Every noncash settlement names an asset. Bundle schedules issue one or more assets based on the number already purchased. Dated grants are active at the start and inactive at expiry.

## Compare an application

Import `compareProviders` from `@hobo/economics-calculator` in an ESM browser build. No server, fetch, system clock or Node polyfills are needed. Use `parseComparisonRequest` for JSON. See [the executable request and response](contracts/pacts/compare.pact.json) for a complete input. All rates in the examples are fictitious.

```ts
import { compareProviders } from "@hobo/economics-calculator";


const rows = compareProviders({
  at: 1800000000, budget: "10",
  usage: [
    {dimension: "prompt", unit: "token", quantity: "800000"},
    {dimension: "cache-read", unit: "token", quantity: "200000"},
    {dimension: "completion", unit: "token", quantity: "50000"},
  ],
  offers: [
    {id: "standard", currency: "USD", fixed: "0", rates: [
      rate("prompt", "2"), rate("cache-read", "0.2"), rate("completion", "8"),
    ]},
    {id: "subscription", currency: "USD", fixed: "1", rates: [
      rate("prompt", "1"), rate("cache-read", "0"), rate("completion", "4"),
    ]},
  ],
});

function rate(dimension: string, price: string) {
  return {
    dimension, unit: "token", per: "1000000", baseline: "0",
    mode: "graduated" as const, settlement: "cash",
    bands: [{from: "0", price, flat: "0"}] as [{from: string, price: string, flat: string}],
  };
}
```

The subscription costs USD 2 and standard costs USD 2.04. A UI can render the sorted rows, line items, purchases and balances. Check each status and `withinBudget` before presenting recommendations. An incomplete comparison cannot certify the cheapest provider. An estimate never purchases an offer, reserves funds or authorizes a deployment.

### Invoice handoff

The verification-only invoiceKernel exports the expressions translated
from the comparison loop and interpreter. InvoiceFold.smt2 uses a signed
sum of line charges, since moving to a lower volume tier may produce a
negative increment. Only cash lines change that sum. Adding the selected
funding receipt initializes the offer adjustment fold. For every prefix
the executable value equals the reference value and is no greater than
the same prefix applied to a more expensive funding choice. The budget
test uses the final adjusted amount. The empty adjustment sequence uses
the initialized amount directly.

Use one dimension per disjoint measured quantity and one common currency and horizon. Aggregate multiple application resources before quoting shared meters. Use separate snapshots for separate billing periods. Supply already rounded event quantities for per-event billing. For each meter the cost is the difference between the bill with the workload and the baseline bill. A volume threshold can reduce a prior charge. Use an explicit fixed fee for already applicable standing charges.

- Graduated bands charge their covered units and one flat amount per entered band. Volume uses the band containing the total. Package rounds up to whole packages. The rate basis `per` is the quantity covered by the price. Nonterminating decimal unit prices reject.
- Apply adjustments in order. Each active step multiplies by a factor, subtracts a deduction and clamps to the supplied limits. A condition tests a workload dimension against an inclusive threshold. Rate adjustments apply to incremental line amounts. Offer adjustments apply to total cash after funding. Minimum spend and promotional caps use the same rule.
- Settlement is `cash` or an asset identifier scoped to the offer. A balance is a dated grant. A reserve is a requested closing balance. Use Unix seconds with inclusive starts and exclusive expiry. Supply the current period's balances and purchase counters. Expired and future grants cannot fund current usage.
- FundingMap.smt2 checks an arbitrary wallet update at both the destination and a separately chosen key. The copied frontier supplies zero purchases. Each update retains a receipt at its recorded price and preserves the bounds for both previously scanned competitors and the current extension. Once funded, subsequent nonnegative rewards keep every deficit zero and subsequent payments cannot improve the bound. The proof applies to completed enumeration. The work limit can still return incomplete.
- Bundles cost cash. The last stage whose `after` threshold has been reached before each purchase sets the basis-point discount and rewards. The limit includes past purchases. A welcome bonus, every-sixth reward, limited sale or simultaneous issue of several assets uses the same schedule. Expand recurring milestones over the finite purchase horizon.
- The wallet deficit index uses the fixed order of needed assets to define a path through a shared tree of canonical deficit values. DeficitKeys.smt2 checks that every fresh child is distinct, repeated edges reuse the same node and unrelated edges remain intact. This replaces a single joined string that could overflow on wide wallets. The verifier independently reduces each residual map and indexes its coordinates with bigint identifiers. Wallet output streams the entries in asset order.
- Each bundle is processed once. The dynamic program compares every purchase prefix up to coverage or the purchase limit. Identical residual needs retain the cheapest prefix because future bundles are independent. Equal-cost paths keep the first generated. The work guard returns `incomplete` after 100,000 transition and reward entries. No partial candidate is reported. Unfundable needs, missing meters and unsupported credit refunds are explicit results.

### Purchase witnesses

Purchase.smt2 checks the purchase loop at an arbitrary legal count.
The next stage becomes active at its inclusive threshold. Each advance
shortens the remaining stage list. The cumulative payment uses the
compiled discount scale and adds a nonnegative amount no larger than
the undiscounted price. The two work checks stop at the first overrun.

The retained cost must equal the receipt total of the retained history.
For any asset, its residual need must match the competing extension's
need. The step starts with a cheaper or equal representative of the
prior deficit vector and permits either a fresh entry or a competing
entry in the next frontier. When purchases stop at coverage, nonnegative
later payments cannot improve that prefix. These properties use a common
active schedule for wallets evaluated at the same purchase count.

FundingExtension and FundingTransfer derive the competing purchase condition in FundingMap from equal deficits and ordered prices. A shared reward preserves equal shortfalls even with unequal surpluses. The cheaper prefix covers the same next key, preserves required reserves on funding and remains affordable whenever the competing prefix is. Fourteen mutations produced counterexamples.

ProviderOrder checks the compiled comparison and budget predicates for arbitrary signed totals and distinct identifiers. With ECMAScript sorting, every estimate precedes every unresolved offer, equal prices follow identifier order and affordable estimates form a prefix. Seven mutations produced counterexamples.

PolicyKeys checks the decision keys used by the compiled optimizer, visit replay and symbolic scenarios. Prefix, group and repeat slots remain distinct even with different separators. Normalized positive probabilities bound the number of histories below the safe integer limit for every array length. The proof uses native decimal integer formatting. Four invalid separators produced collisions.

HistoryEncoding connects a signal-first runtime index to the independent parent-first verifier. Both agree with the same abstract edge table on insertion and replay. A valid signal may fit in memory while its JSON-escaped lookup key exceeds the native string limit. The calculator now uses the signal directly. Six mutations test the two index dimensions, fresh counter and sibling preservation. Frame induction bounds the number of assigned nodes at each offset and across rows. Even 10000 scenarios with the maximum array length keep every emitted numeric identifier within the safe integer range.

Freeze discharges the recursive freezing premise in JsonTree. The Horn rules start from fresh structured clones, traverse children before freezing their container and permit repeated visits only after a completed return. Empty arrays, nested containers and shared objects are reachable. Seven mutations exposed broken closure or traversal. This assumes native clone and freeze behavior on finite acyclic JSON data.

ValidatorErrors.smt2 proves by induction that a failed child contributes exactly one error and stops subsequent checks through arbitrary record and list nesting. The parser verifier binds failure arrays to their declaring validator and reads to the invoked child. Mutations cover empty arrays, incorrect ownership, skipped children and discarded failures.

Numeric validator proofs translate error snapshots and success flags in their branch scope. Every accepted field must assign the enclosing record result. The verifier rejects stale flags, escaped snapshots and missing result assignments before solving range equivalence.

PendingForest.smt2 derives the visit certificate premises for every finite irregular choice tree. Each pending sibling contributes at least one leaf. The compiled tests for a remaining sibling and termination agree with the number of leaves after the current visit. Seven mutations expose lost siblings, wrong ranks and premature completion.

Configuration search uses bigint depths and stores only nonzero choices. Each advance retains the earlier prefix and removes stale descendants. SparsePath.smt2 checks this against dense enumeration beyond both array and safe integer limits. The certificate traversal uses independent linked branches.

CommercialFrontier.smt2 uses the emitted dominance comparisons to track an arbitrary policy through insertion and removal. Surviving entries retain their order, every discarded policy keeps a representative, and equivalent vectors keep their earliest visit even with signed costs and different outcome quantities.

ReplayCarry.smt2 proves by induction on branch chains that the independent replay climbs exactly the exhausted suffix, stops at the compiled search depth and consumes one pending sibling. Fully exhausted and uneven prefixes are reachable.

RoundingPhase.smt2 connects the replay classifier to the compiled rounding guards and observation window. Each sampled source reaches its meter in the arrival frame. A bad meter without samples leaves valuation errors in search. The proof checks arbitrary set insertions, first failure priority and expired samples.

JsonForest.smt2 lifts the emitted JSON guards to arbitrary finite sequences of mixed records and arrays. A preorder specification and the short-circuit visitor agree on acceptance and the first invalid node. Container prototypes, field names and array holes take precedence over descendant errors.

SparseSweep.smt2 checks an arbitrary key position during iteration over the sparse path. Deleting the current key keeps every unvisited digit available, retains exactly the prefix, and leaves at most one stored choice per visit. The commercial bound comes from the CUE request limit.

ReplayFailure.smt2 checks the actual first-failure query emitted by the replay verifier. The checker binds the catch body, visit initialization and termination. It rejects unmatched errors, stale branches and mismatched constraint details, including failures on the final allowed visit.

ShortcutAdmission.smt2 compares the emitted independence predicate with the replay classifier. It checks all reference strings and optional values, matches the guarded fields to journal dependencies, and checks prefix extension through conditions, charges and rules. Both traversals agree when local decisions can skip branching.

ShortcutChoice.smt2 checks the compiled price comparison and replay decision over arbitrary rule prefixes. An unavailable rule cannot win, a cheaper feasible rule replaces the incumbent and ties retain the earliest index. The solver includes negative costs and a failed charge before any feasible option.

OptionalChoice.smt2 checks skip at digit zero and every eligible rule position through the maximum JavaScript array length. The previous implementation prepended a sentinel and could exceed that length. Search now subtracts a logical offset and replay independently maps the digit to a rule without growing the list.

DecisionCache.smt2 checks a policy slot through first selection and replay. The runtime stores a zero-based repeat digit and the verifier stores the positive count. Both consume a choice only once and leave unrelated slots alone, including when a later scenario makes a rule ineligible. DecisionCountdown.smt2 compares ascending mandatory iterations with the replay countdown through failed reads, failed postings and early exits.

ReplayFlow.smt2 checks the compiled and replay exits at every decision, frame and scenario boundary. The two traversals stop on the same first failure, append outcomes in order and reach assessment together. Assessment can still classify a completed visit as infeasible. The checker also binds the replay imports, preparation and enclosing loops. DecisionMembership.smt2 proves that replay sees exactly the ordered eligible rules, so cached rule membership agrees with a fresh eligibility check.

GroupAdmission.smt2 checks nested rule traversal across group boundaries, including mathematical totals beyond array length and safe integer limits. Both the calculator and certificate now check identifiers across groups before tariffs and windows without building a combined rule array. Successful allocation of the underlying collections remains a host requirement.

RuleWindows.smt2 checks the emitted active interval, repeat guard and the actual certificate formulas across the uint32 domain. It proves that a missing expiry behaves like an unbounded end, that paired durations obey their cycle and that the first rejection survives subsequent failures.

The calculator uses fixed failure messages for unknown references, unknown values and missing observations. The full identifier travels in RangeError.cause and the certificate detail field. RejectionPhase.smt2 checks the emitted categories, identifier sources and first failure across arbitrary prefixes, including mismatches with the same category. Replay compares the complete cause without concatenating names into a single string.

DivisionDomain.smt2 checks the compiled guards on package rounding and pricing, journal adjustment and risk ratios. It links the CUE confidence bounds and the omitted confidence default to positive tail mass and checks the zero unit branch. Ten mutations must produce counterexamples.

PrefixStability.smt2 uses the emitted sparse path, carry and stop guards to prove that every retained digit is in range and no deterministic evaluator can terminate before the carried choice. The unrestricted state and transition model permits different widths after divergence. The premise of deterministic evaluation is separate from this theorem.

The compiler checks the evaluator and its pricing dependencies for ambient reads, writes outside local scopes and collection mutation through shared inputs. It rejects eight changes including aliasing prior scenario arrays and indirect randomness. This static check supplements the compiled grammar checks and the deterministic replay theorem. It assumes standard unmodified built-ins and the checked parser contract.

CommercialLookup.smt2 checks the compiled plan, path, rule and worst outcome subscripts and the replay scenario index. The proof uses nonempty CUE lists, the normalized scenario bound, the choice digit contract and successful completion of the scenario fold. It checks a filtered dispatch slot by induction and bounds frontier growth by the commercial visit limit.

MeterProjection.smt2 checks one nonempty batch per source and frame and preserves the position of every matching sample. The calculator uses bigint counts across batches. Each array fits within its input frame or the number of frames. The checks assume successful host allocation, standard collection and iterator behavior and stable decimal sorting.

The former certificate exhausted array indices at 92,683 frontier rows. Two symbolic indices now range over every earlier and later pair. FrontierPair.smt2 proves range and score projection by prefix induction. The checker binds all score fields and requires a satisfiable pair before checking for violations. The encoding grows linearly with row count. Solver time and host memory remain external resources.

ReplaySelection.smt2 connects the emitted score order with an independent fold over replayed visits. Replay retains exact signed cost and unit weights to resolve ties globally and within each plan. The certificate checks the selected receipt and every comparison after the symbolic policy checks. A reversed pair of equal-price rules must fail even when its ledger is feasible and its price optimal.

CertificateExit.smt2 extracts the emitted accounting query and its domain from verifyVisits. It proves soundness and completeness for arbitrary pending subtrees and unseen leaves using the compiled continuation guard. Exact-limit completion is distinguished from truncation and arbitrary early exits are rejected.

## Commercial references

| Published terms | Representation |
| --- | --- |
| [Claude](https://platform.claude.com/docs/en/about-claude/pricing) | Separate cache reads, writes and outputs. Compose batch and residency factors. Provide the request context length as a condition meter. |
| [AWS Lambda](https://aws.amazon.com/lambda/pricing/) and [Cloudflare Workers](https://developers.cloudflare.com/workers/platform/pricing/) | Distinct requests and compute time, zero-priced bands, a fixed plan fee and package rounding. |
| [Stripe](https://docs.stripe.com/subscriptions/pricing-models/tiered-pricing) and [Google Cloud](https://docs.cloud.google.com/docs/cuds) | Graduated versus volume thresholds, minimum charges and bounded eligible spending. |
| [HoYoverse](https://genshin.hoyoverse.com/en/news/detail/113023) and [Supercell](https://support.supercell.com/supercell-store/en/articles/bonus-tracks-stamp-cards.html) | Per-bundle counters, staged bonuses, rewards, and externally reset season snapshots. |
| [PlayFab](https://learn.microsoft.com/en-us/xbox/playfab/economy-monetization/economy-v2/catalog/bundles) | One price can grant several named assets. |
| [Higgsfield credits](https://higgsfield.ai/creator-hub/help-center/credits/top-up-credits-expire) and [auto-refill](https://higgsfield.ai/creator-hub/help-center/credits/how-does-auto-refill-work) | Separate dated subscription and purchased balances. Use one enabled refill bundle and a reserve for threshold funding at a checkpoint. A single snapshot cannot forecast a sequence of triggers or future cancellations. |

### Decimal text

The decimal checker extracts both regular expressions from the emitted
parser. The language checker translates their restricted syntax into
finite automata and exhausts the reachable product with an independent
decimal state machine. Zero, nonzero ASCII digits, minus, point and all
other characters are the complete alphabet partition for those expressions.
The comparison includes leading zeros, signed zero, empty fractions and
arbitrary lengths. Unsupported syntax fails verification. Negative controls
change the leading digit, fraction and signed-zero rules.

Normalization.smt2 checks the sign multiplier, decimal split and padding
using the emitted constants, and the successor equation for extending a
fraction by a digit. Native bigint conversion of digit strings and string
slicing retain their standard ECMAScript meanings.

## Verification boundary

Run `pnpm build && pnpm verify` with Z3 4.15.4 on PATH. The package owns the search, decimal, rounding, allocation, rate, settlement, window, grant and funding models. Algebraic proofs check satisfiable premises and an unsatisfiable counterexample query. Reachability proofs check that no bad state is reachable. Negative controls must admit counterexamples. The compiled-code comparisons exhaust bounded domains. The proofs assume exact arithmetic, validated inputs, fixed snapshots, deterministic option order and independent bundle counters. They do not prove the JavaScript runtime, floating-point serialization, provider evidence, or that inputs include every charge.

The same package supplies engine settlement, commitment and credit drawdown, pro-rata acquisition basis, signed deltas, package and band arithmetic, and explicit unit conversions. `token`, `kTok` and `MTok` use decimal multiples. Unknown conversions remain unpriced. Adjustment thresholds use the workload's declared units.

### Nested validation

The checker follows grant references inside a required expiry refinement and checks the emitted object guard, presence check and uint32 bounds. A solver obligation checks rejection of missing expiry and failed child validation. The parser check requires both PlacementComparison and PlacementTerms.

The structural checker links each exported definition, scalar reference
and array element to its validator. It recognizes the control flow for
closed objects, missing fields, optional skips, nonempty heads, open
tails, string patterns, enum alternatives and Boolean fields. Compiler
temporary names are normalized. Diagnostic text is excluded from the
acceptance claim.

Validation.smt2 checks the success and error-count invariant for one
arbitrary child, including propagation of a child failure through a
reference. Empty lists start with a valid empty prefix. Nonempty lists
require the first child before entering the tail. Each successful
iteration consumes one element, and a failed child prevents success.
Iterating this argument over the finite input tree composes the local
checks. This assumes ordinary data properties on plain JSON objects,
standard intrinsic functions and no exception from diagnostic formatting.

## Time and uncertainty

The financial model uses fixed observations and bounded choices. The Z3 obligations in
`model/` check nearest-rank metering and window edges, earliest-expiry inventory
conservation, discounted invoices and exposure, worst-tail mass allocation, and the
difference between choosing before and after observing an outcome. Each model has
a negative control. The two-outcome inequalities justify pairwise choices and tail
allocation. They do not establish the accuracy of a market forecast.

### Funding and provider ordering

Provider.smt2 uses the adjustment expression translated from the executable
interpreter and the comparison module's factor, threshold, total, budget
and price comparison expressions. The cheaper funded cost remains no
larger after adding the same cash charges. An arbitrary adjustment either
skips both inputs or preserves their order under the common nonnegative
factor, deduction, floor and optional cap. The step composes over the
adjustment sequence and preserves affordability of the cheaper result
whenever the more expensive result fits.

The provider comparison checks transitivity over three arbitrary rows,
placing estimates before other statuses and using identifier order for
ties. Identifier variables denote ranks in the native string order.
The proof assumes successful arithmetic and a single currency. A cheaper
estimated row does not certify an unresolved offer's eventual price.

## Commercial plans

The commercial certificate excludes an equal objective in every earlier plan and matches the choice to its comparison row. CommercialWinner.smt2 proves strict superiority over feasible visits before the winning plan starts. The checker rejects a substituted winner for each of the six objectives, including unit ratios before rounding. A prefix induction assigns each visit to its plan using its local offset, including the last visit before a boundary and the first one after it.

Use `optimizeCommercialPlan` for a sequence of bills or decisions. Import it and
`parseCommercialRequest` from `@hobo-labs/engine/calculator` in a browser bundle.
The solver is synchronous and deterministic. Use a worker for large inputs.
It has no clock, live feeds, checkout, persisted wallet or spending authority.

`Unicode.smt2` checks both generated parsers’ UTF-16 filters against a decoder for arbitrary finite code-unit sequences, including field names. The induction delays high-surrogate lookahead until the next unit and rejects a pending high surrogate at end of input. Each of the four emitted ranges has a negative control.

Three complete JSON requests with synthetic prices are in the executable pacts.

| Request | Meaning |
| --- | --- |
| [GPU market](contracts/pacts/market.pact.json) | Choose a spot quote, on-demand rate or off-peak rate, then one of two limited coupons. Four GPU-hours at the second instant cost USD 8 or USD 16 before discounts. The flat coupon is used first and the half-price coupon later. After tax, the outcomes cost USD 5.50 and USD 9.90, with mean USD 6.60. A hard USD 8 budget rejects both plans. |
| [Wallet](contracts/pacts/wallet.pact.json) | Expiring included credits, two EUR purchases at different exchange rates, extra stamp rewards, gem-to-compute exchange, automatic replenishment, cashback and a closing reserve. USD 21 net outlay and four usable credits left. |
| [Commitment](contracts/pacts/commitment.pact.json) | A shared pool pays part of egress. Nearest-rank p95 excludes one spike in twenty. Migration, termination, a partial refund and a minimum-spend true-up bring the total to USD 25. |

### Parser boundary

The calculator verification command inspects the generated ESM bindings
for every public CUE parser and checks that each calls the corresponding
validator. The write analysis restricts the emitted validator code to
local variables and private error and evaluation records. A synthetic
write to a submitted field must fail this check. Parser.smt2 checks
admission for all combinations of JSON representability and validator
result. For any field disjoint from the private records, metadata writes
preserve its value. During recursive freezing, every member of the
processed prefix is frozen, including the last member on completion.

This checks value preservation and exception routing for finite plain
JSON trees under standard clone and freeze semantics. It treats the
generated validation predicate as the admission decision. Equivalence
between that predicate and the source CUE constraints is a separate
obligation.

### Record the workload

Give each scenario an integer probability in basis points. Together they must
total 10,000. Use the same strictly increasing Unix-second timestamps throughout.
A frame is a settlement checkpoint. Split time intervals at price changes,
renewals, requests, expirations or any other relevant boundary. Include idle
checkpoints for standing charges. Supply calendar or local-time events on the
timeline when a fixed UTC cycle would drift. No future checkpoints are inferred.

SampleWindow.smt2 derives the visible suffix from the emitted recency
predicate and reverse cursor. It checks append order, source isolation,
strict progress and exclusion of the left endpoint. RiskFold.smt2 uses
the compiled tail share, weighted cost and units, quantile update, and
breach comparisons. At each prefix the greedy tail has at least the
advantage of the last price times its excess allocated probability.
At equal final mass this proves maximal upper-tail cost even for refunds.

Each observation supplies an unsigned decimal value and optional multiplier.
For GPU-hours use GPU count times duration in hours. For GiB-seconds use memory
times elapsed seconds. For revenue share, provide eligible revenue. For a success
meter, emit one event per qualifying result. Specify the canonical units in the
manifest and convert before combining streams. Names can include account and
region. Use a shared name only for a real shared pool.

The percentile meter computes the one-based nearest rank by integer
division after adding 9999 to the basis-point product. The checker reads
both bigint constants from the emitted expression and proves the exact
lower and upper bounds. The quotient fits a JavaScript array length, so
conversion to a number and subtraction of one are exact.

A measurement selects a source and aggregates its `MarketSample` values at the current
checkpoint or in the trailing interval `(at - seconds, at]`. Optional event
rounding follows multiplication. Use `sum`, `peak`, `count`, `unique` by key,
`latest` in input order, or `percentile` with nearest rank in basis points.
Provide gauge levels for peaks and equally weighted observations for percentiles.
Empty count, sum, unique and peak are zero. Empty market prices and percentiles
reject. A rolling statistic is evaluated each frame, so charge it only when due.

### Unit and settlement checks

Units.smt2 uses the factors extracted from the compiled conversion table
and independent base units for bytes, seconds and tokens. Every registered
pair must preserve the quantity in base units for arbitrary input. Each
factor has a failing control. The emitted settlement expressions conserve
the available and billed amounts and clamp the current amount due. The
allocation checks bind the search guard, branch direction, common scale
and consumed prefix to the reservation and bigint laws. Number projection
assumes correctly rounded, monotone decimal serialization of finite
nonnegative binary64 values.

### Compose the bill

CommercialAdmission.smt2 checks the duplicate identifier and common
clock scans, normalized probability mass, repeating windows and objective
requirements. It bounds the probability accumulator even for a rejected
array at the host length limit. Positive probability bounds the number
of admitted scenarios and therefore the number of history identifiers.

MeterFold.smt2 follows the emitted sum and peak kernels through each
sample. The peak is an observed value that bounds every prefix member.
The latest index points to the appended sample. A key changes the unique
count exactly when its prior occurrence count was zero.

Each plan is a complete configuration, potentially spanning services and accounts.
Process its decision groups in order at every frame. An `all` group runs every
eligible rule in order. A `one` group requires exactly one eligible choice.
An `optional` group permits skipping or choosing one rule. Use one group per
coupon exclusion set, successive groups for stacking and explicit prerequisites
for unlocks. A rule has a unique ID, optional inclusive start and exclusive
expiry, lifetime execution limit and conjunctive comparisons. A repeating window
opens for `activeSeconds` every `cycleSeconds` from its start. Use a one-second
window at each renewal timestamp for fixed-period subscriptions.

Decision.smt2 checks the emitted group guards against a three-outcome
transition (continue, finish, reject). It proves how each eligible rule
extends the filtered choices, how optional omission shifts their indices
and how repeat digits cover every permitted count. In all mode a rule
stops on lost eligibility. A selected rule must complete its count.
A failed posting rejects either path. Seven mutations exercise these
distinctions and the arbitrary prefix and loop boundaries.

A rule fires once by default. With `repeat`, automatic rules run up to that bound
while eligible and selectable rules choose a quantity up to it. Eligibility is
rechecked before every execution. Represent a refill as a balance condition,
a cash charge and one or more credits. Use a final debit or explicit requirement
so a refill ceiling cannot leave unpaid usage. Use a shared counter or expiring
entitlement for milestones, reset it at season boundaries, and record random
rewards in each scenario. Set a variable from a counter to model a streak or a
guaranteed reward after unsuccessful attempts. Supply actual observations for
provider resets, spot interruption losses, referrals or negotiated changes.

Reference.smt2 verifies first delimiter splitting across arbitrary prefixes and the validity guard for missing keys and invalid literals. The symbolic interpreter uses the generated amount checker before constructing a decimal term. A skipped posting therefore tolerates an unreadable literal, while a selected posting requires a valid amount.

| Operand | Value when the posting runs |
| --- | --- |
| Decimal string, `at` | Literal or checkpoint time |
| `meter:id`, `var:id` | Measured value or previously set variable |
| `balance:id`, `count:id` | Active inventory or completed executions of a rule |
| `line:id`, `paid:id` | Net converted cash for an account this frame or across the horizon |
| `subtotal`, `total` | Net converted cash this frame or across the horizon |

RuleEligibility.smt2 distinguishes a failed condition from a reference error at every predicate prefix. It checks the compiled cycle and usage guards against the ledger count transition, including the last permitted execution and preservation of unrelated counts. Atomic.smt2 proves the phase calculation. The eligibility proof covers every phase.

Use `lt`, `le`, `eq`, `ne`, `ge` and `gt` for comparisons. Check
`requirements` after each frame and `closing` at the horizon. For instance,
require the number of completed GPU jobs to meet demand by the deadline.
Unknown meters and unset variables reject. Empty balances, accounts and counts
start at zero. A rejected debit or unmet requirement makes the path infeasible.

RatePrecision.smt2 checks the unit-price loop against the amount bounds.
The current divisor has at most 96 digits, so it is smaller than 2^319.
For each decimal extension, cancel a factor of two or five from the
remaining divisor and multiply the numerator by the complementary factor.
Each cancellation at least halves the divisor while preserving the quotient
at the new scale. Once the divisor is coprime to ten, divisibility after
one more extension implies divisibility before it. The residue proof
applies backwards over any finite suffix. Thus 319 extensions suffice for
every terminating quotient. The checker reads the emitted radix, step and
scale limit and checks that even the largest initial scale leaves enough
iterations. A residual remainder fails exact multiplication back to price.

A posting evaluates its quantity, optionally applies a named tariff with a
baseline, multiplies by price, divides by a positive basis, subtracts a deduction,
clamps to minimum and maximum, then rounds to a multiple. Use tariff dimension
as the lookup key and canonical unit as the quantity convention. Supply bare
bands and express adjustments as postings. Division uses 18-place half-up
decimals. Set a rounding multiple when provider terms specify another precision.
A `set` stores the result for later postings. For a tax-inclusive rate compute
net as gross divided by one plus the tax rate, then take the difference. A negative
tariff delta on a charge becomes a refund if its adjusted amount remains
negative. A deduction alone cannot turn a positive charge into a refund.
The journal records a positive refund quantity and a signed conversion.

A `credit` issues a lot, optionally with a lifetime in seconds. A `debit`
consumes earliest expiry first. Pair them for currency exchanges, bundle rewards
or crafting. A `charge` adds cash and a `refund` subtracts it. Specify a
foreign currency and a positive exchange operand together. Use the actual
effective exchange quote including spread. Record one-time or recurring
purchase fees separately. No implied tax jurisdiction, exchange market,
contractual entitlement or refund restriction is supplied by the calculator.

### Schema correspondence

The shared parser checker also follows generated validators that import the core CUE runtime. For route approvals it checks required positive ages, safe integer bounds and the fixed recovery action. Identifier, digest and signature languages are checked by product reachability including invalid prefixes and overlong inputs.

The manual proof reads the source CUE definitions and the JSON schemas
embedded in the emitted validator. It checks closed fields, required keys,
references, array elements and lower bounds, enumerations, booleans and
string constraints for the current CUE subset. For the anchored decimal
and currency expressions the only permitted rewrites are noncapturing
groups around existing grouped expressions and repeated character classes.
Integer bounds are compared as predicates over arbitrary real numbers,
including nonintegral inputs, with satisfiability and mutation checks.

A list with only an open tail has an empty default in CUE. Its generated
wire representation permits omission. The comparison treats that omission
as the empty list for computation. A list with a required head must be
present and nonempty. This check compares schema meanings and does not
establish the control flow of each generated validator.

### Choose a policy

ChoiceSnapshot.smt2 checks required and optional group eligibility before any chosen rule changes the ledger. The symbolic interpreter now reads each initial predicate at group entry and guards subsequent reads with the selected repetition. This fixes a false rejection when choosing one offer would activate a later predicate with an unavailable variable.

Only the sequence of frame `signal` values distinguishes scenarios for selectable
decisions. Give identical signals to outcomes the router cannot yet distinguish.
History.smt2 discharges the node identity used by Information.smt2. Starting
at the root, interning an ordered pair of parent and signal preserves every
assigned ID and keeps distinct edges separate. The emitted next ID stays
exact because each scenario uses at least one basis point of the total
mass and all scenarios share an array-sized clock. This relies on standard
JSON serialization of a safe positive integer or zero followed by a string
or null, and on ordinary Map key equality.

A price can affect the bill before the user observes it. Automatic contract
rules settle against each actual outcome. The initial plan is fixed across
scenarios. Use alternatives inside it to route adaptively. A no-op alternative
can represent delaying a job when a closing obligation guarantees completion.

ScoreOrder.smt2 checks the emitted objective selector, cost comparison and unit cross product against exact financial ordering. The common scaling factor is positive for every scale from zero through 512. The proof allows negative weighted costs and compares unit ratios before display rounding.

Choose `expected`, `worst`, `percentile`, `tail` (CVaR), `breach` or `unit`.
Confidence defaults to 95%. Tail cost includes only the required fraction of the
boundary scenario. Unit cost divides expected cash by expected final `outcome`
and ranks exact ratios by cross multiplication. Only the displayed ratio
is rounded to 18 decimal places. Accumulate successful units across frames
before reading that operand. A zero expected denominator cannot win this objective.
A budget caps the peak cumulative net outlay after each checkpoint, including
the initial zero. Separate charges and refunds into different frames if cash is
needed between them. Default allowed breach probability is zero. Raise
`breachBps` explicitly to admit risk.

CommercialOrder.smt2 checks the compiled comparison terms and exact
ratio kernel for arbitrary signed costs. It proves transitivity of
dominance and compatibility with all six ranking objectives, including
missing unit values on non-unit objectives. A per-plan update preserves
every earlier competitor bound and keeps the first equal score. Removing
a dominated representative transfers its covered policies to the
incoming policy. Witnesses include equal ratios at different scales
and negative expected cash.

The result includes a winner, best feasible policy per plan, nondominated risk
vectors and scenario journals. Equal scores keep the first policy in declaration
order. A single deterministic choice of independent cash-only rates uses a
per-frame minimum. Other policies use bounded configuration search. `limit`
counts evaluated leaves, not wall time. Exhaustion returns `incomplete` without
a winner. Optimality covers only supplied alternatives and scenarios. The solver
does not estimate the distribution or certify that an external catalog is complete.

CommercialWinner.smt2 combines the compiled replacement guard, visit limit and branch advancement with tree rank and all six commercial objectives. The prefix winner comes from a feasible visit and precedes every tied rival. The final leaf takes priority over budget exhaustion. A partial traversal cannot publish a winner. Remaining leaf counts constrain the tree independently of the branch guard.

Run `pnpm codegen`, `pnpm test:schema`, `pnpm build` and `pnpm verify` in this
package. The proof runner checks the Z3 obligations, mutations and compiled
refinements. The commercial pacts exercise the CUE and protobuf boundary.

Separable.smt2 uses the emitted interpreter step and commercial cost
comparison to check the independent single-scenario shortcut. It verifies
the offset between an isolated frame and the same postings in the live
ledger. Both charge and refund flows preserve that offset. A minimum
frame cost preserves the cumulative cash and checkpoint exposure bounds
against any rival. The checker compares the posting references read by
the journal with the fields required to be external by the shortcut.

The dispatch shortcut accepts only time, meter and literal operands. For
example, if spending $1 now unlocks a free second hour that would otherwise
cost $13, a free first hour can lose. A rule reading `total` therefore triggers
the full search. The compiled refinements vary that unlock threshold.
`Cycle.smt2` uses Euclidean division to check arbitrary recurring windows.
`Outcome.smt2` proves the unrounded ratio identity for positive denominators.
The executable solver compares the weighted totals before division.

### Policy and distribution checks

PolicyPrefix.smt2 and the compiled distribution checker cover fresh prefix
allocation, repeat indexes, the additive choice step, measurement ranks,
cost ordering, breach and percentile boundaries, and the five independent
scalar dominance comparisons. The existing information and distribution
laws supply action replay and tail mass conservation. These proofs assume
the common decision clock and positive normalized probabilities accepted
by the commercial validator.

For each nonempty measurement series the percentile rank must be
positive, lie within the array and satisfy both nearest-rank bounds.
The rank proof checks these limits for every accepted basis-point value.

### State and search obligations

Run `pnpm build && pnpm verify` with Z3 4.15.4 on the path. Formal checks
are manual. The generated CUE and protobuf contracts establish wire shape,
and PACT examples exercise serialization. Neither establishes financial safety.

- RuleTransaction.smt2 checks that each posting preserves counts and peak exposure and each append preserves all prior lot and journal entries. The translated ledger step and rollback predicate establish full state restoration on failure and a single count increment on commit. Seven mutations test the induction and exit conditions.
- Journal.smt2 uses Horn reachability over unbounded integers at a common
  scale. Every reachable state must conserve one fungible asset across grant,
  expiry and spend, reconcile signed cash, preserve a one-use coupon and
  remember budget breaches at checkpoints. Five faulty transitions must
  reach a bad state. The abstraction accepts arbitrary refund amounts and
  expiration amounts up to the available balance. Entitlement to those flows
  depends on supplied terms.
- TreeRank.smt2 uses leaf counts as subtree widths for a finite deterministic
  decision tree. Appending a child extends the covered interval by precisely
  its number of leaves. The first leaf of the next sibling has rank one
  greater than the last leaf of the exhausted child. Carry propagates that
  endpoint to the parent, including the single-leaf case. The emitted sibling
  test therefore identifies the final leaf even when branch depths differ.
- ConfigurationSearch and PolicyTree check signed incumbent replacement,
  left-biased composition of feasible subtree minima and leaf budgets.
  The composition step assumes the two subtrees enumerate their leaves in
  order. Information checks memoized actions and repeat counts given an
  injective encoding of parent history and observation.
- StableRank.smt2 checks the shared symbolic ordering of ascending meter observations and descending scenario losses. Equal values retain their input order. Adjacent swaps preserve predecessor mass and remove an inversion. In sorted order that mass equals the weight of the preceding prefix. Native sorting must honor its comparator.
- Distribution checks the sorted tail fold for an arbitrary prefix. Relative
  to any competing allocation of tail mass, the greedy cost advantage is at
  least the excess allocated mass times the last price. Both start at zero.
  At full mass the excess is zero. The rank and violation-count steps use
  positive integer weights and a distribution totaling 10,000 basis points.

These claims concern the stated transitions. They assume correct input
classification, chronological clocks, sorted samples and faithful provider
terms. The bounded compiled comparisons exercise concrete traces.

### Traversal induction

The configuration checker extracts the emitted cost comparison, sibling
test, completion test, truncation length and next index. Successor.smt2
checks the invariant after any prefix. The latest open depth is absent
exactly when the sum of remaining sibling counts is zero. Advancing at
that depth consumes one pending subtree and retains the earlier prefix.
Newly visited levels start at zero and contribute their later siblings.
This connects the traversal to the pending count in ConfigurationSearch.
The proof requires a finite deterministic choice tree with positive safe
widths and an evaluator that calls the chooser synchronously in order.
The bigint wrapper orders feasible candidates by cost. Other callers of
minimize must supply their own strict ordering.

### Executable proof boundary

The manual verifier reads the built JavaScript in `dist/kernel.js`. Each
function must have a registered domain, law and counterexample control in
`model/check-kernel.mts`. The translator admits pure expressions over bigint
arguments, exact arithmetic, comparisons, guarded integer division and conditional selection. Z3
checks division-free laws over the reals and bigint division over integers. Each domain
must be satisfiable and each faulty control must admit a counterexample.
An unregistered function or an unsupported expression fails verification.

The module check binds the public entry point and follows imports and
re-exports from it. The resulting set must equal the generated parser
inputs and the emitted files referenced by readers reachable from the
verification commands. A redirected export or dynamic runtime import
fails verification. This checks module coverage. The individual proof
drivers establish the properties of the expressions in those modules.

| Compiled operations | Assumptions |
| --- | --- |
| Signed arithmetic, comparison, minima and maxima | Decimal coefficients aligned to the same scale for addition, subtraction and comparison |
| Rounding offset | Signed remainder from truncation, positive denominator and an explicit mode |
| FX cash flow, rebate direction and band membership | Positive FX quote, aligned comparisons and correctly classified source postings |
| Expiry, rolling samples and tail weights | Ordered events, a valid window and a sorted probability distribution |
| Cost per outcome | Positive weighted outcomes and a common exact scale |

DecimalText.smt2 checks sign, scale and each digit position across formatting and parsing. It shares the compiled normalization parameters and assumes native bigint conversion yields canonical base ten digits and accepts leading zero padding. Seven mutations exercise sign, point, padding and index errors.

The parser, compiler, expression translator, solver, runtime bigint operations,
native decimal parsing, general control flow and external provider data remain trusted.
The engine adapter and native decimal serialization are
outside the compiled kernel. The proof does not certify every manifest or
establish equivalence of the entire TypeScript interpreter to the state machine.

### Decimal representation

The emitted decimal matcher checks the normalization loop, arithmetic
wrappers and rounding call sites. Normalization.smt2 checks the extracted
base, modulus, divisor, scale decrement and arithmetic exponents. A nonzero
coefficient is divided only on an exact multiple, where truncating and
Euclidean division agree even for negative values. Each iteration decreases
the nonnegative scale and preserves the rational value. A zero coefficient
returns immediately at scale zero. At exit a nonzero coefficient has no
removable trailing zero. Power multiplication uses the identity at exponent
zero and the successor equation. Alignment therefore pads the shorter
scale to the longer one. Decimal.smt2 covers the rational operations and
Rounding.smt2 covers the signed quotient adjustment. These arguments assume
exact host integer operations, representable scale indexes and standard
string and bigint conversion.

### Tracking coverage

For each emitted record specialization, record.mts composes the required
key guard, unknown-key rejection and ordered field checks. Symbolic
presence and validity bits range independently over every field. The
solver compares acceptance with the schema conjunction and checks every
single-field omission and child failure for reachability. The checker
rejects cycles in the current schema graph so that child equivalence
can be applied from scalar leaves up to the exported request records.

`model/coverage.mts` indexes the generated choice fields by a related proof
obligation. New alternatives need an entry, every SMT file must be registered,
and every compiled kernel function needs an executable law. Registration
tracks review scope. A link to a model only implies the property described
by that model. For example, the window and index lemmas apply to latest
samples while choosing the last matching event still depends on input order.

`PlacementModelCost` binds the compiled model-cost decision to its symbolic
guard proof, including absent and non-metered models, missing quote fields,
currency, quote validity and missing usage. The return structure and decimal
multiplication are checked against the compiled function; the proof assumes
the generated CUE parser and decimal arithmetic meet their own contracts.

- BandFold.smt2 composes the generated interval test with the emitted
  band prices and accumulator. At each boundary the covered units equal
  usage clipped to that boundary. The number of matching volume bands
  equals one exactly below the boundary. The open final band therefore
  completes the partition. The running invoice is the difference between
  two independent tariff totals. The solver checks that graduated bills
  cannot decrease and exhibits a volume discount that lowers the bill.
- Tariff verifies incremental charge and refund reconciliation, tier partition
  and telescoping under a fixed FX rate. Rounding connects the kernel offset
  to the final quotient using truncation and signed remainder assumptions.
- SettlementMap.smt2 tracks the sum of lines for any settlement asset.
  A cash line changes only the invoice. A credit line changes only its
  own key. The sign check is applied to the aggregate, allowing an offset
  that cancels a prior charge. A zero deficit after adding a reserve is
  equivalent to retaining at least that reserve after usage is deducted.
- Redemption models an arbitrary positive lifetime cap and a single exclusive
  group that resets when time advances. Its nonnegative net invariant assumes
  rebates are explicitly capped at the payable amount. The general journal
  also allows net refunds. Commitment checks the minimum-spend adjustment
  and a capped rollover when the manifest encodes those formulas.
- LotRefinement.smt2 checks the symbolic debit equations against the translated ledger step for every prefix of a withdrawal. Skipped credits preserve the runtime ledger. Issued credits occupy the next runtime slot and retain insertion order for equal expiries. Twelve mutations exercise balance, shortfall, unrelated keys and slot mapping.
- Lots checks isolation of distinct indices and rejection of expired or
  unrelated assets. Aggregate checks multiplicity and distinct counts for
  one insertion. Operands checks named assignments and comparison predicates.
  Pareto checks transitivity of the optional per-outcome coordinate.
- `check-machine.mts` explores every prefix through five steps from an empty
  journal for seven actions, stopping on rejected debits. A reference ledger
  tracks individual tokens, cash, peak outlay, counters and a saved variable.
  Independent three-scenario rankings expand integer weights to ten events
  and compare each of the six objectives across ordered pairs of six offers.

The executable checks use a finite alphabet and horizon. They leave arbitrary
histories, expression composition and the translation from external contracts
to pricing terms as separate verification problems.

### Commercial journal induction

JournalBlocks.smt2 checks binary append, stable equal-expiry traversal and snapshot rollback. Initial grants and issued credits share bigint ordinals without sharing one array. The repeat ceiling and nested manifest dimensions imply at most 143 blocks. Appending to an empty journal creates one leaf. A carry that exhausts the prefix creates a single tree of height at most 141. The proof assumes sufficient host storage and standard iterator behavior.

JournalReceipt.smt2 checks the array boundary and positional witness across blocks. Outcomes keep arrays through the maximum JavaScript length. Larger receipts use ordered blocks and journalEntries iterates both formats. The independent verifier checks every posting and rejects missing, extra, reordered and altered entries.

The commercial proof checks the emitted journal alongside the interpreter.
Atomic.smt2 models the persistent register snapshot and an arbitrary probe
in either append-only log. Returning false or throwing before the count
commits restores the original state and both visible log prefixes. A
successful execution retains the new state and appended entries.

For debit, after each sorted prefix the outstanding amount is the positive
part of demand minus all eligible credit in that prefix. The empty prefix
starts with the entire debit. Taking the smaller of remaining demand and
the current eligible balance preserves this equation. An early stop at
zero remains settled over any suffix. The proof checks the compiled account
predicate, expiry ordering, cycle boundary and all six condition relations.
It assumes stable sorting, exact times and immutable prior state.

### Interpreter specification

`model/Interpreter.smt2` defines the denotation of a resolved instruction.
It distinguishes absent cells from explicit zeroes and specifies complete
tables, including untouched keys. Values are decimal quantities, modeled as
reals. The initial ledger is empty. A program denotes the ordered left fold
of its transitions. A debit opens a debt, eligible lots consume it in order
and settlement requires zero residual debt. Callers check settlement before
issuing another debit. A checkpoint records peak net outlay.

`model/check-interpreter.mts` translates the built module using the TypeScript
parser. It checks the empty state, every successor field and the acceptance
predicate against the specification. It requires a dense instruction array
fold and rejects unsupported syntax. Each opcode mutation must produce a
counterexample. The manual command is `pnpm build && pnpm verify`.

LedgerRefinement.smt2 compares the translated posting and ledger operations with symbolic scenario terms for signed cash, conversion, rebates, account lines, variables, counts, entry indices and frame exposure. It checks an arbitrary key and includes active and skipped postings. Fifteen mutations exercise the correspondence.

The proof compares the complete successor with the denotation for an
arbitrary state, key, amount and opcode. The empty suffix preserves the state.
For the induction step, the solver assumes the two suffix functions agree on
every starting state and checks agreement after prepending an instruction.
This covers finite dense programs under the native left-fold semantics. A
second obligation checks optional division, deduction and clamps for positive
bases and ordered bounds. Both sides use the same abstract rounded quotient.

The commercial journal resolves meter values, tiers, labels, expiry order,
FX and rule eligibility before issuing instructions. It commits a rule only
after all postings succeed. Failure restores the previous ledger, lot list
and entry log. The comparison API also uses the interpreter's adjustment
operation. The compiler, translation checker, native map and array semantics,
decimal representation and resolution of a manifest to instructions remain
assumptions of the equivalence theorem. No external terms are inferred.

### Wallet and tariff induction

The wallet checker binds the comparison, rates and funding traversals to
the emitted modules. It translates their decimal expressions and checks
the tariff prefix difference and wallet recurrence over arbitrary exact
values. For each asset, rewarding a wallet changes its outstanding need
to the positive part of its former need minus the reward. Equal deficit
vectors thus remain equal after any common suffix of rewards. The proof
uses a fixed asset order and canonical nonnegative decimal serialization
without commas for the deficit key.

Stage selection depends on purchase history within the bundle. Once a
bundle is complete, later bundles are independent of the chosen prefix.
Nonnegative future payments cannot improve an already funded wallet.
An equal or cheaper witness stays equal or cheaper under a common suffix
and under each monotone adjustment. The optimum is for the supplied
bundle order and schedules on successful completion. Hitting the work
limit yields incomplete. Timing, offer availability and actual provider
terms must be supplied by the caller.

### Allocation and posting obligations

Projection.smt2 checks the increasing numerical order of nonnegative finite
binary64 encodings. Reservation.smt2 checks bracket preservation, strict
progress and the ceiling against a persisted reservation. A wire value means
the exact decimal spelling that survives JSON serialization. The search
assumes monotonic round-trip serialization and uses the infinity encoding as
an exclusive sentinel. The numeric adapter only accepts safe integer prices
and rejects charges above the safe integer range.

ValuationRefinement.smt2 compares the symbolic manifest evaluator with the translated adjustment function over arbitrary resolved quantities. It checks all 32 combinations of price, divisor, deduction, floor and cap. Invalid divisors and inverted bounds are excluded by the same validity conditions. Division uses the verified 18-place rounding rule.

The translation check for a posting takes a resolved amount, its rebate flag,
currency metadata and an FX rate. It checks acceptance, final direction,
magnitude, ledger units and signed invoice delta for all five posting kinds.
It assumes a rebate is a negative tariff adjustment, a foreign denomination
is explicit and an omitted rate defaults to one. Provider declarations and
the mapping of real-world agreements to those inputs require external evidence.

Use `allocationQuoteExact(available, consumed, minutes, price)` for decimal
string inputs and string results. Price is an integer in the billing unit.
For example, 1.1 free minutes less 0.6 and 0.1 leaves 0.4. A 0.4 minute job
then costs zero. The numeric API reserves the largest representable JSON
quantity within the exact entitlement and charges against that reservation.
The exact API never projects through a floating-point number.

RoundingRefinement.smt2 checks the translated bigint rounding offset against the symbolic interpreter for ceiling, floor and signed half-up ties. It proves invariance under positive denominator scaling and agreement with 18-place display rounding for arbitrary truncated quotients and signed residuals.

The kernel checker uses integer arithmetic for the emitted midpoint and
payment ceiling. It proves the numerator is nonnegative and the divisor
positive before interpreting bigint division as integer floor. The ordered
search needs at most 63 bisections. The native number serializer and DataView
remain part of the trusted runtime.

### Emitted record predicates

The parser proof walks every generated record validator, including repeated
specializations. It compares the required-key disjunction, extra-key guard
and field dispatch names with the corresponding embedded record schema.
For a present numeric field it translates the emitted branch sequence
into a Boolean formula with explicit rejection exits. The incoming
error count is unchanged along continuing paths through this fragment.
The query checks equivalence to the declared range on arbitrary finite
real numbers and nonnumeric values. It must also find a valid number
and a rejected nonnumber for every site. This local result assumes
entry to the field guard and plain JSON data.

### Certifying a commercial manifest

The comparison verifier checks replay demand against symbolic tariffs, then counts pending wallets and reward entries using residual vectors. Paths that converge within a bundle still count separately until the next bundle. Purchase.smt2 connects the residual update and remaining work to compiled funding expressions. At 100000 units the normal funding checks still apply. Exhaustion beyond that boundary permits only an incomplete row without an invoice.

After building, call `verifyCommercial(request)` in
`model/verify-commercial.mts` with Node and Z3 on PATH. The checker runs
the built optimizer and constructs a second interpretation from the parsed
manifest. It shares integer choices across equal signal histories. It
reconstructs measurements, rule guards, ledger updates, expiring lots and
journal entries. It constrains a percentile by counting probability mass strictly
above and at or above the threshold. The weighted tail adds excess cost
above that threshold to its value times the requested mass.

VisitCertificate.smt2 now uses the compiled branch, terminal, successor and continuation expressions. It derives the latest open depth from the prefix and current digit. Pending siblings each contribute a leaf, with arbitrary additional descendants. The solver checks that terminal progress wins over the visit limit and that advancing consumes exactly one pending sibling. A separate obligation checks evaluators that return without choosing a branch. For every positive safe visit limit, the first evaluation is terminal and a feasible candidate wins even at limit one.

For each reported policy the solver must find one legal strategy matching
all scenarios, postings, balances, counters, variables and risk fields.
Separate queries exclude strictly better strategies per plan and globally,
using exact scores before display rounding. For the frontier, each feasible
policy must be covered and each reported vector must be undominated and
distinct. A claim of infeasibility requires the absence of a feasible strategy.

These are per-input proofs across the declared decision space. They rely on
the schema parser, solver, translation and runtime. The checker replays
choice widths with the compiled journal and counts unexplored siblings.
VisitCertificate.smt2 checks branch accounting and exhaustion at the
visit limit. For an incomplete report the certificate covers only the
visit count, the existence of unexplored work and the absence of a
published choice. A completed report additionally requires the financial
and optimality checks above. Validation and meter rejections have a separate admission certificate.
Unrecognized execution exceptions and external price data remain
outside this certificate. Solver timeout and unknown results fail the check.
Solver cost can grow with the horizon, repeat limits and scenarios.

To check a JSON request locally, run these commands from the calculator.

```sh
pnpm build
node model/verify-manifest.mts commercial commercial.json
node model/verify-manifest.mts comparison comparison.json
```

The comparison check represents a bundle by an integer purchase count.
It intersects each stage with the purchase interval, including historical
purchases, to derive rewards and cost independently of the funding search.
It checks invoice lines, budget classification, reserves, reward balances,
purchase history and provider order. It asks whether a cheaper wallet or
lower final invoice exists. An insufficient balance requires an unsatisfiable
funding problem. Missing rate and unit compatibility checks are structural
and can finish with zero solver queries. The credit refund check uses the
signed aggregate for each asset. The solver receives generated identifiers
and validated numbers. The request is processed locally.

Run `pnpm verify` to repeat both checks for every calculator pact request.
The same commands accept additional customer manifests as file arguments.

FundingWork.smt2 follows the emitted deletion predicate and key through an arbitrary prefix of the pending map. It checks that each unpaid original wallet survives even if its updated deficit coincides with another. Counting insertions against charged work bounds the frontier at 100001 entries and keeps both work additions exact for any array length. The initialization proof counts unpaid entries from an empty map, checks the emitted exclusion key, and derives the singleton case where the loop does no work.

The symbolic checks also use arbitrary integers for the prior purchase
count and stage boundaries. The stage intersection is empty at zero
purchases and grows by one exactly when the next purchase falls in that
stage. Splitting a stage preserves the count. For arbitrary probability
intervals the tail shares telescope to the requested mass, and exactly one
interval contains the boundary. For arbitrary score vectors, coverage is
reflexive and transitive, and mutual coverage implies equality on all
defined objectives.

The field check resolves TypeScript property symbols in the independent
model against the generated schema. It fails when a new field has no
reference there. This detects missing bindings. Semantic guarantees come
from the solver obligations and depend on the interpretation of those fields.

## Equal-service placement terms

`PlacementComparison` describes one workload and region at the start of a UTC
epoch day. Each `PlacementTerms` record carries the source, observation day,
exclusive validity day, payer and account. Quote each service at the requested
CPU and memory shape. Supply the rate charged for a retained service in the
pause option. Express daily and per-unit rates as nonnegative decimals of
the currency, using explicit zeroes for included service. An omitted rate for
nonzero usage means the comparison is incomplete. Use the remaining
same-currency grant balance at the start of the window with an exclusive
expiration day. A grant pays recurring charges only. Supply transfer and
overlap fees separately. Protobuf and CUE generate these paired contract views.

Call `comparePlacementCosts` with one incumbent and any number of moves or
pause options. Supply the rates applicable to the requested service level
and any privacy or durability features required by the workload. The function
rejects ineligible tiers before pricing, reports omitted charges, and ranks
only serving options when every eligible serving option and the incumbent
can be priced. Pausing excludes network and build activity. It retains disk,
backups and the quoted pause rate. It provides no live service.

These are estimates assuming constant usage and rates from the dated quote.
The totals include day-one moving costs and round once, half up, at the
specified minor unit. Break-even is the first day the move costs no more
than staying through the rest of the 90-day window. A separate 90-day
projection doubles migration traffic. No feed, exchange rate or provider
commitment is inferred.

Supply an optional `model` to report model costs separately. Local and
user-managed subscription access identify how the model is paid for without
assuming a price. For a metered model, supply a dated same-currency quote
and expected daily token usage. The model line gives a daily estimate or
the reason it is unavailable. Hosting credits and placement ranking apply
to the hosting lines alone. Use `maxFirstMonthCost` to request a hosting
recommendation under a cap in the comparison currency. It compares the
estimated first 30 days, including any planned transfer and overlap charges.
The response identifies options above the cap and withholds a recommendation
when eligible serving rates are incomplete. It does not place the workload.

The public entry point and refusal cases run in `test/placement-costs.test.ts`.
An independent day-by-day ledger checks 96 combinations of transfer
fees, grant dates, balances and service rates.
Run `node model/check-placement-costs.mts` with Z3 to check credit conservation,
transfer sensitivity before rounding and the sustained break-even recurrence.
Three negative controls catch inverted credit selection, omitted transfer and
a tie-handling error. This arithmetic model assumes validated rates and does
not prove a provider quote or the decimal implementation.

The calculator verification suite covers all three placement choices. It checks compiled eligibility and usage guards against independent solver obligations, runs the credit and transfer laws, and checks reason ordering and missing rates against a typed reference. Zero volume needs no quote. Only moves require overlap and only serving options consume builds and egress.

The placement forecast proof checks the compiled window intersection against a one-day recurrence for every horizon from 1 through 90. It verifies credit conservation, nonnegative charges and the unrounded effect of doubling transfer. An independent ledger checks every displayed amount at 72 fractional digits before minor-unit rounding.

The placement ranking proof checks serving eligibility, refusal on incomplete pricing, ties at the rounded minimum and the suffix after the last day with a loss. The independent ledger walks backward from day 90 and compares every eligible pair to check the returned IDs. Mutation controls cover equality, pause eligibility, missing rates and lost ties.

The calculator checks half-up costs at every product scale from zero through 72 for each supported minor unit. It proves that normalized coefficients and scales agree exactly for equal minor-unit totals. This yields identical tie keys under the checked deterministic formatter and standard base-ten conversion. All five halfway mutations must fail.

The placement ranking proof no longer assumes the first price is minimal. The emitted comparator establishes a total preorder. Induction from the first price through every adjacent sorted pair shows that the first price bounds every eligible charge and all exact ties form the winning prefix. The proof relies on JavaScript stable sorting and the canonical minor-unit price representation. Controls reject reversed order, a lost equality and a tie predicate that only agrees on already ranked inputs.

The percentile meter computes the one-based nearest rank by integer
division after adding 9999 to the basis-point product. The checker reads
both bigint constants from the emitted expression and proves the exact
lower and upper bounds. The zero-based index stays a bigint throughout
the merge, including when the rank exceeds the safe integer range.

The placement inventory induction starts from no results and tracks the unique incumbent, missing serving quotes, and priced serving options as each assessment arrives. The emitted predicates produce a nonempty ranking exactly when the incumbent is estimated and no serving quote is unpriced. Paused options do not block or enter the ranking. Mutation controls remove the incumbent or ignore missing prices. This assumes standard array filtering and sorting and the checked one-incumbent admission guard.

PlacementExtras checks the compiled serving and price filters, inclusive first-month cap, stable minimum, missing-quote veto, metered validity window and daily token product. Model estimates stay separate from hosting costs. The receipt verifier reconstructs both outputs using integer arithmetic. Thirteen mutations exercise quote precedence, cap equality, product and selection guards.

JsonTree.smt2 binds the generated JSON guards for both pricing and routing. It checks scalar dispatch, object prototypes, Unicode checks on keys and strings, array holes and the first failing child across each prefix. Child subtrees are smaller than their parent. The freeze proof starts with the fresh, mutable structured clone. Each recursive return makes its entry safe and preserves prior completions. A container is frozen only after all children return, so an alias can skip a previously completed container. A premature freeze leaves a mutable child in the counterexample. Inputs are finite data trees with ordinary properties and sufficient host resources.

The commercial precision guard admits up to 1024 coefficient digits and scale 512. A minus sign consumes no precision. SignedPrecision.smt2 checks the emitted bigint comparisons for arbitrary integer coefficients and nonnegative scales, including either sign at the first rejected magnitude. The compiled guard also passed 12 boundary checks. Every normalization step preserves admission. For nonzero coefficients, stripping a trailing zero can restore admission exactly when the rejected input has scale at most 513 and magnitude below 10^1025. Zero normalizes directly to scale zero.

ComparisonAdmission.smt2 checks distinct keys and common currency as the input grows, first missing price and all five estimate statuses. TariffAdmission.smt2 checks rate bases, package shape, band order, window boundaries, conditional adjustments, bundle schedules and grant rejection order. The checker translates the built guards, requires reachable outcomes and detects 21 inverted guards. The status proof uses the funding and conversion results as inputs.

RefundScan.smt2 proves that each noncash posting changes only its settlement asset. The compiled refund predicate rejects exactly when a final total is negative. Intermediate negative postings can cancel before the scan.

The manifest verifier emits one JSON line per file. Each line includes the solver check count and either the commercial status with visits or every provider identifier with its estimate status. A batch exits with code 2 when any search is incomplete, even if later files succeed. Such a certificate covers traversal or funding work only. A certified commercial admission rejection records the reason and zero visits. The batch continues and exits with code 1, which takes priority over incompleteness. Malformed input, unsupported execution errors and failed proofs still abort verification.

CertificateBatch.smt2 binds both status checks and exit codes to the verifier. Over every normally completed batch, exit code 2 means at least one commercial search or comparison offer was incomplete. The proof starts with a fresh CLI process and includes later files that succeed.

ValuationAdmission.smt2 checks the order of journal rejection for a missing or adjusted tariff, negative metered usage, an orphan baseline, nonpositive divisors, inverted bounds and refused postings. It also checks grant window validity along an arbitrary prefix. The checker translates eight emitted conditions and inverts each to require a counterexample. The valuation guard theorem takes successful operand reads and arithmetic as premises.

The valuation proof includes eight witnesses covering success, each rejection code and precedence when failures overlap. Four grant witnesses cover default dates, zero expiry, a start at the largest safe timestamp and a prior invalid grant. The checker also mutates both date defaults captured from the compiled journal.

OperandResolution.smt2 checks the compiled scalar and keyed journal reads after the reference split. The six namespaces select distinct stores. Meter and variable reads require presence, while a missing balance, count, line or paid entry returns zero. The theorem also distinguishes invalid literals, empty keys and unknown tags. It covers arbitrary store values and keys with embedded separators. Nine source mutations must produce counterexamples.

QuantizeAdmission binds compiled decimal and measurement guards to orphan rounding, zero multiples and precision on the selected result. MeterAdmission checks rank validation and the first failing sample across arbitrary prefixes before identity and empty-window errors, including count and unique meters. The calculator verification suite checks both with thirteen guard and ordering mutations.

PostingOrder checks the compiled journal in evaluation order, inlining valuation at its call and processing arguments before calls. Under the separately checked subcall contracts, all combinations of operand, tariff, precision, policy and settlement failures select the earliest applicable site. The verifier requires a witness for success and each of 21 sites. It rejects 21 deletions and ten order swaps.

LedgerScale interprets the compiled transition over scale bounds. For every allowed instruction amount it proves closure of all scalar registers and table cells from the zero ledger. RiskDomain transfers the 512-place invariant through integer weights, score selection and normalization, and checks that optimization and frontier comparisons only divide by positive units. Twelve mutations exercise the induction hypotheses, arithmetic and guards.

Commercial certificates enforce 512 decimal places and fewer than 10^1024 units of absolute canonical coefficient on quantized samples, intermediate price products, valuations, converted cash, totals and subtotals. PrecisionBounds checks conservative decimal width propagation. When that cannot certify a term, CertificatePrecision checks the block reduction used to remove trailing fractional zeroes from its scaled integer. Active and skipped rules exercise both scale and magnitude overflow before division. These are constraints on successful witnesses. Unexpected execution errors still abort the CLI.

Commercial and comparison witnesses check exact division at the permitted decimal scale for each band of a used tariff. Package tariffs instead check the single price and zero flat fee. TariffWitness links the scaled quotient to remainder zero. The first unpriced dimension now requires a certificate of earlier conversions, tariff domains and adjustment gates.

AdmissionPrefix certifies the first validation or meter failure before search. The independent check uses sorted identifiers, a common clock, probability and policy constraints, and latest sample and identity timestamps for each rolling window. The CLI reports a certified rejection with zero visits and continues through the batch. Unknown failures still abort. CertificateBatch checks both orders of rejection and incompleteness and preserves rejection priority through arbitrary later files.

SearchFailure checks termination on the first failing evaluation, including the last permitted visit. A commercial execution rejection requires independent visit replay with the compiled journal, exact error agreement, and a solver check of the visit and pending branch count. Replay now includes independent offer probes, scenario outcomes and assessment. Meter and posting errors with identical text are distinguished by visit zero versus the first failing policy. Unknown exceptions still abort.

A comparison rejection now reports the first reached error and the offer identifier when applicable. The independent funding replay follows residual wallets, schedule checks and reward grants in work order. Unpriced lines, unsupported credit refunds, shortfalls and incomplete searches skip unreachable checks. ComparisonFailure covers that control flow. CertificateBatch checks that a rejection in either mode takes precedence over incomplete results in any file order, including a rejected comparison that returns no offers.

LotOrder links the compiled journal and validAt predicate to symbolic credit expiry and spending order. The model places a perpetual credit at 2^33, strictly after the largest sum of a uint32 start and lifetime. This avoids subtracting two infinities on ties. Z3 checks the safe integer range, expiry boundary and stable tie order.

PolicyReplay relates an executable repetition digit for a history and decision group to the symbolic count for the selected rule. Both directions preserve every selected iteration. Skipping leaves quantities untouched and unrelated rule or group entries retain their values. The proof binds the symbolic decision expressions and compiled repeat arithmetic, with controls for one and 10,000 iterations, skipped choices and distinct groups.

Record certificates inspect the union of modeled, required and reported keys. A missing modeled amount cannot certify a reported zero. Z3 checks arbitrary amounts, presence and prefix truth, including own properties named __proto__ and constructor. Array conjunctions avoid JavaScript argument limits in large ledger, tariff, invoice and trace certificates.

OfferFailure checks first-error preservation across arbitrary prefixes. The compiled estimate reads only shared usage, clock and budget alongside its own offer. For an offer-specific exception the verifier checks the entire preceding comparison, including funding and status, and reproduces the rejection on the isolated offer.

Visit replay and symbolic choices index each history by its parent and next signal. HistoryIndex proves by induction that the nested map preserves the flat edge table and returns the same identifier for an arbitrary probe.

The commercial verifier proposes a candidate using the executable decimal helpers. Z3 independently counts the symbolic samples preceding it, including equal readings in input order. MeterWitness proves distinct stable positions have different ranks and checks the one-based conversion. The formula now uses one comparison per sample.

MeterRuns.smt2 checks each balanced split and stable merge step, including ties and exhausted inputs. PolicyPrefix proves the bigint rank for arbitrary positive sample counts. The commercial verifier independently counts observations strictly below and at or below the reported value. The percentile must fall between those counts after scaling by 10,000. MeterWitness checks stable ordering for the individual position controls.

The commercial verifier previously compared every pair of scenarios for every score. TailThreshold proves that one pass over costs at a constrained threshold agrees with sorted accumulation for every normalized distribution, including ties and refunds. RiskFold checks the same crossing and fractional allocation against the compiled kernel.

The parser checks now exhaust reachable states for the source CUE and emitted JavaScript patterns against independent character and length rules. They cover three uppercase currency letters, nonnegative amounts with 60 whole and 36 fractional digits, and 40-digit routing micro-prices. Mutation controls change each language separately. The validator must instantiate RegExp with exactly two arguments and the Unicode flag. Both calculator and routing verification suites passed.

Previously an infeasible plan could make later percentile queries vacuous. The verifier now checks all six meter operations before pricing a policy. It requires a satisfiable measurement model and rules out every disagreement with compiled readings, including for incomplete searches. MeterCertificate checks window descent and mismatch accumulation. The calculator suite, corrupted percentile controls, a 10,000-scenario manifest and a 180,000-answer solver run passed.

RejectionPhase.smt2 checks reported identifiers as optional strings across the verifier catch paths. A missing cause remains distinct from an empty cause. The proof checks both the returned detail and the comparison used by first-failure replay.

The verifier walks the closed schemas and checks field and array transitions. It proves the decimal width ranges cover every index through 4294967294 before using them in the pointer bounds. Each of the ten widths has a witness. Replacing strict comparisons with inclusive ones fails at powers of ten. The depth and UTF-16 bounds cover declared schema members. Host stack capacity and malformed inputs are separate.

OfferCollision.smt2 links the exported duplicate-offer guard to a pair of distinct input positions with the same identifier. At each step the last-position map supplies an earlier occurrence or records a fresh key. An existing duplicate keeps its witness even if the next key repeats. Four witnesses and nine mutations exercise both directions.

ClockAlignment checks the emitted clock rejection against the independent certificate scanning the first scenario as its reference. The old certificate prepended a length check to one condition per frame and could overflow a full array. Both directions now agree across all clock widths. The proof tracks consumed positions across frame and scenario boundaries and checks exact history counters through 10000 positive-weight scenarios of 4294967295 frames each.

ReferenceReplay compares the compiled journal with scenario certificate lookup. Splitting at every colon and rejoining the tail preserves the first tag and the complete key, including consecutive and trailing colons. A reached reference admits the same value or fails on both sides. An inactive read adds no restriction. Mutation controls exercise separator loss, missing variable checks, literal values and skipped guards.

PredicateReplay binds the scenario checker to the emitted comparisons and RuleEligibility fold. All six operators preserve the distinction between a false predicate and an unreadable operand. The empty list inherits its guard. An earlier false condition keeps the guard inactive and a prior error stays rejected regardless of later values. Mutation controls remove operand guards and break agreement on either side of a reached comparison.

ReceiptReplay checks every receipt slot against the corresponding active posting. It binds the scenario loop and witness to the ledger terms, including signed refunds, currency, conversion, rule, account, timestamp and exact amounts. A skipped posting consumes no slot. The evidence fold preserves earlier checks and final length equality rules out missing or extra rows. The induction includes positions beyond the safe integer limit.

TariffReplay checks the actual certificate expressions for volume and graduated rates against the compiled band fold. It covers bounded and final bands, positive rate bases and signed baseline differences, including a discount that lowers the entire bill. The package expression charges exactly the least whole number of packages covering usage. The checker binds the shared tariff builder used in both commercial and comparison certificates.

UnitLookup compares the emitted decimal conversion table with independent rational certificate rows for every pair of nonempty unit names. Both use separate source and target fields. Previously two individually representable names could exceed the host string limit when joined. With 268435445 characters per name the old joins throw and the new lookup returns an unpriced result for different unknown units and preserves the quantity for equal units. All thirteen registered pairs retain their base-unit laws.

InvoiceReplay checks the expression used by the comparison certificate against the emitted cash, funding and adjustment terms. Windows are half open. Thresholds include equality and inverted limits matter only on reached adjustments. Cash and line evidence now accumulate independently so fixed costs, usage and purchases never need to fit in one array. Mutation checks cover lost evidence, skipped thresholds, clamps and omitted funding.

PackageRoundTrip derives the least sufficient integer package count from the emitted rounding offset. Decimal normalization preserves the ratio when it strips a zero. The scaled division then has zero remainder and half-up rounding retains the exact count. This supplies the ceiling premise used by TariffReplay, including zero consumption, partial packages and counts above the safe integer limit.

StageFunding checks the fee and reward expressions used by the invoice verifier against the emitted purchase history, discount, installment, active window and credit updates. Both bounded and final stages apply at their first threshold, including historical purchases. A fully discounted purchase can still issue credit. A reached zero reward is present while an expired one leaves both amount and presence unchanged.

RateLookup compares the journal map with the first matching replay tariff. Both start absent. Extending any duplicate-free prefix preserves their agreement for an arbitrary dimension. Removing uniqueness permits a counterexample. The compiled journal and certificate guards then agree on tariff selection, baseline overrides, inactive reads and the signed increment entering valuation.

ScoreReplay combines the compiled risk fold with the certificate score builder. At any sorted prefix the candidate threshold preserves the weighted tail. Once cumulative mass crosses the target, the executable percentile equals the certificate pivot. The same step checks the worst cost, weighted cash and units, breach mass and budget rejection. Witnesses include negative costs, ties, exact boundaries and split tail shares.

PrecisionReplay checks arbitrary normalized coefficients against the emitted overflow guard and the commercial certificate. At each fractional scale from 1 through 512 the exact block sequence removes the padding using the divisibility lemma in CertificatePrecision. A nonzero final digit rules out integrality after a remaining decimal shift. Integer inputs, zero and overprecision inputs use separate branches.

BalanceReplay combines compiled lot expiry and accrual with the independent account total, presence and receipt checks. The prefix invariant distinguishes an exhausted active lot from an absent account. A skipped credit adds neither value nor presence. Starting generated credits at zero in the replay window is safe because subsequent reads cannot predate issuance.

EligibilityReplay compares the compiled journal with the replay window, repeating phase and usage ceiling. For every admitted time and count a condition error reaches the solver exactly when execution reaches that error. Disabled repeats, closed windows and exhausted limits cannot force a predicate read. An accepted execution stays within its limit.

CommercialWinner derives feasibility from the compiled breach and unit guards. The new leaf can have zero units, exceed the breach limit or finish without a score. Only an existing winner and previously admitted rivals carry the eligibility invariant. Every replacement preserves that invariant and the earliest minimum across all six objectives.

ScoreAdmission supplies the compiled breach and unit guards to the winner, frontier and first receipt proofs. An unscored or rejected leaf cannot replace a valid representative. A cheaper policy above the breach allowance cannot dominate an eligible one. Zero units exclude unit pricing while preserving eligibility under scalar objectives.

DecimalText now includes zero coefficients at every nonnegative scale. A single raw zero digit pads to one integer digit and exactly the requested fractional width. At scale four this proves the six characters used by the routing projection before trimming.

WorkReplay binds the certificate wallet loop and the emitted purchase guards. For each purchase prefix the pending charge can interrupt before selecting a stage, and the reward charge can interrupt before issuing credits. Both implementations agree on the first interruption, stage threshold, remaining work and exact exhaustion at the boundary.

GrantReplay compares the compiled funding guards with wallet replay over arbitrary stage prefixes. It checks duplicate, schedule, order and window error priority, including the initial stage omitted from the pairwise certificate. Active grants preserve the amount and the existence of a zero balance even at the last uint32 time.

DemandReplay joins the emitted adjustment and credit operations with the invoice terms and concrete demand replay. For any settlement asset, the three folds retain the same signed balance and key presence. The final negative balance scan preserves refund rejection across assets, including offsetting lines and cash-only charges.

RecordReplay binds the certificate record matcher and checks the union of value, presence and report keys for an arbitrary probe. An explicit presence flag overrides a default value entry. The comparison rejects missing, extra and unequal fields while preserving earlier failures and accepting present zero amounts.

OrderReplay binds the report verifier to the compiled provider comparator. For distinct admitted identifiers, every adjacent check agrees with strict order. Transitivity extends an accepted prefix to every earlier offer, including equal negative estimates and unresolved offers. Affordability of a later estimate implies affordability of each earlier one.

RemainingReplay binds the certificate setup and final witness to the compiled deficit and balance operations. For each asset, the funding test includes reserves and settlement spends only usage. A zero purchase may introduce a symbolic amount without issuing a balance. Every accepted record retains the exact reserve and distinguishes missing assets from zero balances.
