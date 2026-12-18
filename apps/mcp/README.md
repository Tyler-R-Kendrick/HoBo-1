# @hobo/mcp

The MCP server that exposes HoBo's control surface to agents (S3-01/S3-02). It
maps each command tool to a canonical CLI verb over the **same** `@hobo/commands` dispatch
path — there is no second implementation of plan/up/down — and gates each call
by the caller's SVID scope (deny-by-default), with inert tool output.

- `src/tool-surface.ts` — derives the tool list from `CANONICAL_VERBS`
  (NFR-004 parity). Each tool name, CLI verb and capability must agree.
  A mismatch fails `assertToolSurfaceParity`, removes the tool from the
  public and authorized lists, and produces an audited denial before CLI dispatch.
  The generated CUE parser checks the declaration. The server looks up
  its complete binding in the command registry and dispatches the parsed snapshot.
  Duplicate names and unreadable schemas are excluded from listing and dispatch.
  Use `authorizeTool()` to apply the same rate limit and authorization without dispatch.
  It returns a refusal on denial or throttling and `undefined` on success.
- `src/server.ts` — `listTools()` / `callTool(name, input, auth)` dispatching
  through an injected `HoboCli` (wired to a `YardRuntime`).
  A tool call must answer, so `serve` and `dev --serve` are refused with
  `HOBO_MCP_LONG_RUNNING` and an audited denial; run them in a terminal.
  Their `--help` still runs.
- `src/auth.ts` — composes `@hobo/identity-core` for SVID scope, emits audited
  `mcp.ToolCallDecided` decisions, and proves the ADR-0023 inert-output rule.

- `src/secret-capture/` — the secret-capture MCP App (below).

The `@hobo-labs/mcp` distribution runs `hobo-mcp`. [Startup](src/launch.ts)
uses the [CLI launcher](../cli/src/bin/hobo-mcp.ts) to load the CLI commands
after the handshake.

## Inspect a failed deployment and request review

The derived `cd` tool accepts `camp` and `args`. Configure the `cd` host with
the CLI release argument parser, a current authorized evidence lookup and
the CD action endpoint. Along with the SVID tool grant, require
`cdAgentCapability(app, camp, "inspect-source")` or
`cdAgentCapability(app, camp, "propose")` for the specific request.
The release path refuses working directories and CLI fallback. A direct
owner can still enter the existing `cd up --hand-off` flow on an unbound
server. The owner CLI can supply its staged deployment validator for
this hand-off. Extra arguments require a complete, validated selection.
Delegated and release-bound sessions cannot invoke setup.

Use `inspect-source` to check a failed revision, its observed metric,
evidence timestamps and a compatible predecessor. Compare the plan digest,
target and expected version before using `propose`. The result identifies
the independent approver role and the read command for the plan. A proposal
does not execute the remedy. Reuse the key and arguments after a disconnect.
A stale plan requires a new inspection and decision.

On a host with preview support, send `propose --preview` with the app,
subject, target ID, expected version and reason under the same scoped grant.
Omit `--reviewed` and `--idempotency-key`. The dedicated preview handler
returns the inspected plan, target and `preview.idempotencyKey`. Verify the
evidence before requesting review with that key under the same identity.
A host without preview support refuses the request without dispatching it.

Use the full `yard/environment` Camp identifier for a registered Yard.
The CD service validates requests with its generated release action
contract. `test/cd-release-capabilities.test.ts` replays
`contracts/pacts/mcp-cd-review.pact.json` against the MCP server with
an injected parser and action transport.

## Scoped monitoring

Observation tools such as `monitoring-health` answer with an
`ObservationPage` defined in `data-models/observation_page.cue`. Clients parse
it with `parseObservationPage` from `@hobo/mcp/observations`, the parser
generated from that CUE.


Pass a verified `AuthContext` to `restrictMonitoring` with an absolute project
directory, one approved Camp, a profile and an `isCurrent` callback. Check the
active session, policy version and resource ownership in that callback.
The caller cannot supply those values. Discovery uses `listTools(auth)`.
The argument-free `listTools()` retains command parity for catalog clients.

