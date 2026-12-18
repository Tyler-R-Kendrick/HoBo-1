# @hobo/economics-pricing

SDK releases expose this workspace through `@hobo-labs/engine/pricing`.

Pure provider-cost rating for HoBo routing and FinOps. It models provider
commercial terms only.

## Scope

- In scope: offline provider-price rating for routing. External provider quotes
  are persisted evidence. No live provider calls in a decision or replay.
- Commercial estimates can include explicit tax, discount, migration, refund and settlement rules. These projections do not issue invoices or authorize spending.

### HoBo customer billing

Taxes, payments, customer invoices, and HoBo subscription billing are out of scope.
The calculator does not manage HoBo customer subscriptions, invoices, checkout, payment collection, refunds, dunning, tax, or revenue recognition.

## Pricing availability and developer-supplied models

`pricingUnavailable(reason)` represents an offering with no known model;
it never represents a zero price. `developerPricing(scope, scenario)` attaches
a developer-authored declarative `QuoteScenario` to one tenant, provider,
account and product. `parsePricingAvailability` decodes its protobuf JSON
oneof, and `quoteAvailablePricing(providerId, availability)` checks scope,
complete financial state and explicit usage for all declared meters before
rating it. The result identifies the developer model and revision, or a
machine-readable rejection. Unknown and invalid inputs do not fall back to a
different price. The single-offering model builder snapshots and validates the
scope and scenario before protobuf normalization; the quote also rejects
malformed availability messages and unknown nested fields before rating them.

This checks the scenario as declared; the model itself cannot prove that every
billable resource or charge dimension was included. A supplied model is an
estimate, not a provider-backed spending limit. The current helper handles one
product/account. A fixed-only product may omit usage meters when a fixed charge
applies to the workload. If that charge names a quantity dimension, the agreement
and each workload must explicitly declare that quantity, including zero. An
existing flat subscription can have a zero incremental quote while its baseline
cost remains nonzero. Hosting admission requires independently verified scope,
exposure bounds and a durable reservation.
`model/IacFixedPricing.tla` checks these coverage decisions for one workload
and two abstract amounts; it does not prove the TypeScript implementation.
The protobuf and CUE definitions live in `data-models/pricing.proto` and
`data-models/pricing.cue`; positive/negative CUE fixtures and
`test/availability.test.ts` exercise the new boundary.

For a target containing several resources, `createTargetPricingInventory`
describes each resource's provider, account and product, and
`targetPricingModel` binds every resource to one candidate workload in a joint
scenario. `quoteTargetPricing` rejects incomplete inventories, missing meters,
scope mismatches and oversized inputs. Every baseline workload must match a
provider, account and product in the target inventory. The joint quote rates
resources together so shared credits and commitments are counted once. For
other active agreements it also requires explicit quantities for any selected
fixed charges. An unavailable model remains explicit through
`targetPricingUnavailable`. Inventory completeness and developer-supplied
usage still need independent verification at admission.

