# HoBo CI GitHub Actions

For end-user setup, use [`hobo ci connect`](../../../../../apps/cli/CI.md). It calls the isolated
onboarding API; the older workflow-bridge ceremony below remains available to
SDK callers on relays that support it. The package is publishable with its MIT
license because the product CLI consumes the exported account client; server
startup remains an explicit operation.
The exported browser/Node account client bounds response bodies to 2 MiB and
rejects invalid UTF-8 before protobuf decoding. Its executable consumer contract
covers these limits and disposal of error/redirect response streams. Product CLI setup is also checked through the production
HTTPS control plane and the relay's SQLite store in
[`apps/cli/e2e/ci.test.ts`](../../../../../apps/cli/e2e/ci.test.ts).

`@hobo/ci-gh-actions` provides the HoBo CI relay, account API, repository
installer and ephemeral GitHub Actions runner host. There is one relay; it is
[hosted three ways](#one-relay-thin-hosts) (a Node service behind `hobo ci serve`
and the container image, Vercel, and the box worker daemon), and each host adds
only a store, a scheduler and runner backends. Once the repository's setup
PR is merged and its connection activated, workflows select HoBo with one line:

```yaml
runs-on: hobo
```

HoBo reserves the account's budget before dispatching a provider host. That host
claims a single-use JIT configuration with GitHub OIDC and starts the official
Actions runner. GitHub assigns an original queued job to that runner. The
original workflow, checkout, job token, logs and artifacts stay in GitHub Actions.

## Runner teardown correlation

When GitHub returns several jobs associated with a runner, correlation selects
an executing job before a queued or finished reservation, including when the
jobs belong to different observed runs. A matching job with an unknown status
also retains the runner, but does not by itself transfer custody or withdraw the
reserved job. Confirmed execution still takes priority over an unknown status.
When both runner IDs are present, the IDs must match; runner names are a fallback
only when an ID is missing. A name-only match can still be ambiguous.
If a later lookup fails after a queued or unknown match, the result is marked
incomplete and cannot transfer custody. A runner serving a job from another run
takes custody of that job and withdraws its reserved job; the lease keeps the
reserved job's run. When GitHub reports the reserved job itself under another
run, adoption calls the store's `repinRun`, and a refused re-pin fails the
adoption. Fail-closed teardown retains the runner
on an incomplete or failed lookup; the force-stop path can continue after the
queued grace period. A queued match retains the runner when its binding time,
current time, or grace value is invalid; this rule also applies to a direct
served-job lookup. At the valid grace boundary, teardown may proceed. Job
listings are paginated up to 100 pages. Run listings
are bounded, and reaching a limit while more work exists is treated as an
incomplete scan. Duplicate or malformed pages fail the lookup. GitHub can
change its listings between requests, so pagination is not an atomic snapshot
and a changing listing can still omit an assignment. The maintained
[runner-correlation verification skill](../../../../../.agents/skills/verify-ci-runner-correlation/)
records the checks and assumptions.

The model explores 22 distinct states. This projection hides 13 internal
transitions that do not change the displayed state.

```mermaid
stateDiagram-v2
  s0: Matching jobs observed
  s1: Executing job blocks teardown
  s2: No executing job selected
  s3: Runner may be stopped
  [*] --> s0
  s0 --> s1: select highest-priority job
  s0 --> s2: select highest-priority job
  s2 --> s3: allow teardown
```

The cross-run model explores 96 distinct states, including lookup failure and
force-stop behavior. Its projection hides 48 same-state transitions.

```mermaid
stateDiagram-v2
  s0: Checking runs
  s1: Executing job observed
  s2: No execution observed
  s3: Lookup incomplete
  s4: Teardown allowed
  s5: Runner retained
  [*] --> s0
  s0 --> s1: check later runs
  s0 --> s3: later lookup fails
  s0 --> s2: check later runs
  s1 --> s5: apply teardown policy
  s2 --> s3: served-job lookup fails
  s2 --> s4: apply teardown policy
  s3 --> s4: apply teardown policy
  s3 --> s5: apply teardown policy
  s2 --> s5: apply teardown policy
```

The pagination model explores 170 distinct states, including exhausted and
truncated scans in both teardown modes. Its projection hides 90 same-state
transitions.

```mermaid
stateDiagram-v2
  s0: Scanning jobs
  s1: Listing exhausted
  s2: Executing job observed
  s3: Teardown allowed
  s4: Scan limit reached
  s5: Runner retained
  [*] --> s0
  s0 --> s1: confirm listing exhausted
  s0 --> s2: read next job
  s1 --> s3: apply teardown policy
  s0 --> s4: detect more work beyond limit
  s2 --> s5: apply teardown policy
  s4 --> s3: apply teardown policy
  s4 --> s5: apply teardown policy
```

The unknown-status model checks two abstract observations, with queued grace
already expired, in 300 distinct states. Its projection hides 150 same-state
transitions.

```mermaid
stateDiagram-v2
  s0: Checking assignments
  s1: No active job observed
  s2: Executing job observed
  s3: Status unknown
  s4: Lookup incomplete
  s5: Teardown allowed
  s6: Runner retained
  [*] --> s0
  s0 --> s1: check later runs
  s0 --> s4: later lookup fails
  s0 --> s2: check later runs or later lookup fails
  s0 --> s3: check later runs or later lookup fails
  s1 --> s5: apply custody and teardown policy
  s2 --> s6: apply custody and teardown policy
  s3 --> s6: apply custody and teardown policy
  s4 --> s5: apply custody and teardown policy
  s4 --> s6: apply custody and teardown policy
```

The runner-identity model checks matching and custody permission in 36 states,
including missing, equal, and conflicting IDs. Its projection hides 18 same-state
transitions.

```mermaid
stateDiagram-v2
  s0: Runner and job observed
  s1: Runner does not match
  s2: Runner matches
  [*] --> s0
  s0 --> s1: compare IDs or available names
  s0 --> s2: compare IDs or available names
```

The queued-grace model checks direct and scanned observations with invalid,
recent, or expired timing in 12 states. Its projection hides six same-state
transitions.

```mermaid
stateDiagram-v2
  s0: Queued job observed
  s1: Teardown allowed
  s2: Runner retained
  [*] --> s0
  s0 --> s1: evaluate grace period
  s0 --> s2: evaluate grace period
```

## Strict-start hook receipt

The pre-job hook template (`templates/fleet-pre-job-hook.sh`) requires an HTTPS
endpoint, HTTP 200, and a JSON receipt with `authorized: true`, `slotId`,
`claimId`, `accountId`, `profileId`, `runnerName`, and the exact
`executionKey` from its request. It checks the run ID and attempt against the
runner context before sending the request. Redirects, empty or malformed
responses, mismatched identities, oversized receipts, and transport failures
block the job. The binding secret is sent in the request body. No host in this
repository serves the endpoint; fleet jobs use the `github-actions-job` work
kind's start fence in [`src/fleet-work/`](src/fleet-work/README.md).

## Test this branch

Run from the monorepo root with Node 24, Linux x64, bash and git:

```sh
pnpm exec turbo run build --filter=@hobo/ci-gh-actions --concurrency=100%
pnpm --filter @hobo/ci-gh-actions act:install --directory /tmp/hobo-ci-tools
pnpm --filter @hobo/ci-gh-actions test:acceptance --act /tmp/hobo-ci-tools/act --evidence /tmp/hobo-ci-acceptance
pnpm --filter @hobo/ci-gh-actions test:acceptance --local --act /tmp/hobo-ci-tools/act --evidence /tmp/hobo-ci-local-acceptance
```

This is a connected test of signed HTTP intake, durable reservations, dispatch,
RS256 OIDC/JWKS, JIT authorization, the shipped host process launcher, actual act
workflow execution, signed completion, runner cleanup and settlement. Six
original jobs consume four providers' free allocations, select the cheapest paid
provider and exercise provider-budget fallback. The exhausted account launches
no seventh job. Reopening and replaying the database preserves billing and results.
Missing JIT authorization, provider mismatch and skipped execution fail the test.
See [acceptance evidence](acceptance/README.md).

Unit tests that alter a parsed record build the altered copy from a typed
protobuf value or a null-prototype object, never from a spread of `JSON.parse` output.

The local GitHub/provider boundary is simulated; the host commands really execute.
A local pass does not establish that GitHub assigned a real job or that a vendor
provisioned a machine. This branch also contains the manual GitHub workflow
[HoBo CI acceptance](../../../../../.github/workflows/hobo-ci-acceptance.yml), with literal
`runs-on: hobo`, a bounded runtime, pinned actions and read-only repository access.
It requires an installed, connected relay and actual runner credentials. GitHub
must first discover its definition on the default branch; it can then be dispatched
for a selected branch. Its artifact records the actual self-hosted runner name,
repository, ref and checked-out SHA. Match its `hobo-<lease UUID>` runner to the
account lease API's actual job attribution to inspect routing and settlement.

## Follow HoBo platform budgets

