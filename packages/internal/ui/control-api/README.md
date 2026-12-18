# `@hobo/ui-control-api`

Local-first control-plane HTTP + SSE adapter for local Station management.

```ts
import { createControlApiServer } from "@hobo/ui-control-api";

const server = await createControlApiServer({
  hoboHome: process.env.HOBO_HOME ?? `${process.env.HOME}/.hobo`,
  port: 8790,
});
// GET http://127.0.0.1:8790/v1/yard/snapshot
// GET http://127.0.0.1:8790/v1/yard/stream  (SSE)
```

CLI: `hobo serve control` or programmatic start above.

The station, connection, Yard and CD routes have no login, so the server
answers only same-origin loopback requests. It sends no CORS headers. Every
request passes the shared `guardLoopbackRequests` from `@hobo/core/loopback`:
a `Host` other than `127.0.0.0/8`, `localhost` or `[::1]` on the listening
port gets 421 and a foreign `Origin` gets 403. The configured
`operations.origin` (or the CD actions `origin`) is also accepted as Host and
Origin, for a proxy that preserves Host. The server also refuses a cross-site
`Sec-Fetch-Site` and requires `application/json` on every POST, so a web page
cannot change or read the owner's local state.

PACT: `contracts/pacts/control-api.pact.json`

## Project operations

Supply a `projects` reader when starting the control server. For each request,
authenticate against the owner session, resolve the authorized tenant,
environment and project server-side, and return its `scope`, `allowed`
function, `now` in Unix milliseconds, `facts` and `stream`. The reader
returns undefined for a missing session or project. Never trust client
tenant or principal headers as identity. Return the synchronous boolean
`true` from `allowed` only while the current grant covers this exact scope.
The handler rejects promises, missing grants and scope changes. It rechecks
access before reading inventory, when opening a stream and before sending
a response, including redirects and downloads. Keep this server behind
authenticated ingress. An absent mount serves no project data.

Use `projectOperations` source facts and an `IncidentStream` per authorized
scope from `@hobo/management/operations`. Feed only verified inventory labels
and observations. Materialize a bounded project history before returning
the session. The handler refuses more than 100,000 rows or conflicting
sequences. It writes no read model or commands.

The overview and active revision use the current server clock. An archived
revision replays events up to the next release, excluding that release.
It evaluates freshness at the latest observation for that project during
the revision, capped by the next release time and the server clock. The
browser labels archived health and links to current health. An archived
JSON snapshot carries `hobo-health-as-of` in Unix milliseconds. Request
windows continue to show events filtered by revision and service.
Check current probes before routing traffic. Incomplete history and
unknown probes need verification.

The browser displays UTC times. When every service uses the Yard resource
namespace, labels omit the shared prefix. Links and exports retain exact IDs.

Open `/projects/{project}` for health, advisory history and a dependency list.
Follow a revision and service for request history. The stream pauses between
requests. Resume advances by the returned cursor. Missing samples and a
restarted stream remain visible. Choose Latest window to restart. The
bounded export contains digests and counters, never raw request details.
The same read paths with a `/v1` prefix serve JSON. Only the service route
accepts `after` and its JSON version accepts `export=1`. See the mounted
OpenAPI paths, `data-models/projects.{cue,proto}` and
`contracts/pacts/control-api-projects.pact.json`. Unknown, forbidden and
expired sessions have the same empty response. If access fails, verify
the reader's scope, cursor, grant and source history before retrying.

To resolve the owning change link in a route review, pass
`Object.assign(readSession, {resolveChange})` as the project reader.
For each authenticated request, resolve a unique change ID to its tenant,
environment, project and release revision using the operator's change
ledger. Return undefined for an unknown, inaccessible or ambiguous entry.
A request to `/projects/changes/{change}` verifies the project grant, scope
and release history again before navigating to that exact revision. A
withdrawn grant, missing release or partial history yields an empty 404.
The response never accepts a redirect URL from the caller.

## CD surface under `/v1/cd/`

Pass `cd` to mount HoBo CD's read API, SSE fact stream and agent delivery
feed. The mount is typed structurally (`CdHttpMount`: `pathPrefix` plus
`handle(request, signal)`, the delivery-feed shape), so this package has no
build-time dependency on `@hobo/cd-core`; composition passes
`createCdControlApi(...)` from `@hobo/cd-core/service`:

```ts
const server = await createControlApiServer({
  hoboHome,
  cd: createCdControlApi({ store, tenant, now, cd, topology, service, telemetry }),
});
// GET  /v1/cd/pipelines/shop, /v1/cd/camps?condition=READY, /v1/cd/stream (SSE) …
// POST /v1/cd/leases, GET /v1/cd/feed …   (agents, DPoP-authenticated by the feed)
```

The server passes method, path with query, lower-cased headers and the raw
body (≤ 8 MiB, else 413) through; streams async-iterable bodies chunk by
chunk; aborts the handler when the client disconnects; and merges the mount's
OpenAPI paths and schemas into `/v1/openapi.json`. Without `cd`, read and feed routes return 404. Routes, envelopes, typed failures and the runbook:
[`packages/internal/cd/core/src/service/README.md`](../../cd/core/src/service/README.md). PACT:
`contracts/pacts/control-api-cd.pact.json`; envelope and view shapes: the
`Cd*` messages in `data-models/control_api.{proto,cue}`.

### Authenticated release commands

Mount `cdActions` separately for `POST /v1/cd/actions/{verb}`. Supply a
fixed `tenant`, a trusted `authenticate` resolver and
`endpoint: createReleaseActionEndpoint(service)` from `@hobo/cd-core/service`.
Use a resolver that verifies the operator session, audience and expiry.
Return `audience: "cd-operator"` with the verified tenant, principal and
credential kind. Resolve bearer and cookie sessions separately. Cookie
sessions require a configured canonical `origin` and a session-bound
`verifyCsrf` callback that checks the `X-CSRF-Token` header. The listener
refuses forwarded identity, feed credentials and mixed sessions. Preserve
the public host at trusted ingress and strip forwarding headers.