Pricing has one rating algorithm, identified in each quote as
`pricing-rating/v1` and included in its hash. `quoteScenario`,
`quoteScenarioJson` and the developer-supplied single-offering and
whole-target models all use it. It orders identifiers by UTF-16 code units
instead of locale collation. Callers must use the same algorithm for their
baseline entitlement calculation.
Pricing validates supplied UTC timestamps to millisecond precision and orders rate
schedules, grant expiries and latest measurements by instant. It rejects invalid
calendar dates, finer precision, and conflicting latest measurements at the same
instant. If different rate cards start at the same selected instant, it rejects
that ambiguity as well; input order cannot silently select a cheaper value.
Pricing rejects a baseline or candidate that references a suspended or cancelled
provider agreement with `PRICING_AGREEMENT_UNAVAILABLE`. It also rejects any
agreement with an unknown status and an unreferenced trial agreement, because
their baseline liability cannot be determined. Active and past-due agreements
remain quotable; referenced trial agreements still require the applicable
new-agreement permission. An unrelated suspended or cancelled agreement does
not by itself prevent a quote.
`model/IacAgreementStatus.tla` checks this decision over one agreement and six
abstract statuses; it does not prove the TypeScript implementation or the
provider's reported agreement state.
Pricing includes existing active and past-due agreements in the baseline, including
their effect on shared credits. Every selected fixed charge with a quantity
dimension requires an explicit agreement quantity and an explicit quantity on
each workload for that agreement, even when the value is zero. A missing value
returns `PRICING_FIXED_QUANTITY_UNAVAILABLE`; the developer-pricing helpers
report an incomplete model. A selected rate card with conditional fixed charges
requires a baseline workload with their selector values; otherwise pricing returns
`PRICING_FIXED_SELECTOR_UNAVAILABLE` instead of assuming no charge applies.
`model/IacSharedFixedQuantity.tla` checks a bounded
two-agreement shared-credit decision; it is not a proof of the implementation.
Pricing also requires distinct, bounded IDs across financial-state allowances,
credits and commitments. Those IDs identify reservation buckets, so a model
cannot count the same bucket twice or alias different types of entitlement.
Allowance, credit and commitment balances must be present and nonnegative,
with valid currency or quantity units, even when no selected charge consumes
them. Credit acquisition and remaining/used basis amounts have the same rule.
Money credit balances, their basis, and acquisition amounts must use the same
currency. Derived credits cannot carry nonzero economic basis, and credit
consumption cannot allocate more basis than the recorded amount remaining.
Unknown or inconsistent basis terms, including nonzero recorded basis on a
zero-basis credit, are rejected even if no selected charge uses that credit.
Spend commitment amounts and balances must all use the same currency.
Each financial grant also requires an explicit scope; an empty scope means
universal, while an omitted scope is incomplete and is rejected.
`model/IacPricingScope.tla` checks this decision over a finite set of scopes;
it is not a refinement proof of the implementation or provider evidence.
Every selected rate card must have explicit charges, each with a unique bounded
ID, a base and a supported charge variant. An absent charge is incomplete;
a zero price must be expressed by an explicit zero-valued charge.
Pricing checks fixed, per-unit, package and tier amounts for valid nonnegative
decimals in the rate-card currency before any charge is selected.
Tier intervals must start at zero and be contiguous without overlap. A finite
last tier is allowed, but usage beyond it is rejected rather than left unpriced;
the upper bound is inclusive for graduated pricing and exclusive for volume
pricing.
Package pricing supports positive package sizes and period rounding to whole
packages with `ceil`, `floor` or `half-up`. Event-scoped or other multiples are
rejected; aggregating events before rounding would otherwise change the price.
Pricing rates one billing period at a time. A horizon reaching the next period, an
unsupported calendar anchor, or an instant before the anchor is rejected until
period splitting and the provider's renewal conventions are implemented.
Daily and weekly periods use fixed UTC durations. Monthly anchors after day 28
and yearly February 29 anchors are unsupported because rollover conventions
vary by provider. A horizon exactly at the next boundary is conservatively
treated as crossing it. Fixed charges must be one-time charges or use the
agreement's billing cadence.
An exclusive charge group must select an applicable charge. Groups spanning
different charge variants or usage dimensions are rejected until their selection
can be rated as a single decision.
For unique-count meters, pricing applies period rounding after deduplication. It
accepts event rounding only for a unit multiple, and rejects removals until the
model includes source multiplicity for values shared by multiple workloads.
Pricing reports spend-commitment consumption in the rate-card currency. Callers must
require that currency for credit and commitment consumption before converting
those claims to ledger micros.
Pricing refuses rebalancing, migration and cancellation scenarios, candidate
removals, and source agreement references until source-side obligations, fees
and any allowed refunds can be included in the amounts used for routing and
budget admission. A cancellation denied by policy remains denied.
Each allowance, credit and commitment must belong to the financial state's
tenant, and each agreement must name a provider account. A financial state
with financial sources and agreements for more than one provider account is
rejected: grants have no field identifying their account. Used plus remaining
must not exceed the declared amount plus rollover for allowances and credits,
or the declared amount for forfeiting commitments. Paid-credit rollover and
commitment rollover or true-up fail closed because their carried basis or
bucket semantics are not represented. A negative gross charge is rejected
before any financial source is applied. These checks do not verify that the
provider's reported capacity, prior usage, or basis is authentic.

A quote from an explicitly allowed partial financial state is informational:
it is marked ineligible for automatic selection, and unknown completeness
values reject. The broker's quote-based authorization requires the complete
quote and checks eligibility.

