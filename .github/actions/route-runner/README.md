# Route runners

The route job selects the label used by the workflow's downstream jobs. The
committed `runnerRouting` policy in `.hobo/ci.json` supplies the supported
labels, queue limits, pool declarations and optional pin. The supported route
inputs are `auto`, `fleet`, `local` and `github`; an unknown input is refused.

## Automatic routing

The box relay writes a routing slip to `refs/hobo/routing-slip`. The route job
reads it with its own GitHub token, validates its repository, lifetime, labels
and class, and uses the decision for the run. Only a valid slip sends an
automatic run to the fleet or the trunk pool. A missing, expired, malformed or conflicting slip
changes nothing (ADR-0181 R3): the run stays on the committed GitHub-hosted
label (`runnerRouting.labels.github`), the route notice records the unused slip
with `refusedBy: slip`, and a `hobo-ci-route-fallback` warning names the reason.
If the route action cannot execute or cannot produce an authorized decision, it
fails; downstream jobs require a successful route instead of silently selecting
a different runner.

A relay written before the `refused` tier existed declines a class with tier
`local` or `github`, its runner label, and `no-node`, `no-capacity` or
`stalled`. Both the dependency-free workflow reader and the package reader
read such an entry as a `refused` class with no runner. An old slip in this
format therefore reads as `slip expired`. Other refusal
reasons on those tiers, such as `local-pin-on-fork`, are malformed.

Pull-request batches from forks stay on verified public GitHub-hosted compute.
For eligible same-repository and merge-group batches, routing can compare
configured pools using capacity, health and price evidence. Eligible pools share
work by available capacity rather than a fixed provider priority. Waiting jobs
and batch demand count against available capacity; unhealthy or unobserved
pools do not become available merely because a queue is empty.

For merge-group batches, demand is based on recent workflow runs and concurrent
batches making a decision. A pool is eligible only if its unclaimed capacity
can absorb the demand within two waves, regardless of hosted-runner load.
The named regressions `batch-respects-wave-limit` and
`batch-fits-pool-while-hosted-busy` cover both hosted queue states.

A saturated same-repository pull-request batch draws first by unclaimed slots:
free slots minus jobs already waiting on a registered pool's label
(`divertSaturatedPrBatch`). If no admitted pool has an unclaimed slot, or the
queue cannot be read, it uses the observed slots under the same price and
health rules. In this diversion only, an enabled non-metered integration with
no recorded pickup is sampled at a 25% share once its funding claim is
verified; metered pools still need their pickup and ledger evidence.

A prepaid, paid or unclassified pool needs an independently verified capacity
and Broker funding claim scoped to the exact repository, run, attempt,
revision, workflow, runner and decision deadline. A missing, late or failed
verifier excludes that capacity. The standalone action has no installed claim
verifier; a trusted host must provide one before it can authorize paid pools.
The public-hosted fallback requires verification that the caller is a public,
active repository and that the configured runner is `ubuntu-24.04`.

Queue evidence is bounded. A jobs-page read needed for a decision must succeed;
a failed read cannot be treated as proof that capacity is free. Pool-health
notices record the observed state and share. Route notices record the chosen
label or refusal without including credentials.

Metered capacity uses this month's provider ledger for at most three hours.
The reserve per concurrent slot is 120 minutes through the 75-minute scan
interval and grows in proportion to the ledger's age after that. Routing
subtracts the counted minutes and this reserve from the included allocation.
The stranded-run sweep dispatches a ledger scan if the newest successful scan
is more than 50 minutes old; see `scripts/ci/README.md`.

## Explicit pins and local attestations

An explicit supported pin is read from the run or committed policy. A local
pin cannot admit an unverified fork. Batch and paid-capacity checks still apply
where required. Signed local test attestations identify covered jobs; remaining
jobs use the route decision and its authorization checks.

## Trusted checkout and tests

The action and routing scripts run from the trusted routing base. Workflows
sparse-check out the action, `.hobo/ci.json`, the routing scripts and
`packages/internal/ci/core/src/pool-authorization.ts`. The route runner, pool routing,
workflow policy and budget claims have unit, property, mutation and formal
regression tests. Run the routing checks through the repository's state-machine
verification skill and the relevant `scripts/test/` suites.