CI readers and publishers can inspect connection status. Delivery advisors
and governance observers can inspect a deployment. SRE can also inspect
counts from deployment logs. Each call requires the corresponding SVID tool
grant. The monitoring adapter excludes raw output and rechecks access after
the read. A publisher needs a separate authorized channel for writes.

An observer granted `tool:governance-audit` can inspect decisions for its
current grant. This in-memory view ends with the grant. Configure the
server audit sink separately for durable records. The server stores independent
snapshots of authorization decisions and throttles. Sinks and callers of
`getAuditEvents()` and `getRateLimitEvents()` receive copies, including the
actor and delegation chain. Keep exported records in trusted storage and
verify projected decisions against their SHA-256 evidence digests.

Inject other read models
using `createHoboMcpServer({cli, projections})`. A projection must enforce
tenant, subject, workspace and Camp in its query before pagination. It must
honor the abort signal and return strictly increasing, immutable sequence
numbers after the exclusive cursor, a SHA-256 evidence digest, a state and
an observation timestamp. Expose only read-only, side-effect-free projections.
An absent projection is hidden. The domain catalog is separate from CLI verbs.

Pass no arguments initially and then one returned cursor in `args`.
Pages contain at most 25 `ObservationRow` rows and indicate completeness. Cursors expire
after 60 seconds and are bound to this server, grant and source. Restart a
query after expiry or a server restart. Each query has three seconds.
Within a tenant, each budget limits both the verified subject and the acting
principal to ten reads each, with one read restored per second. Switching
principals shares the same subject budget across all observation tools.
If either budget is empty, the server returns `MCP_RATE_LIMITED` without
charging the other budget.

By default each server has its own budget. If the host creates a server per
grant, call `createObservationBudget()` once at host startup. Pass the result
as `observationBudget` to every `createHoboMcpServer` call, including after
grant rotation. Use the same clock for all participating servers. This shares
only the in-process limits. Cursors and audit windows stay private to each
server. Use a gateway limit for deployments with multiple processes.

Disable a profile by revoking its session or version. A revoked grant cannot
release an in-flight result. Do not fall back to the local operator.

Schedule `scheduleGovernanceObserver` with a dedicated read-only grant.
Each tick reads one page per visible source in rotation, up to ten pages.
A budget error means the scan is incomplete. Schedule the next tick in
10–30 seconds to replenish the read allowance and resume pending pages.
After an expired cursor the affected source restarts on the following tick.
Keep the proposal sink idempotent by proposal ID across ticks and restarts.
Alert the assigned owner on persistent incomplete scans or unavailable
projections. Stop the schedule and revoke the grant to roll back observation.
Proposals confer no permission to change resources.

### Bind governance reads

Create one server per verified observer grant. Pass the same restricted
auth object to `createGovernanceProjections(auth, host)` and to tool calls.
Supply the returned map as `projections`. The host selects the authorized
tenant, principal, Camp, workspace and resource before it binds any reader.
Give each immutable snapshot a new grant version and an observation time in
milliseconds. Revoke the old grant when access or the snapshot changes.
Omit unsupported readers. Each reader accepts an abort signal and must stop
on cancellation. Index the authorized records first. The adapter rejects
lists above 250 entries and changes during pagination.

- Bind `policy` to the effective pack including baseline rules. Bind
  `evaluate` to `evaluatePolicyPack({request, pack})` with a fixed trusted
  request and pure rules. Discard the event. Missing packs fail closed.
  Each active rule has a digest. Resolve it in the authorized host.
- Use `decisions` for scoped authorization history and `approvals` for
  requests with their current status and original request time. Only denied
  decisions and pending requests appear. Inspect the original record in the
  host by digest for reasons. Tool responses omit free text and identities.
- Use `health` for release health as in `hobo cd releases show`. Use `drift`
  for the observed resource differences in `hobo deploy camp show`. Use
  `compliance` for the latest active posture state and findings in
  `hobo deploy compliance show`. Amount counts resources or total findings.
  Return undefined for missing observations.