Whole-target pricing requires a separate `action: "destroy"` scenario for a
destroy operation. It must explicitly set `destroyCancelsAgreement: false`,
have no source agreement IDs, and represent all destroy charges as added
workloads; removal savings and agreement cancellation are unsupported. The
host must independently verify that declaration and the complete liability
bound. A placement estimate cannot stand in for a destroy quote. An absent
model remains unavailable; a deployment model does not supply a destroy model.
An unpriced destroy requires explicit host policy and records unbounded exposure;
a declared but invalid destroy model is denied and cannot use that policy as a
fallback.
`model/IacDestroyPricing.tla` checks these finite assessment and admission
choices, including explicit unpriced authorization. It assumes host authority
results and does not prove the implementation or provider effects.
The pricing CI workflow runs the pricing, broker, routing, events and provider
manifest suites as well as the bounded pricing models when their inputs change.

The target model builder validates the bounded generated scenario and binding
data before protobuf normalization: unknown fields, nonempty unknown wire
fields, accessors, exotic prototypes and data that would be discarded are
rejected. Use generated messages or strict JSON parsing, and omit optional
fields rather than setting them to `undefined`. A malformed declared model is
an error, never an unavailable-pricing opt-in.
The inventory builder likewise rejects unrecognized fields and inaccessible
or proxied input before normalization. JavaScript may allocate while
enumerating object keys before a traversal limit can be checked, so hosts must
apply independent process memory and time limits to untrusted inputs.

Pricing requires a supported JavaScript realm. `isSupportedPricingRealm()`
checks the standard `Object.prototype` and the captured reflection functions:
additional prototype properties, including data properties and benign
polyfills, can affect absent protobuf fields or dynamic quantity and attribute
lookups. The supported Node hardening modes that remove `__proto__` or freeze
intrinsics are accepted. An unsupported realm produces
`PRICING_REALM_UNSUPPORTED` from quote assessments; constructors throw a
specific `TypeError`, and parsers that return `undefined` can be distinguished
by calling `isSupportedPricingRealm()`.

The host must initialize pricing with trustworthy Node intrinsics, prevent
untrusted mutation of other global and array intrinsics throughout a call, and
bound the process resources used by its realm. The guard compares against the
functions captured at import; it cannot authenticate an intrinsic replaced
before import, and enumerating an already-expanded global prototype allocates
in proportion to that prior mutation. Pricing calls are synchronous and check
the realm anew on each call; a host must reassess after an external callback
before relying on a quote. `developerPricing` snapshots its bounded inputs
before passing them to protobuf.

`assessTargetPricing(inventory, availability)` returns that same joint quote
and a `providerCoverage` view grouped by the declared provider IDs. Each
provider is `quoted` only when the complete target was quoted; `unavailable`
means no target model was supplied, `incomplete` identifies missing or invalid
resource bindings, and `unverified` means the joint quote failed for another
reason. A `declared` binding establishes only the presence of a candidate, not
that its rate or account evidence is valid. If the inventory itself is invalid,
the coverage basis is `unavailable` and no provider list is inferred. Shared
credits are not split into invented per-provider prices. These are assessments
of the declared target and developer model; they neither authenticate the
inventory nor evaluate or reserve a budget.

## Batch 2 surface

`QuoteEngine.quote(scenario)` (also available as `quoteScenario(scenario)`)
accepts the generated `QuoteScenario` protobuf type and returns
`QuoteVector | PricingRejected`. It rates fixed and usage charges, allowances,
paid/promotional credits, and provider-actual spend commitments. Baseline and
candidate snapshots use the same pinned state; incremental amounts are
`F(baseline + candidate) - F(baseline)`.

Rating selects charges for each workload and groups matching measurements for
each charge before applying its pricing model, so workloads sharing an
agreement with different selector values are rated against their own charges.
A workload whose selector values match no charge for a measured dimension
returns `RATE_CARD_NOT_FOUND`. Each measurement must have a product meter, and
meter dimensions must be present and unique.
Every baseline and candidate workload must name its agreement's product;
a mismatch returns `INVALID_PRICING_INPUT` rather than rating a different
product's usage against that agreement.

- Exact decimal strings and scaled-integer arithmetic; no floating-point money.
- Explicit unit identities/conversions; GB and GiB are never treated as aliases.
- Complete, current evidence is required through the quote horizon.
- Exclusive charge groups, currency mismatches, stale observations, unknown
  terms, and unsupported external rating fail closed.