Use a canonical path without query parameters and send UTF-8
`application/json` up to 65,536 bytes. The defaults are 60 requests per
principal per minute on this listener and a 15-second deadline. The service
records each write under its idempotency key. After a disconnect, repeat the
identical command with that key to recover its operation ID. Inspect
`GET /v1/cd/operations/{operationId}` through an authorized read mount before
acting on any uncertain outcome.

The mounted endpoint supplies its generated CD action contract to
`/v1/openapi.json`. The source contracts are `release_actions.proto` and
`release_action_request.cue` in CD core. The TypeScript listener test
`test/cd-mount.test.ts` replays
`contracts/pacts/control-api-cd-actions.pact.json` and checks durable
recovery after a dropped response.

### Runbook

- **A CD route returns 404.** Check `cdActions` for commands and `cd` for reads
  and the delivery feed. Verify the session grants access to the subject.
- **SSE through a proxy stalls.** Responses are `text/event-stream` with
  `cache-control: no-cache, no-transform`; disable proxy buffering for
  `/v1/cd/stream` and `/v1/cd/feed`.
- **413 on agent observations.** The control API caps bodies at 8 MiB; the
  feed itself caps observations at 1 MiB, so a 413 here means a misbehaving
  client.

A revision ID must identify a single release. Ambiguous revisions and gaps before the next release prevent forwarding a change link.

## Deployment console

Mount `operations` in `createControlApiServer` to serve the same authenticated
operations at `GET /operations` and `POST /v1/operations`. Both routes are
disabled by default. `operations.resolve(request)` must authenticate the
browser session or API caller and return `resourceCommands(host)` from
`@hobo-labs/platform-sdk/operators` bound to that verified principal,
deployment and current policy. Return undefined if authentication fails.
Do not accept a tenant or principal merely because it appears in a header.
When proxying, preserve Host and configure `operations.origin` with the
public HTTPS origin. The default origin is the local loopback listener.
Use secure, HTTP-only, same-site session cookies. Requests using cookies
require a matching Origin for every command.

Supply both `operations` and `projects` to show the active release, service
routes and storage, dependency failures, recent releases and redacted
request history beside the SDK observation. Both readers must resolve the
same authenticated session. Use the project links for the full history and
service request windows. The console requests `text/html` on the existing
`status` and `diagnose` commands. The server selects the project from the SDK
result and rechecks resource access, observation and project grant after
reading the inventory. Render only complete, current, same-revision project
activity. When access or evidence is missing, refresh after checking the
Yard connection. JSON callers keep their original SDK result.

The spending limit and maximum cost cover one proposed change. They do
not report accumulated charges. Plan restore fills in the recorded restore
point for review. Approval, execution and verified recovery are separate
states. Use Check progress for a running operation and refresh health after
it completes.

The console diagnoses the deployment, shows the proposed effect, executor,
spending cap, expiry, rollback and digest, and separates approval from the
execution button. Share a proposal with the owner for review and use its
operation ID to follow progress from another session. The access panel
previews an invitation before creation. Send its ID to the named recipient,
who must sign in and explicitly accept. An owner can inspect or revoke it.

Send JSON such as `{"intent":"diagnose"}` with the authenticated API session.
The body limit is 32 KiB. Status 403 means the gateway or service denied
the request. Status 409 covers stale approvals, budgets and unsupported
actions. A completed request can still report a failed health check.
Reconcile an uncertain outcome with `inspect` before creating another plan.
See `contracts/pacts/control-operations.pact.json` for wire examples.

### Bind the application stack

Attach the Platform SDK host inside the authenticated operations resolver.
Resolve the resource and stack for the same principal on every request.
The SDK host must enforce action-specific grants and check approvals
against the supplied digest. Keep DNS authority, owner key references,
private session bindings and storage handles on the server.

```ts
import {
  type ApplicationStackHost,
  type ResourceCommandHost,
  resourceCommands,
} from "@hobo-labs/platform-sdk/operators";

function forSession(resource: ResourceCommandHost, stack: ApplicationStackHost) {
  return Object.assign(resourceCommands(resource), { stack });
}
```

In the authenticated `/operations` page, refresh the resource and select
**Review services** under **Data and domain**. Check the service revision,
retained volumes, backup goals, DNS target and fallback. Expand **Deployment
and plan identifiers** to compare the digest. **Set up services** asks for
confirmation before applying that exact plan. Wait for **Verified HTTPS**
and the recovery result before routing users to the app.

Use **Check scheduled backup** to run a due backup or verify the latest
snapshot. The owner must also schedule this operation on the host.
**Test restore** checks a separate copy and leaves the active data intact.
Refresh the resource after a change to discard earlier approvals.

A successful HTML observation advertises an attached host through
`x-hobo-application-stack: available`. Send `{"intent":"status"}` as JSON
to `POST /v1/operations/stack`. The observed tenant, project, environment
and public service must match the plan. The observed revision must match
the generation and the observation must be less than five minutes old.
The server rechecks access and evidence during the operation.

Display the review and ask the operator to confirm each action. Send only
`intent` (`apply`, `backup` or `drill`), the exact `digest` from the review
and `confirm` set to `true`. Check the returned `active` state and
`receipt` for verified DNS, certificate and publication details. The
`recovery` field reports the measured restore time and backup age.
The backup command runs the approved schedule when due. A drill validates
the latest sealed point in isolation. A missing stack returns 404.
Refresh the review after a 409 or an uncertain outcome before retrying.