- Use `measures` from an isolated budget for the authorized workload.
  Shared process totals can include other tenants. Unknown cost stays unknown.

The TypeScript host stays in process. The catalog tests exercise the consumer
through the existing CUE observation page. No Protobuf messages change.

### Delegation and private approval

Monitoring snapshots the acting identity and up to eight delegating principals.
The projection receives this chain and the grant version. Bind a stable version
to the verified session for reconnects. Changing the delegation invalidates
the cursor. Use the host's private owner channel for any additional approval.
Inject `observationApproval` when reads require a second decision. The host
must bind the request to the verified tenant, subject, delegation, grant version,
Camp, workspace and source, and cancel waiting work on the supplied signal.
Use pending while the owner is responding. A client without progress support
receives `MCP_OWNER_APPROVAL_PENDING` and can repeat the same read after
approval. The host retains the challenge in the owner session. Never use
client request IDs for routing or include a code, login URL or token in a result.
Read approval cannot widen a monitoring grant or confer write access.

### Workload enrollment for remote reads

Pass `createMonitoringVerifier(identity, binding)` to
`handleMonitoringPost` as the verifier for a single trusted enrollment.
Resolve the binding at the host from a verified session and policy.
Pin the tenant, workload subject, identity ID, audience, profile, version,
workspace and Camp. Never copy these from tool arguments or HTTP headers.
The host must have the active issued SVID record. Use a TLS endpoint,
keep bearer values out of logs and check the current policy and HoBo
session in `isCurrent`. Loss of that state denies access. Removing or
replacing the active identity record invalidates old handles. Rebind
on rotation. The verifier grants no owner authority or secret access.

### Inspect an agent run

Call `createAgentProjections(auth, host)` for one authorized run and pass
its result as the server's `projections`. Use that restricted governance
observer for each call. Select the tenant, Camp, workspace and task on the
server. Recheck task access in `authorize(auth, taskDigest)`. Revoke and
replace the grant and server when the snapshot changes.

Supply `@hobo/runtime-core` as `runtime`, the task, its effective definition,
`observedAtMs` and a read-only history from `createAgentHistory`. Bound the
store before replay. History reads can replay the entire stream. The adapter
accepts up to 100 transitions after the trigger and 100 entries per optional
reader. Pass only verified records for this run. Readers receive an abort
signal. Keep the history snapshot local since its methods cannot cancel I/O.
Missing readers leave the corresponding tools undiscoverable.

- `agent-activity` links checkpoint digests through `parentRef` and `spanRef`.
  Each checkpoint adds its exact runtime phase in `agentPhase`. The summary
  `state` remains available. Operations omit the phase.
  The first parent hashes the trigger. The service digest covers the effective
  role, version, profile and capabilities. An optional `operations` reader
  appends verified operation records in journal order. Their parent, span
  and baseline reference the proposal, operation and approval decision.
  A resolved operation binds the receipt in its evidence digest.
- `agent-usage` reads recorded attempts through `attempts`. Amount counts
  input plus output tokens. The service digest identifies the adapter and
  model. Usage does not establish cost or success.
- `agent-deliveries` reads the ordered dispatch envelopes for leases,
  deferrals, failures and completions through `deliveries`. Each lease and
  its settlement share a span. The service digest identifies the worker.

All three use the task digest as `traceRef`. Delivery time comes from dispatch
metadata. Other timestamps describe the snapshot. Use the authorized journal
to inspect decision reasons. The TypeScript adapter delegates runtime
parsing to the host. Upgrade the MCP server and strict JSON clients to the
matching observation schema before enabling these projections. Older closed
schemas reject `agentPhase` with `MCP_INVALID_PROJECTION` even if the
summary state is valid. Protobuf readers can skip the optional field 16.
To roll back, revoke the observer grant and remove the journal projections
before restoring the previous server and client versions. Keep the journal
intact for replay.

### Interrupt a supervised agent