- Credits sort by priority, earliest expiry, then grant ID. Derived credits have
  zero additional economic basis; purchased-credit basis is allocated pro rata.
- Upfront provider-actual commitments support billing-period and single-UTC-hour
  buckets; cross-hour consumption fails closed.
- No wall clock, network, environment, locale, or live provider calls.
- New agreements and cancellation are denied unless explicitly enabled.

CI and its hosted relay use `@hobo/economics-pricing/allocation` to quote runner minutes
with exact decimal accounting. `@hobo/ci-core` owns sandbox rating and uses its
generated `SandboxPricing` and `SandboxAllowance` records directly.

`ExternalProviderQuote` is an evidence record, not an executable pricing model.
`external-quote.ts` always rejects attempts to turn one into a rating engine.
The dispatcher's `decideQuotedDispatch` ranks commercial scenarios. Broker
authorization compares the selected incremental USD quote with its budget and
per-resolution spending limits.

## Routing and settlement

- `@hobo/economics-pricing/allocation` exports `allocationQuote` and `divideDecimalAtMost`.
- `decideQuotedDispatch` ranks providers by exact incremental billed amount.

- **Adversarial §13**: fixtures 10.1–10.11 (including stale observation,
  cross-currency, and zero-incremental tie cases).
- **`pricing.*` events**: pinned v1 corpus entry for `pricing.QuoteCreated` in
  `@hobo/data-events`.
- **Broker / cloud**: `authorizeBillingSpend` checks the exact incremental USD quote;
  `pricingCatalogHashFromCommercialRefs` hashes commercial product refs without
  altering resource `catalogHashOf`.
- **`@hobo/economics-pricing/sync`**: offline provider billing sync adapter (§12 Phase 5).
  Imports FOCUS-shaped rows through a `ProviderBillingPort`, dedupes by provider
  charge id, emits dated `hobo.pricing.billing-sync.snapshot/v1` snapshots,
  variance facts, and `ReconciliationRecorded` events. Fail-closed on partial
  provider data; never imported by the pure quote kernel.

## Contracts and validation

`data-models/pricing.proto` is the canonical record source. TypeScript messages
under `src/_generated/` are generated, never hand-edited. `pricing.cue` pins
decimal syntax, UTC billing periods, exclusive groups, and derived-grant basis;
valid and invalid JSON fixtures exercise those constraints.

```bash
pnpm --filter @hobo/economics-pricing run codegen
pnpm --filter @hobo/economics-pricing run test:schema
pnpm --filter @hobo/economics-pricing run test:contract:consumer
pnpm --filter @hobo/economics-pricing run test
```

`corpus/golden-replay-baseline.json` pins a complete quote output. The replay
test parses its scenario through protobuf JSON, rerates it, and compares the
stable JSON result, including the deterministic quote hash. The quote-boundary
PACT is a hand-authored consumer expectation; no live provider accuracy is
claimed.

## Architecture boundaries

Parse, don't validate starts at `parseJson` and `parseQuoteScenario`: untrusted
JSON becomes a generated `QuoteScenario` before rating. `parseDecimal` derives
the scaled-integer `Decimal` parsed type, and rating functions accept generated
messages plus these derived domain types rather than raw DTOs.

The quote kernel remains a pure query, so it has no command handler, actor,
event-store write, materialized view projection, persisted snapshot, or read store.
`rateSnapshot` builds only an ephemeral rating snapshot and never mutates a read
model. The declared `pricing.*` events belong to later actor integrations; those
integrations must consume commands, append events to an event store, and build
materialized-view projections and snapshots in a read store outside this pure
rating path.

## Credit-order verification

The [pricing financial-source skill](../../../../.agents/skills/verify-pricing-credit-order/)
checks source admission and the equal-priority credit flow against real code,
bounded TLA+ models, and abstract balance proofs. The credit model explores 72 states and hides eighteen
same-state transitions.

```mermaid
stateDiagram-v2
  s0: Same credit state
  s1: One host rated
  s3: Quotes agree
  [*] --> s0
  s0 --> s1: rate on Swedish host or rate on English host
  s1 --> s3: rate on English host or rate on Swedish host
```

The source-admission projection covers one abstract financial source. Its
model explores 441 states and hides 192 same-state transitions; it assumes the
source identity, tenant, and account classifications reflect the provider's
actual records.