For an owned development machine, see [local CI and the default dev container](LOCAL-DEVELOPMENT.md).
Its [runnerless local signoff](LOCAL-DEVELOPMENT.md#local-signoff-in-fleet-routing)
uses `gh-signoff` to publish the jobs HoBo's local workflow run covered.
The `local` provider dispatches the existing bridge to `hobo-local-host`; original
jobs retain `runs-on: hobo`, lease accounting and JIT authorization. Offline act
also runs the local zero-budget scenario without GitHub credentials.

Stations exports `createHostedCiBudgetRoutingBridge` over the typed relay client.
Subscribe it to the existing Broker `budget.ThresholdCrossed` and
`budget.Recovered` facts for the active tenant, budget, period and policy revision. A profile chooses the eligible
provider offers; CI minimizes the complete incremental cost by default.
The explicit `maximize-credits` objective prioritizes usable free allocation.
The highest active configured threshold wins. Recovery restores the lower or
normal profile, and an empty offer list pauses new admissions.

[The Station example](../../../core/stations/README.md#budget-driven-routing-transitions) shows the wiring.
Signal cycles and crossed state persist with account policy. Each crossing or
recovery advances its scoped cycle once, so a later publication that skips an
even number of edges preserves the state. Delayed facts and replay cannot undo
a newer transition. The subscriber rereads policy on revision conflicts, and the relay applies the operator's threshold profile to persisted signal state.
Already running jobs retain their reservation and finish on their chosen host.

## One relay, thin hosts

There is one relay. Its core is `HostedRelay` (`src/hosted-relay.ts`:
admission, reservation, dispatch, runner claim, reconciliation), driven by
`createHostedRelayRuntime` (`src/hosted-runtime.ts`: the durable webhook inbox
and the worker tick), with `createHostedControlPlane` (`src/hosted-control.ts`:
the account API) and `createRelayHandler` (the HTTP surface, below). They are
written against the `HostedInboxStore` port, which `SqliteCiStore` in
[`@hobo/ci-core`](../../../ci/core/README.md) and the [relay cache store](#relay-cache-store)
both implement.

A host supplies a store, something that calls `runtime.tick`, and runner
backends. Nothing else differs between them:

| Host | Entry | Store | What calls the tick | Runner backends |
| --- | --- | --- | --- | --- |
| Node service: `hobo ci serve`, the container image | `createRelayHost` (`src/relay-host.ts`), started from `HOBO_CI_*` by `startRelayFromEnvironment` (`src/main.ts`) | `SqliteCiStore`, one file fenced by a lock file | A 5-second timer in `createRelayService` | Workflow bridge |
| Vercel | `composeStatelessRelay` in [`@hobo/relay`](../../../../../apps/relay/README.md#the-stateless-relay) | `RelayCacheStore` on the cache fleet | Vercel Queue messages (intake, lease steps) and a 15-minute schedule | Vercel Sandbox |
| Box worker daemon | `scripts/isolated-worker-daemon-main.mts` (no HTTP; admission by polling) | `SqliteCiStore` | Its own loop | Isolated containers |

The worker imports the installed runner catalog when it reads the committed CI policy. Its self-update check watches that catalog and the Station, Yard, Camp, identity-core and secret-locator packages in its runtime dependency graph. It also watches the pinned ts-autocode commit and initializes submodules in the new worktree before the frozen install so pnpm can link its workspace dependencies. Relay-mode configuration reads the browser-safe runner-order entry point.

With pull admission, `hobo ci serve` feeds the Node service's inbox from
`createGithubJobPoller` (`src/isolated-worker/github-job-poller.ts`), the same
poller the box worker runs; there is no second poller.

Under ADR-0179 the Vercel host keeps no durable state: its store is a cache store over `kv.redis-compatible/v1` (TTL, compare-and-set, increment), intake a Vercel Queue keyed by the delivery id, and lease steps delayed queue messages; config and secrets are read-only from a config service. `PostgresCiStore` and the box worker's Postgres option were removed in its phase 7.

The Node service adds two things of its own to the shared handler: a cached
readiness probe that also gates admission (`admitWhenReady`: while the probe
fails or the service drains, a delivery answers 503 for GitHub to redeliver and
a runner claim is refused; the account API stays reachable), and a bounded
drain on SIGTERM. The Vercel host adds OAuth onboarding, the queue topics and
the webhook and queued-job repair, all on its cache; the Node service does not
have them.

### The optional CI agent

The Node service can run a second worker beside its tick: the
[CI agent](../../../ci/agent/README.md), which plans the merge queue and resolves
merge conflicts with a configured model. It is off unless a host passes
`agent` to `createRelayHost` (or `ports.agent` to `startRelayFromEnvironment`).
`hobo ci serve` does so when `.hobo/ci.json` has an `agent` block, and
`@hobo/ci-agent` ships an entry that does so from `HOBO_CI_AGENT_CONFIG` and
`HOBO_CI_AGENT_DIR`. Beside the box worker daemon or a relay on Vercel, the
agent runs as a process of its own (see its README); it does not open the
relay's store.

The relay only schedules the agent. A pass runs at most once a minute by
default, never overlaps another, runs only while the service is ready, and
never delays the worker tick. A failed pass is logged as `agent.tick_failed`
with no detail and the next one runs as scheduled; shutdown waits for a pass
in flight. This package does not depend on `@hobo/ci-agent`.

`.hobo/ci.json` may carry an `agent` block. `parseCiProjectConfig` accepts it
and ignores its contents, except that a credential-shaped value anywhere in it
rejects the document, as for `integrations`. `parseCiAgentBlock` returns the
block as JSON text for `@hobo/ci-agent` to parse. `createGithubAppTransport`
also returns `installationToken`, so an in-process agent can speak GraphQL and
git over HTTPS with the same short-lived tokens.

What a host can turn on, and who does:

| Option | Node service | Vercel |
| --- | --- | --- |
| `ingressForwardSecret` (`X-Hobo-Ingress-Forward` intake) | `HOBO_CI_INGRESS_FORWARD_SECRET_FILE` | not configured |
| `trustProxy` (refuse a plain-HTTP forward) | `HOBO_CI_TRUST_PROXY=1` | not configured |
| `stubEngines` (health of engines it does not serve) | `HOBO_CI_STUB_ENGINES` | none |
| `isolatedHost` (Sandbox runner; also lets a desired policy name a Sandbox provider) | none | Vercel Sandbox |
| `denyUnisolated` (no workflow bridge) | off | on |
| MCP `sessions` (see [MCP server](#mcp-server)) | `memory`: sessions, streams and resource subscriptions | `none`: every request stands alone |

Everything else, routes included, is the same code with the same behaviour:
the `/ci/engines/gh-actions` mount and the per-engine health map are served by
every host, and the runtime, providers, rate-observation, observation, budget
signal and inbox routes and `isolated-connect` are served by the Node service too.

## One HTTP layer

Every host of the relay serves the same Fetch handler, `createRelayHandler`
(`src/http-handler.ts`). A Node server or function entrypoint puts
`createNodeRelayHandler` (`src/node-http.ts`) in front of it.

The relay is HoBo's general relay. Its REST API has a root section that
belongs to HoBo itself and a `/ci/` section that belongs to HoBo CI
(`RELAY_CI_PREFIX`). HoBo CD has no relay routes, so the relay serves no `/cd/`
section. Nothing is served under a version segment, and a path outside these
answers 404.

| Route | Behaviour |
| --- | --- |
| `GET /healthz`, `GET /readyz` | Process liveness and readiness, each with an `engines` map (`gh-actions` plus any stub engine the host declares) |
| `/mcp` | The relay's [MCP server](#mcp-server) (Streamable HTTP), when the host mounts one |
| `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/oauth/…` | [MCP sign-in](#oauth-sign-in), on a host that mounts it |
| `/owner-login/…` | The owner's device-code sign-in (`hobo login`), on a host that mounts it. The eight-hour session seals the GitHub user, and every `/owner-login/credentials` request rechecks with the App's installation token that this user still owns one of the account's installations (`GET /orgs/{org}/memberships/{login}` for an organization); a demoted or removed owner gets `not_owner` |
| `POST /ci/github/webhooks` | Signed delivery intake; the delivery is committed before it is acknowledged |
| `POST /ci/leases/{id}/jit` | Runner claim with a GitHub OIDC bearer |
| `POST /ci/fleet/start-fence` | The runner pre-job hook's start fence, when the host supplies `startFence`; 503 otherwise |
| `GET /ci/fleet/members` | The members of the fleet behind the relay, as its fleet authority signed them, for an account credential holding `policy:read`; 503 on a relay that reads no fleet. Handed to the host's control plane |
| `/ci/accounts/self/…`, `/ci/app-registration/…` | Handed to the host's control plane |
| `/ci/app-bootstrap/…`, `/ci/internal/…` | Served by the host in front of the handler (the Vercel host's App bootstrap, queue handoff, repair tick and Sandbox quota) |
| `GET /ci/engines/{stub}/healthz`, `/readyz` | Health of an engine the host reports but this relay does not serve |
| `/ci/engines/gh-actions/…` | The same `/ci/` routes, plus `healthz` and `readyz` |

The fleet verdict and reporter status routes were retired with ADR-0180's
hosted transport (ADR-0181). Runner routing reads the box relay's routing slip
instead.

Each routing pass has a deadline. After it expires, a delayed response cannot
start another Git request. The transport checks cancellation again after
obtaining the shared installation token and forwards the signal to fetch.
Cancellation cannot undo a request that GitHub has already accepted.

A delivery is authenticated by GitHub's `X-Hub-Signature-256`, or, when the host
configures an ingress forward secret, by `X-Hobo-Ingress-Forward` from
[`createWebhookIngressHandler`](src/webhook-ingress.ts). Both are the same
HMAC-SHA256 over the exact body bytes and are checked by one function,
`verifyWebhookSignature` in `src/webhook-signature.ts`; nothing else in the
package compares a webhook signature. With `trustProxy`, a request whose
`X-Forwarded-Proto` is not `https` is refused with 403.

`contracts/http-boundary.pact.json` pins this boundary and is executed by
`contracts/http-boundary.provider.test.ts` through the Node adapter;
`test/http-handler.test.ts` covers the engine mount, the forward and the proxy check.

## MCP server

The relay is an MCP server (Model Context Protocol, Streamable HTTP) at `/mcp`,
so an agent can read job state, be told when it
changes, and act on it without polling the account API or setting itself a
reminder. It is one module, `createRelayMcp` (`src/relay-mcp.ts`, tools and
resources in `src/relay-mcp-server.ts`, views in `src/relay-mcp-views.ts`),
built on the official `@modelcontextprotocol/sdk` (`McpServer` over
`WebStandardStreamableHTTPServerTransport`) and mounted by every HTTP host
through `HostedRelayApplication.mcp`. A host that mounts none answers 404.

### Setup mode

`createRelaySetupMcp` (`src/relay-setup-mcp.ts`) is a second, smaller MCP
server that a host mounts at `/mcp` only while the relay cannot start because
its configuration is incomplete. The Vercel host does this
([`@hobo/relay`](../../../../../apps/relay/README.md#setup-mode)); every other route,
`/readyz` included, stays refused. It needs no account credential: its answers
carry entry names and outcome codes only, which `/readyz` already reports, and
the one tool that writes is authorized by the config service itself.

| Tool | What it does |
| --- | --- |
| `relay_setup_status` | `RelayMcpSetupStatus`: the start state, the `missing` and `invalid` entry names, which of them the owner may `provide`, and whether this host can write to its config service |
| `relay_setup_provide` | Available only when the host has a writer. Sends one form-mode elicitation (MCP 2025-11-25) with a field per outstanding entry (or only `names`) plus the store writer's client ID and one-use client secret, then hands the accepted values to the host's writer. Returns `RelayMcpSetupResult`: an `outcome` and the `written`, `refused` and `remaining` names |

The host decides which entries are offered and parses each value (`accept`);
a value it refuses is named in `refused` and never written. Outcomes besides
`written`: `declined`, `cancelled`, `nothing-to-provide`, `nothing-valid`,
`form-unavailable` (the client declared no form elicitation, or the answer
did not arrive), `store-not-writable`, `writer-refused` and
`store-unavailable`. A failed write logs `hobo_ci_relay_setup_write_failed`
with its code and the number of entries, never a name's value. Read-only hosts handle
each POST independently so discovery works across serverless instances.
Writable hosts keep sessions in the process (a form's answer must reach the instance that asked;
otherwise the form times out and the owner retries), at most 16, closed after
15 idle minutes; an unknown session answers 404 so the client initializes
again. A browser `Origin` other than the host's public origin is refused.
Both records are in [`data-models/relay_mcp.proto`](data-models/relay_mcp.proto),
closed in CUE.

### Authentication and scope

`/mcp` takes the account API's bearer credentials, resolved by the same
`ControlAuthenticator`. Every request is authenticated, including each request
of a session. A host that serves the relay's MCP OAuth authorization server
(below) passes `oauthResourceMetadataUrl`, and the 401 then names it:
`WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource"`.

| Refusal | Answer |
| --- | --- |
| No or unknown credential | 401 `{"error":"account authentication required"}` with `WWW-Authenticate: Bearer` (plus `resource_metadata` where the host serves OAuth) |
| Credential holds neither `policy:read` nor `operations:write` | 403 `{"error":"account scope required"}` |
| `Origin` header that is not the relay's public origin | 403 `{"error":"origin not allowed"}` |
| Body over 1 MiB | 413 `{"error":"request body too large"}` |
| Body that is not strict UTF-8 JSON (a byte-order mark included) | 400 `{"error":"request body is not JSON"}` |

The account comes from the credential, never from an argument. A tool or
resource sees only that account's leases, queued jobs and events; another
account's lease is reported as `lease not found`, exactly like one that does
not exist. Read tools and every resource need `policy:read`; a tool that
changes something needs `operations:write`. A caller without a tool's scope
gets a tool error naming it, and the operation is not attempted. The writes
call the same functions as the account API (`src/account-operations.ts`), so
the ownership checks are written once.

The `Origin` check is the DNS-rebinding guard: a browser page on another
origin cannot drive a relay on `localhost`. The SDK's own
`allowedHosts`/`allowedOrigins` options are deprecated in favour of a check in
front of the transport, which is what this is. `Host` is not compared: the
Node adapter already resolves every request against the configured origin.

### Tools

| Tool | Scope | What it does |
| --- | --- | --- |
| `list_leases` | `policy:read` | The account's leases, newest first. Filters: `state`, `repository`, `runId`, `activeOnly`; `limit` 1 to 200 (default 50) |
| `get_lease` | `policy:read` | One lease by id, with its latest 20 events, read by the lease's id |
| `list_pending_jobs` | `policy:read` | Jobs queued for the account's repositories that have no lease yet. Filter: `repository` |
| `list_events` | `policy:read` | Events after `cursor`, oldest first; without a cursor, the newest. Filters: `leaseId`, `repository`, `types`. Returns `{events, cursor, more, truncated}` |
| `wait_for_events` | `policy:read` | Blocks until an event after `cursor` matches the filters, or `timeoutSeconds` passes. Returns `{events, cursor, timedOut, more}` |
| `get_relay_status` | `policy:read` | Readiness, engines, whether this host pushes resource updates, the wait default and ceiling, the per-account and per-request limits, and whether this host reads a fleet (the field is still named `mesh` in `RelayMcpStatus`) |
| `list_fleet_members` | `policy:read` | The members of the fleet behind the relay, as its authority recorded them: id, kind, name, state, memberships and roles, platform, attestation tier and agent version. The relay's own, not one account's. `configured: false` on a host with no fleet |
| `get_fleet_view` | `policy:read` | The fleet's live view: each member's availability, health, slots, memory, disk, labels, sandbox tiers and reliability |
| `get_fleet_verdict` | `policy:read` | Whether new work for one `label` should go to the fleet now: `OPEN`, `BUSY` (routing treats it as open), `NO_CAPACITY` or `NO_MEMBER` |
| `reconcile_lease` | `operations:write` | `POST /ci/accounts/self/leases/{id}/reconcile`: settle a lease against a verified `hostRunId` |
| `list_quarantined_webhooks` | `operations:write` | The account's quarantined deliveries (identity and attempts, never the body) |
| `retry_quarantined_webhook` | `operations:write` | Put one quarantined delivery back in the inbox |

The inbox tools need `operations:write` to read as well as to retry, as the
account API's `/ci/accounts/self/inbox/…` routes do.

### Resources

| Resource | Content (`application/json`) |
| --- | --- |
| `hobo-ci://leases` | The account's 100 newest leases |
| `hobo-ci://leases/{leaseId}` | One lease and its latest 20 events, read by the lease's id |
| `hobo-ci://events` | The account's 100 newest events, the cursor to read on from, and `truncated` when the account has older ones |
| `hobo-ci://fleet/members` | The fleet's members: the same answer as `list_fleet_members`. Not subscribable: it changes with the fleet, not the journal |

Results are protobuf JSON of the `RelayMcp*` messages in
[`data-models/relay_mcp.proto`](data-models/relay_mcp.proto) (and, for the fleet
reads, the records of `@hobo/fleet-core`), written with zero
and empty fields present. Each view is assembled field by field: a lease view
carries no sandbox identity or budget digest, an event view carries the
event's type, time, lease, repository and job and never its stored detail,
and no view can carry a credential or a JIT configuration, which the relay
does not journal. CUE closes the views, and two invalid fixtures pin that a
`detail` or a sandbox identity does not fit.

### Following job state

Every lease and job change is an event appended to the store's journal in the
transaction that makes it (`ci.JobQueued`, `ci.LeaseReserved`,
`ci.DispatchRequested`, `ci.RunnerClaimed`, `ci.HostSettled`,
`ci.LeaseUncertain`, `ci.LeaseCancelled`, `ci.LeaseExpired`, `ci.JobExpired`,
`ci.JobCompleted` and the rest). The MCP feed is a projection over that event
store, read with the store's cursor (`eventsSince`, see
[`@hobo/ci-core`](../../../ci/core/README.md#event-cursor)); it is not a second bus, and it
replays from any cursor because the journal is the source.

**`wait_for_events` on every host.** Call it with the `cursor` of your last
result. The relay polls its own journal once a second inside the call and
answers as soon as there is a matching event, or with `timedOut: true` and the
cursor to continue from. Without a cursor it waits for what happens next.

```text
list_events {}                                -> { events: […], cursor: "k3…Qw" }
wait_for_events { cursor: "k3…Qw", leaseId }  -> { events: [ci.RunnerClaimed], cursor: "Zt…8A", timedOut: false }
wait_for_events { cursor: "Zt…8A", leaseId }  -> { events: [], cursor: "Zt…8A", timedOut: true }
```

The wait is 25 seconds unless `timeoutSeconds` says otherwise and never more
than the host's ceiling, 50 seconds: under the 60-second default request
timeout of the MCP TypeScript SDK's client. A host passes the ceiling in
(`waitMaxMs`); the Vercel host derives its own from the duration its function
is given. A caller that hangs up, or cancels the request, ends its wait.

**Cursors.** A cursor is an opaque token, issued to one account. It stands for
a position in the journal, enciphered under a key derived for that account
from a secret the host's instances share (`cursorSecret`; both hosts pass the
webhook secret, which is only ever the input to that derivation). Pass back
the `cursor` of an earlier result, or `"0"` to read from the start of the
account's journal. Anything else, another account's cursor included, is
refused as invalid input. Changing the secret invalidates issued cursors; a
client then starts again from `list_events`.

**`more` and `truncated`.** A read returns exactly the account's events: the
store finds them through an index on the account, so what other accounts
journal neither hides them nor cuts a read short. The only bounds are the
page a caller asks for (`limit`, at most 200) and the window of the account's
own events one read looks through for the ones that match its filters (500):

| Field | Meaning | What to do |
| --- | --- | --- |
| `more: true` | The account has more events after the ones this read returned or looked through. With filters, `events` can be empty: none of the 500 it looked through matched | Read again from `cursor` at once |
| `timedOut: true` | A wait reached the end of the account's events and nothing matched before its timeout | Wait again from `cursor` |
| `truncated: true` | A read of the newest events (no cursor) left older events of the account unread: more matched than `limit`, or the account has more than the 500 it looked through | Read from `"0"` or an earlier cursor for them |

Without filters `more` and `truncated` mean only that the page was full.
`wait_for_events` keeps reading while there is `more`; if it has looked
through eight windows of the account's events without a match it returns the
cursor with `more: true` and `timedOut: false`, so that no call works without
end.

### Limits

One account cannot take the server from the others, and one request is a
bounded amount of work. `get_relay_status` reports the first three.

| Limit | Value | Beyond it |
| --- | --- | --- |
| JSON-RPC messages in one request, whatever their methods | 8 | 400 `{"error":"too many JSON-RPC messages in one request; at most 8"}` |
| Tools and resource reads in progress for one account | 8 | Tool error to retry; the call does not reach the store |
| `wait_for_events` blocked for one account | 8, as many as it may hold sessions | Tool error to retry |
| `wait_for_events` blocked in one process | 64, as many as the host holds sessions | Tool error to retry |
| Events in one result | 200 (default 50) | `more: true` and the cursor to continue |
| Reads by one `wait_for_events` while behind the journal's end | 8 | `more: true`, `timedOut: false` |

The relay parses a request body once and hands the transport that parsed
value, so the messages it counts are exactly the ones that run; a body its
one parse does not accept is refused, not passed to a more lenient parser.
The count covers every method: `tools/list`, `resources/list` and `ping` are
bounded by it as tool calls are.

Every agent an account may connect can follow the journal at once: a parked
wait takes one of the account's wait places and none of its call places, so
eight agents waiting do not keep any of them from calling a tool.

A wait hands the event loop back before every read, so a long catch-up on a
store that answers in the same turn (SQLite) does not hold up webhooks, health
checks or the worker, and a caller's cancellation is seen between reads. A
lease's events are read through the lease index; on SQLite the statement
names the index, so it cannot fall back to walking the journal.

On the hosted relay the server reads through the cache store's `observer()`.
`reconcile_lease` and `retry_quarantined_webhook` are writes, as the account
API's are.

**Resource subscriptions on a host that keeps sessions.** With
`sessions: "memory"` the server advertises `resources.subscribe`. Subscribe to
`hobo-ci://events`, `hobo-ci://leases` or `hobo-ci://leases/{leaseId}`, keep
the session's event stream open (`GET /mcp`), and the relay sends
`notifications/resources/updated` for a subscribed resource when the
account's journal moves; read the resource for the change. One pump per
process reads the journal for the accounts that have a subscriber, and stops
when the last subscription goes.

| | Node service (`hobo ci serve`, container) | Vercel |
| --- | --- | --- |
| `sessions` | `memory` | `none` |
| Tools and resources | yes | yes |
| `wait_for_events` | yes | yes |
| `resources/subscribe` and `notifications/resources/updated` | yes | not advertised |
| Responses | event streams (`/mcp` is a streaming path of the Node adapter) | JSON |
| `GET /mcp`, `DELETE /mcp` | the session's stream; end the session | 405 |

The box worker daemon has no HTTP listener and serves no MCP; an agent reads
its leases through whichever HTTP host shares its store.

A session belongs to the account that opened it: another account naming its
id gets 404, as for an unknown id. The Node service holds at most 64 sessions
and 8 for one account, counting the ones an account is still opening (429
beyond that). Only an `initialize` request opens a session; any other request
without one is refused before it can cost anybody a place.

When all 64 are taken, a session gives way to a new one only under this rule:

- the caller holds fewer sessions than a fair share, the host's places
  divided among the accounts that hold or ask for one;
- some other account holds more than that share: its least recently used
  session gives way, one with no open stream or call if it has one;
- the caller has not displaced a session in the last 60 seconds;
- the new session is opened first. Only once it is initialized is the other
  closed, so no session is ever ended for a request that opened nothing.

Otherwise the caller is answered 429. The client whose session gave way
initializes again and continues from its cursor.

A session's event stream is closed after 30 minutes for its client to open
another, so a stream nobody is reading cannot hold a session for ever; a
session with no open stream and no request for 15 minutes is closed; every
session and stream is closed when the host drains. A process restart ends its
sessions; a client initializes again and continues from its last cursor, which
the journal still answers.

While the store fails, the subscription pump asks it once per pass, not once
per subscribed account, waits twice as long after each failure (up to a
minute) and returns to its interval when a read succeeds. The failure log
writes one `hobo_ci_mcp_pump_failed` line per window.

On Vercel a wait occupies the function for its duration. `vercel.json` gives
`api/relay.ts` a `maxDuration` of 300 seconds, and the host derives its wait
ceiling from that number with 30 seconds kept back (`mcpWaitCeilingMs` in
`@hobo/relay`): 50 seconds today. `test/function-limits.test.ts` there
fails if the declared duration and the one the code assumes differ.

### What an account can and cannot learn

- **Only its own records.** Leases, queued jobs, quarantined deliveries and
  events are read by the account the credential names.
- **Events keep the owner they were written under.** A job event
  (`ci.JobQueued`, `ci.JobExpired`, `ci.JobCompleted`,
  `ci.JobAssignmentCleared`) is recorded for the account whose connection held
  the job's repository at that moment. If a repository's connection moves to
  another account, the earlier events stay with the earlier account and the
  new one reads only what happens after the move.
- **Job events journalled before this was recorded are in no feed.** They name
  no account, and who owned the repository then cannot be known from them, so
  they are not returned to anyone. Lease events always named their account and
  are unaffected.
- **The account API's snapshot is unchanged.** `GET /ci/accounts/self/leases`
  still returns an account's newest 100 lease and record events and no job
  events, so a busy account's jobs cannot push its lease events out of that
  window. Job events are served here.
- **Nothing about other accounts from a cursor.** A cursor is not a journal
  position: two cursors cannot be subtracted, and two accounts at the same
  place in the journal hold different tokens. And the position it stands for
  is always one of the account's own events (or the journal's start): the last
  one a read returned or looked at. While other accounts journal and this one
  does not, every read and every wait that times out hands back the same
  cursor. No read is cut short by other accounts' volume, so there is no case
  in which a cursor reports how far a read got through rows that are not the
  account's; the relay hands out no position that depends on them.
- **Nothing about other accounts from `more` or `truncated`.** Both are set by
  the account's own events and the page or window alone.
- **What remains.** How long a read takes is not hidden. A read costs what the
  account's own events cost, through its index.

### OAuth sign-in

`createRelayMcpOauth` (`src/relay-mcp-oauth.ts`) is the MCP authorization
server (MCP Authorization, protocol 2025-06-18): OAuth 2.1 with PKCE, RFC 9728
protected resource metadata, RFC 8414 authorization server metadata and RFC
7591 dynamic client registration, so an MCP client configured with only
`https://<relay-origin>/mcp` signs the owner in through GitHub once and stays
signed in by refreshing. It keeps no state: every artifact is sealed with
AES-256-GCM under a key derived by HKDF (info `hobo-ci-mcp-oauth/v1`) from the
sealing key the host passes, each kind bound as associated data and carrying
its own expiry.

| Route | What it does |
| --- | --- |
| `GET /.well-known/oauth-protected-resource` (and `/.well-known/oauth-protected-resource/mcp`) | `resource` `<origin>/mcp`, `authorization_servers` `[<origin>]` |
| `GET /.well-known/oauth-authorization-server` | Issuer `<origin>`; `/oauth/authorize`, `/oauth/token`, `/oauth/register`; `code`, `authorization_code` and `refresh_token`, `S256`, auth method `none` |
| `POST /oauth/register` | Public clients only. One to four redirect URIs of at most 400 characters: `https`, `http` on `127.0.0.1`, `localhost` or `[::1]`, or a private-use scheme such as Cursor's `cursor://` (never `javascript:`, `data:`, `file:` and the like). The `client_id` is the sealed registration; nothing is stored |
| `GET /oauth/authorize` | Needs a sealed `client_id` and one of its redirect URIs (a loopback redirect may use any port, RFC 8252). Until both are known an error is a plain page, never a redirect. Then `response_type=code`, an `S256` `code_challenge` and, if sent, `resource` `<origin>/mcp` are required, or the client is sent `invalid_request`, `unsupported_response_type` or `invalid_target`. A valid request shows a consent page naming the client and its redirect |
| `POST /oauth/authorize` | The consent form, accepted only with the relay's own `Origin`. Allowing it sets a ten-minute browser-binding cookie and sends the owner to GitHub's web authorization with the App's client id, `redirect_uri` `<origin>/oauth/callback` and a sealed ten-minute `state` |
| `GET /oauth/callback` | Opens the state, checks the browser-binding cookie, exchanges GitHub's code with the App's client secret, and resolves the GitHub user exactly as owner sign-in does (`createRelayOwnerLogin`'s `signIn`, which also revokes the user token). An owner is sent back with a sealed authorization code (60 seconds, bound to the client, redirect, code challenge and account) plus `state` and `iss`; anyone else gets `access_denied` |
| `POST /oauth/token` | `authorization_code` checks the client, redirect, expiry and the PKCE verifier; `refresh_token` checks the client and expiry, then rechecks with the App's installation token that the GitHub user still owns one of the account's installations (`GET /orgs/{org}/memberships/{login}` for an organization). Both return a one-hour access token in the owner sign-in's account-credential format, so the account authenticator accepts it unchanged, and a new 30-day refresh token |

Codes and refresh tokens cannot be marked used without storage: a code is
redeemable for its 60 seconds, and a rotated-out refresh token stays valid
until its own expiry, while losing ownership ends every refresh at the next
recheck. The documents are `relay_mcp_oauth.proto` with
`relay_mcp_oauth.cue`; `test/relay-mcp-oauth.test.ts` runs the whole flow with
a fake GitHub through to an MCP request, and
`contracts/github-org-admin-recheck.pact.json` pins the membership read.
GitHub accepts the callback only if the App lists `<origin>/oauth/callback`
among its callback URLs: the manifest HoBo prefills lists it, and an App
created before it needs the URL added in its GitHub settings.

### Client configuration

On a host that serves OAuth (the Vercel relay), the URL is enough; the client
registers itself and opens the GitHub sign-in on first use:

```json
{
  "mcpServers": {
    "hobo-ci": {
      "type": "http",
      "url": "https://<relay-origin>/mcp"
    }
  }
}
```

Elsewhere, an HTTP MCP server entry with the account token read from the
environment (never written into the file):

```json
{
  "mcpServers": {
    "hobo-ci": {
      "type": "http",
      "url": "https://<relay-origin>/mcp",
      "headers": { "Authorization": "Bearer ${HOBO_CI_ACCOUNT_TOKEN}" }
    }
  }
}
```

`contracts/mcp-boundary.pact.json` pins the boundary every host honours and is
executed by `contracts/mcp-boundary.provider.test.ts` through the Node
adapter; `test/relay-mcp.test.ts` drives the SDK's own client against the
shared handler for each tool and resource, account isolation, the wait and its
timeout on an injected clock, sessions and subscriptions, and each limit
above: the per-account shares, the request and catch-up bounds, the event-loop
turns of a wait, opaque cursors, session shares and stream lifetime, and the
pump's backoff.

## Deploy the relay

For **`hobo ci serve`** in a checkout (bind/public origin split, ingress HMAC,
trust proxy) see [`REMOTE-RELAY-SERVE.md`](REMOTE-RELAY-SERVE.md). For the
container image and Compose/Kubernetes manifests see [`deploy/README.md`](deploy/README.md).

The GitHub App delivers its webhooks to `<origin>/ci/github/webhooks`. An App
registered while the relay took deliveries at `<origin>/github/webhooks` keeps
that URL, and the relay no longer serves it: change the App's webhook URL to
`<origin>/ci/github/webhooks` (GitHub, the App's settings, General, Webhook URL)
when the relay is redeployed. On the same page, the Setup URL becomes
`<origin>/ci/app-registration/install-callback` and the callback URL that
ended in `/v1/app-registration/oauth/callback` becomes
`<origin>/ci/app-registration/oauth/callback`. Apps created by
`hobo ci app create` or the relay's own setup already name the new URLs.

[Compose, Kubernetes, image build, TLS, backup and recovery](deploy/README.md)
are included. The runtime uses Node 24, UID/GID 1000, a read-only root filesystem,
a writable temporary directory and one persistent SQLite directory. A kernel
`flock` fences each partition's owner; process death releases the lock without
unsafe stale-PID removal. Kubernetes uses one replica and `Recreate`.
The relay's build and runtime images track the Node 24 LTS line used by the
repository toolchain; update both image digests together.

The tested container lifecycle includes authenticated policy changes, restart
persistence, duplicate-owner refusal, online backup, graceful SIGTERM and offline
restore from a read-only backup. `/healthz` reports process liveness; `/readyz`
reports local partition readiness (the store answers and holds a configuration)
and becomes unavailable during drain. A dispatch or runner claim that a crash
interrupted is marked uncertain by the worker tick once it is two minutes old,
never retried.
External provider execution is verified by the separate runner acceptance path.
A failed or hanging readiness probe cannot keep admissions open indefinitely.
Process-spawning restore tests use a 15-second Vitest deadline for slow local
filesystems and parallel package runs; database and child-process locks retain
their own shorter timeouts.

Configure these bindings; secret values stay in the hosting platform's secret
files or secret manager:

| Binding | Purpose |
| --- | --- |
| `HOBO_CI_PUBLIC_URL` | Public HTTPS origin; TLS terminates at the reverse proxy |
| `HOBO_CI_DB` | Persistent database path, including its adjacent lock file |
| `HOBO_CI_GITHUB_APP_ID` | Shared HoBo GitHub App ID |
| `HOBO_CI_GITHUB_APP_KEY_FILE` | RSA App private key file |
| `HOBO_CI_WEBHOOK_SECRET_FILE` | File containing the GitHub webhook secret |
| `HOBO_CI_CONTROL_TOKENS_FILE` | Account/installation authority and bearer-token hashes |
| `HOBO_CI_CONFIG` | Optional initial policy seed; persisted configuration wins after first start |
| `HOBO_CI_HOST`, `HOBO_CI_PORT` | Listen address; defaults to `127.0.0.1:8787` |

The control-token file uses generated `@hobo/ci-core` protobuf JSON:

```json
{
  "tokens": [{
    "accountId": "your-hobo-account",
    "installationIds": [12345],
    "tokenSha256": "replace-with-64-lowercase-hex-digest-of-your-client-token",
    "scopes": ["policy:read", "policy:write", "repositories:write", "operations:write"]
  }]
}
```

Generate random client tokens of at least 32 characters. Hash the exact bearer
value, without a trailing newline. Tokens are never stored in the journal or
returned by the API. Installations are bound to one HoBo account by the trusted
platform provisioning process; request JSON cannot grant itself another account's
installation. Multiple keys for the same account support scoped clients and
rotation. Keep the file private and restart the service after credential rotation.
A platform host can inject its own `ControlAuthenticator` instead of the file
adapter. App keys and installation tokens remain in the relay.

The GitHub App needs Actions, Administration, Contents, Workflows and Pull requests
write access, plus Metadata read. Subscribe to `workflow_job` and `workflow_run`.
The Vercel host supplies the OAuth callbacks described below, on its cache; the
Node service (`hobo ci serve`, the container image) does not serve them and
takes an existing App's ID, key and webhook secret from its `HOBO_CI_*`
bindings instead. The App itself is created with `hobo ci`. Customer repository setup is handled by the
account APIs below.

For an existing App reviewed for organization runner management, pass
`organizationRunners: true` to `verifyStoredGithubApp`. This requires exactly
`organization_self_hosted_runners: write` in addition to the manifest permissions.
The default verifier and new App conversion reject that extra grant.
`test/github-app-manifest-validation.test.ts` checks the TypeScript option
against signed requests. The Protobuf, CUE and Pact wire contracts are unchanged.

[Hosted GitHub App bootstrap and account onboarding](ONBOARDING.md) describes the operator and account flows.

## Repository and organization environments

A repository can keep named relay endpoints and their desired budget policies
in `.hobo/ci.json`. Start with the [two-environment example](examples/project/ci.json),
then replace the example origins, accounts, provider bindings and budgets with
those provisioned for your environments. The local example uses
`http://127.0.0.1:8787`; an integration environment can point to a hosted relay,
such as `https://hobo-ci.vercel.app` when that is the relay for its account.
An optional `githubWebhookOrigin` records the separate public HTTPS origin
used for GitHub delivery, such as a tunnel to the local container. It is
configuration metadata: it neither registers the App nor proves the hostname is
publicly reachable. **Production GitHub App webhooks should target a shared ingress
front door** (`createWebhookIngressHandler`), which loads this file at the event
commit and forwards `workflow_job` events to the matching `relayOrigin`. An
environment may omit `relayOrigin`: the caller then supplies HoBo CI's relay
(`hobo ci` reads `relay.ci` from `.hobo/hobo.json`; `parseCiProjectConfig`,
`loadCiProjectFromDirectory` and the ingress take it as `hoboCiRelay`, and the
project CLI as `--hobo-ci-relay`), and with neither the parse fails with
`CiRelayUnresolved`. Set
`jobAdmission: "pull"` (or use loopback defaults) for local environments so
developers poll GitHub instead of exposing a relay URL. Override the selected
environment with `HOBO_CI_ENVIRONMENT` or a gitignored `.hobo/ci.local.json`
overlay. Fork pull requests resolve config at the **base branch** ref and honor
`selection.forkPullRequestEnvironment` so untrusted head refs cannot aim webhooks
at an attacker-controlled relay.
An optional `store` picks the isolated worker's lease journal for
`hobo ci serve --with-worker`: `{ "kind": "sqlite" }`, a local file that polls
GitHub for `runs-on: hobo` jobs, is the only kind (the shared Postgres
partition was removed under ADR-0179).
Amounts are USD microdollars. Each policy still requires separately provisioned
providers and a repository connection on its selected relay.

The [project JSON Schema](schema/ci-project.schema.json) defines the configuration
format using JSON Schema draft 2020-12. The example's `$schema` annotation points
editors to that schema, and the package exports it as
`@hobo/ci-gh-actions/schema/ci-project.schema.json`. The parser uses its shipped
schemas and never fetches the `$schema` URL while loading configuration.

### Provider shapes

A policy provider is one of nine closed, kind-specific shapes defined in the
sibling [provider schema](schema/ci-project-providers.schema.json) (exported as
`@hobo/ci-gh-actions/schema/ci-project-providers.schema.json`). The project
schema's `Provider` is a relative `$ref` to that file, which is a `oneOf` with
`additionalProperties: false` on every branch. Every kind carries the base
fields `id`, `kind`, `connectionRef`, `runsOn` and optional `enabled`.

| Kind | Extra fields |
|---|---|
| `local`, `github`, `blacksmith`, `depot`, `warpbuild`, `hobo-box-worker` | none; `scaleSet`, `engine`, `pool` and `location` are rejected |
| `kubernetes` | optional `scaleSet` **or** optional `engine` (never both); neither keeps the existing disposable-pod path |
| `vercel` | required `location`: `vercel`, `local` or `remote`; `scaleSet`, `engine` and `pool` are rejected |
| `agent37` | required `pool`: box type, documented size, region, immutable template, lifecycle, labels, egress allowlist and monthly create/budget limits |

`scaleSet` names an [ARC](https://github.com/actions/actions-runner-controller)
`AutoscalingRunnerSet`: `{ "name", "namespace", "maxRunners", "minRunners"? }`.
`name` is the set's `runnerScaleSetName` and must equal the provider's `runsOn`
(checked when the policy is applied, not when the file is parsed); `name` and
`namespace` are DNS labels and `minRunners` (default 0) may not exceed
`maxRunners`. `engine` is `{ "name" }` of a Dagger Engine whose readiness HoBo
checks. HoBo never installs or upgrades ARC or Dagger. Neither shape accepts a
kubeconfig, token or `githubConfigSecret`: cluster and Vercel credentials stay
out of `.hobo/ci.json` and resolve through the `connectionRef`.

Agent37 pools accept `default`, `vm` and `performance` types. Documented sizes are
2 vCPU/4 GB, 4/8, 4/16 and 4/32, plus 8/64 for `vm` and `performance`; disk is
1–1024 whole GB. Non-US regions require a non-default type. Templates require a
positive numeric revision such as `agent37-ubuntu@1`; mutable names and tags are
rejected. Idle TTL is 60–3600 seconds. Pools above 32 GB of concurrent memory
require `allowAboveFreeTier: true`. Labels are unique. Network allowlists contain
1–100 unique lowercase DNS hostnames or leading-label wildcards; IP addresses
and wildcard bases with fewer than three DNS labels, including `*.com`, `*.co.uk`,
and `*.github.io`, are rejected, with everything else denied. Monthly USD-microdollar caps and bounded create-per-hour limits are
required. Use `hobo ci connect agent37 --dry-run` to preview a disabled pool for
the selected CI environment. In HoBo MCP, the command asks for pool settings and
uses the private capture page if the owner's store lacks `owner://AGENT37_API_KEY`.
You can supply non-secret settings with `--pool-settings <file>` using
`region`, `type`, `size`, `maxBoxes`, `monthlyBudgetUsd`, and
`dedicatedWorkspace`. Review the project's policy before enabling the pool;
setup preserves existing pools and does not start any boxes.

```json
{
  "id": "arc",
  "kind": "kubernetes",
  "connectionRef": "yard:build-cluster",
  "runsOn": "hobo-arc",
  "scaleSet": { "name": "hobo-arc", "namespace": "arc-runners", "maxRunners": 4 }
}
```

The TypeScript types (`CiProjectProvider`, `CiKubernetesProvider`,
`CiVercelProvider`, `CiAgent37Provider`, …) are inferred from the same discriminated union in
`src/project-providers.ts`; `pnpm --filter @hobo/ci-gh-actions schema:check`
fails when either shipped file drifts. The protobuf `CiPolicyProvider` carries
the shapes as a `capacity` oneof (`scale_set` | `engine` | `pool`) plus `location`, CUE
constrains them in `@hobo/ci-core`'s `ci.cue`, and `parseCiPolicy` rejects a shape on
the wrong kind. A relay keeps reading persisted vercel policies whose protobuf
`location` is empty; only authored files require it.

References are optional. Each pool, routing policy, budget, provider entry and
secret-requirement map accepts either a complete inline definition or a `$ref`.
You can mix both forms in the same environment and duplicate inline definitions
across environments. Omit `definitions` entirely when everything is inline.
In a complete environment policy, both forms receive the same validation and
resolve to the same policy. Template/`extends` fragments are the exception:
their inline pool/routing/budget fragments may be partial, while `$ref`
targets and `definitions` entries must be complete. `budgetPolicy` has no
registry and is always inline.

Put reusable values in the document's typed `definitions` registries. For
example, define the Linux pool and routing strategy once, then use these policy
fields in every environment that shares them:

```json
{
  "pool": { "$ref": "#/definitions/pools/linux" },
  "routing": { "$ref": "#/definitions/routing/freeThenCheapest" }
}
```

The registries cover `pools`, `routing`, `budgets`, `providers`, and `secrets`.
Provider array entries can reference individual provider definitions; an
entire secret-requirement map can reference a named `secrets` definition.
References must point to an existing value in the correct registry within the
same document. They cannot include sibling overrides, chain to other references,
or load another file or URL. Both stored definitions and resolved environments
are validated. The schema's `$defs` define reusable **types**; the configuration's
`definitions` hold reusable **values**. The example uses one shared pool, routing
strategy and secret declaration set, and separate budgets for its different
local and integration spending limits. Secret values remain outside both.
Policy and secret-declaration digests are calculated from resolved values, so
changing a referenced definition changes every affected environment's digest.

Each environment may declare the names of its required secrets under `secrets`.
For example, `"HOBO_CI_ACCOUNT_TOKEN": { "requiredFor": ["deployment"] }`
declares a requirement without recording a value. Names are uppercase identifiers;
`requiredFor` contains one or both of `deployment` and `execution`. Do not put
credentials, secret-manager URLs, or commands in the project file. Provision and
rotate each environment's secrets through trusted operator-controlled bindings
outside the repository.
After building and inspecting a profile as shown below, the `check-secrets`
command provides an explicit preflight for a deployment or
execution phase. Point it at a trusted directory containing a file for each
declared name required in that phase; file contents are not printed. For example:

```sh
pnpm --filter @hobo/ci-gh-actions project check-secrets \
  --environment local --phase deployment --secret-dir /path/to/local-secrets \
  --trusted-origin http://127.0.0.1:8787 --trusted-account local-ci \
  --trusted-secrets-sha256 "$REVIEWED_SECRETS_SHA256" \
  --allow-secret-name HOBO_CI_ACCOUNT_TOKEN
```

Run the corresponding `execution` preflight before starting the relay.
Inspection prints the secret declaration digest; review and record that digest
independently of untrusted repository changes. Supply a separate `--allow-secret-name`
for every name the chosen phase is authorized to resolve. Trust the target,
digest, directory and allowlist from operator-controlled sources.
The example demonstrates two requirements; add every secret required by your
actual deployment and runtime. A declaration name identifies a secret for the
preflight and does not itself configure a server binding.
The SDK also exposes `resolveCiSecrets` with an operator-approved name allowlist
and a caller-supplied resolver. `createCiSecretDirectoryResolver` reads mounted
files, while `createCiEnvironmentSecretResolver` supports explicitly mapped
environment variables. Applications can supply another trusted resolver without
putting its configuration in the project file.
This check is explicit: declaring a secret does not create it, inject it into
the relay, or automatically gate a Vercel deployment. For containerized relays,
mount secret files separately as described in the [deployment guide](deploy/README.md).
Configure secret bindings from a trusted operator source, not from a pull request
or the repository file. An external proxy can protect a credential only when its
substitution rules cover the destination and request. The existing
[`@hobo/secrets-opensesame`](../../secrets/opensesame/README.md) verifies
surrogate substitution for the Vercel API; it does not currently provide a
verified substitution binding for the HoBo relay account token or GitHub App
credentials.

Build the package, then inspect a profile without credentials or writes:

```sh
mkdir -p .hobo
cp packages/internal/providers/ci/gh-actions/examples/project/ci.json .hobo/ci.json
pnpm --filter @hobo/ci-gh-actions build
pnpm --filter @hobo/ci-gh-actions project inspect --environment local
pnpm --filter @hobo/ci-gh-actions project inspect --environment integration
```

Inspection prints the selected account, origin, budget and canonical policy
SHA-256. Review the selected policy in a trusted source and record its digest
outside the repository. Applying requires an explicit environment, a separately
trusted origin and account, the reviewed policy digest, and the account
credential `owner://HOBO_CI_ACCOUNT_TOKEN`. The account credential lives only in
the owner's secret store: the standalone `project apply` reads no token file or
environment variable and refuses until HoBo, holding the owner store session
from HoBo MCP's `choose_secret_store`, passes it the resolved credential as
`runCiProjectCli(args, { accountToken })`.

Use a different trusted tuple and store entry for integration. The target and digest
are checked before obtaining credentials; the relay account and revision are
checked before writing. Do not automatically approve a digest calculated from
an untrusted pull request, or apply its configuration with privileged credentials.
The same operations are available from `@hobo/ci-gh-actions/project-config`:
`defineCiProjectConfig`, `parseCiProjectConfig`, `selectCiEnvironment`,
`ciEnvironmentPolicySha256`, `createConfiguredCiRelayClient`, and
`applyCiEnvironmentPolicy`.

An organization can supply its own config with `--organization-config PATH`.
Repository profiles replace entire same-named organization profiles; they are
not merged field by field. Each input document resolves its own typed references;
repository references cannot reach organization definitions. Use typed definitions and references to reuse configuration components.
The selected environment's trusted target and policy
digest must still come from a source independent of both files. Distinct
profiles require distinct `(origin, accountId)` pairs; separate origins can
still share storage, so provision separate relay stores and account credentials
when environments need separate billing.

These profiles select the control endpoint and policy; they do not change the
GitHub App webhook. For live jobs, register each environment's publicly
reachable HTTPS webhook and connect the repository to the intended relay. The
default `runs-on: hobo` label is shared: do not run multiple relays for the same
repository and label at once, since GitHub can assign a job to either runner.
Switch the active App/relay ownership before using another environment. Local
offline tests can use simulated GitHub delivery; see [local deployment](deploy/README.md).

### The committed runner order

`.hobo/ci.json` can also hold `runnerOrder`: the ordered runner types a relay
job is answered against, with an included-minutes limit on `github`, a monthly
spend limit on a hosted provider, a retry policy and the size `auto` means.
Like `runnerRouting`, it is committed configuration, so no variable carries
it. The record and its rules are `RunnerOrder` in
[`@hobo/ci-core`](../../../ci/core/RUNNER-ORDER.md); `RunnerOrderDocumentSchema` describes the
block for the editor schema and fails the project parse on a broken order
with the parser's own sentence. `parseCiRunnerOrder` applies that same schema,
so null fields and zero limits or sizes cannot bypass the editor contract.

```json
{
  "runnerOrder": {
    "steps": [
      { "key": "fleet" },
      { "key": "machine" },
      { "key": "github", "minutesLimitPercent": 80 },
      { "key": "depot", "spendLimitUsd": 100 },
      { "key": "github" }
    ],
    "autoSizeVcpus": 4
  }
}
```

`parseCiRunnerOrder(json)` reads the block: the committed order, or the
default (`fleet`, `machine`, `github`) when the file has none. Invalid JSON,
a project document that is not a JSON object, or a broken block returns
`source: "invalid"`, `order: undefined` and a `problem`; there is no default
order to walk by mistake. `hobo ci route` refuses that result. With a valid
order it walks the order for one job and shows every step passed over. Nothing
in the relay reads `runnerOrder` yet.

### Moving workflow jobs to the fleet

`planWorkflow(file, source)` reads one workflow file and gives every job a
verdict: `ready` (its `runs-on` is a single GitHub-hosted Linux x64 label),
`routed` (already a fleet label) or `skipped` with one of
`WORKFLOW_SKIP_REASONS`. `applyWorkflowPlan(file, source, jobs)` rewrites the
`runs-on` of the ready jobs named, by splicing the value's own bytes: comments,
quoting, line endings and anchors elsewhere in the file are untouched, the old
label is kept as a trailing comment, and applying twice changes nothing. A job
whose `runs-on` cannot be changed alone (it sits behind a YAML anchor) is
refused rather than changed in two places; a merged `runs-on` is skipped.
Multiline `run` blocks count for package-install warnings, and passing the
whole `secrets` context marks a job deploy-like. Deploy checks read effective
YAML merge keys too: merged environments, inherited secrets, write permissions
and secret-bearing workflow environment values cannot make a job look ready.
Jobs that route others directly, through a matrix, or through reusable-workflow
inputs stay put.
Applying also reads the result back and returns the original unless selected
jobs are routed and every unselected job plan is unchanged. Both are pure;
`hobo ci init` is the command over them
([CLI](../../../../../apps/cli/CI.md#move-workflow-jobs-to-the-fleet)).

## Connect a repository

Use `createCiRelayClient` from `@hobo/ci-gh-actions/client` or the root SDK. Its
HTTPS client sends generated protobuf JSON, parses generated responses, refuses
redirects and keeps bearer tokens out of errors. The control API uses the current
policy revision as an ETag; writes require `If-Match` and return `409` on conflict.

```ts
import { createCiRelayClient } from '@hobo/ci-gh-actions/client';

const credentials = ownerSession.credentials(projectDirectory);
const ci = createCiRelayClient({
  origin: 'https://ci.example.test',
  accountToken: async () =>
    (await credentials.resolve('owner://HOBO_CI_ACCOUNT_TOKEN', 'hobo-ci-account')).token,
});
const setup = await ci.prepareRepository({
  repository: 'example/private-repository',
  trustedRepositoryAcknowledged: true,
  allowedRefs: ['refs/heads/main', 'refs/heads/feat/hobo-ci-production'],
});
const pending = await ci.applySetup(setup.id);
console.log(pending.result?.pullRequestUrl);
// After that PR passes the repository's normal merge policy:
const current = await ci.getPolicy();
await ci.connectSetup(setup.id, { revision: current.revision });
```

The server discovers the repository ID and default branch. It selects the sole
bound installation automatically; accounts with multiple installations select
one returned by `getInstallations()`. Omitted branch allowlists default to the
repository's default branch. Explicit allowlists can include the branch under test.
Create an account policy before preparing a repository.

Preparation verifies the App, installation permissions, installation/repository
association, repository ID and App bot identity. The reviewed plan contains only
the shipped host workflow and bootstrap source. Applying creates a deterministic
setup branch and PR; it does not bypass default-branch protection. GitHub's normal
review policy controls merging. Retrying an uncertain setup discovers the same
branch/PR rather than blindly duplicating it. A reused branch with extra changes
is refused.

Connection verifies the merged bytes and pins a dedicated locked, administrator-
enforced bridge branch. It verifies the pin and protection again before committing
the account connection. Automatic setup installs `.hobo-ci/bootstrap.mts`, which
works even when the customer repository declares CommonJS. The relay origin is
rendered into the reviewed host workflow, so a repository variable is not required.
Clients refer to a server-owned setup operation ID for apply/connect; they cannot
submit replacement bootstrap files. Setup state survives journal rebuild/restart,
and a late apply result cannot regress a ready connection to pending.

## Account routing and operations

| Method | Account endpoint | Required scope |
| --- | --- | --- |
| GET | `/ci/accounts/self/policy` | `policy:read` |
| GET | `/ci/accounts/self/runtime` | `policy:read` |
| PUT | `/ci/accounts/self/policy` | `policy:write` plus current revision |
| PUT | `/ci/accounts/self/providers` | `policy:write` plus current revision |
| GET | `/ci/accounts/self/installations` | `policy:read` |
| POST | `/ci/accounts/self/repositories/prepare` | `repositories:write` |
| GET | `/ci/accounts/self/repositories/{operation}` | `policy:read` |
| POST | `/ci/accounts/self/repositories/{operation}/apply` | `repositories:write` |
| POST | `/ci/accounts/self/repositories/{operation}/connect` | `repositories:write` plus current revision |
| GET | `/ci/accounts/self/leases` or `/leases/{id}` | `policy:read` |
| POST | `/ci/accounts/self/leases/{id}/reconcile` | `operations:write` |

The last endpoint accepts generated `ReconcileRequest` JSON containing a verified
`hostRunId`. It still checks the host's identity, protected source, provider label,
completion and runner cleanup. It cannot force-release running or ambiguous work.
Lease/event lists return at most 100 account records. Account IDs are taken from
authentication, and foreign repository/lease access fails before provider mutation.
On Vercel, the runtime endpoint returns the Sandbox enablement flag, loaded
allowed-domain patterns, and deployment ID for the process serving the request.
It does not report credentials, URLs, or settings of an individual runner.

Use `putDesiredPolicy` to change account policy and `putProvider` to update a provisioned offer. Publish observed usage through the observation API. Configuration and its audit event commit
atomically in the lease journal. Read models, setup records and policy can be rebuilt.
Changing/removing an active provider identity or repository bridge pin is refused;
drain the existing hosts before rotating those identities. A connection revoked
while webhook REST validation is awaiting cannot admit new demand under its old
binding.

By default, `min-cost` selects the lowest complete projected paid charge. Explicit
`maximize-credits` prefers offers that consume measured free allocation before
comparing paid remainders. A partial free balance can leave a paid remainder more
expensive than a fully paid host. Pricing
and allocation evidence must cover the entire reserved host duration, including
any extra Sandbox proxy VM duration. The relay
reserves worst-case runtime plus startup, checks account/provider budgets and concurrency, and rechecks delayed
launches. Original Actions jobs and portable native pipelines share the ledger.
Prices use integer USD microdollars; allocations use normalized runner minutes.
The relay reprices held offers with their pinned attempt and queue context, retaining
other payer measurements for all-of constraints. This preflight checks feasibility;
the durable store must still claim the financial hold and revalidate strict native
liability proof before dispatch. A feasible plan cannot authorize provider effects.

The isolated-worker daemon accepts `HOBO_CI_TRUSTED_BUDGET_ADAPTER` as an
operator-controlled absolute path to a local `.js` or `.mjs` module. This is
trusted host code, never a repository or job setting. Its exported
`createCiWorkerBudgetAdapter({ kind })` returns `{ kind, options, close? }`,
where `kind` is the daemon store (`sqlite`) and `options` is the `@hobo/ci-core`
shared-budget options object. The options must provide the same durable Broker
authority used by hosting, with synchronous hooks (an asynchronous authority is
refused), and a trusted quote publisher that binds the full provider account,
price and execution plan. The parent authority must use a separate database
file from the worker journal.

Strict policies additionally require a provider-native liability verifier;
credit allocations, settlement and unused holds require their respective trusted
coverage, final-usage and cancelled-before-claim verifiers. Missing proof refuses
the effect or keeps the hold. The daemon validates the adapter through the common
hook factory, redacts adapter errors, and closes it during shutdown or failed
startup. With no adapter, common-policy admission remains fail-closed. Supplying
an adapter is an operator integration and does not certify provider billing.

Allocation snapshots are trusted platform/provider inputs, not discovered vendor
entitlements. `Offer.freeMinutes` is remaining free allocation at `observedAt`;
`Offer.spentMicros` is the trusted usage total at that watermark.
`Account.spentMicros` uses the same semantics when `usageObservedAt` is supplied.
Local completion at the same timestamp remains conservatively counted until a
strictly newer observation covers it. Settlement records actual
usage completion separately from late reconciliation, preventing double charging
when a refreshed snapshot already includes that work. Snapshots cannot move
backward or place account usage in the future. Expired price/allocation evidence
refuses admission until refreshed; unknown balances are never assumed free.

A configuration update may raise `bootstrapFixedMicros` at the existing
provider observation. Lowering that estimate or changing a native rate,
allowance, spend, source or expiry requires a newer provider observation.
The relay compares observation and coverage timestamps at their supplied
precision, including fractional seconds.

For a Vercel Sandbox offer with `freeMinutes` zero and no `sandboxAllowance`,
an account token with `observations:write` may call `reattestRate` to extend
only the expiry of the existing rate evidence. The publisher must first check
the complete current pricing and estimate every billed component against the
offer's `sourceUrl`. Pass the offer ID, source URL, check time and new expiry,
along with the current configuration revision. The check time must be at most
five minutes old and the new expiry at most 24 hours after it. The operation
records the publisher's assertion in the audit log; the relay does not fetch or
verify vendor prices. It preserves the usage watermark, spend, rate card and
all budget settings. An offer with any free entitlement requires a fresh
complete allocation observation instead. Expired evidence continues to refuse
admission until a trusted publisher refreshes it. The estimate is not a hard
cap on the provider invoice, and a shared vendor credit is not an exclusive
free allocation.

The publisher must supply complete snapshots and normalized prices for all billed
components. Provider-native spending controls remain the external billing ceiling.
Admission budgets do not migrate or terminate a running GitHub job mid-step.

## The relay's fleet

The relay mesh is gone. Box workers are enrolled `DEVICE` members
of the fleet `hobo` in [`@hobo/fleet-core`](../../../fleet/core/README.md): each composes the
fleet agent (`@hobo/fleet-agent`) with roles `DISPATCHER` and `EXECUTOR`, its
memory, storage and host-health admission are its `CapacitySource`, and the
GitHub job poller is its `github-actions-job` `WorkSource`
(`src/fleet-work/`). The box reads its authority, fleet, tenant and region from
the `fleet` block of `.hobo/ci.json` (`readBoxMemberSettings`); its environment
carries only two file paths, `HOBO_FLEET_HOME` and
`HOBO_FLEET_BOOTSTRAP_TOKEN_FILE` (ADR-0181 R2). A developer machine is an
enrolled `PERSONAL` executor running `hobo fleet run`; the local runner
controller is deleted (see [`LOCAL-DEVELOPMENT.md`](LOCAL-DEVELOPMENT.md)).

Fleet demand and start-fence messages use the shared execution-key schema:
`workflowJob` identifies a GitHub job and `pipelineExecution` identifies a
pipeline execution. The relay and worker validate those same fields at their
respective boundaries.

**See the fleet.** A relay composed with a fleet reads it through
`@hobo/fleet-core/client`; it never writes it:

| Where | How |
|---|---|
| HTTP | `GET /ci/fleet/members` on the relay, with an account credential holding `policy:read` |
| MCP | `list_fleet_members` (and the `hobo-ci://fleet/members` resource), `get_fleet_view`, `get_fleet_verdict` |
| CLI | `hobo fleet status` (`hobo ci status` shows the same table) |

A relay that reads no fleet (the hosted relay on Vercel) answers the HTTP read
with 503 and the MCP tools with `configured: false`, not an error. Routing
stays with the routing slip (ADR-0181): `routing-slip-decision.ts` evaluates
it, and a member that is only busy with its own jobs is never refused (R4).

The relay mesh's fleet-state repository variable is no longer in the committed
`runnerRouting.retiredVariables`, but the slip leader still deletes it at each
start: `ALWAYS_RETIRED_VARIABLES` in `variable-retirement.ts` adds it to every
retirement pass, so a repository that still holds the variable loses it
without anyone listing it again.

### Routing list

These names chose where work ran before routing was committed in
`.hobo/ci.json`; nothing may read them again, and
`scripts/test/routing-name-guard.test.ts` fails on any read. Exhaustively:
`HOBO_CI_ROUTE`, `HOBO_CI_ROUTE_MAX_WAIT_SECONDS`,
`HOBO_CI_ROUTE_MAX_QUEUED`, `HOBO_CI_TRUNK_RUNNER`, `HOBO_CI_LOCAL_RUNNER`
(the repository variable),
`HOBO_CI_INCLUDE_OWN_RUN`, `HOBO_CI_ATTESTED`, `HOBO_CI_FLEET_ROUTES`,
`HOBO_CI_FLEET_VERDICT_*`, `HOBO_CI_FLEET_REPORTER_ID`,
`HOBO_CI_FLEET_EXTERNAL_POOLS_JSON`, `HOBO_CI_FLEET_REPORTERS_JSON`,
`HOBO_CI_FLEET_CAPACITY_VOLATILITY_MB`, `HOBO_CI_TRUNK_HEADROOM_FLEET_DEFER_MS`,
`HOBO_CI_WORKER_SLOTS`, `HOBO_CI_WORKER_TRUNK_SLOTS`,
`HOBO_CI_WORKER_TRUNK_LEND`, `HOBO_CI_WORKER_PR_CAP_WITH_TRUNK`,
`HOBO_CI_WORKER_MERGE_GROUP_LEASES`, `HOBO_CI_JOB_ADMISSION`,
`MAIN_WORKSPACE_PARALLEL_CAP`, `HOBO_CI_BOX_RUNNER` (now
`runnerRouting.boxRunner` and `runnerRouting.labels.box`),
`HOBO_CI_MAIN_REUSE_MERGE_QUEUE` (now `runnerRouting.mainGate.reuseMergeQueue`),
and the pool label and providers carried by `HOBO_CI_CONFIG`/`HOBO_CI_CONFIG_JSON`
(the daemon takes labels and providers from `.hobo/ci.json` instead; those two
keep only what is not routing).

Not routing: `HOBO_CI_RELAY_URL` names a relay and is written as a literal by
onboarding; `HOBO_CI_MERGE_QUEUE_BRANCH` names a branch, not a runner. The
shared Turborepo cache's address (formerly the repository variable
`HOBO_CI_TURBO_API`) is committed as `turboCache.api` in `.hobo/ci.json`, which
`.github/actions/turbo-cache` reads from the checkout inside its step.

## Tracing

The box worker exports OpenTelemetry traces when `OTEL_EXPORTER_OTLP_ENDPOINT` or
`HOBO_CI_TRACE_FILE` is set: one span for each GitHub call that changes something and one for each
structured log event, grouped by workflow run. `createRelayTrace`, `traceGithubTransport` and
`relayTraceSinkFromEnv` are exported for other hosts of the relay. See
[Tracing in the runner queue runbook](../../../ci/core/RUNNER-QUEUE.md) for the settings, the span list and how
to tell who cancelled a run.

## Supported runner hosts

The isolated box daemon requires a valid `runnerRouting` block in the checkout’s
`.hobo/ci.json`. Startup fails when the file or the block is missing.

| Provider | Host selected by the relay |
| --- | --- |
| GitHub | Configured GitHub-hosted Linux x64 label |
| Blacksmith | Account-connected Blacksmith Linux x64 label |
| Depot | Account-connected Depot Linux x64 label |
| WarpBuild | Account-connected WarpBuild Linux x64 label |
| Kubernetes | Operator-owned isolated, disposable Linux x64 host runner label |

These are implementations of the reviewed companion-workflow/JIT host protocol.
They do not assume undocumented vendor APIs accept GitHub credentials. Each provider
must be connected to GitHub with its supported label and supply accurate budget
inputs. A Kubernetes host is a disposable runner machine, not a nested privileged
Docker socket exposed by the relay. The relay image itself executes no customer jobs.

Provider connection requirements apply independently of HoBo. Blacksmith,
Depot GitHub Actions runners and WarpBuild require organization-owned repositories;
they cannot run a personal-account repository merely by adding an offer to HoBo.
See the [Blacksmith quickstart](https://docs.blacksmith.sh/introduction/quickstart),
[Depot runner overview](https://depot.dev/docs/github-actions/overview) and
[WarpBuild migration guide](https://www.warpbuild.com/migrate/github-hosted-to-warpbuild).
The Vercel relay currently enables only the isolated Sandbox host and refuses this
companion-workflow bridge. The bridge hosts listed here are supported by the
separate trusted-repository relay, not live provider connections on Vercel.

The workflow bridge requires a private repository with a repository-wide trusted
execution boundary. Private visibility alone does not establish this boundary:
everyone who can start a workflow or submit a fork pull request that can execute
with `runs-on: hobo` must be trusted with the host environment and its credentials.
GitHub matches labels, not a requested job ID; refusing provisioning for an event
does not prevent another queued matching job from claiming an already registered
runner. The host and nested runner share a provider machine, so the bridge cannot
isolate untrusted workloads. See [GitHub's self-hosted runner security guidance](https://docs.github.com/en/actions/reference/security/secure-use#hardening-for-self-hosted-runners).

Event/ref allowlists and `ci.attempts` constrain the original demand admitted to
request a host. They do not constrain the actual matching job GitHub assigns to
that shared-label runner. The reservation covers account and host liability.
Use an independently verified isolated execution target when actual-job, ref,
or attempt isolation is required.

Public repositories and PR provisioning are refused, even when public repository
acknowledgment is set. Drain registered runners before changing a private repository
to public: GitHub visibility changes cannot be made atomic with a relay admission
check.

OIDC audience, repository, run attempt, workflow path/SHA, App bot actor, provider
label and lease title are verified before JIT registration. JIT is single use.
Before dispatch the relay checks that the selected offer still has the expiry
instant recorded on the lease. A newly published expiry cancels the unused hold
and requeues the job for current pricing. Equivalent timezone or fractional-second
spellings keep the original hold.
Bootstrap checks the official runner archive checksum, filters inherited credentials
and context, and waits for all executable descendants to stop after cancellation.
Settlement waits for verified outer-host completion and runner cleanup and includes
startup, idle and cleanup time. Actual runner attribution requeues displaced demand
without duplicate charging. Recovery paginates host discovery; ambiguous results
or exhausted discovery windows retain reservations for authenticated reconciliation.

## HoBo's runner fleet through HoBo CD

HoBo's own runner hosts (box workers, enrolled fleet devices and developer devices on `hobo`,
`hobo-trunk` and `hobo-local-host`) are Camps of the `hobo-ci-runners` Yard,
and the worker image is Freight that `@hobo/cd-core` discovers by polling GHCR.
`src/runner-fleet-delivery.ts` builds the records from the declared hosts:
`parseRunnerHosts`, `runnerFleetTopology` (one Camp per host),
`runnerFleetDelivery` (Camp set `hobo-ci-runner-fleet`, the OCI source, a
pilot-first Placement and a `PROGRESSIVE_PER_GROUP` fan-out with a failure
budget and quorum) and `runnerFleetCampObservations` (fleet member observations as
Camp inventory conditions and claims). Apply them with
`hobo deploy pipeline apply --file packages/internal/providers/ci/gh-actions/deploy/runner-fleet/hobo.delivery.ts`;
each host runs `hobo deploy agent run` beside its controller. Job routing is
unchanged. What is declared, how a host enrolls and what is still refused are
in [`deploy/runner-fleet/README.md`](deploy/runner-fleet/README.md).

### Runner-host realizer

`src/runner-host-realizer.ts` is what moves one runner host to a new
controller image. It is a typed `ResourceResolver` (`@hobo/core`, product
`hobo-ci.runner-host/v1`, provider `hobo-ci`) that `hobo deploy agent run`
calls on the host itself. No shell script and no new exec: it acts only
through a controller port and a job port the host wires.

| Port | Methods | Where they come from |
|---|---|---|
| `containers` (a controller container) | `list`, `inspectImage`, `create`, `start`, `stop`, `remove`, `isRunning`, `pull` | the isolated worker's `DockerDriver` plus the deps-image `pull` |
| `process` (a controller process, in place of `containers`) | `stage`, `status`, `run` | the worker daemon's supervisor through its control files, `createControllerProcessPort` (below) |
| `jobs` | `leases`, `runners`, `observation`, `pauseAdmission`, `resumeAdmission` | the worker's lease store (`ACTIVE_STATES`, `runnerCustody`), GitHub runner presence, the host's fleet `Observation`, the worker's admission gate; across the process boundary, `createWorkerHostJobs` (below) |

A host missing any of them is refused with `RESOLVER_PRODUCT_UNSUPPORTED`
and `runner-host-interface-missing: this host has no <port.method>, ...`
before anything is touched (`runnerHostInterfaceGaps` lists them).

The desired state is `{ hostId, image: <repo>@sha256:<hex>, config?,
drainDeadlineMs? }`; `runnerHostResolveRequest({ campId, image,
credentialRef })` builds it for a `hobo-ci-runners/<host id>` Camp and refuses
any other Camp. A tag is refused: the realizer is idempotent by digest. The
controller container is named `hoboci-runner-controller-<hex>`, so the
running digest is read back from the host. `credentialRef` names the registry
read credential the host's engine already holds; the realizer never resolves
it and it appears in no output or refusal.

What a pass does:

1. **Observe.** A host already serving the target digest, observed, is a
   `noop`: no pull, no drain.
2. **Pull** the target by digest and inspect it. A failed pull refuses
   (`runner-host-pull-failed`) before admission is touched.
3. **Drain.** Close admission, wait until no active lease of this host and no
   busy runner remains, up to `drainDeadlineMs` (default two hours, the box
   worker's drain). At the deadline admission reopens and the pass refuses
   (`runner-host-drain-deadline`) with the controller unchanged. No job is
   ever picked up, stopped or cancelled.
4. **Swap.** Stop and remove the old controller, create and start the new one,
   reopen admission.
5. **Verify** by observation within five minutes: the controller running at
   the target, a fresh healthy fleet observation from this host dated after the
   swap (or carrying the target digest), and for a local runner one online
   registered runner. Only then is `create`/`update` reported (I5).
6. **Roll back** on a failed swap or verification: restore the previous digest
   and refuse with `runner-host-verify-failed` (CD records the rollback as a
   Delta). If the new controller already holds a job it is left serving and
   the pass refuses instead; a later pass re-verifies. The previous digest is
   relaunched with the image and config this agent last launched it with; if
   this agent never launched it (agent restarted, controller started by
   hand) the driver cannot read a spec back, so it uses this release's
   repository and config and the refusal says which. If that relaunch fails
   the pass refuses `runner-host-rollback-failed ... the host has no
   controller`.

Admission is closed only inside one helper that reopens it on every exit:
a drain deadline, a port error mid-drain, a failed swap or a failed rollback
all leave admission open.

`read` reports the controller digest, `inFlightJobs`, `busyRunners`,
`onlineRunners`, `freeSlots` (retained fields: they change with load and are
never drift), a typed `serving` flag and the claims `platform` and `capacity`
from the advert. `runnerHostCampReport(outcome, now)` derives `healthy` from
`serving` (never from diagnostic text) and turns an outcome into the
`ResourceObservation` and `CampClaimRecord` JSON a CD reconcile observation
carries. Traffic routing: none (`RUNNER_HOST_TRAFFIC_ROUTING_PROFILE`, kind
`other`, every offering declared absent): jobs are routed by the relay.

The report's claims also carry the host's health (`RUNNER_HOST_HEALTH_CLAIMS`:
`hobo.ci/observation` fresh/expired/missing, `hobo.ci/observation-valid-until`,
`hobo.ci/runner-host-ready`, and the served-label claims while the advert is
fresh); `runnerHostAbsentReport` is the report for a host with no controller.
The Station reads them back with `runnerHostHealthConditions(claims, now)`:
health-source REACHABLE / LEASED / READY conditions at its own clock, the
same table as the fleet board (`deploy/runner-fleet/README.md`).

**Registration.** `hobo deploy agent run` registers this realizer when
`HOBO_CD_RUNNER_HOST` names the host's agent config
(`deploy/runner-fleet/agent.runner-host.json.example`); `hobo` imports it from
the light `@hobo/ci-gh-actions/runner-host` entry, which also carries the
fleet's Rail (`runnerFleetRail`) and `createCliDockerDriver`, whose `pull`
(`docker pull <ref>`, option-shaped references refused) completes the
container port.

**Job ports from the worker's data directory.** The agent and the box worker
are separate processes; they meet in the directory of the worker's journal
(`HOBO_CI_WORKER_DB`, or the agent config's `worker.database`), which the
controller container mounts from the host. `createWorkerHostJobs` reads it:
`leases` opens the journal read-only (the worker stays its only writer),
`observation` reads `fleet-observation.json`, which the worker rewrites with
its fleet `Observation` (`writeWorkerObservation`), and
`pauseAdmission` / `resumeAdmission` place and remove the `admission-paused`
marker. While the marker exists the worker's tick runs with `admit: false`
(running jobs are untouched) and it advertises itself unhealthy. JIT hosts
(`box-worker`, `fleet-device`) answer `runners` with no standing registrations:
each job's runner is counted through its lease. A `developer-device` (its state
directory is the data directory: agent config `worker.directory`) answers
`runners` from `runner-presence.json`, which its controller rewrites with
its registered runner's GitHub presence (`GET .../actions/runners/{id}`
with its own `gh` credential) and the time it read it
(`createLocalRunnerPresenceReporter`; the session observer's rewrite runs in
the background, and `settled()` resolves once it has written). Busy is also what the machine sees
itself (a job's worker log), so a job is never missed while GitHub cannot be
asked; online is only what GitHub said, and a missing, corrupt or stale
(over two minutes) report answers no runner. A local runner honours the
`admission-paused` marker too: it registers no runner while it exists, gives
up a waiting runner that has no job, and reports `paused`.

**A controller that runs as a process.** Today's box worker and local
runner are processes, so the agent config's `controller: {mode: "process",
releases}` swaps the controller through the worker daemon's supervisor
instead of the container engine (`src/runner-controller-process.ts`). A
release is a single-file Node entry identified by the sha256 digest of its
bytes. In the data directory:

| File | Written by | What it is |
|---|---|---|
| `controller-releases/<hex>.mjs` | the agent | a release staged by digest; `stage(<ref>@sha256:<hex>)` fetches it from `releases` (an absolute directory or an `https://` base URL with no credentials, `releaseFetchFrom`) and keeps it only when its bytes hash to the digest (`runner-host-stage-failed` otherwise) |
| `controller-desired.json` | the agent | `{generation, digest \| null, requestedAtMs}`: the release to run, or none; each request is one generation above any before it |
| `controller-status.json` | the supervisor | `{generation, digest, state, pid, startedAtMs, reason}`, state `starting`, `running`, `stopping`, `stopped`, `exited` or `failed` |

The supervisor (`scripts/controller-supervisor.mts`,
`createControllerSupervisor`) acts on a new generation: it stops the old
child (SIGTERM, which the worker drains on, then SIGKILL a minute after the
worker's drain deadline: `controllerStopPolicy` starts the child with
`HOBO_CI_WORKER_STOP_MODE` drain and `HOBO_CI_WORKER_DRAIN_TIMEOUT_MS` two
hours unless set, as `deploy/restart-worker.sh` does, so stopping the
supervisor on a host restart drains like a graceful restart; give its
service a `TimeoutStopSec` above that deadline),
hashes the staged release again and starts it as `node <release> ...args`,
never through a shell, with `HOBO_CI_CONTROLLER_DIGEST` set; a release that
no longer hashes to its digest is never started (`failed`). A child that
exits on its own is restarted, up to three times in ten minutes, then
`failed`. The worker reports its controller digest in its observation
(as its agent version), and in process mode verification requires the
observation to name the target digest, so one the old worker left behind is
never taken for the new one's. The controller is running only once the status has caught up
with the generation the agent asked for. A swap is: stage, drain, ask for
none and observe `stopped`, ask for the target, verify (status running at
the target, a fresh healthy advert at the target digest, for a local runner
an online runner), and on a failed verify ask for the previous digest again
(still staged, verified again). If the supervisor has not reported the old
child stopped when the agent's wait ends (its stop deadline can be longer),
the agent asks for the old release again before it refuses
`runner-host-retire-unobserved`, so the host is not left with no controller
once the supervisor finishes. Container settings (`config.command`, `env`,
`volumes`, `memoryMb`, `runAsUser`) do not apply to a process and are
refused `runner-host-config-unsupported`.

**Releases.** `pnpm --filter @hobo/ci-gh-actions release:build -- --out
<dir> --version <image release tag> --base-url https://<host>/<path>/`
(`scripts/build-controller-release.mts`) bundles the box worker daemon
(`scripts/isolated-worker-daemon-main.mts`, artifact
`hobo-ci-worker-release`) with esbuild into one self-contained
`<hex>.mjs` (only `node:` imports remain; the entry guards of the
other modules it inlines are dead), and adds it to
`index.<artifact>.json`, the `{version, url, digest}` list an HTTP_INDEX
Freight subscription reads. A release has no checkout around it, so what an
entry would derive from its own place must be given
(`releaseEntryPath`): `HOBO_CI_DEPS_ROOT` for the box worker, else it
refuses to start. `test/controller-release.test.ts` builds the real entry and
checks that a release file never guesses a path from its own place.

**Release identity.** A release's digest is the sha256 of its bytes; the
worker image's is its OCI manifest digest, and the two never match. So a
process host never runs the image reference: `runnerFleetDelivery({
releaseIndexBase })` adds an HTTP_INDEX subscription per release to the
fleet's Freight source, assembled `SAME_VERSION` with the image (the release
build is given the image's release tag as its version), and
`runnerHostRealizationParameters(freight artifacts)` maps one Freight to the
runner-host row: `image` (container hosts), `workerRelease` (box workers and
fleet devices in process mode) and `localRunnerRelease` (developer devices),
each `<artifact>@sha256:<hex>`. The agent reads the parameter its host runs
(`runnerHostReferenceParameter`); a process host whose Set has no release
reports `runner-host-release-unresolved`.

Start the supervisor in place of the daemon: `HOBO_CI_WORKER_DB=<journal>
HOBO_CI_CONTROLLER_RELEASE=<first release file> node
scripts/controller-supervisor.mts`. The first release is hashed, staged and
requested once; after that the agent's requests decide.

#### Runbook

- **A pass refuses `runner-host-drain-deadline`.** A job outlived the drain
  deadline. Nothing changed and admission is open; the next pass retries. To
  move sooner, wait for the job or raise `drainDeadlineMs` on the Set; never
  cancel the job to make room.
- **`runner-host-verify-failed ... restored`.** The new image did not come up
  serving; the host is back on the previous digest. The failed container was
  created with `--rm`, so its logs went with it: reproduce on the pilot host
  and read the refusal's gap list (which observation was missing).
- **`runner-host-rollback-failed`.** The new image failed and the previous
  one could not be relaunched; the host has no controller but admission is
  open. Start the previous image by hand (the refusal names the digest and
  which spec was used) or run a later pass to a known-good digest.
- **`... left serving rather than stopped`.** The new controller took a job
  before verification failed. It is serving; the next pass re-verifies and,
  if still failing, rolls back once the job is done.
- **`runner-host-ambiguous`.** Two controllers are running. Stop the one
  holding no jobs by hand (`docker ps --filter name=hoboci-runner-controller-`);
  the realizer never guesses.
- **`runner-host-interface-missing`.** The agent has no source for a port:
  fix the composition, not the host.
- **`runner-host-retire-unobserved`** in process mode. The supervisor was
  still stopping the old child when the agent stopped waiting; the agent
  asked for that release again, so the supervisor restarts it once the stop
  completes. Admission is open; the next pass retries.
- **`runner-host-release-unresolved`.** A process host's Set has no release
  for its kind: publish releases (`release:build`) and set the delivery
  module's `releaseIndexBase` so the Freight carries them.
- **`runner-host-stage-failed`.** The release could not be fetched from
  `controller.releases`, or its bytes did not hash to the digest; nothing was
  staged and the host keeps its controller. Publish the release under
  `<hex>.mjs` and let the next pass retry.
- **The supervisor reports `failed`.** `controller-status.json` says why: a
  release that no longer verifies, or a child that kept exiting. The agent's
  next request (a new generation) starts it again.
- **A pass waits on a closed admission.** `admission-paused` beside the
  worker's journal is the agent's drain marker; the agent removes it on every
  exit. If an agent was killed mid-pass, remove the file to reopen admission.
- **Live lane.** `HOBO_CI_RUNNER_HOST_LIVE_DOCKER=1 pnpm vitest run
  test/runner-host-realizer.test.ts` observes a real Docker engine read-only;
  it is skipped (and says so) otherwise.

## Portable pipelines

`createActionsBackend({workspace})` executes the common parsed pipeline in a bound
runner/act workspace; Dagger and Cloudflare implement the same portable command and
artifact contract. `@hobo/ci-core/scheduler` supplies account-bound allocation admission
for those contexts. Workers use `@hobo/ci-core/execution`; the Node journal stays outside
the Worker bundle. See [shared CI SDK](../../../ci/core/README.md).

Validation includes TypeScript, generated protobuf/CUE fixtures, HTTP/App/provider
Pacts, real process lifecycle tests, connected act acceptance, deployment conformance
and an actual nonroot container lifecycle. Live GitHub assignment and vendor
provisioning remain separate release evidence; failed permissions or missing JIT
must never be reported as a successful runner test.

The deps-image scope test also checks that pull-request jobs wait for successful
runner routing; main's deps-image check remains part of the workspace plan.

The bound Actions/act command adapter delegates to the shared Node workspace
backend in `@hobo/ci-core/workspace-backend`. The Azure Pipelines sibling
[`@hobo/ci-ado`](../ado/README.md) uses that same execution implementation;
GitHub relay, runner authorization and account routing remain in this package.

## Relay cache store

`@hobo/ci-gh-actions/relay-cache` is the hosted relay's store without a
database, phase 4a: everything
the hosted relay needs from its store (`HostedRelayStore`, `HostedInboxStore`,
the read paths of `HostedControlStore`, `IsolatedWorkerStore`, the MCP
`RelayMcpStore`, and `@hobo/relay`'s sandbox lease and proxy-quota paths),
kept as short-lived state behind `EphemeralStatePort` from `@hobo/core`. Since
phase 4b it is the hosted relay's store: `@hobo/relay`'s stateless
composition builds it ([The stateless relay](../../../../../apps/relay/README.md#the-stateless-relay)).
`PostgresCiStore`, which it replaced, was removed in phase 7.

```ts
import { createMemoryEphemeralState } from "@hobo/data-kv";
import { RelayCacheStore, staticRelayConfig } from "@hobo/ci-gh-actions/relay-cache";

const store = new RelayCacheStore({
  state: createMemoryEphemeralState(), // Upstash REST or Valkey in a deployment
  config: staticRelayConfig(snapshotFromConfigService), // read-only
  environment: "production", // keys are under hobo-ci:production:
  intake, // where verified deliveries go (the hosted relay's intake queue)
  proxyTokenKey, // from the config service; sandbox proxy paths refuse without it
  onLeaseChange, // after every lease write: the hosted relay schedules lease steps
});
```

**What the host is told.** `onLeaseChange({ lease, type, at, previousState })`
runs after every lease record the store writes (`previousState` is absent for a
new record); the hosted relay starts a lease-step chain from it. A hook that
throws is reported (`hobo_ci_relay_lease_hook_failed`), never propagated: the
write has happened.

**One write, no read before it.** The store remembers the lease records this
instance wrote last (bounded); the next write of the same lease (a launch is a
run of transitions) compares-and-sets against that version without reading
first. If another instance wrote in between, the compare-and-set fails and the
write is decided again on a fresh read; a remembered record is never served to
a plain read.

**No partition lock.** Every write is a compare-and-set on one key, and each
keeps the expected-state checks the lease stores make. A lost race re-reads
and re-decides (`casRetries()` counts them).

**Deterministic lease ids.** `relayLeaseId` is a UUIDv5, under
`RELAY_LEASE_NAMESPACE`, of `repositoryId:jobId:runAttempt`, with `:g<n>`
appended for requeue generation `n > 0`. A job whose lease was cancelled,
aborted or settled with unmet demand is re-admitted under the next
generation. Names are unchanged: runner and sandbox `hobo-<id>`, proxy sandbox
`hobo-proxy-<id>`, bridge run title `HoBo lease <id>`. Concurrent reservers of
one job derive the same id, so `putIfAbsent` on the lease key admits exactly
one.

**Intent timestamps.** A transition whose event is `ci.DispatchRequested`,
`ci.RunnerClaimed` or `ci.SandboxCreated` records `{kind, at}` on the lease
record; `latestLeaseIntents` reads them back, so the tick's crash recovery
(`hosted-runtime.ts`) needs no journal.

**Queue deadline.** Pinned from the earliest of when the relay first saw the
job and, where the caller passes it (`queue` and `reserve` take an optional
`githubCreatedAt`; rebuild always has it), GitHub's `created_at`. `HostedRelay`
passes the job's REST `created_at` to `queue` and, from the pickup metadata the
webhook recorded, to `reserve`.

**Budgets without history.** Routing counts every account's in-flight holds
from the in-flight indexes plus the spend a `ProviderUsagePort` reports
(`NO_PROVIDER_USAGE`: no provider usage API is bound in the repository yet, so
exposure is configured spend plus holds); finished leases count nothing.
An index the cache lost comes back with `holdsKnown: false`, and priced offers
(a per-minute price, or any Sandbox offer) stay paused until the rebuild pass
calls `markHoldsKnown`. Each provider entitlement belongs to one configured
account and offer. The relay counts native payer holds across the in-flight
indexes and uses compare-and-set on the owning account's index to reserve.
GitHub runner names and bridge titles identify a job but supply no native payer
evidence. A reconstructed lease from either source stays uncertain and blocks
that account's admission while the liability is unresolved. Sandbox discovery
identifies the Vercel billing team. Recovery reserves the full Sandbox charge
when the matching rate card covers the job, including its proxy VM.
Broker budget-policy accounts require the shared financial authority.

**Sandbox proxy token.** Derived, not stored: 16 bytes of lease id then the
first 16 bytes of HMAC-SHA256 of the lease id under `proxyTokenKey`
(43 base64url characters, the shape the quota endpoint accepts).
`configureSandboxProxy` accepts only the digest of that token;
`authenticateSandboxProxy` takes the raw token, reads the lease id from it and
checks the MAC. Caps are atomic counters with the sandbox's lifetime as TTL.

**Rebuild pass.** `rebuildInflight(store, discovery, github, at)` restores the
holds of every account `accountsAwaitingRebuild()` names (its in-flight index is
missing or was recreated without a rebuild; one read when none is): for each of
the account's connections it lists the queued and in-progress workflow runs
(one page each), their jobs, and runs `rebuildLease` for every live job HoBo
serves; an account whose listings all answered is marked holds-known. The
hosted relay runs it on each repair tick. A rebuilt Sandbox lease also names
its proxy VM (`hobo-proxy-<id>`), so cleanup finds it.

**An uncertain lease whose job is running is adopted.** The hosted runtime does
not stop an `uncertain` isolated lease whose runner GitHub assigned the job to
and still shows running it (a rebuilt lease is the usual case): it waits until
GitHub reports the job finished, then stops and settles. An unanswered GitHub
read counts as running.

**Rebuild by name.** `rebuildLease(store, discovery, job, at)` turns what
GitHub and Vercel show under a job's candidate names (generations 0..3, or the
job record's generation) back into a lease record, always `uncertain`;
`resolveUncertainLease` re-admits the next generation only when nothing exists
under the lease's names and GitHub still shows the job queued.
Queued jobs use `runner_id` **0** or **null** in GitHub REST; `getJob` and run-job
listing accept both as unassigned (inbox delivery no longer fails Zod on 0).

`githubRelayDiscovery` is the GitHub side (`getJob`, runners by name, bridge
runs by title); the Vercel side is the Sandbox host's lookup by name
(`@hobo/relay`), where not found is a 404.

### Keys, values and TTLs

Every key is under `hobo-ci:<environment>:`. Values are protobuf JSON of the
messages in [`data-models/relay_cache.proto`](data-models/relay_cache.proto)
(constrained in `onboarding.cue`) or a decimal counter. Every TTL is within
the port's 30-day cap.

| Key | Value | TTL | Written by |
|---|---|---|---|
| `lease:<leaseId>` | `RelayCacheLease` (lease as `hobo.ci.Lease` JSON, job key, generation, latest intent per kind, rebuild evidence) | Active: max(24 h, reserved minutes + proxy VM time) + 1 h, refreshed per transition. Ended: 24 h | `reserve` (putIfAbsent), every transition (CAS), rebuild |
| `job:<repositoryId>:<jobId>:<runAttempt>` | `RelayCacheJob`: state (`pending`, `taken`, `idle`, `terminal`), generation, current lease id, pending job JSON, first-seen time, queue deadline, assignment fence | Terminal: 24 h. Taken: its lease's TTL. Otherwise 25 h | `queue`, `reserve`, `observe`, `expireQueued`, `withdrawQueuedJob`, `clearAssignedJob`, rebuild |
| `inflight:<accountId>` | `RelayCacheInflight`: in-flight entries (offer, provider account, holds, allowance), the last 50 ended lease ids, `holdsKnown` | The longest entry's lease TTL | Admission, retirement, pruning, `markHoldsKnown` |
| `pending` | `RelayCachePending`: job keys waiting for capacity, oldest first, at most 2000 | 25 h, refreshed | `queue` adds; `pendingJobs` prunes keys whose record left `pending`, by compare-and-set on the set it read |
| `delivery:<deliveryId>` | `RelayCacheDelivery`: fingerprint, received time, ignored | 24 h | `acceptWebhook`, `acceptIgnoredWebhook` |
| `delivery-body:<installationId>:<sha256>` | delivery id | 24 h | Same: a signed body under a new id is a replay |
| `webhook-rate:<installationId>:<windowStart>` | counter, at most 600 | 1 min from first hit | Same |
| `sbx:egress:<sandboxId>` | `RelayCacheSandboxEgress`: lease, account, byte cap | Sandbox lifetime + 1 h | `configureSandboxEgress` |
| `sbx:egress-used:<sandboxId>` | counter (bytes) | Sandbox lifetime + 1 h | `reserveSandboxEgress`, `reserveSandboxProxyEgress` |
| `sbx:proxy-calls:<leaseId>` | counter (authenticated attempts) | Sandbox lifetime + 1 h | `configureSandboxProxy` (creates at 0), `authenticateSandboxProxy` |
| `sbx:proxy-requests:<leaseId>` | counter (accepted forwards) | Sandbox lifetime + 1 h | `reserveSandboxProxyEgress` |
| `sbx:proxy-rate:<leaseId>:<windowStart>` | counter, at most 600 | 1 min from first hit | `reserveSandboxProxyEgress` |
| `sbx:proxy-req:<leaseId>:<requestId>` | `1` | Sandbox lifetime + 1 h | `reserveSandboxProxyEgress` (a replayed request id fails closed) |
| `sbx:proxy-meter:<leaseId>` | `RelayCacheProxyMeter`: what the proxy VM reported it reserved (bytes) and its quota calls, the largest report kept | Sandbox lifetime + 1 h | `recordSandboxProxyMeter` (the Sandbox host, before it stops the proxy VM) |
| `repair:webhook:<appId>:lock`, `repair:queued:<appId>:lock` | lock owner token | 5 min, renewed at each checkpoint | `CacheWebhookRepairClaims.startScan`, `CacheQueuedJobRepairClaims.start` |
| `repair:webhook:<appId>:cursor` | `RelayCacheWebhookScan`: next page of `GET /app/hook/deliveries` | 3 days | the delivery scan's checkpoint |
| `repair:webhook:<appId>:claim:<guid>` | claim time | 15 min (the redelivery cooldown) | `claim` |
| `repair:webhook:<appId>:ok:<guid>` | seen time | 4 days | `recordSuccesses` (only guids not already known) |
| `repair:webhook:<appId>:rate:<windowStart>` | counter, at most 20 | 1 min from first hit | `claim` (a claim over the window is given back) |
| `repair:queued:<appId>:scan:<account>:<installation>:<repository>:<status>` | `RelayCacheQueuedScan`: cursor, due and touched times | 24 h | the queued scan's checkpoint |
| `repair:queued:<appId>:budget:<windowStart>` | counter, at most 10 (GitHub REST calls) | 1 min from first hit | `take` |
| `oauth-state:<mac>`, `oauth-session:<mac>` | `RelayCacheSealed` holding `RelayCacheOAuthState` / `RelayCacheOAuthSession` | until the state (10 min) or session (15 min) expires | `CacheGithubOAuthSessionStore` |
| `app-state:<mac>` | `RelayCacheAppState` | 10 min, consumed once | `CacheAppRegistrationStates` |
| `app:installations:<accountId>`, `app:installation-owner:<installationId>` | `RelayCacheVerifiedInstallations`; owning account id | 24 h | `CacheVerifiedInstallations.bindInstallation` |
| `invitation:<mac>`, `owner-session:<mac>` | redemption time; `RelayCacheOwnerSession` | until the invitation expires; 10 min | `CacheOwnerBootstrap` |
| `worker-health:<deployment>:<component>` | `RelayWorkerHealth` (`@hobo/relay`) | 24 h | `@hobo/relay`'s `CacheWorkerHealth` |
| `ring:{hobo-ci:<environment>:feed:<accountId>}:seq`, `…:e:<n>` | counter; `hobo.ci.CiEvent` JSON | 1 h, 500 entries per account | A lease's change of state; `ci.BudgetOverrun`, `ci.AssignmentUnknown`, `ci.LeaseRebuilt`; `ci.JobQueued`, `ci.JobExpired`, `ci.JobAssignmentCleared`, and `ci.JobCompleted` for a job no lease took. Not a write that leaves a lease's state alone (an observed job id, a Sandbox sub-stage) |

### Helpers on the cache (phase 5)

What the hosted relay kept in `hobo_ci_*` tables besides the store moves onto
the same port, each record short-lived:

- **Repair scanners** (`repair-claims.ts`): `CacheWebhookRepairClaims` and
  `CacheQueuedJobRepairClaims` implement the claim ports of the unchanged
  `createWebhookRepair` and `createQueuedJobRepair`. One lock per scanner and
  App, renewed at each checkpoint: a scanner that stalled past its lock throws
  at the checkpoint instead of overwriting the new holder's cursor, and its
  release cannot free the new holder's lock. Losing the cache restarts a scan
  from the newest page or page one; redeliveries collapse on the delivery id
  and admissions on the job key.
- **Sessions and state** (`sessions.ts`): every record is named by an HMAC of
  the digest the flow already computes, under a key derived from the session
  key in the config service, so no key names a token. Records holding a
  credential (the control token an OAuth flow is bound to, the GitHub user
  token, the PKCE verifier) are sealed with AES-256-GCM under a second derived
  key, the record kind as associated data; a rotated session key reads them as
  absent. `state` is single-use: a read, then a delete conditional on the
  version read, made only once the browser digest matches, so a callback from
  another browser cannot spend the real sign-in. The browser still carries only an opaque cookie: the session
  holds a GitHub user token, which stays out of the browser.
- **Onboarding** (`stateless-app-onboarding.ts`):
  `createStatelessAppOnboarding` composes the OAuth session flow and the
  installation flow on those stores, and an owner bootstrap that creates
  nothing: the owner redeems the invitation in the config service once and
  gets a ten-minute owner session that stands for the onboarding control
  token. App registration (the manifest flow) answers 410; `hobo ci` creates
  the App. A verified installation is usable for a day and logged by id for
  `hobo ci` to write into the config service. Manifest verification defaults to
  a user-owned App; organization ownership must be requested explicitly and
  still matches the expected account ID on both converted and live metadata.
  A private preview can link to
  `GET /ci/app-registration/existing?repository=OWNER/REPO` to reuse an
  installed App. The response advertises `x-hobo-existing-installation: 1`
  even when a request without a trusted owner or GitHub session receives
  403. This header confirms route support only. The relay checks the
  configured App's repository installation and reuses a confirmed account
  association. Otherwise, authorization via GitHub PKCE and confirmation of
  the installation are distinct, explicit actions. A signed browser cookie
  returns the user to the original repository. A same-origin POST rechecks the
  installation, account and administrator before linking. Missing, suspended
  or ambiguous installations never start creation or installation. Returning
  from GitHub without installation state can display instructions only.
- **Proxy VM meter**: `recordSandboxProxyMeter` keeps what the proxy VM
  counted; settlement charges the larger of it and the store's own counters,
  and uses it alone when the cache lost them, so a lease rebuilt after a cache
  loss settles.

### Command cost

Measured with `meterExecutor` over the in-memory engine
(`test/relay-cache-store.test.ts`, pinned there), scripts cached:

| Step | Phase 4a | Phase 4b | What changed |
|---|---|---|---|
| Intake: delivery marker, body marker, rate window | 3 | 3 | |
| Queue | 6 | 6 | |
| Reserve | 11 | 8 | the pending set is pruned by `pendingJobs`, not on every take |
| Dispatch intent / outcome | 5 / 4 | 4 / 3 | no read before writing a lease this instance just wrote |
| Claim | 5 | 4 | same |
| Intent check on the tick | 1 | 1 | |
| In progress (observe, assign) | 8 | 3 | job and lease read in one round trip; no ring append for the observed job id or the assignment |
| Running | 5 | 4 | no read before the write |
| Completed (observe) | 8 | 2 | the lease already carries the job id: no write; no `ci.JobCompleted` for a job a lease held |
| Settle | 6 | 5 | no read before the write |
| **Job on the workflow bridge** | **62** | **43** | |
| Sandbox proxy: authenticate / one forwarded request | 2 / 6 | 2 / 6 | |

The ring takes seven appends on this path (one per state change, 2 commands
each until an account's ring first fills, 3 after), so a steady-state job is 50
(73 in phase 4a). The hosted relay's whole-composition cost for a Sandbox job,
reads of the relay itself included, is pinned in `@hobo/relay`
([The stateless relay](../../../../../apps/relay/README.md#the-stateless-relay)). The design's
estimate of about 25 assumed one command per ring append and no routing reads.

### What the cache store does not do

- Write configuration: `configure`, `configureWithRecord`, `reattestRate`,
  `putControlRecord(Monotonic)` reject with `RelayConfigReadOnlyError`.
  `controlRecord` serves `ci-policy:<accountId>` from config only.
- Keep an inbox: `claimWebhook` finds nothing, `ackWebhook` is false,
  `failWebhook` is `stale`, there is no quarantine. Intake is pushed.
- Keep history: `events()` and `eventsSince` read the change ring (a cursor
  the ring no longer covers answers the newest changes with `truncated`);
  `journalHead()` is 0 because rings are per account; `all()` is in-flight
  plus the last 50 ended leases per account.
- Shared-budget settlement (`reconcileSharedBudget`,
  `releaseUnusedSharedBudget`): budget-policy accounts are never admitted.

## Relay job seams

A [relay job](../../../ci/core/RELAY-JOB.md) is answered by `answerRelayJob` from
`@hobo/ci-core`. This package holds the two seams on its GitHub side:

- [`src/runner-protocol/port.ts`](src/runner-protocol/port.ts): the runner
  protocol a relay-mode node answers over. `RunnerServiceClient.open` signs in
  as a one-job runner (`ParsedJitConfig`, whose fields follow the
  `.runner` and `.credentials` files of `actions/runner`) and gives a
  `RunnerSession` that takes the next job, completes it with an answer and
  closes. `InMemoryRunnerService` is a fake that gives each job to one session
  only; `runnerServiceClientConformance` is the test every real client must
  pass. No client that speaks to GitHub exists yet, so the channel is built,
  not proven.
- [`test/support/github-simulator-port.ts`](test/support/github-simulator-port.ts):
  the interface of the GitHub simulator the parity scenarios run against:
  one `fetch` for REST, billing and the runner service, `queueJob`, `deliver`
  (webhooks to a handler), `advance` (its clock), `dropNextWebhook`, and reads
  of its runners and jobs.

The JIT configuration contains the private RSA parameters used to sign session
token requests; treat them as secrets and do not log them. The in-memory fake
accepts completions only from the session that took the job and rejects calls
after the session closes.

## Runner protocol client

[`src/runner-protocol/RUNNER-PROTOCOL.md`](src/runner-protocol/RUNNER-PROTOCOL.md)
describes `GithubRunnerServiceClient`, the client a relay-mode node uses to
take a relay job as a one-job runner and complete it with an answer
(ADR-0183), and `parseJitConfig`, which checks a one-job runner configuration
before anything signs in with it. It is written from the open-source runner,
with every field cited, ships off behind `relayJobs.answer`, and is built, not
proven: no run against GitHub's runner service is linked yet.
`FakeGithubRunnerService` serves the protocol in memory for tests and the
GitHub simulator.

## Adopt existing runners

[`src/runner-adoption.ts`](src/runner-adoption.ts) brings a self-hosted
runner that was registered before HoBo into the runner order without
touching its machine ([ADR-0183](../../../../../docs/ci/runner-order.md),
gauntlet case M10).

- `listAdoptableRunners` reads a private repository's own runners and its
  organization's runners whose runner group admits the repository
  (`runner-groups?visible_to_repository=`). A runner in a group that leaves
  the repository out is listed under `leftOut` and never offered. A public
  repository is offered nothing, because its jobs never run on machines.
- `adoptRunner` adds one label, `hobo-runner-<8 hex>`, through GitHub's
  runner labels API and returns a `MachineAdvert`: host isolation, one slot,
  busy as GitHub reports it, signed by `github:runner-labels`. The label is
  derived from where the runner is registered and its id, so adopting twice
  writes nothing the second time. The prospective advert is checked before the
  label write, and adoption refuses a label already on another listed runner.
  The listing is a point-in-time check; hosts must protect runner labels from
  conflicting concurrent changes.
- `releaseRunner` removes only the label derived for that runner; a label that
  is already gone is not an error.

The only writes are the two labels calls. Nothing is installed on the
machine and no registration token is asked for. The calls are pinned by
[`contracts/github-runner-labels.pact.json`](contracts/github-runner-labels.pact.json),
hand-authored from GitHub's REST reference and executed by its consumer test;
no provider verification or live run has been recorded, so the channel is
built, not proven. A CLI for these operations is not yet included.

## Machine connect (`hobo ci machine connect`)

`hobo ci machine connect --repo <owner/name>` makes the computer it runs on a
machine a runner order can route jobs to (ADR-0183,
[`docs/ci/runner-order.md`](../../../../../docs/ci/runner-order.md)).
It needs only an installed CLI, the owner's store connected through HoBo MCP's
`choose_secret_store`, and HoBo's GitHub App (`hobo ci app create`) installed on
each named repository with permission to manage self-hosted runners. It reads
GitHub only with installation tokens the owner store session mints for that App
(`github-app://<owner>/<repo>`), reuses each for at most 45 minutes, and never
asks for a person's GitHub token; it assumes no checkout. The command lives in
`apps/cli/src/ci-machine-connect.ts`; the worker it runs is in
[`src/machine-worker/`](src/machine-worker/MACHINE-WORKER.md), exported as
`@hobo/ci-gh-actions/machine-worker`.

- The machine keeps one id and one Ed25519 key under
  `$HOBO_HOME/ci/machine/` (made on the first connect, owner-only) and
  advertises a signed advert every 30 seconds in the local node's machine
  registry, the one `hobo ci machine status` reads.
- The machine pool refuses to connect or adopt a machine that advertises a
  GitHub-hosted image label such as `ubuntu-24.04` (`GhHostedLabelAdvertised`):
  GitHub could hand it any hosted job with that label, and the runner preflight
  would fail the job (#3600).
- It reads the named repositories' queues for its own label
  (`hobo-machine-<id>`) with that repository's installation token, at most every
  15 seconds. The advert names the first repository's owner.
- Each job gets a one-job runner on its repository; the configuration is
  checked with `parseJitConfig` before anything uses it, and the job runs in a
  fresh container (`--host`: on the machine, and the advert says so) with none
  of the CLI's environment.
- `--concurrency`, `--share only-me|anyone`, `--events` (one JSON object per
  line) and `p` on a terminal to pause. Ctrl-C drains and takes the machine
  offline at once; a second Ctrl-C stops the running jobs. Public repositories
  and fork pull requests are refused. Linux x64 and arm64 only.

Tested against the GitHub simulator with a fake container driver
(`test/machine-worker*.test.ts`) and, for the command, with fakes
(`apps/cli/test/ci-machine-connect.test.ts`). It is built, not proven:
no run on a real machine against GitHub is linked yet. The run that would
prove it, on a Linux machine with Docker, the owner's store connected, and
HoBo's GitHub App installed on a private test repository:

1. `hobo ci machine connect --repo <owner>/<private-repo> --events`, and note
   the `runsOn` label in the first `machine.connected` line.
2. Push a workflow whose job has `runs-on: <that label>`; see
   `worker.job_started` and `worker.job_finished`, the job green on GitHub,
   and no self-hosted runner left under the repository's settings.
3. Press Ctrl-C; `hobo ci machine status` shows the machine offline.

## Per-run traces

[`src/run-trace.ts`](src/run-trace.ts) turns the run, job and step facts a
relay stores from `workflow_run` and `workflow_job` webhooks
([`src/insight-ingest.ts`](src/insight-ingest.ts)) into one OpenTelemetry
trace per run attempt, and sends it through the relay's existing OTLP sink
(`relayTraceSinkFromEnv` in [`src/relay-trace.ts`](src/relay-trace.ts)). It is
part of the runner-order work recorded in
[ADR-0183](../../../../../docs/ci/runner-order.md).

| Span | From | To | Parent |
| --- | --- | --- | --- |
| `RUN <workflow>` | the attempt was created | it completed | none (the root) |
| the job's name | the job was queued | it finished | the root |
| `waiting for a runner` | the job was queued | a runner took it, or it finished when none did | the job |
| the step's name, for each step that ran | the step started | it finished | the job |

- Every id is a hash of GitHub's ids, so the parts need no shared context.
  The first attempt keeps the run's own trace (`runTraceId`), which the
  relay's GitHub-call spans and a job's Turbo trace already write into. A
  re-run's attempt gets a trace of its own (`runAttemptTraceId`).
- A part is exported once it finishes: a job's spans when its `completed`
  webhook is folded in, the root when the run's is. `RunTraceIngest` folds
  each webhook into the store as `InsightIngest` does and sends only what that
  webhook finished, so a job span sent minutes before its run span joins the
  same trace, and a webhook GitHub delivers twice sends nothing the second
  time. A failed export is not retried and never undoes the stored facts.
- Attributes use OpenTelemetry's `cicd.*` and `vcs.*` semantic conventions
  (the [CI/CD](https://opentelemetry.io/docs/specs/semconv/registry/attributes/cicd/)
  and [VCS](https://opentelemetry.io/docs/specs/semconv/registry/attributes/vcs/)
  attribute registries and the
  [CI/CD span rules](https://opentelemetry.io/docs/specs/semconv/cicd/cicd-spans/),
  read on 2026-11-17): the pipeline and task names, ids, URLs and results,
  the runner as `cicd.worker.name`, and the repository, branch and commit.
- A failed or timed-out run, job or step sets an error status and
  `error.type`; a cancelled or skipped one does not.
- A relay job, matched by its id in the workflow against the job name, and a
  job whose known `needs` include it, carry the newest route decision the
  journal holds for that attempt as `hobo.ci.route.step`, `.outcome`,
  `.runner`, `.skipped` (each skipped step as `key:reason`) and `.mode`.
  GitHub's job webhooks do not carry `needs`, so a routed job usually shows
  the decision only through its relay job, in the same trace.
- The root span is kind `internal`: the shared OTLP writer has no `server`
  kind, which the CI/CD span rules recommend for a pipeline run.

The tests drive it through the GitHub simulator: a relay job's span sent
with its own webhook and the run's span sent a minute and a half later share
the trace id of the run and attempt, and the job's parent is the root. The
relay host does not call `RunTraceIngest` yet, so traces from production
runs are built, not proven.

## Read API and OpenAPI

[`src/read-api.ts`](src/read-api.ts) is the relay's read API
([ADR-0183](../../../../../docs/ci/runner-order.md), gauntlet case S06): the
records that `hobo ci` commands and agents read from one route table.

| Path (below `/ci/accounts/self`) | Answers |
| --- | --- |
| `GET /runner-order?repository=` | The committed `RunnerOrder`, and the parser's sentence when it does not parse |
| `GET /routes` | Route journal entries (`RunnerRouteEvent`), newest first |
| `GET /machines` | The account's machines (`MachineAdvert`), in id order |
| `GET /runs` | Stored run attempts (`RunFact`), newest first, without their jobs |
| `GET /runs/{id}/{attempt}/jobs` | One attempt's jobs (`JobFact`) with their steps |
| `GET /signals` | The nine signals with a breakdown and a per-day trend |
| `GET /job-times` | Times by workflow, job and runner, each runner against `ubuntu-latest` |
| `GET /usage` | Billed and kept minutes per runner and day, against the included amount |

- Every path needs an account token with the `policy:read` scope, the one the
  account API's other reads use, and answers only that token's account:
  routes and machines are read by account id, runs only from the
  repositories the account has connected. A repository, run or attempt of
  another account answers 404, as one that does not exist would, and a row a
  store hands back for another account is dropped.
- Stored records are protobuf JSON; reports are plain JSON. Lists take
  `limit` (1 to 200, default 50) and the previous page's `next` as `cursor`,
  and reach at most 1,000 rows deep; `since` is epoch milliseconds, 90 days
  back by default for lists and 30 for reports.
- A host that keeps no journal, machine registry or run history (the
  stateless Vercel host, ADR-0179) passes `undefined` for it. Its paths then
  answer 404 `not-stored-here` with the command that reads GitHub instead,
  such as `hobo ci signals` or `gh run list`. The runner order is read from
  the repository on every host.
- `ReadApiClient` reads it with an account token and parses each answer back
  into the generated records and the report types.
- [`schema/read-api.openapi.json`](schema/read-api.openapi.json) is the
  OpenAPI 3.1 description, generated from the route table: protobuf records
  from their descriptors, reports from the zod schemas the client parses
  with. `node --import ../../../../../scripts/lib/ts-loader.mts scripts/read-api-openapi.ts` writes it and
  `--check` fails when it is stale; `test/read-api.test.ts` calls every path
  and checks each answer against the file.
- [`contracts/read-api.pact.json`](contracts/read-api.pact.json) holds one
  interaction per path and three refusals (no read scope, another account's
  repository, a host that keeps no run history).
  `contracts/read-api.consumer.test.ts` reads each through `ReadApiClient`,
  and `contracts/read-api.provider.test.ts` has the handler answer each with
  the declared body.

`createReadApi` returns a handler that answers a read API path and returns
`undefined` for any other, so a relay can try it before its control routes.
No deployed relay serves it yet, so the channel is built, not proven.

## MCP insight tools

[`src/relay-mcp-insights.ts`](src/relay-mcp-insights.ts) adds the eight
read-only insight tools of [ADR-0183](../../../../../docs/ci/runner-order.md)
to a relay MCP server: `get_runner_order`, `explain_route`,
`list_route_decisions`, `list_machines`, `get_signals`, `get_job_times`,
`get_run_failures` and `get_usage`. `registerRelayMcpInsightTools(server,
services)` registers them on an `McpServer`; `services` names the ports they
read (the runner order source, the route facts source, the route journal,
the machine registry, the stored runs, a minutes reader and a log reader),
the repositories each account connected, and GitHub's per-minute rate with
its page and the day it was read.

- Every tool needs only the read scope (`policy:read`) and is annotated
  read-only. A caller without it is refused.
- A tool that names a repository refuses one the caller's account did not
  connect, so one account never reads another's order, runs or failures.
  The journal and the machine registry are read by account.
- `explain_route` walks the committed order for the inputs given, with the
  facts true now, through the same `answerRelayJob` both relay modes call.
  The journal entries it would write are kept aside and dropped: it records
  nothing.
- `list_route_decisions` is the activity feed (`journalActivity`), newest
  first, paged with an opaque cursor. `get_signals`, `get_job_times` and
  `get_usage` run the `@hobo/ci-core` insight reports over at most 1,000 stored
  run attempts of the last 30 days (90 at most). `get_run_failures`
  diagnoses at most five failed jobs of one run with fixed patterns and
  prints the evidence; no model is asked.
- Results are compact JSON. A refusal is a tool error whose first line reads
  `message (CODE)` and whose second says what to do; the codes are in
  [`docs/ci/errors.md`](../../../../../docs/ci/errors.md). On a host that keeps no
  journal, machines or run history, the tool that needs one answers
  `HOBO_CI_MCP_NOT_STORED` and names the `hobo ci` command that reads GitHub
  instead. A port that throws answers `HOBO_CI_MCP_FAILED` and is logged as
  `hobo_ci_mcp_insight_failed`; the error's text is never returned.

The tools are tested against the in-memory fakes of
`@hobo/ci-core/runner-order/testing` (`test/relay-mcp-insights.test.ts`, cases S04
and X04). [`contracts/mcp-insights.pact.json`](contracts/mcp-insights.pact.json)
holds what an MCP agent relies on, one interaction per tool plus the three
refusals; `contracts/mcp-insights.provider.test.ts` sends each request to the
tools over the Streamable HTTP transport, as the authenticated caller it
names, and matches the answer. The relay's HTTP framing in front of them
(bearer credentials, origins, sessions) is the one `mcp-boundary.pact.json`
covers. `createRelayMcpServer` does not register the insight tools yet, so no
deployed relay serves them: they are built, not proven.

## Provider usage sync

`@hobo/ci-gh-actions/provider-usage` reads what an account spent this month
on Depot, Namespace and WarpBuild from each provider's own usage API, once an
hour, and serves it to a runner order's spend limit ahead of the ledger
(ADR-0183). [`src/provider-usage/PROVIDER-USAGE.md`](src/provider-usage/PROVIDER-USAGE.md)
names each call, the field read, how it becomes dollars, and the vendor page
and day each was read.

- `DepotUsageReader`, `NamespaceUsageReader` and `WarpbuildUsageReader` make
  read calls only. A refusal, another shape or a network failure is
  "unmeasured"; a reader never throws.
- A subscription holds an owner-store credential reference
  (`owner://NAME`), never a token. `ownerStoreCredentialResolver` resolves it
  per sync through the owner store session, and no reading keeps it.
- `ProviderUsageSync` syncs every subscription; `scheduleProviderUsageSync`
  runs it at start and hourly. `SyncedSpendReader` answers the ledger's
  figures with each fresh vendor reading in its place, from memory, so a
  routing step never waits on a vendor. A provider whose read fails, or
  whose reading is over three hours old, falls back to the ledger.

`contracts/depot-usage.pact.json`, `namespace-usage.pact.json` and
`warpbuild-usage.pact.json` hold one reading and one refused token each;
`contracts/provider-usage.consumer.test.ts` drives each reader through them.
No reader has called a vendor and the relay does not construct the spend
reader yet: built, not proven.

## Relay job, relay mode

`createRelayAnswerer` (`src/relay-answer/`) lets a HoBo node claim a check job
itself, over the runner protocol, when the job asks only for the `hobo-relay`
label, is made only of HoBo check steps, and relay mode is on both for the
node and in the repository's `.hobo/ci.json`. The job runs on no runner, bills
no minute and runs no job code. Relay mode never routes: routing happens in
HoBo CI, never in a workflow, and a job on the relay label that asks to be
routed is failed. A rescue poll answers relay jobs whose webhook never
arrived, and a sweep deletes leftover `hobo-relay-*` runners. Of a repository
it reads only `.hobo/ci.json`. It is built, not proven: it is tested against
the GitHub simulator and the hand-authored pacts
[`contracts/relay-answer.pact.json`](contracts/relay-answer.pact.json) and
[`contracts/relay-answer-webhook.pact.json`](contracts/relay-answer-webhook.pact.json),
and no run against GitHub's runner service is linked yet. See
[`src/relay-answer/RELAY-MODE.md`](src/relay-answer/RELAY-MODE.md).

## Automatic retry

A routed job that failed for a reason outside its own steps is run again
without anyone asking, under the retry policy in the runner order
(ADR-0183, [`docs/ci/runner-order.md`](../../../../../docs/ci/runner-order.md)).
[`src/auto-retry.ts`](src/auto-retry.ts) does it when a run attempt completes
with a failure:

- `autoRetryRun(run, deps)` takes the attempt as the relay stores it, the
  route journal's decision for it, the machine events and the job's
  check-run annotations, and builds the failed job's facts for
  `retryVerdict` in `@hobo/ci-core`. A job that never reached its own steps, ran
  on a machine that disconnected meanwhile, or that GitHub says lost its
  runner is retried; a failing test is not, and a run where any routed job
  failed in its own steps is left alone. A run with more than one relay is
  left alone too.
- The `job.retried` row is written to the retry ledger before GitHub is
  asked. The row is the protobuf record `JobRetried` from `@hobo/ci-core`
  (`data-models/job_retried.proto`, constrained by `job_retried.cue`, with
  fixtures under `fixtures/job_retried/`); `parseJobRetried` and
  `defineJobRetried` return it checked and frozen, and the ledger stores its
  protobuf JSON. The ledger keeps one row per repository, run and attempt,
  so a redelivered `workflow_run` webhook, or two deliveries racing, retries
  once. `SqliteRetryLedger` takes the store's database handle (ADR-0135);
  `retryLedgerConformance` is the ledger's rules.
- The row then records GitHub's answer: `started` on 201, `refused` on any
  other answer (final, and counted against neither the per-run maximum nor
  the daily cap), or `failed` when there was no answer or a server error. A
  `failed` row is taken back by exactly one later delivery of the webhook,
  which asks GitHub again for the same relay job.
- The run's decision is read from the route journal newest first, in pages
  that grow from `DECISION_READ_LIMIT` until they hold every entry since the
  run began (at most `DECISION_READ_MAX`), so a busy repository's decision
  is not missed.
- The retry re-runs the relay job (`POST .../actions/jobs/{id}/rerun`, which
  re-runs a job and every job that needs it), not the failed job. The relay
  then decides again: `RetryRouteFacts` wraps the relay's facts source and
  gives the next attempt the row's failed step, machine and target, so
  `retryOrder` tries the failed step first (`same`) or last (`other`).
- The policy's maximum (1 or 2 per run) and `RUNNER_RETRY_DAILY_CAP` per
  account count the ledger's rows that were not refused. A failed
  annotation read is no annotations.
- A delivery that claimed a row and died before recording GitHub's answer
  leaves it `pending`. After `RETRY_PENDING_LEASE_MS` (5 minutes) one later
  delivery takes it back, stamps it with its own time and asks again; inside
  the lease, a delivery answers `already_retried`.

A relay job is one asking `hobo-relay`, or named `relay` or `route` alone or
with a matrix suffix (`route (linux)`); `route-lint` or `relay-tests` is not.
`isRelayJob` in [`src/insight-ingest.ts`](src/insight-ingest.ts) is the one
rule.

**Inert until HoBo CI routes on claim.** Retry acts only on a run with a
route decision in the journal and a relay job to re-run. Routing happens in
HoBo CI, never in a workflow, and relay mode answers only check jobs, so no
production path journals a route decision today and `autoRetryRun` answers
`no_relay_decision`. `test/auto-retry.test.ts` exercises the rules with a
journal it fills itself; `test/relay-wiring.test.ts` shows the wired relay
re-runs nothing.

## Runner-less checks: title, then lint

`createRelayChecks` (`src/relay-checks/`) is the `checks` handler relay mode
calls (ADR-0183, F9). A relay job whose steps are all
HoBo check steps (a `uses:` ending in `/checks/pr-title` or `/checks/lint`)
is completed by the relay itself, passed or failed with annotations, so no
runner starts and no minute is billed. Every step must be a check step with
literal inputs, each check once; anything else fails the job with the reason.
The title check needs a pull request event (for a `pull_request_target` run
from a fork, the pull request is found from the run's head) and takes its
allowed types from the step or from `checks.prTitle.types` in `.hobo/ci.json`.
The lint check is off unless `checks.lint` is set; it runs `actionlint`,
`shellcheck`, `oxlint`, `oxfmt`, `ruff`, `zizmor`, and `typos` on the commit's
archive (read by following GitHub's redirect to codeload, see
`RelayArchiveAccess`), optionally scoped by a `paths` glob input (including
`!` exclusions), in a sandbox with no network
(`createDockerLintSandbox`), five minutes per tool and eight minutes for the
whole check (the relay renews no job lock, so a slow or hung tool ends as
"Lint timed out" inside the lock), and reports one result per tool and 50
annotations at most. Each answered job is a `check.completed`
event, a callback rather than a journal record. It is built, not proven:
tested against the GitHub simulator and a fake sandbox. C01's T3 run is owed:
a title check job answered by the deployed relay, to be linked when relay
mode is on for this repository. The
Docker lint sandbox is new rather than an existing HoBo sandbox, because the
existing ones start runners; the `LintSandbox` port lets another replace it.
See [`src/relay-checks/RELAY-CHECKS.md`](src/relay-checks/RELAY-CHECKS.md).

## Wiring: turning the built pieces on

`createRelayWiring` (`src/relay-wiring.ts`) connects three earlier pieces to
the relay's Node host (`startRelayFromEnvironment`), each behind its own flag
and each off unless its variable is exactly `1` (ADR-0183,
[runner order](../../../../../docs/ci/runner-order.md)):

| Flag | What it turns on |
| --- | --- |
| `HOBO_CI_RELAY_JOBS_ANSWER` (label `HOBO_CI_RELAY_JOBS_LABEL`) | Relay mode's rescue, then sweep, after each pull-admission poll. A pass still running makes the next poll skip its own, and admission never waits for one. `hobo ci serve` sets this from the project's `.hobo/ci.json` `relayJobs.answer` and clears any value from the shell |
| `HOBO_CI_AUTO_RETRY` | Every `workflow_job` and `workflow_run` delivery the relay accepted is folded into run history, and a failed `workflow_run` goes to `autoRetryRun` with the SQLite retry ledger |
| `HOBO_CI_READ_API` | The authenticated read API (`GET /ci/accounts/self/{runner-order,routes,machines,runs,signals,job-times,usage}`). It checks the relay's account tokens and read scope. The relay keeps run history from accepted webhooks. |

The wiring keeps its route journal, retry ledger, run history and machine
registry in `relay-wiring.sqlite` beside the relay's journal (or
`HOBO_CI_WIRING_DB`), a file of its own written only by the relay process
(ADR-0135). With every flag off the relay opens no such file, asks GitHub
nothing more and serves no new path. The project schema accepts the
`relayJobs` and `checks` blocks those pieces read from `.hobo/ci.json`, so
`hobo ci serve` can load a project that sets them.

What is not wired, and why:

- Runner-less checks (`RelayChecks`) are not passed to the answerer, so a
  check job it claims fails with a sentence saying its checks did not run;
  the lint sandbox needs its own configuration first.
- The read API's usage report leaves minutes unmeasured: the host has no
  billing reader. Nothing on this host writes machine adverts or machine
  events yet, so the machine registry is empty and a retry sees no machine
  disconnect. No route decision is journaled, so retry re-runs nothing.
- Relay mode answers through the pull-admission poller. A relay on push
  admission runs no poller, so it does not answer relay jobs.

Built, not proven. `test/relay-wiring.test.ts` drives the wiring against the
GitHub simulator (a lost check job claimed after a poll, a failed run with no
route decision re-run by nothing, nothing with each flag off);
`test/relay-wiring-entry.test.ts` drives `startRelayFromEnvironment` over
HTTP (a webhook folded into run history, the read API behind its
token, and none of it with the flags off); `apps/cli/test/ci-serve.test.ts` drives `hobo ci serve` and its
poller. No relay has run with a flag on against GitHub yet.

## Strict pre-job hook

`templates/fleet-pre-job-hook.sh` sends the slot credential and execution key to
an HTTPS start-fence endpoint before workflow steps run. It requires a bounded
response with a matching JSON authorization receipt and rejects redirects,
network failures, and mismatched runner context.

## RelayRunner `runs-on` syntax, Alchemy Domain, and Rivet host

GitHub Actions relay logic stays strictly isolated inside `@hobo/ci-gh-actions`
(never exposed to neutral `@hobo/ci-core` or other CI provider packages):

- **Structured `runs-on` parser (`@hobo/ci-gh-actions/domain`)**:
  `parseGhRunsOn` and `formatGhRunsOn` support `hobo`, `hobo-relay`,
  `relayrunner`, array forms, and slash-delimited RelayRunner-style overrides
  such as `hobo/first=depot/size=8/machine=self-hosted,macOS/depot=auto/runs-on=runs-on=123/runner=8cpu-linux-x64/github=ubuntu-24.04`,
  plus `parseGhRelayInputs` for `hobo-relay` workflow inputs (`first`, `size`,
  `machine`, provider overrides, and `wait`).
- **Alchemy Domain (`@hobo/ci-gh-actions/domain`)**:
  `GhRelayModel` (`GhMachinePool`, `GhRelayRouter`, `GhRelayJob`,
  `AnswerGhRelayJob` saga, `GhRelayJobQueuedPolicy`, `GhRunnerProtocol` &
  `GhLintSandbox` externals, and `GhRelayActivityView` / `GhMachinePoolView` /
  `GhProviderHealthView` materialized views) verified with `await Effect.runPromise(story())` and
  `Story.make` BDD tests in `test/gh-relay-domain.test.ts`.
- **Portable Host & Rivet (`@hobo/ci-gh-actions/host`)**:
  `createGhRelayInMemoryLayer`, `createGhRelaySqliteLayer`,
  `createGhRelayRivetLayer` (`@alchemy.run/domain/Rivet` Durable Objects), and
  `createGhPickRunnerRegistry` (RivetKit SQLite pick-runner actor with real-time
  `relayUpdated` broadcasts and scheduled stale-job rescue), verified in
  `test/gh-relay-host.test.ts`.

## Store contracts

The durable and relay cache suites run the same worker lifecycle, cursor and account isolation cases from `test/worker-store-contract.ts`. Journal heads, cache generations and configuration writes stay with their respective stores.

## Build a reviewed repository head

Provide an idempotent durable `enqueueReviewedWorkflow` when constructing
the hosted relay. Existing installations already subscribe to workflow runs.
A reviewed branch needs a successful workflow on push. The normal signature,
installation and repository checks run before inbox admission. On inbox drain
the callback receives only immutable identifiers from a successful first
attempt triggered by a push or explicit dispatch. A queue failure leaves the
delivery retryable. Use the delivery ID for idempotency and keep long-running
builds out of the relay's delivery timeout.

In the queue worker call `buildReviewedWorkflow` with the GitHub App transport,
enrolled CI build authority, the independently reviewed target and that
delivery. Pin the workflow path and the last reviewed ancestor in `baseCommit`.
The worker checks the authoritative run, actor, branch tip and changed paths
including both sides of a rename. Diverged history, an unavailable tip or the
GitHub comparison file limit stops automatic builds. Select a new reviewed
ancestor or use a separately authorized workflow dispatch after review.
The resolver still has to measure the pinned checkout, settings and lockfile.
Only a verified result may supply artifact bytes and digests to delivery.

The existing GitHub HTTP and CI protobuf controls remain authoritative.
`test/reviewed-workflow.test.ts` exercises signed and rejected requests, inbox
drain, path filtering, head changes, a local build and replay through SQLite.
The transport is synthetic. No live App, token or paid runner is required.

### Run the durable reviewed workflow worker

On Node use `createReviewedWorkflowQueue` from
`@hobo/ci-gh-actions/reviewed-queue`. Open it on a private persistent
directory outside every checkout, mount and build workspace. It opens
`reviewed-workflows.sqlite` as a separate partition. Keep it distinct from
the relay journal. Pass its `enqueueReviewedWorkflow` to the relay host,
including through the optional ports of `startRelayFromEnvironment`.
The queue accepts trusted relay callbacks only. Never expose it as HTTP.

Poll `await worker.processNext(github, review)` in the build worker. The
review callback receives the authenticated workflow identifiers and returns
`{ authority, target }` from the owner's enrollment and measured checkout, or
`undefined` to refuse a delivery. Use the same durable CI lease store across
workers. Back off on idle, retry and quarantine. The SQLite inbox retries
exceptions with exponential delay and quarantines after eight attempts.
Stop polling and let active work finish before calling `worker.close()`.

Treat the CI tenant journal as the durable delivery source. Consume
`ci.ControlRecordUpdated` entries for `build-result:` records using
`eventsSince` and a persisted cursor. Match the recorded execution to the
completed lease and verify every artifact digest before promotion. Recheck
the current approved SHA at promotion. Deduplicate by account and receipt
key. A queue lease expires after five minutes and a worker can exit between
build completion and acknowledgment. Neither a duplicate queue result nor
a stale token authorizes promotion. A lost worker with an unresolved build
claim requires reconciliation before a separately reviewed manual dispatch.

To check crash and takeover safety, run TLC from the proofs directory with
`tlc2.TLC -workers 1 -config ReviewedQueue.cfg ReviewedQueue.tla` on the
TLA+ tool classpath. One signed delivery can be leased three times, and an
earlier worker can proceed after a later claim. The model checks a single
durable dispatch, acknowledgment by the current token only, and completion
before issuing a receipt. It assumes a stable CI claim, transaction isolation
and unique tokens. It does not establish liveness or actual provider behavior.

### Qualify an account for monitoring

Use `checkRelayMcp({ origin, accountBearer, signal })` with a trusted canonical
HTTPS origin and the account's read-only bearer from the owner store. The check
rejects redirects, discovers the server and read tools, verifies the Actions
engine and reads one bounded event page followed by its cursor. It returns a
status only. Keep the bearer and event contents out of reports. A streaming
host should return `ready-streaming` and Vercel should return `ready-stateless`.
Neither result grants write permission.

On `setup`, call `diagnoseRelaySetup({ origin, signal })` without credentials.
It reads the advertised read-only status tool and returns counts and a suggested
action. A host without a writer advertises only status and no providable entries.
For `verify-prebuilt-binding`, verify the owner store connection and qualify the
prebuilt deployment through HoBo CD. For `private-owner-form`, use only a verified
private MCP form. Never request store fields or credentials in chat. If the
config service refuses access, verify workload trust before retrying. A 404
during setup discovery after a successful connection triggers one fresh session
within the same 15-second deadline. Persistent session loss is inconclusive.

On `setup` or `unconfigured`, the relay owner should inspect the entry names
from `/readyz` and follow the [relay bootstrap](../../../../../apps/relay/BOOTSTRAP.md)
with the approved config store and a pinned revision. Keep the previous build
and configuration until the preview and production checks agree. On a failed
promotion, restore the previous revision and configuration through the same
deployment journal, revoke the pilot grant and repeat the read check. On 401
refresh the account grant, on 403 verify account membership and read scope,
and on 404 verify the host mounted /mcp. A timeout is inconclusive.