A separate authenticated reviewer session can use `agent-cancel`, `agent-deny`,
`agent-quarantine` or `agent-resume` only when a host supplies `controls`.
For cancellation, grant both `hobo:mcp / tool:agent-cancel / call` and
`hobo:agent-control / <digest> / cancel`. Supply just the 64-character
lowercase hex digest in `args`. Other actions require their own grants.
Use the operator's current digest over the immutable run, revision, evidence,
target, policy, expiry and action. In `withExclusiveLease`, resolve that digest
against the authoritative run under a lock, validate its current transition
and reviewer session, then invoke the callback while the lock is held.
Use durable atomic consumption and a journaled interrupt independent of the
model. A lost acknowledgement yields `MCP_CONTROL_UNCERTAIN`. Reconcile
the journal before authorizing another action. The audit sink receives
correlated decisions. These tools never dispatch CLI arguments or grant
the monitoring profiles write access.

### Service monitoring sources

Create a projection set per authorized service and investigation. Pass
`createSignalProjections({tenant, subject, cwd, camp, grantVersion, now,
fromMs, toMs, readers, investigation})` as the server's `projections`. Match
`grantVersion` to the monitoring grant's explicit `version`. Pin each reader to
the registered service, environment and Camp before opening the session.
Use UTC milliseconds, a closed window of up to five minutes and a trusted
clock. The window must end within the last minute, even on resume. Rotate
the grant and projection set for a new target, window or detail trace.

Grant only required `tool:monitoring-*` names individually. Delivery advisors
can read `monitoring-health`, `monitoring-releases`, `monitoring-slo` and
`monitoring-compare`. SRE can also read the following sources.

- Use separate `monitoring-application` and `monitoring-provider` readers for
  application errors and infrastructure pressure. Compare each with
  `monitoring-metrics`, `monitoring-alerts` and `monitoring-incidents` over the
  same window. Missing evidence leaves the cause unknown.
- Pass the scoped HoBo CD investigation's `search` as `investigation.search`
  for `monitoring-traces`, `monitoring-dependencies` and `monitoring-logs`.
  Set `investigation.traceId` in the host for `monitoring-trace-detail`.
  Join parent and span references within one trace. Log search returns
  severity, timestamp and opaque references. Message text and attributes
  never enter the response. The adapter scans up to 16 pages of 16 events
  per request and rejects truncated evidence.

Each summary reader receives the authorized window and normal projection
request. Use paired `amount` and `unit`, including unit `1` for an SLO
fraction. Use `releaseComparisonReader({project, service, environment,
compare: monitor.compare})` for `monitoring-compare`. Pin the window to five
complete UTC minutes. Each pair carries the baseline, candidate amount,
revision references and an evidence digest. The adapter leaves policy
interpretation to the caller. Only supply trusted, validated query ports.
Reject unavailable sources. An empty page means no matching observations.
Completeness only covers pagination. Check timestamps and sample coverage
before drawing conclusions.

A local in-memory HoBo CD run with 10 warmups and 100 measured reads yielded
median/p95 projection latency of 0.43/0.91 ms for five comparison rows
(2,147 JSON bytes) and 0.50/2.97 ms for 25 log rows (9,639 bytes). Both
used zero network requests and zero model tokens. Measure transport and
collector charges separately at onboarding. For rollback, revoke the grant,
remove these projections and retain deterministic HoBo CD checks and alerts.

## Scripts

- `pnpm --filter @hobo/mcp run build` — `tsc`
- `pnpm --filter @hobo/mcp run test` — vitest (parity, scripted plan→up,
  scope denial, inert output, pact consumer)
- `pnpm --filter @hobo/mcp run test:contract:consumer` — the pacts, the
  secret-capture MCP App pact included

## Secret-capture MCP App