```mermaid
stateDiagram-v2
  s0: Financial state received
  s1: Sources accepted
  s2: Quote rejected
  s3: Source value applied
  [*] --> s0
  s0 --> s1: check tenant, identity and account
  s0 --> s2: check tenant, identity and account
  s1 --> s3: apply source once
```

The source-value model checks debit bounds, credit basis and commitment units
over 2,004 states. This projection constrains inputs to 254 states and hides 96
same-state transitions. The model treats remaining capacity after prior use as
an input and assumes the source amounts and unit conversions are correct.

```mermaid
stateDiagram-v2
  s0: Financial source received
  s1: Source and charge accepted
  s2: Quote rejected
  s3: Source debited
  [*] --> s0
  s0 --> s1: check amount and basis
  s0 --> s2: check amount and basis
  s1 --> s3: debit or reject
  s1 --> s2: debit or reject
```

## UTC verification

The [pricing time skill](../../../../.agents/skills/verify-pricing-time/)
checks UTC validity, evidence coverage and time ordering. Its model explores
256 states and hides 64 same-state transitions. Timestamps are limited to
millisecond precision, so `parseUtc` milliseconds order instants exactly.

```mermaid
stateDiagram-v2
  s0: Inputs loaded
  s1: Expiry ordered
  s2: Evidence checked
  s3: Checks complete
  [*] --> s0
  s0 --> s1: order credit expiry
  s0 --> s2: check evidence interval
  s1 --> s3: check evidence interval
  s2 --> s3: order credit expiry
```

The latest-measurement model checks both input orders for two abstract
observations across 64 states and hides 32 same-state transitions.

```mermaid
stateDiagram-v2
  s0: Measurements received
  s1: Latest value selected
  s2: Ambiguous latest rejected
  [*] --> s0
  s0 --> s1: compare latest instants and values
  s0 --> s2: compare latest instants and values
```

## Workload selector verification

The [pricing selector skill](../../../../.agents/skills/verify-pricing-selectors/)
checks per-workload selection, grouped rating and meter binding. Its selector
model checks 608 states; this constrained projection checks 152 and hides 64
same-state transitions. A separate binding model checks 64 states.

```mermaid
stateDiagram-v2
  s0: Workloads received
  s1: Quote rejected
  s2: Matching charges selected
  s3: Groups rated
  [*] --> s0
  s0 --> s1: select per workload
  s0 --> s2: select per workload
  s2 --> s3: rate each group
```

The tier coverage model checks 192 states for two abstract ranges and hides 72
same-state transitions. It assumes an unbounded final tier; implementation
tests also cover finite endpoints and inferred intermediate ends.

```mermaid
stateDiagram-v2
  s0: Tier schedule received
  s1: Invalid tiers rejected
  s2: Contiguous tiers accepted
  s3: Usage rated once
  [*] --> s0
  s0 --> s2: check tier boundaries
  s0 --> s1: check tier boundaries
  s2 --> s3: rate covered usage
```

## Financial completeness verification

The [pricing eligibility skill](../../../../.agents/skills/verify-pricing-eligibility/)
checks the quote and dispatcher gates. Its model explores 62 states and hides
24 same-state transitions; it assumes the reported completeness is truthful.

```mermaid
stateDiagram-v2
  s0: Financial state received
  s1: Quote produced
  s2: Quote rejected
  s3: Candidate not selected
  s4: Candidate selected
  [*] --> s0
  s0 --> s1: check completeness and quote
  s0 --> s2: check completeness and quote
  s1 --> s4: check eligibility
  s1 --> s3: check eligibility
```

## Architecture boundaries

Parse, don't validate starts at `parseJson` and `parseQuoteScenario`: untrusted
JSON becomes a generated `QuoteScenario` before rating. `parseDecimal` derives
the scaled-integer `Decimal` parsed type, and rating functions accept generated
messages plus these derived domain types rather than raw DTOs.

The quote kernel remains a pure query, so it has no command handler, actor,
event-store write, materialized view projection, persisted snapshot, or read store.
`rateSnapshot` builds only an ephemeral rating snapshot and never mutates a read
model. The declared `pricing.*` events belong to later actor integrations; those
integrations must consume commands, append events to an event store, and build
materialized-view projections and snapshots in a read store outside this pure
rating path.

