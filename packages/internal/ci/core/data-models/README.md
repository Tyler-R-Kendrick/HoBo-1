# Shared CI contracts

`ci.proto` owns configuration, account offers, repository connections, jobs, leases,
events and snapshots. `ci.cue` constrains every message; valid/invalid fixtures are
executed by schema-tools. Generated records live under `src/_generated`.
`SequencedCiEvent` pairs a stored event with its position in the partition's
journal and `CiEventPage` is one cursor read of an account's events; the
position orders a catch-up read and is not part of the stored event. A page
holds exactly the account's events; its `more` and `truncated` say when the
page was full and the account has events after it, or older than it.

Lease prices, runner labels and free-allocation validity are pinned when capacity
is reserved. Recovery of an uncertain relay lease uses the runner label observed
on its GitHub host job. When that evidence is unavailable the label stays unknown.
Only settlement and reconciliation can post or amend a charge. Later progress
events preserve the billed minutes, paid amount, consumed credits and timestamps
that determine when to count the charge against provider observations.
Settled free consumption is recorded separately from reserved free minutes so a
host finishing beyond the evidence window cannot be accounted as free. Jobs carry
the exact GitHub job name and their admitted memory class/request; leases persist
that request so active and reserved memory survives worker restarts. For a job
without an explicit memory request, the worker applies its configured job-name
classification and reservation limits. If an admitted lease lacks a valid memory
reservation, the worker blocks new memory admission until the commitment is known.

A `ControlCredential` may carry `sessionsIssuedBeforeMs`, the account's
revocation epoch in Unix milliseconds. Every owner sign-in, refresh token and
account credential the relay issued for that account before the epoch is
refused. A sign-out-everywhere action only raises it; `ci.cue` keeps it a
non-negative safe integer.


`policy.proto` defines SDK-authored desired policy separately from the runtime
Account, leases and observed usage. `ci.cue` constrains policy fixtures.
`parseCiPolicy` enforces cross-reference and duplicate checks at the protobuf
JSON boundary; provider/Station authorization requires an external resolver.
Only manual budget periods are accepted until automatic rollover is implemented.
`CiPolicyProvider.capacity` supports a scale set, execution engine or machine pool.
A provider may also accept its own JSON object in `settings`. The registry passed
to `parseCiPolicy` and `parseConfiguration` checks which shapes, locations and
execution backends each installed provider supports. The
[GitHub Actions relay rules](../../../providers/ci/gh-actions/data-models/ci_provider_rules.cue)
and [provider fixtures](../../../providers/ci/gh-actions/data-models/fixtures/ci_provider_rules/)
cover the adapters shipped with that relay.

Portable Pipeline environment maps reject `__proto__` before protobuf JSON
parsing can discard that declared binding. The CUE fixture and runtime constructor
enforce the same rule across all backends; literal values and ordinary names such
as `constructor` keep their normal meaning.

Execution claims, offers, orders and receipts are not CI records: they are
`@hobo/fleet-core/work` (claims through the `FLEET_CLAIMS` stream in
`@hobo/fleet-nats`), so this package keeps no fleet data model.

`runner_route.proto` owns the runner order (`RunnerOrder`, its steps and retry
policy), one relay job's question (`RunnerRouteRequest`) and the answer
(`RunnerRouteDecision` with every step passed over). `runner_route.cue`
checks monetary and minute limits and the fields required by each decision.
`parseRunnerOrder` also checks that steps are unique and uses the installed
runner catalog to check each step and its supported limit. Shared fixtures are
under `fixtures/runner_route/`.

`relay_job.proto` owns what a relay job carries between its parts:
the message an answerer receives (`RelayJobMessage`), what it
completes the job with (`RelayJobAnswer`), the route journal entry
(`RunnerRouteEvent`), a machine's advert (`MachineAdvert`), a stored provider
health record (`ProviderHealthRecord`) and one run attempt's facts (`RunFact`,
`JobFact`, `StepFact`, field for field what the insight reports read).
`relay_job.cue` constrains them: a failed answer carries an annotation saying
why, and a decision is on `runner.route.Decided` and nowhere else. It imports
`runner_route.proto`, so this folder's `buf.gen.yaml` generates `.js` import
paths. Fixtures are under `fixtures/relay_job/`; the parsers are in
`src/runner-order/relay-job.ts`.

`job_retried.proto` owns the automatic retry row (`JobRetried`, event type
`job.retried`): the relay writes it before it asks GitHub to re-run a relay
job, one row per repository, run and attempt, and then records what became of
the re-run (`pending`, `started`, `failed`, `refused`) with GitHub's status.
`job_retried.cue` ties each state to its status: `started` only on 201,
`failed` on no answer or a 5xx (a redelivery may ask again), `refused` on any
other answer. Fixtures are under `fixtures/job_retried/`; the parser and the
ledger are in `@hobo/ci-gh-actions` (`src/auto-retry.ts`).