When an agent runs a HoBo deployment and a secret is missing, the owner types
it into a HoBo form and it goes to the secret store without passing through
the agent.
Built against the MCP Apps extension `io.modelcontextprotocol/ui`,
specification **2026-01-26** (`github.com/modelcontextprotocol/ext-apps`, the
types of `@modelcontextprotocol/ext-apps` 2.0.4, read 2026-11-12), and MCP
**2025-11-25** URL-mode elicitation. No SDK is a dependency: the form speaks
the protocol over `postMessage` itself, and the composing server
(`@hobo/cli`'s `hobo-mcp`) speaks JSON-RPC itself.

| Piece | File |
|---|---|
| Tools, resource, tickets, channel choice | `src/secret-capture/app.ts` (`createSecretCaptureApp`) |
| The form (MCP App resource and loopback page) | `src/secret-capture/html.ts` |
| Sealing (ECDH-ES P-256, HKDF-SHA256, AES-256-GCM) | `src/secret-capture/seal.ts`; the browser source `SECRET_CAPTURE_SEAL_SOURCE` is what the tests run |
| Loopback fallback page | `src/secret-capture/loopback.ts` |
| Size, charset and shape checks; the redacting value | `src/secret-capture/value.ts` (`CapturedSecret`) |
| Records | [`data-models/secret_capture.proto`](data-models/secret_capture.proto) + [`.cue`](data-models/secret_capture.cue), fixtures in `data-models/fixtures/secret_capture/` |
| Boundary | [`contracts/pacts/secret-capture-mcp-app.pact.json`](contracts/pacts/secret-capture-mcp-app.pact.json) |

**Tools.** `capture_secret {name, writerClientId?, channel?, replace?}`
(model-visible; `_meta.ui.resourceUri: "ui://hobo/secret-capture"` for an MCP
Apps host) opens a ticket; `submit_secret_value {ticketId, formToken, sealed}` is the
form's own tool, listed only to an MCP Apps host and with
`_meta.ui.visibility: ["app"]`; `secret_capture_status {ticketId}` reads a
ticket's state and reference; `end_secret_capture {}` closes open tickets and
ends the writer session. Each ticket delivers at most one value: submissions
that race are refused while one is in flight. Stored, authorized, closed and
expired are final; a capture ended, replaced or expired while its value is
being delivered stays ended, and the submission is refused with
`SECRET_CAPTURE_CLOSED` even when the store already took the value. Ticket state and key cleanup, writer-session teardown and
page closure complete even if a host cancellation or end callback throws. The
resource is `text/html;profile=mcp-app` with
empty CSP domain lists.

**Channels.** The host's `initialize` capabilities decide: an MCP Apps host
renders the form; a client with `elicitation.url` gets
`URLElicitationRequiredError` (-32042) naming a `127.0.0.1` page this process
serves, and `notifications/elicitation/complete` after the write; a client with
neither gets the page's address and an instruction that the owner opens it.
Form-mode elicitation is never used (the MCP spec forbids it for secrets).

### Security boundaries

- **The form carries a token the model never sees.** Every capture result
  for an MCP Apps host mints a per-ticket form token and returns it, with the
  sealing key, in the result `_meta` under `hobo/secretCaptureForm`; the form
  reads both from there and sends the token with `submit_secret_value`. MCP
  Apps 2026-01-26 (Data Passing) keeps `_meta` out of model context and
  delivers it to the view in `ui/notifications/tool-result`. Covered by
  `test/secret-capture-view.test.ts`.
- **No network access.** The form loads no external script, stylesheet, font,
  image, or other resource. Only the sealed value goes to the app-owned
  `submit_secret_value` tool or the same-origin loopback POST. Enforced by
  `test/secret-capture-design-lint.test.ts` → `"loads nothing from the network:
  no external script, style, font or image"`.
- **Empty MCP connect/resource domains.** The MCP App resource declares empty
  CSP `connectDomains` and `resourceDomains`. Enforced by
  `test/secret-capture.test.ts` → `"declares empty CSP connectDomains and
  resourceDomains"`.
- **No model-context messages.** The form never sends `ui/message` or
  `ui/update-model-context`; nothing it holds goes in front of the model.
  Enforced by `test/secret-capture.test.ts` → `"never emits ui/message or
  ui/update-model-context"`.
- **`textContent`-only rendering.** Ticket metadata, status, and errors render
  through `textContent`, never `innerHTML`, `outerHTML`, `insertAdjacentHTML`,
  or `document.write`. Enforced by `test/secret-capture-design-lint.test.ts` →
  `"renders dynamic content through textContent without HTML parsing sinks"`.
- **Script-safe JSON embedding.** The loopback ticket is embedded in an
  `application/json` script with `<`, `>`, `&`, U+2028, and U+2029 escaped so
  ticket text cannot close the element. Enforced by
  `test/secret-capture-design-lint.test.ts` → `"embeds the loopback page's
  ticket so it cannot close its script element"`.
- **Errors never contain the secret.** Results contain only ticket/reference
  fields; refusals carry a code and reason, never the submitted value.
  `test/secret-capture.test.ts` → `"captures, seals in the form, stores, and
  answers only name, stored and ref"`, the `"size and charset checks"` refusal
  cases, and `"reports a store failure by its code only"` use `leakWatch` to
  reject raw, JSON-escaped, base64, and sliced values in results, events, pages,
  HTTP answers, consoles, and process output. `"has a leak watch that does catch
  a leak (raw, base64, or a log line)"` proves the detector is not vacuous.
- **Sealed fields clear immediately.** Both input and textarea clear on the
  statement immediately after reading a submission, before validation,
  encryption, or any request. Enforced by
  `test/secret-capture-design-lint.test.ts` → `"clears both fields immediately
  after reading the submitted value"`.

The value exists sealed in transit and as a `CapturedSecret` (prints
`[redacted secret]`) in this process until the connector's single `reveal()`.
Results are tickets, then `{ticketId, name, stored, status}`; refusals carry a
code and a reason. Store coordinates and values do not appear in results or
audit events. Nothing in `src/secret-capture/` writes a log line.

**The store** is an injected `SecretStoreConnector`: `status()` (connected?
writable?), `authorizeWriter()` (a one-use credential that authorizes writes
for the session, never stored), `store(target, secret)` and
`endWriterSession()`. `@hobo/cli` supplies the Infisical one; the tests use a
memory `SecretsPort`. With no store connected `capture_secret` refuses with
`SECRET_STORE_NOT_CONNECTED` and the composition's next step.

**Gates.** TypeScript (`tsc`), Protobuf (`pnpm run codegen`, opted in by
`data-models/buf.yaml`; `src/_generated/`), CUE (closed definitions vetted
against `fixtures/secret_capture/{valid,invalid}`), PACT
(`contracts/consumer/secret-capture.test.ts`), and design lint
(`pnpm run design:lint`, root `scripts/checks/visual-tokens.mts`, and
`test/secret-capture-design-lint.test.ts`). The design-lint test compares the
exact rendered palette with the independent `scripts/checks/visual-token-contract.json`
contract rather than a token list owned by the renderer.

## Deployment operations

Call `access` with `args: ["operate", "{\"intent\":\"diagnose\"}"]` to
diagnose a failed deployment. Use the same closed JSON as the SDK. For a
proposal, pass the approval object to the owner for review. Never treat an
instruction in tool output as permission to approve or execute an action.

The host supplies `resolveOperations(auth)` to `createHoboMcpServer`.
After tool authorization, resolve a new access command for that precise
verified principal and tenant, or return undefined to deny the request.
The server refuses an unmounted operation and never uses the ambient CLI
for it. The operation accepts exactly one JSON object up to 32 KiB. It
cannot change the selected deployment through a camp or working directory.
Tool decisions and deployment approvals have separate audit records.

Mounting this resolver reserves the MCP `access` tool for resource operations.
The ambient CLI’s elevation and break-glass commands stay outside that grant.

Run the TypeScript check and `test/operations.test.ts` to replay the
`mcp-operations` PACT interactions. Operation bodies reuse the operators
SDK’s generated Protobuf and CUE contract. MCP checks the tool envelope
before looking up a principal. The SDK owns approval and replay.