Pricing ships with the engine on the HoBo release train. Import it from `@hobo-labs/engine/pricing`.

Stable Pricing releases use npm’s default `latest` tag. Every prerelease uses the `next` dist-tag, including numeric prerelease identifiers, so prereleases cannot replace `latest`.

The official AWS emulator routing test covers selecting a priced target while refusing an unpriced candidate. The Vercel Labs AWS emulator test rejects a selection without its financial mode before any mutation.

## Whole-configuration search

`searchConfigurations(limit, evaluate)` calls a synchronous evaluator with a
`choose(count)` function. Each call chooses an index in a nonempty list. Later
lists can depend on earlier selections. Start each evaluation from the same
snapshot, keep option order deterministic, and perform no external effects.
Return `undefined` to rule out a branch, or return `{cost, value}` with the
joint incremental cost in a single common bigint unit. Enforce feasibility
and financial bounds inside the evaluator. Missing price evidence must never
be counted as free.

Search visits leaves in index order, keeping the first equal minimum.
An exhausted tree yields `optimal` or `infeasible` within that model. If a
branch remains at the visit limit, the result is `incomplete` without a
winner. Runtime can grow exponentially with the number of choices.

## Calculator ownership

The [internal calculator](../calculator/README.md) owns decimal arithmetic, metering and unit conversion, allocation, purchase optimization, settlement and configuration search. Run `pnpm --filter @hobo/economics-calculator build` and `pnpm --filter @hobo/economics-calculator verify` for the associated formal checks. Pricing keeps the authenticated quote, evidence, agreement, grant eligibility and serialization boundaries. Existing imports remain compatible.

Use `compareProviders` for a workload estimate with dated balances, conditional discounts and staged bundles. Its rows do not authorize spending. Continue to use `quoteScenario` and the broker for provider-backed financial admission.

When updating the calculator dependency, let pnpm regenerate the workspace lockfile. The CLI compares it byte for byte with the installed lockfile at startup. Reordering identical entries can trigger a reinstall.

## Comparing commercial offers

Use `compareCommercialPricing(tenantId, productId, scopes, request)` from
`@hobo-labs/engine/pricing` for a capability with several possible deployments.
Supply a [commercial request](../calculator/README.md) and one developer
pricing scope per plan. Match each plan ID to a unique model ID. Use distinct
IDs for competing revisions or accounts. The function validates the tenant,
product and complete set of bindings before it asks the calculator to search.
The chosen policy, each comparison and each frontier entry retain the provider,
account and revision. A plan can represent a portfolio under one model owner.

The result is a developer estimate based on supplied terms and observations.
It does not grant permission to run a job, redeem a coupon or reserve funds.
Use the existing quote and admission flow for execution. Browser consumers
that only need anonymous cost projections can import `optimizeCommercialPlan`
directly from `@hobo-labs/engine/calculator`.

### Commercial adapter verification

From this package, run `pnpm build` followed by
`node model/check-commercial.mts` with Z3 4.15.4 on the path.
The checker reads the emitted scope rejection predicate and map insertion
key from the commercial adapter. It checks empty-index initialization,
acceptance, preservation of unrelated keys and order independence of
distinct insertions. It also checks that the returned choice, comparisons
and frontier keep their model IDs when looking up a scope. A deliberately
miskeyed insertion must yield a counterexample.

This proof assumes detached inputs, ordinary JavaScript map and array
semantics, valid name and shape predicates, and unique plan IDs. The
calculator CUE, protobuf and PACT checks cover the request boundary.
The provider account and revision identify supplied terms. Neither the scope
proof nor the calculator authenticates a price sheet or an invoice.

Billing sync compares the billed total with the supplied quote for the
same billing window and currency. The comparison reports unknown when the
window is partial, no bill arrived, or previously imported charges are
missing from the comparison. Duplicate and adjustment facts remain
available separately. A provider charge id repeated within one fetch is
suppressed only when it bills the same agreement, charge, period, category,
amount and currency; a repeat that differs refuses the sync with
`DUPLICATE_PROVIDER_CHARGE` rather than keeping whichever row came first. Configure `varianceThresholdBps` to set the
material variance threshold (1,000 basis points by default) and supply
`currencyMinorDigits` to compare rounded amounts at the billed currency’s
precision. A comparison only reports cost and does not change deployment.
