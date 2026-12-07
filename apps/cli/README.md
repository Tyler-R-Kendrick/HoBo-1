# @hobo/cli

For repository CI, run `hobo ci connect`; see [CI setup and command reference](CI.md)
for Git remote detection, isolated runner consent, account credentials, run logs,
retries, staged relay production delivery from the owner's store session, and
the documented Vercel CLI parity.

**Product composition root** for the end-user `hobo` CLI (and `hobo-mcp`).
This package is the composed product binary; **`@hobo/commands`** is the shell,
parser, registry, and command factories. Un-injected factories fall back to
intentional stubs; this package supplies the default runtimes so lifecycle verbs
run end to end in-process.

```ts
import { createComposedHoboCli } from "@hobo/cli";

const cli = createComposedHoboCli();
await cli.run(["up", "--json"], { cwd: projectDir });
```

- `createComposedHoboCli(options?)` — the composed CLI (one shared YardRuntime
  across plan/up/down; login uses the broker-aware handler; new/build/codegen
  use the `@hobo/commands` handlers).
- `createDefaultYardRuntime(options?)` — the default cloud runtime.
- `createDefaultDevRuntime(options?)` — the default offline dev runtime.
- `createDefaultCollectionTarget(projectDir?)` — the default collect target.

Composed binaries: `dist/bin/hobo.js` (product `hobo`) and `dist/bin/hobo-mcp.js`.
`createDefaultYardRuntime()` without a `dataDir` keeps its throwaway event store in a
`hobo-yard-*` directory under `TMPDIR` that the process owns and removes when it exits,
an uncaught error included (`src/owned-temp-dir.ts`). The `hobo` binary instead passes a
persistent data directory under `HOBO_HOME`; `hobo-mcp` and `createComposedHoboCli()`
use the temporary default. A `dataDir` you pass is yours and is never removed. As entry
points, the binaries also remove owned temporary directories (and the live Pulumi lane's
workspace) on SIGTERM, SIGHUP, SIGINT or SIGQUIT (`removeOwnedDirsOnSignals`). A host
that composes this CLI in its own process can opt in to the same removal through that
export of `src/cli.ts`.
When nothing else in the process listens for the signal, the directories are removed and
the signal raised again, so the process still ends by it (status 128+n). When something
else handles the signal (`hobo serve control` stops gracefully on SIGTERM and SIGINT and
exits 0), that handler decides how the process ends, and the directories are removed on
`exit`. The library itself installs no
signal handler, so a host that embeds it keeps its own signal handling. SIGKILL and a
crash are out of reach.
Canonical verb list: **42** verbs in `@hobo/commands` (`packages/core/commands/src/shell/verbs.ts`).

### Owner store session over MCP

`hobo-mcp`'s `choose_secret_store` connects the owner's secret store when an agent
connects (`src/mcp-store-choice.ts`, `src/owner-store-session.ts`). It asks the owner
through MCP form elicitation or the `ui://hobo/store-choice` MCP App, never through tool
arguments, writes the choice to the owner's locator for the project `cwd`
(`ownerLocator` in `@hobo/ci`), and signs in with `signInOwnerStore` over the MCP
owner channel. Opened stores stay in the server's memory, keyed by project and CI/CD
family. Its `credentials(cwd)` is the `@hobo/cd-core` `CredentialResolver` that `hobo deploy` passes to
the CD runtime: `owner://<NAME>` reads the store's CD entry and is the only locator it
resolves; an `env://<NAME>` locator is refused with a pointer to `choose_secret_store`,
because the process environment never holds credentials. Hostinger's resolvers receive
the owner's `HOSTINGER_API_TOKEN` only in their request header. `choose_secret_store` tool results and `ownerSecretsStatus` carry only
`established`, an optional agent-vault summary, and an optional relay session hint —
never which third-party vault is selected. `doctor`'s `ownerStoreSession` follows the
same opaque shape. A host
without form elicitation or MCP Apps gets `secure-form-unavailable`: nothing is asked
or saved. Successful sign-ins are sealed on disk beside the owner's
write guard and restored into the next HoBo MCP, CI, or CD run for the same project
scope. A `sign-in-needed` result carries only a refusal code, not a vendor-specific
message.

`store_owner_entries` is the optional later step that joins a Hostinger fleet: it fills the store with the provider entries HoBo reads
(`HOSTINGER_API_TOKEN`, `HOSTINGER_ARC_KUBECONFIG`, `HOBO_CI_ACCOUNT_TOKEN`, in `mcp-owner-entries.ts`): one host form per missing entry,
each value checked for shape and written with the selected family's session. Pass
`family: "ci"` for the CI store; the default is `"cd"`. Values go to `entries(cwd).write`,
never returned. It needs form elicitation and an established session. The server
declares `tools.listChanged` and sends `notifications/tools/list_changed` after
`notifications/initialized`, so a host that reconnects to a restarted server lists
its current tools.

## HoBo's relay (`.hobo/hobo.json`)

`.hobo/hobo.json` is HoBo's own project config, separate from the HoBo CI
config in `.hobo/ci.json`. It names HoBo's general relay, `relay.origin`, and
optionally a relay of HoBo CI's own (`relay.ci`) and of HoBo CD's own
(`relay.cd`); each defaults to the general relay. Every value is a bare https
origin. The committed general relay is the production origin the HoBo CD
pipeline deploys the relay to (`RELAY_PLACEMENT.productionOrigin` in
`apps/relay/deploy/yard.ts`), and `scripts/test/harness-mcp.test.ts`
fails when the two differ. `loadHoboRelays` in `src/hobo-config.ts` resolves
all three (`loadOptionalHoboRelays` reads none from a checkout without the
file); the schema is `data-models/hobo_config.{cue,proto}`. `hobo ci` takes
`relay.ci` for a `.hobo/ci.json` environment that names no `relayOrigin`. HoBo
CD calls no relay route and resolves no relay, so `relay.cd` has no reader
yet. Agent
harnesses reach the general relay's MCP endpoint, `<relay.origin>/mcp`, as
`hobo-relay` ([docs/development/agent-tooling.md](../../docs/development/agent-tooling.md)).

## CLI verification and remote deployment safety

### Budgeted cloud hosting

`createHostingBudgetAuthorityBridge` connects `@hobo/control-plane` planning and durable
hosting transitions to the broker's shared SQLite budget authority. The host
supplies tenant-scoped planning evidence, independent revalidation, a trusted
clock, and final provider-account/entitlement settlement evidence. Paid charges
and shared credits are reserved together before deployment facts are published.
Each charge stays with its source or destination billing account; credit scope
and cost class remain part of the pinned plan. Hosting free-tier snapshots,
claims and settlement evidence use the explicit `allowance` entitlement kind;
a snapshot row or settlement claim without a kind is refused.
Fenced settlement evidence is signed with each claim's explicit kind.

Execution adopts the gateway's existing reservation through an atomic claim.
Another transition cannot spend the same authorization. A lost provider response
keeps the hold until observation establishes the outcome; settlement requires
retirement and final usage evidence. The default offline runtime does not infer
provider prices, billing bounds, or final invoices. A hosting integration must
supply these trusted ports and the effects/resilience-aware execution adapter.

`test/hosting-budget-authority.test.ts` composes the actual gateway, transition
journal and two SQLite authority connections. It covers admission races, shared
free allocation, tampering, restart, reservation adoption and final settlement.
The wire contracts and CUE/PACT fixtures live with `@hobo/control-plane` and
`@hobo/economics-broker`; these offline tests do not verify a live provider API. See the
[hosting transition design](https://github.com/Hobo-Labs/HoBo/blob/3e96e0a51e5f0d286cd9639898913ae0d304c8ba/docs/design/hosting-budget-transitions.md).

`createProductionYardRuntime` is the async production composition. It requires a
caller-owned persistent directory and trusted clock. `configureHosting` receives
the same SQLite event partition used by the gateway and returns the actual provider
registry, authoritative budget bridge and execution configuration. Credential
leases and signed native financial readers can be acquired asynchronously before
any provider effect. The returned `hostingController` supports status, bounded
resume, cancellation and explicit bounded mutation resumption; `close()` closes
the event store without deleting its persistent directory.

`createResolverHostingTransitionProvider` drives shipped provider resolvers and
Station routing. Every source and destination resource requires independently
verified provider-funded or native finite-term liability evidence before the first
mutation. Soft quotas and local timers cannot prove a hard financial bound. A
successful move cannot release its hold while destination liability remains open.
A source or destination's native serving endpoint must also match the active
Station backends. Health probes use the same endpoint origin and serving path;
multiple routed endpoints require an explicit probe for each (`additionalUrls`).
A healthy response from another service cannot authorize routing. Missing native
ingress, including an IAM-only function without an observed HTTP ingress, refuses
cutover. Stock resolver execution supports stateless moves with pinned data;
state transfer requires a workload adapter that proves checkpoints, checksums and
write fencing, and is refused before mutation when that adapter is absent.

Final reconciliation remains available after a write deadline. Retirement requires
positive terminal absence and final billing evidence, including the exact native
physical identity; a 404 and a DELETE acknowledgement alone cannot settle a hold.

Native target names and durable resource receipts include tenant, deployment and
transition incarnation. Existing sources name their approved `sourceIncarnationId`;
a decommission names the creation transition of the target it retires. This prevents
an old delayed DELETE from destroying a newer deployment with identical content.
App Platform sibling component writes also serialize on the whole native parent
using a shared SQLite CAS lock. A lost response retains that lock; clock expiry
never unlocks an unknown native write.

### Self-hosted control plane

The embedded local broker is the default. Hosted brokers, hosting relays, and
hosted identity services are not prerequisites for local placement or serving.
A network broker is selected only through `--broker`/`--broker-uri`,
`HOBO_BROKER`/`HOBO_BROKER_URI`, or an explicitly saved profile association.
That endpoint can be self-hosted; "remote" describes transport, not a mandatory
hosted service. There is no automatic fallback to a hosted broker.

When a caller supplies a Camp ID to embedded placement, HoBo captures it before
startup and sends it to the broker as an exact Camp request. A successful result
reports the broker receipt's fully qualified Camp ID; a foreign-Yard Camp is
refused. A rejection reports the original request even if the caller later edits
its options. A named Camp is not proof that it exists or meets its requirements.

The bounded Camp handoff model hides 36 same-state transitions, including changes
to the caller's original options. It trusts the broker's Camp check.

```mermaid
stateDiagram-v2
  s0: Placement requested
  s1: Camp request captured
  s2: Camp request sent to broker
  s3: Foreign Camp refused and identified
  s4: Camp approved by broker
  s5: Authorized Camp returned
  [*] --> s0
  s0 --> s1: capture the requested Camp
  s1 --> s2: send the requested Camp to the broker
  s2 --> s3: refuse and report the requested Camp
  s2 --> s4: approve the selected Camp
  s4 --> s5: return the approved Camp
```

The embedded zero-fee policy authorizes local-process work only. A Bindle that
requires an OCI or Wasm execution host needs separate authorization, even when
the caller requests a local provider. Declared runtimes and runtimes implied by
resources are both checked for installation and rechecked through placement.
Other nonlocal runtime declarations cannot use this local-process proof. This
proof covers the HoBo service fee, not machine infrastructure or third-party
charges; execution after placement still depends on the caller preserving the
approved workload.

The bounded authorization model projects to the following flow. It omits 64
internal steps and does not cover execution after placement.

```mermaid
stateDiagram-v2
  s0: Work awaits local-host authorization
  s1: Local requirements approved
  s2: Nonlocal runtime refused
  s3: Changed requirements refused
  s4: Local-process placement resolved
  [*] --> s0
  s0 --> s2: refuse nonlocal or changed requirements
  s0 --> s3: refuse nonlocal or changed requirements
  s0 --> s1: approve current local requirements
  s1 --> s3: refuse changed requirements
  s1 --> s4: return the approved placement
```

Explicit `--mode` is honored by Yard desired-state delivery. Remote broker
placement and the embedded broker fallback reject that flag before placement,
because those paths do not yet implement incremental or complete pruning.

`test/self-hosted-broker.test.ts` runs local placement with remote
discovery/client factories unavailable. `test/persistent-local-deployment.test.ts`
executes the product binary in separate processes: `up` returns a reachable app,
unchanged `up` reuses the running lease, changed source or build artifacts replace
the worker, and `down` closes it. Local anonymous and
temporary launches have an expiry timer (one hour by default). Host toolchains
may need to be installed or downloaded separately. Anonymous/temporary flags
alone do not select a hosted broker; without an explicitly configured network
broker, the command remains local.
Local deployment operations use an OS-released SQLite lock, so an interrupted
or killed CLI cannot leave a permanent lock that blocks subsequent launches.
An application probe returning a server error rejects deployment and closes
the worker before a receipt or control token is persisted.
Auth.md credential lifecycle operations serialize local reads, remote key
changes, and persistence under the same kind of lock; simultaneous rotations or
deployment associations cannot overwrite newer credential state.
Cloud-provider deployment still requires the selected provider's API, but it
does not imply a hosted HoBo broker or relay requirement.

`test/command-inventory.test.ts` checks every canonical command is wired and
offers offline help. Command-specific tests exercise successful operations and
refusals; help alone does not establish deployment readiness.

`test/agent-plugin-bundle.test.ts` imports `scripts/agent/check-plugin.ts`, so
this package keeps `@hobo/agent-skills` in `devDependencies` for Vitest module
resolution when the agent-plugin scan helpers run from `@hobo/cli` tests.

Remote placement and claim endpoints must remain on the selected broker's
origin and contain no URL credentials (`HOBO_BROKER_ENDPOINT_UNSAFE`). Anonymous
session discovery may use a separate HTTPS host, but placement credentials and
claim tokens cannot be forwarded there. Session, placement, and claim POSTs
refuse redirects. `test/broker-remote-*.test.ts` pins this HTTP boundary.
Cloudflare/Vercel credentials select exact-resource resolvers unless an explicit
Pulumi adapter or live Pulumi setting takes precedence.

`identity agent discover|register|status|claim|poll|token|rotate|revoke` exposes
`@hobo/identity-auth-md` in the composed CLI. An explicitly selected broker can advertise
its protected resource through `resourceMetadataUrl`; a matching registration
then authenticates placement through a real `private_key_jwt` token exchange.
Human login, agent-principal claim, and infrastructure claim remain independent.
Infrastructure claim gates further agent management on the required key rotation;
revocation refuses further token exchange and placement. Credentials stay in
owner-only local files. `test/auth-md-https.test.ts` proves the complete flow over
self-hosted HTTPS, including scope refusals, replacement-key proof, and revocation.
See [auth.md CLI configuration](../../packages/identity/auth-md/README.md#cli-integration).

Local launch, receipt, and lifecycle event payloads have executable
Protobuf/CUE contracts in `data-models/composition.*`. Credential material stays
in separate owner-only files; receipts and lifecycle facts contain references.
Live provider acceptance requires a reachable target and that provider's
credentials when applicable.

## Deployment and build execution

Without a selected live cloud backend, product `up` hosts the source Bindle in
a persistent self-hosted worker using the existing local Yard serving engine.
The CLI returns only after a real HTTP readiness probe. Authenticated loopback
control verifies lease and process identity for reuse and shutdown. Temporary
expiry closes the server and records teardown. No broker or relay account is
needed. `hobo dev --serve` remains the foreground development loop.

Explicit cloud configuration selects the existing live IaC providers.
`createDefaultYardRuntime` also remains available for explicitly injected
deterministic library fixtures; product `up` does not treat its in-memory backend
as a live deployment. IaC selection lives in `src/compose.ts`:

| Path | When |
|---|---|
| Persistent local Yard worker | Product default with a loadable source Bindle |
| In-memory Pulumi stand-in | Explicitly injected library/test runtime |
| Real Pulumi Automation/CLI | `HOBO_PULUMI_LIVE=1` (engine- and credential-gated); programs and `file://` state go in `HOBO_PULUMI_WORKDIR`, which is kept and encrypted under a passphrase the owner provisions once in the secret store as `HOBO_PULUMI_STATE_PASSPHRASE` (`src/owner-keys.ts` reads it into the process's trusted vault; a missing key is refused because the store has no atomic create). If the workspace already has state, provision its original passphrase. `PULUMI_CONFIG_PASSPHRASE` in the environment is not read. Without a retained workspace, a disposable `hobo-pulumi-live-*` directory is removed when the process ends (one `hobo:` line on stderr names it) |
| Direct-HTTP Cloudflare resolver plane | A brokered or explicitly injected `CLOUDFLARE_API_TOKEN` plus `CLOUDFLARE_ACCOUNT_ID`; production hosting configuration required |
| Direct-HTTP Vercel resolver plane | A brokered or explicitly injected `VERCEL_TOKEN` (and `VERCEL_TEAM_ID`, or `VERCEL_ORG_ID`, for a project in a team); production hosting configuration required |

Whichever lane runs, a placement on a secret store (`hobo add infisical |
bitwarden | 1password`, port `secretRef`) is executed by
`withSecretRefExecution` (`src/secret-ref-executor.ts`): it opens the owner's
store without a page (found through the locator in the owner's HoBo settings), refuses a store
that did not open (`HOBO_SECRET_REF_STORE_UNAVAILABLE`) or is not the one the
plan chose (`HOBO_SECRET_REF_STORE_MISMATCH`), and returns the reference the
workload reads at run time; nothing is provisioned, and destroy leaves the
store's entries alone. The placement's outputs name the provider junctions
needed between the store's Yard and its readers (`secretRefJunctions`). These
declarations do not provision or verify connectivity or workload credentials.
The binary reads the locator from the project selected by `--cwd`. Embedding
hosts must pass an absolute `projectDir` to `createDefaultYardRuntime` (or
provide a store opener when selecting an IaC provider); without one, secret
references refuse rather than reading a different project's locator.

The composed `hobo` never takes a real deploy token from its own process
environment: `deployEnvironment()` in `src/compose.ts` drops a
`VERCEL_TOKEN` or `CLOUDFLARE_API_TOKEN` that is not an OpenSesame `osr_`
surrogate before IaC selection, so a token exported in a shell (and visible to
every child process) selects nothing and the run falls back to the local Yard.
The resolver plane receives a surrogate (the OpenSesame relaunch below) or a
credential explicitly supplied by an embedding host. For relay delivery,
`hobo ci up` passes the owner's store credential in the run's trusted vault.

When a CI or CD identity or session is missing or unverified, run the relevant
`hobo ci up --hand-off` or `hobo cd up --hand-off` setup ceremony. Use both when
the deployment needs both families. A CI connection check does not establish
that the CD connection is ready. Remote agents follow the
[HoBo deployment skill](../../.agents/skills/hobo-deploy/SKILL.md): before
opening a form, verify that its owner settings remain private; otherwise report
the missing capability instead of collecting identifiers or values in chat.
The transcript audit flags known private fields in nested owner-tool inputs and
results, including API keys and numeric identifiers, without printing their values.

Changing the selection invalidates the old session and prevents an earlier
sign-in from restoring it after the change.
An MCP server seals that kept sign-in in the same private state directory as
the owner write guard. The next server restores it into the project vault. A
successful sign-in replaces the sealed copy. Invalidating the session or
changing the selection removes it. The sealing key stays in that directory
and is not written to logs.

The MCP owner session records an opaque write-ahead marker under the owner's
private state directory before changing a secret store. A lost response or a
server crash before the write callback returns leaves the scope blocked;
restarting HoBo or waiting does not establish whether the provider can still
apply the request. The marker contains
no store coordinates or credentials. Current owner-store adapters cannot prove
that an interrupted request has reached a terminal state, so HoBo cannot yet
clear such a marker automatically. A verified provider operation receipt tied
to the original request is required for safe recovery.
Changing the owner selection rotates an opaque local scope generation. Another
server using the same scope discards its cached selection and credentials when
it detects the change, and a stale write is refused before dispatch. A new
server session asks for a fresh private choice instead of restoring an older
saved store after a selection change. The project directory must exist and
resolve to the same canonical path before and after a protected operation. A
detected change to a project symlink invalidates the owner session and requires
a fresh choice.
The same scoped state records a monotonic revision for owner-store setting
changes and protected secret writes. A release handle can detect a change even
if the previous value is restored; the active setup session can continue its
own writes.
Read-only preparation takes a clear snapshot of the selection and revisions
without holding a write marker. Before an effect starts, HoBo compares that
snapshot and records the write in one transaction. A canceled or crashed
reader cannot dispatch later after another scoped operation has started.
All HoBo processes sharing this scope must use the same guard protocol. Stop
older owner servers before upgrading; versions that do not maintain these
revisions cannot participate in this protection.
An owner-session proof revision detects changes by revision-aware writers, but
does not establish that an unguarded writer is absent. Reusing owner approval
requires an independently verified exclusive protocol authority; otherwise a
protected operation needs fresh owner authorization.

This guard coordinates only processes using the same persistent state directory
and the same canonical project path and CI or CD family. Two checkouts or hosts
can select the same store without sharing this guard; it is not a global store
or production fence. Shared mutations need a shared atomic coordinator or
provider-enforced idempotency.
After a write callback returns successfully, the marker is removed. A crash
before the caller records that success can still cause a completed operation to
be retried; preventing that requires a durable operation key and receipt.
That limitation includes one-time Infisical and Bitwarden bootstrap tokens:
the current flow has no verified owner-only durable receipt for their values.
The directory is under `XDG_STATE_HOME` or `~/.local/state`, independent of
`HOBO_HOME`. The filesystem and platform must honor SQLite locking and
durable file synchronization, directory synchronization for the entire state
directory ancestry, and no-follow file opens.
Network and virtual filesystems can violate these requirements even when a sync
call succeeds; use a local filesystem whose SQLite locking and sync semantics
are verified. The guard trusts the current user and the filesystem root owner.
Windows runtimes without these primitives cannot perform protected writes or
change the owner selection; read-only use of an existing selection remains
available. When the durable state becomes available again, the owner session
must be refreshed before a protected write.
Removing or rolling back the state directory also removes this protection;
do not delete a marker to force a retry.

Vercel source preparation builds a file manifest from a pinned commit without
contacting the provider or deploying. The [CD guide](./CD.md#delivery-as-code)
describes archive fallback, the synthetic emulator's aggregate limit, and the
authorization still required before production dispatch.

The Vercel fixture helper (`src/vercel-deploy-provider.ts`,
`createVercelDeployProvider({ fixtureArtifact: true, token })`, which
`selectIacProvider` never picks) deploys first, with one
`POST /v13/deployments`. Only when Vercel refuses that because the project
does not exist (404 `not_found`, "Project not found") does it create the project
with `POST /v9/projects` and deploy once more. A 409 there whose `error.code` is
`conflict` means it was made meanwhile, and a refusal of the deployment after it
names that 409's reason (the reason cut at 200 characters, the note kept whole,
and the refusal's own text cut to leave it room); any other 409 is a refusal
like any other. So its first deploy from an account that has never seen the
project deploys instead of failing, and a deploy to an existing project is one
request. Any other refusal, or a second one, is a `VercelApiError` carrying
Vercel's status, `error.code` and `error.message`. A response body can echo the
request, and the executor keeps an error's message, so the error's `message` and
`apiMessage` have the token, and anything bearer- or credential-shaped, replaced
by `[redacted]`, and each is cut at 500 characters (a `…` marks the cut). The
token is looked for as sent; in base64, alone, as a Basic header's `:token`, and
as the part of a longer base64 value (such as `Bearer token`'s) that depends on
the token alone; as the base64 of its base64; and as the base64 of its
percent-encoding (`%XX`, either case). In each of those, every character may be
written as itself (a `/` also as JSON's `\/`), as a JSON escape `\uXXXX` (hex
in either case, after one backslash or more, as in JSON inside a JSON string),
percent-encoded byte by byte as `%XX` or, encoded twice, as `%25XX` (either
case), or as an HTML numeric reference, `&#xNN;` or `&#NN;` (either case, any
number of leading zeros, the `;` optional). A run of whitespace (a newline,
`\r\n`, spaces, tabs), control characters (NUL, ESC, DEL, NEL), format
characters (a soft hyphen, a zero-width space or joiner, a word joiner) or any
other default-ignorable code point (a variation selector, a combining grapheme
joiner, a Hangul filler), which a message shows as spaces or not at all, may
sit anywhere in it, inside an encoding too. A JSON body is also parsed and its strings, keys included,
searched before it is written back out; any other body, or one too deep to
write back out, is searched as text. The token is looked for again after the
rest of the redaction has run, so nothing it does brings the token back. The
error's `code` is kept only when it is a short identifier (letters, digits, `_`, `.` and `-`, at
most 64 characters, and nothing the redaction would change), and is otherwise
undefined. A request that gets no answer to read (the transport throws or
rejects, or a 2xx body cannot be read) is a `VercelTransportError`: its
`message` names the call and says what was thrown, down its `cause` chain and
into an `AggregateError`'s `errors` (eight parts at most), redacted and cut the
same way, and it keeps nothing of what was thrown, so it has no `cause`. A 2xx
body that is not JSON is named by a fixed reason, `response body was not JSON`,
and nothing of the body is quoted (a runtime's JSON error quotes its start, cut
short). A token that holds whitespace, or a control, format or other default-ignorable
character (CR, LF and NUL among them), is refused when the client is made,
before any request, by an error that does not quote it. A credential binding's
scope needs `POST` on `/v13/deployments`, and `POST` on `/v9/projects` for that
first deploy; it needs no `GET` on the project.

The project is created in the scope `teamId` names, or in the token's own scope
when there is no `teamId`. Vercel answers "Project not found" for a project that
lives only in another scope, so a missing `teamId`, or a wrong one the token can
still deploy to, does not fail: it creates a second project of that name there
and deploys to it. Set `teamId` (`createVercelClient({ token, teamId })`, or the
helper's `teamId`) for a project that lives in a team. `selectIacProvider`, and
so `hobo up`'s Vercel resolver plane, reads it from `VERCEL_TEAM_ID`, beside
`VERCEL_TOKEN`, else from `VERCEL_ORG_ID`, the Vercel CLI's name for
it, when that is a team id. The CLI writes a personal account's id
there too, and the Vercel CLI treats an `orgId` that starts with `team_` as a
team and any other as the user (its `getOrgById`, in
`packages/cli/src/util/projects/get-org-by-id.ts` of vercel/vercel); so does
this, and a `VERCEL_ORG_ID` that does not start with `team_` is taken as no
team. A bare `team_`, with nothing after it, names neither, and is refused
before anything is sent, with an error that names `VERCEL_ORG_ID`. So is a
`VERCEL_TEAM_ID` that is not a canonical `team_…` id — a slug or a name: the
resolvers compare it with the canonical `accountId` Vercel returns, so a slug
would read as a different team on every later read, after a create succeeded. Every entry
point (`createVercelClient` and `createVercelDeployProvider` too) takes a team
id trimmed, and takes an empty or blank one as none: with none, the deploy and
any create are in the token's own scope. The resolver plane's project lookups
and creates carry that `teamId`. A run whose credentials
come from OpenSesame (`HOBO_CREDENTIALS=opensesame`) keeps them too: the
relaunched `hobo` starts from `@hobo/secrets-opensesame`'s allowlisted
environment, and `VERCEL_TEAM_ID` and `VERCEL_ORG_ID`, team or account ids and
not credentials, are on that allowlist. The helper's outputs say what happened:
`projectCreated` is `"true"` when this deployment created the project and
`"false"` otherwise, and `scope` is the `teamId`, or `"token-default"` when
there is none: the scope Vercel gives a request with no `teamId`, which for a
team's token need not be a personal account.

**Deploying a commit instead of a file tree (`gitArtifact`).** A workspace
package that Vercel has to build from the repository is not a file tree to
upload: it is a commit. `createVercelDeployProvider({ token, projectName,
gitArtifact: { org, repo, ref, sha? } })` is the explicit alternative to
`fixtureArtifact` (the two together, or a git artifact with no `projectName`,
are refused when the provider is made). Its `apply` sends one
`POST /v13/deployments` whose body carries a `gitSource`
(`{ type: "github", org, repo, ref, sha? }`) in place of `files`:
`createVercelClient().createDeployment` takes either shape, and the file-tree
request is unchanged byte for byte. What a git deployment does differently:

- **Preview unless told otherwise.** The default target is `preview`, sent as a
  request with no `target` (Vercel reads that as preview); `target:
  "production"` is the only way to production, and any other target is refused
  when the provider is made.
- **No project settings unless given.** Vercel saves a deployment's
  `projectSettings` on the project, so a git deployment sends none and an
  existing project keeps its own; `gitArtifact.rootDirectory` sends
  `{ rootDirectory }` for a project that has none yet.
- **Configuration first, and only non-secret configuration.** `configuration`
  (a name-to-value map) is set on the project for the target's environment
  before the deployment, through `createVercelClient().setProjectEnv`: one
  `GET /v10/projects/{project}/env`, then a `POST` to the same path
  (`{ key, value, type: "plain", target: [environment] }`) for each name that
  environment lacks, and a `PATCH /v9/projects/{project}/env/{id}`
  (`{ value }`) for each plain variable of that environment alone whose value
  differs. A name already as asked is left alone, so a second run sends the
  read and the deployment and nothing else. It never asks Vercel to decrypt a
  value. Refused with a `VercelEnvRefusal`, before any write: a variable the
  project already holds encrypted or sensitive (the operator's), one shared
  with another environment under a different value (editing it would change an
  environment nobody asked to configure), and a listing that runs past one
  page.
- **Secrets are refused by name.** `src/vercel-env-policy.ts` screens every
  name and value before the first request: `isForbiddenSecretEnvKey` from
  `@hobo/bindles`, a storage integration's names (`DATABASE_*`, `POSTGRES_*`,
  `PG*`, `REDIS_*`, …), and any name with a credential word in it (`TOKEN`,
  `SECRET`, `KEY`, `PASSWORD`, `PRIVATE`, `CREDENTIAL`, `AUTH`, …); a value
  that looks like a connection string, a bearer header, a private key or a JWT,
  or that holds the client's own token; and a value with a control character.
  The refusal names the variable and never quotes a value. Connection strings
  and tokens reach a project from its operator or a storage integration; this
  path is never handed one, sends none, and provisions no storage.
- **`createMissingProject: false`** turns off the project create on "Project
  not found" (it defaults to `true`, the fixture path's behaviour). For a
  project that must already exist, such as a live service in a team, a wrong or
  missing `teamId` is then a refusal instead of a second project.

The outputs add, in the same string form: `artifact` (`"git"`),
`gitRepository` (`org/repo`), `gitRef`, `gitSha` (empty when not pinned), and
`configCreated`, `configUpdated` and `configUnchanged`, each the variable
names comma-joined. `planVercelGitDeployment(options)` returns the requests an
`apply` would send (method, path with the team query, JSON body, and when each
is sent), formed by the functions the client sends with and with no token, no
client and no network. A credential binding's scope for this mode needs `POST`
on `/v13/deployments`, and for configuration `GET` and `POST` on
`/v10/projects/{project}/env` and `PATCH` on `/v9/projects/{project}/env/*`.

Each request shape was checked against Vercel's REST reference (the pages are
named in `src/vercel-client.ts`). `contracts/vercel-git-deploy.pact.json` is
the hand-authored consumer pact for this boundary, and
`test/vercel-git-deploy.test.ts` replays it through `pactBackedTransport`
(`@hobo/testing-core`), which sequences the pact's own recorded listings so the
second-run claim is made against recorded states. **Status: exercised against
a fake transport only. No live deployment has been made from this repository
through this mode, and Vercel has not verified the pact.**

**`hobo deploy`: continuous delivery from the binary.** [`CD.md`](CD.md) is
the reference. Every `deploy`/`incident`/`serve cd` subcommand takes exactly
the flags it declares (typed by `@hobo/commands`'s subcommand table; anything else
is `Unknown option`) and runs without a Bindle in the working directory. Camps
come from topology files: `--yard <file,...>` or `HOBO_CD_TOPOLOGY` name a
Yard module (`apps/relay/deploy/yard.ts`) or a delivery module
exporting `yards`/`camps` (the runner fleet's `hobo.delivery.ts`), parsed once
with `data-models/cd_topology.proto` (`src/cd-topology.ts`); `pipeline apply
--file <module>` reads the module it applies too. Telemetry is exported only
when `OTEL_EXPORTER_OTLP_ENDPOINT` is set. `test/cd-md-examples.test.ts` runs
every CD.md example against `dist/bin/hobo.js`.

**Standalone bundle.** `pnpm run bundle:cli` builds a minified, self-contained
`hobo` (36 MB of code, 545 MB with the packages that cannot be bundled, against
3.0 GB for a production install of this package); see [CD.md](CD.md) for how it
locates data files, what it copies, and which release images ship bundled.

**`hobo ci deploy`: HoBo deploys its own CI relay.** The hosted relay
(`apps/relay`) is a HoBo app: its Bindle is
[`apps/relay/src/bindle.ts`](../../apps/relay/src/bindle.ts). `hobo ci
deploy` (`src/ci-relay-deploy.ts`, a subcommand of the `ci` verb beside `hobo ci
serve`) loads that Bindle from the project directory, checks it names no
provider (`assertNoBindleProviderSelection`), places it with the relay's Yard
(`apps/relay/deploy/yard.ts`, loaded and resolved by
`src/ci-relay-yard.ts`: the Yard names the provider, the project and repository;
the target names a Camp, and the binding rows that Camp requires project the
non-secret settings), and realizes it as one git-source Vercel deployment
through the git-artifact mode above: the non-secret settings first, then each of
the Bindle's resources applied through the provider the Yard names, which
deploys once. Only Vercel Yards are realized (`HOBO_CI_DEPLOY_YARD_PROVIDER`
otherwise). No workflow runs this deploy command: it reads the Vercel token
`owner://HOBO_CD_VERCEL_TOKEN` through the owner's store session, which no
GitHub Actions job holds.

Delivery planning also reads declared secret projections from Yards in the
relay's own Junction, keeping each projection under its source Yard. A declared
Junction is not evidence that provider ownership or connectivity has been
verified; the changed cross-Yard path still needs that evidence.

```sh
# From the repository root. Nothing is sent; no token is read.
hobo ci deploy --cwd apps/relay --ref main \
  --team team_… --set HOBO_CI_PUBLIC_URL=https://… --dry-run

# With the owner's store session (HoBo MCP's choose_secret_store): production,
# built by HoBo with the store coordinates bundled in, the cache attached first.
hobo ci deploy --cwd apps/relay --ref main \
  --sha <40-hex commit> --target production --build prebuilt --provision --wait
```

| Option | Meaning |
|---|---|
| `--ref <branch\|tag\|sha>` | the git ref Vercel builds (required) |
| `--repo <owner/name>` | the GitHub repository; default the Yard's `repository` property |
| `--sha <commit>` | pins the full commit sha, so a branch that moves cannot change what is deployed |
| `--project <name>` | the Vercel project; default the Yard's `project` property |
| `--target preview\|production` | default `preview`; production is never implied |
| `--team <team_id>` | the Vercel team, else `VERCEL_TEAM_ID`; a canonical `team_…` id, or the token's own scope when neither is set |
| `--set NAME=value` | a non-secret setting to apply for the target's environment first (repeatable): a `config()` `env.*` field, or an input a chosen binding asks for |
| `--root-directory <dir>` | sent as `projectSettings.rootDirectory`, which Vercel saves on the project |
| `--create-project` | create the project when Vercel has none by that name, with the Yard's `rootDirectory`; without it a missing project is a refusal |
| `--provision` | attach the Marketplace bindings the Camp chooses first, idempotently, with the Vercel CLI (`src/ci-relay-provision.ts`); a failure is reported, not fatal |
| `--wait` | wait up to 15 minutes for READY and verify the relay; requires `HOBO_CI_RELAY_PREVIEW_URL` for preview or `HOBO_CI_RELAY_URL` for production; ERROR, CANCELED or timeout is `HOBO_CI_DEPLOY_NOT_READY` |
| `--dry-run` | print the plan and send nothing |

A real run reads the deploy token from the owner's secret store as the
dedicated deploy reader, with the store coordinates from the owner store
session (`HOBO_CI_SECRET_STORE_SESSION_REQUIRED` without one; none is
committed); a token preloaded in an embedding
caller's vault never bypasses that reader. A `VERCEL_TOKEN` supplied in the
command's environment is ignored. When `--provision` runs the Vercel CLI, HoBo
passes that child the token from the run's fresh vault. The target project must
build `apps/relay` (or the chosen `--root-directory`), and Vercel's
GitHub integration must be able to read the
repository.

A credential-free binding may omit `deployOidcSubject` or carry the writer's
protected-environment subject. Any other nonempty subject is malformed and makes the
workflow gate fatal rather than a credential-free skip.

What it deliberately does not do:

- **Set a secret.** A `--set` must name a field the app's `config()` schema
  (`relayConfig`) declares with `env.*`; a field declared `secret.*`, an
  undeclared name, and any name or value the screen in
  `src/vercel-env-policy.ts` refuses are all rejected before the plan is
  formed (`HOBO_CI_DEPLOY_SETTING_REFUSED`), in a dry run too, and the refusal
  never echoes the value. The declared secrets are listed by name as "not set
  by this command".
- **Provision storage unasked.** Only `--provision` attaches anything, and only
  the Marketplace rows the Camp chooses (the relay's Upstash cache). A storage
  integration's variables (`DATABASE_*`, `POSTGRES_*`, `REDIS_*`, `KV_*`,
  `UPSTASH_*`, `TURSO_*`, `LIBSQL_*`, `BLOB_*`, `VALKEY_*`) are written by the
  integration, never set here. No store coordinate is ever a Vercel variable:
  every `INFISICAL_*` name, and any `*_PROJECT_ID`, `*_TEAM_ID`, `*_ORG_ID`,
  `*_IDENTITY_ID`, OIDC, subject or binding name, is refused
  (`src/vercel-env-policy.ts`).
- **Override the Yard.** A `--set` naming a setting the chosen bindings already
  set is refused; the Yard is changed instead.
- **Create the project, or reach production, unasked.**
- **Schedule anything.** The Bindle declares the repair schedule; this verb
  does not create a platform schedule or an external trigger for it.

The dry run prints the plan, and `--json` carries it as `data.plan`: a
`VercelGitDeploymentPlan` (`data-models/vercel_git_deployment.proto`, generated
into `src/_generated/vercel_git_deployment_pb.ts`) with its requests formed by
the functions the client sends with. `data-models/vercel_git_deployment.cue`
constrains the record (target is `preview` or `production` and always present;
the placement and the Yard's binding rows always present; no setting whose name
or value looks like a credential; request paths under the API; provisioning
commands are `vercel integration …` with no token argument), and its `fixtures/vercel_git_deployment/valid` files are the command's own
dry-run output for the real relay: `test/ci-relay-deploy.test.ts` compares the
two, so the record the schema vets is the record the command prints. A real run
prints the provider's outputs (deployment id and URL, target, scope, and which
settings were created, updated or left unchanged). **Status: exercised against
a fake transport only; no live deployment was made from this repository by this
change.**

```text
Dry run: nothing was sent to Vercel, and VERCEL_TOKEN was not read.
Deploy hobo-ci-relay (kv cache, secret config, queue hobo-ci, queue hobo-ci-intake, queue hobo-ci-lease-steps, schedule hobo-ci-repair, api relay)
  to Vercel project hobo-ci, scope team_hobo, target preview
  from github example/hobo@main
  into a project that must already exist (pass --create-project to create it)
Settings set for preview first (non-secret): HOBO_CI_PUBLIC_URL=https://ci.example.test
Not set by this command (the operator or a storage integration holds them): CRON_SECRET, HOBO_CI_BOOTSTRAP_TOKEN_SHA256, …
Requests to https://api.vercel.com:
  1. GET /v10/projects/hobo-ci/env?teamId=team_hobo
     always: read what the project holds, before any write
  2. POST /v10/projects/hobo-ci/env?teamId=team_hobo
     {"key":"HOBO_CI_PUBLIC_URL","value":"https://ci.example.test","type":"plain","target":["preview"]}
     only if HOBO_CI_PUBLIC_URL is not set for preview; a plain preview-only value that differs is edited instead, and one already as asked is left alone
  3. POST /v13/deployments?teamId=team_hobo
     {"name":"hobo-ci","project":"hobo-ci","gitSource":{"type":"github","org":"example","repo":"hobo","ref":"main"}}
     always: one deployment, built by Vercel from the commit
```

**Credentials from OpenSesame (`HOBO_CREDENTIALS=opensesame`, ADR-0170).**
The composed `hobo` then relaunches itself once, before composing anything, as
`opensesame dev --agent --schema <generated> run -- <this invocation>` (through
[`@hobo/secrets-opensesame`](../../packages/providers/secrets/opensesame/README.md)), reading
`hobo.credentials.json` (references only) from the directory the verb works in
(`--cwd`, else the working directory), and exits
with the run's status: the command's own, 77 for a tripwire, 128+n for a signal,
1 for a run that left placeholders or never started. The relaunched process
holds an `osr_` surrogate in `VERCEL_TOKEN`; `selectIacProvider` refuses anything
else with `OPENSESAME_PLACEHOLDERS_ONLY` before any request (it runs when the
runtime is composed, so a placeholder run stops there with status 1). Vercel only; AWS is
not brokered. `src/credentials-opensesame.ts`. An invocation that runs no verb
(`--help`, no verb, an unknown verb or option) needs no credential: it is answered
without starting OpenSesame, composed with none.

The `hobo` bin is `src/bin/hobo-launcher.ts`: it answers an invocation that names no verb (`hobo`, `--help`, a usage error) with `@hobo/commands` alone, whose output for those is the same, and imports the composed runtime in `src/bin/hobo.ts` only for a verb (and for `hobo fleet`, which parses its own arguments). That runtime registers the tsx loader for TypeScript bindle sources (`src/bindle.ts`) only when the verb is not asking for help. In the `hobo-cli` image `hobo --help` takes about 0.14 s. The image's bundle names `dist/bin/hobo-launcher.js` as an entry beside `hobo.js` and `hobo-mcp.js`, because the image's `hobo` wrapper starts the launcher; esbuild's code splitting keeps the launcher's `import("./hobo.js")` pointing at the bundled runtime.

`hobo-mcp` relaunches the same way (its tools run the same verbs), stdin and stdout
passing through to the relaunched server, but only with `OPENSESAME_STORE_PASSWORD`
in its environment: its stdin is the MCP stream, which OpenSesame would otherwise
read the store passphrase from. Without it, it starts nothing and exits 1 with one
`hobo: OPENSESAME_STORE_PASSWORD_REQUIRED` line. The library entry points
(`createComposedHoboCli`, `createDefaultYardRuntime`, `openBareMetalYard`) never
relaunch; outside a proxied run they throw the typed `OpenSesameCredentialsError`
when the runtime is composed.

The relaunch gets only the Node options that read no environment or code from disk
(`src/relaunch-node-options.ts`): `node --env-file=.env hobo up` does not re-read
`.env` in the run, and `--require`, any `--import` but hobo's own TypeScript loader,
and `--inspect` are left out too, from the command line and from `NODE_OPTIONS`, and
named on one `hobo:` line. A relaunched process that still holds another provider's credential
(`CLOUDFLARE_API_TOKEN`, `AWS_*`, `PULUMI_ACCESS_TOKEN`, … beside its surrogate) is
refused with `OPENSESAME_CREDENTIALS_BESIDE_SURROGATE`, which names the variables and
never their values. `HOBO_PULUMI_LIVE=1` is refused there too
(`OPENSESAME_LANE_NOT_BROKERED`): the live Pulumi engine authenticates with credentials
found outside OpenSesame, which only brokers Vercel's token.

Related execution paths:

- **`hobo login`** — fixture/OIDC session under `HOBO_HOME`; full production OIDC/SPIRE is not the default (`src/login-command.ts` `HONEST SCOPE`).
- **Build paths** — compiler-backed app imprints produce real Node bundles with
  runtime assets. Product WASM builds require the real componentizer; product
  container builds use a service Dockerfile with Docker Buildx or self-hosted
  BuildKit (`HOBO_CONTAINER_BUILDER=buildctl`). OCI archives include actual
  manifests, configuration and filesystem layers, with blob hashes and rootfs
  diff IDs verified. All output files and the manifest are replaced together
  after successful generation. Toolchain failures preserve the previous build.

**Pre-release:** `@hobo/cli` is **not published to npm** as a stable install story yet. Prefer the monorepo workspace binary until publish hygiene and CI-proven release land.

## Layering and runtime assembly

`@hobo/cli` sits in the apps layer and composes the packages below it:

```
@hobo/cli (apps, L3)
  ├─ @hobo/commands        (L3)  command factories + createHoboCli
  ├─ @hobo/control-plane      (L3)  gateway, orchestrator, executor, registry
  ├─ @hobo/bindles    (L3)  collection target types
  ├─ @hobo/data-cqrs       (L3)  in-memory actor host
  ├─ @hobo/runtime-local        (adapter, L2)  event store, component host, streamer
  ├─ @hobo/cloud-cloudflare  (adapter, L2)  capability provider
  └─ @hobo/core       (core, L0)  shared ports/types
```

`@hobo/commands` imports no infrastructure adapter; it accepts injected runtimes, and
this package supplies the concrete ones. `@hobo/cli` and `@hobo/core` do not
depend on Hono or any other HTTP framework; framework adapters are shared
packages such as `packages/providers/bindles/hono` (`pnpm add @hobo/bindles-hono`), and
examples only consume them.

`createDefaultYardRuntime()` assembles the cloud `YardRuntime` from existing
constructors:

- **Event store**: `@hobo/runtime-local`'s file-backed event store with a manual
  clock. All deploy verbs share one store, so `up` then `down` fold the same log.
- **Actor host**: `@hobo/data-cqrs`'s in-memory host; each resource is an actor whose
  state is folded from its event stream.
- **Executor and IaC**: `@hobo/control-plane`'s in-process executor over
  `selectIacProvider` (`src/compose.ts`). `createPulumiBackedIacProvider`
  resolves each resource's `ResourcePlan` from the durable `deployment.Planned`
  fact, lowers it with `provider.realize()` to a `hobo.iac-program/v1` program,
  and applies it through `@hobo/iac-pulumi`.
- **Credential broker and registry**: `@hobo/control-plane`'s in-process broker plus a
  provider registry built from `@hobo/cloud-cloudflare`.

`createDefaultDevRuntime()` and `createDefaultCollectionTarget()` assemble
`hobo dev` (runtime-local component host and Streamer, offline) and
`hobo collect`.

A deploy command goes through the gateway, which records past-tense events in the
shared event store. Resource actors reconcile desired and observed state through
the executor; the `DeploymentView` projection is rebuilt from those events, with
snapshot folding, and answers the CLI's queries. `hobo down` replays the same log
to tear resources down in reverse dependency order. Boundary payloads are parsed
by the `@hobo/commands` yard client and the `@hobo/control-plane` gateway; local launch,
receipt and lifecycle records are Protobuf/CUE models parsed through generated
messages.

### Runtime hosts

Host runtimes are separate packages under `packages/runtime/*`. The composition
root dispatches through `serveProjectOnHost` / `getRuntimeHost`.

| Surface | What HoBo runs | Package |
|---------|----------------|---------|
| local component host | bindle entrypoint as `(Request) => Response` | `@hobo/runtime-local` + `packages/providers/bindles/hono` |
| wasm host | bundles `src/<name>.ts` to wasi:http in Wasmtime sandboxes | `@hobo/runtime-wasm` |
| oci host | WASM packed as OCI, scheduled on Kubernetes through kubectl | `@hobo/runtime-oci` |
| cloud-native host | local mock and the explicitly registered Cloudflare remote handler | `@hobo/runtime-cloud-native` |
| mesh env | `x-hobo-env-*` when a Camp injects configuration | Camp mesh |

Bindle dependencies declare the runtime they need:

| Factory | Runtime required | Discovery |
|---------|------------------|-----------|
| `b.external({ connectionString, endpoints })` | none | links and public `services__*` endpoints only; no `ConnectionStrings__*` |
| `b.container({ image })` | oci | mesh + Kubernetes Deployment |
| `b.wasmComponent({ source })` | wasm | Wasmtime sandbox |
| `.withReference(...)` | none | alias of `dependsOn` |

The broker refuses placement with `required-runtime-unavailable` when a required
runtime is not installed:

```bash
hobo add runtime-wasm
hobo add runtime-oci
hobo yard ensure
```

### Broker targeting

`createBrokerAwareUpCommand` picks the broker in this order:

1. `--broker` / `--broker-uri`
2. `HOBO_BROKER` / `HOBO_BROKER_URI`
3. the default saved in `HOBO_HOME/profile.json` by `hobo login --broker`
4. the local embedded broker and Yard event-sourced lane

Remote brokers are discovered first through `.well-known/hobo-broker`. Anonymous
and `--temporary` deploys require `supportsAnonymous`. A claim rebinds ownership
locally (event store) or remotely (`--broker` + `--token`) without
re-provisioning. Human and agent principals stay distinct: the credential
presenter mints ES256 DPoP proofs and audience-bound JWT-SVIDs, verifying each
before sending it.

Validate integration changes with `pnpm --filter @hobo/cli run test`. Vitest loads workspace packages' built `dist` exports through Node rather than re-transforming that dependency graph through Vite; hobo's own source and tests still use the Vite loader. `@hobo/commands` stays on the Vite loader so dynamic bindle imports resolve `.js` specifiers in TypeScript sources.

## Local substrate auto-discovery (`src/local-substrates.ts`)

`seedLocalhostYard()` (`@hobo/yards`, ADR-0157) gives a default localhost
Station exactly one Yard — `yard:local` — decided from capability observations
alone. That seed is substrate-blind: it does not know whether this machine can
run WASM, OCI containers, a WSL2 guest, LXC/Incus, systemd-nspawn, or
Firecracker microVMs. `local-substrates.ts` supplies that axis and registers a
Yard per *available hosting substrate*, so the Station reflects what the box can
actually host.

```ts
import {
  defaultLocalSubstrateProbes,
  registerLocalSubstrateYards,
} from "@hobo/cli";

const { report, yards } = registerLocalSubstrateYards({
  probes: defaultLocalSubstrateProbes(),
  observations: stationCapabilityObservations,
});
```

- `LOCAL_SUBSTRATE_KINDS` — closed, frozen vocabulary: `firecracker`, `lxc`,
  `nspawn`, `oci`, `process`, `wasm`, `wsl2`.
- `defaultLocalSubstrateProbes(env?)` / `parseLocalSubstrateProbes(input)` — the
  only host access. Discovery itself is **pure over the injected probes**: no
  `process.env`, no `execSync`, no network, no clock, no randomness. Tests
  describe a whole machine as data.
- `discoverLocalSubstrates(probes, { now? })` — frozen report, one finding per
  kind, sorted by kind. Two calls with the same probes are deep-equal.
- `localSubstrateYards(report, { observations? })` / `registerLocalSubstrateYards`
  — Yards named `yard:local-<kind>` (`process` keeps `yard:local` and reuses the
  seed's own Yard record). `process` and `wsl2` reuse `seedLocalhostYard()`'s
  rows rather than duplicating its row table.
- `LocalSubstrateError` — typed, fail-closed refusals
  (`LOCAL_SUBSTRATE_PROBES_INVALID`, `LOCAL_SUBSTRATE_REPORT_INVALID`,
  `LOCAL_SUBSTRATE_KIND_UNKNOWN`, `LOCAL_SUBSTRATE_EVIDENCE_MISSING`), each
  carrying a `remediation` naming what to change.

### Detection rules and evidence

| Substrate | Present when | Evidence rows |
|---|---|---|
| `process` | always (this code runs in one) | `platform:<p>`, `node:<version>` |
| `wasm` | a toolchain binary (`wasmtime`/`wasmer`/`wasmedge`/`jco`) **or** Node >= 20's `WebAssembly` embedder | `bin:<path>`, `node-webassembly:<version>` |
| `oci` | a client binary (`docker`/`podman`/`nerdctl`) **or** an engine socket | `bin:<path>`, `sock:<path>` |
| `wsl2` | Linux **and** `/proc/version` carries the `WSL2` kernel marker | `file:/proc/version`, `file:/run/WSL`, `env:WSL_INTEROP`, `env:WSL_DISTRO_NAME`, `file:/proc/sys/fs/binfmt_misc/WSLInterop` |
| `lxc` | Linux **and** an `lxc`/`lxd`/`incus` binary or daemon socket | `bin:<path>`, `sock:<path>` |
| `nspawn` | Linux **and** `systemd-nspawn` on PATH **and** `/run/systemd/system` | `bin:<path>`, `file:/run/systemd/system` |
| `firecracker` | Linux **and** the `firecracker` binary **and** `/dev/kvm` | `bin:<path>`, `dev:/dev/kvm` |

`firecracker`, `lxc`, `nspawn`, and `wsl2` are Linux-only: on any other platform
they are reported absent with the platform as the reason and **no** evidence,
because nothing was probed.

### ADR-0042 fidelity per substrate

| Substrate | Fidelity | Why |
|---|---|---|
| `process` | seed rows (`real` / `simulated`) | reuses `seedLocalhostYard()`, whose labels are already audited (Node HTTP server `real`, in-memory queue `simulated`) |
| `wsl2` | seed rows (`real` / `simulated`) | detected from *inside* the guest, so hosting is the same in-process Node executor as `yard:local` |
| `wasm` | `simulated` | `runtime-local` does not execute real `.wasm` bytes today; a `wasmtime` binary on the box does not change what HoBo executes |
| `oci` | `camp-only` | `@hobo/runtime-oci` schedules through kubectl against a cluster; there is no path that places a workload into the local daemon |
| `lxc`, `nspawn`, `firecracker` | `camp-only` | the substrate is genuinely on the box, but HoBo has no local placement path — satisfying the profile needs a Camp |

### HONEST SCOPE (substrate discovery)

Discovery reports **evidence**, not working capability. Specifically:

- **A binary on PATH is not a running daemon.** `docker` or `lxc` on PATH proves
  the client exists; the engine may be stopped, remote, or unauthorized. When
  only a client is found, the finding's `detail` says "client binary only".
- **A socket on disk is not a reachable, authorized daemon.** No request is ever
  made — no network, no `execSync` — so an engine socket proves a path exists at
  a well-known location, nothing about whether a container would start.
- **`/dev/kvm` existing is not read/write access to it**, and `systemd-nspawn`
  plus a live systemd is not root privilege.
- **WSL1 vs WSL2** is distinguished only by the `WSL2` marker in the kernel
  string. When WSL interop is observed without that marker, the weaker claim is
  reported (`present: false`, evidence kept) rather than an unproven v2.
- **Node's `WebAssembly` embedder runs core modules, not components.** Without a
  toolchain binary the `wasm` finding says exactly that.
- **No substrate row means HoBo executes there.** Only the `process`/`wsl2` rows
  (inherited from the seed) are backed by an executor in this repo; everything
  else is `simulated` or `camp-only` on purpose.

## Resolver-backed deploy lane (`src/resolver-iac-provider.ts`)

`@hobo/core`'s `hobo.resource-resolver/v1` plane calls provider REST APIs
directly — no IaC engine, no state file. Until this module existed it stood
*beside* the deploy path rather than behind it: `cloudflareResolverRegistry()`
and `vercelResolverRegistry()` were reachable from a test and from nothing else.
`createResolverBackedIacProvider()` puts the plane behind `@hobo/control-plane`'s
`IacProvider` port, so `hobo up` / `down` / `drift` can drive it.

```ts
import {
  createFetchHttpTransport,
  createResolverBackedIacProvider,
} from "@hobo/cli";
import {
  cloudflareResolverRegistry,
  guardedCloudflareTransport,
} from "@hobo/cloud-cloudflare";

const iac = createResolverBackedIacProvider({
  store,                        // the durable store holding `deployment.Planned`
  registry: cloudflareResolverRegistry({ accountId, resolveCredential }),
  transport: guardedCloudflareTransport(
    createFetchHttpTransport(globalThis.fetch),
  ),
  credentialRef: "hobo-token://cloudflare/api-token", // a LOCATOR, never material
});
```

`IacProgram` is a thin execution descriptor and carries no desired state, so —
exactly like `src/pulumi-iac-provider.ts` — desired state is **recovered from the
durable `deployment.Planned` fact**, never fabricated: the plan node's
`productId` keys the resolver lookup (ADR-0157) and its `realizationParameters`
become `ResolveRequest.desired`.

### Selection precedence (`selectIacProvider`)

1. an explicit Pulumi `adapter` override, or `HOBO_PULUMI_LIVE=1` → the Pulumi
   lane (unchanged);
2. no cloud credential at all → the library runtime's in-memory Pulumi backend;
   product `up` uses the persistent local source-Bindle path instead;
3. a cloud credential accepted by the composition → the exact-resource
   resolver plane (Cloudflare with a token and account ID, else Vercel).

The committed hello-bindle upload helpers require explicit `fixtureArtifact:true`
and are never selected by environment. Their teardown performs native deletion
and an independent absence read; missing receipts and uncertain deletion refuse.
Existence alone reports content drift rather than claiming verified artifact identity.

### Fail-closed refusals (`ResolverIacError`, each with a `remediation`)

| Code | Fires when |
|---|---|
| `RESOLVER_IAC_PLAN_MISSING` | the deployment stream carries no `deployment.Planned` fact |
| `RESOLVER_IAC_RESOURCE_UNPLANNED` | the stored plan has no resource by that name |
| `RESOLVER_IAC_PRODUCT_UNDECIDED` | the plan node carries no `productId` |
| `RESOLVER_IAC_SLOT_UNDECIDED` | the node's capability port is outside the slot vocabulary |
| `RESOLVER_IAC_PRODUCT_UNREGISTERED` | no resolver is registered for that product |
| `RESOLVER_IAC_OUTPUT_RESERVED_KEY` | a resolver output would collide with the `hobo.resolver.` namespace |

`productId` and `realizationParameters` exist only on plans built with Yard
binding authority. **Absent means "not decided here", never "any product will
do"**, so a node without one is refused — the product is never inferred from the
port or the provider id, which is the naming-convention inference ADR-0144
forbids.

### Outputs, diff, and drift

`ResolveOutcome.outputs` land in `IacOutputs` under their own keys (non-string
JSON values are JSON-encoded rather than dropped; encoding is deterministic
because `parseResolveOutcome` sorts keys by code unit). The outcome's own
metadata lands under a reserved `hobo.resolver.` namespace:
`…contract`, `…action`, `…physicalId`, and `…diagnostics` (a JSON array, present
only when the resolver emitted any). A resolver output inside that namespace is
refused rather than shadowed.

### HONEST SCOPE (resolver deploy lane)

- **Nothing here has run against a live provider.** The whole module is proven
  against an *injected fake* transport modelling a provider account. A live
  deploy additionally needs real credentials, real network egress, and a real
  account — none of which a unit test supplies.
- **`preview` never claims zero changes it did not verify.** `IacDiff.changes`
  is a bare count with no "unknown", so a preview that could not look reports
  `RESOLVER_PREVIEW_UNDETERMINED` (`-1`) and says so in the summary. It reports
  `0` only when every declared parameter was observed *and* matched, except a
  **directive** that `read()` reports nothing for. A directive is a parameter
  the resolver lists in `ResourceResolver.directives` because it says how apply
  or delete acts rather than what the resource is (`restoreScheduled`,
  `forceDelete`; ADR-0175). Such a key is left out of the comparison, and the
  summary names it ("every compared declared parameter matches … Not compared:
  restoreScheduled …"). A directive key that `read()` does report is compared
  like any other. A resolver with no `read()` is always undetermined; so is a
  declared parameter that is not a directive and that the provider's read
  surface has no counterpart for (the change count is then a lower bound, and
  the summary says so).
- **`refresh` errs toward drift.** `IacDriftReport.drift` is a boolean with no
  "unknown" and `drift: false` is the claim "I looked and it matches", so
  anything unverified is reported as drift with
  `hobo.resolver.drift.determined = "false"` and a reason. The one exception is
  the same as preview's: a directive that `read()` reports nothing for is not
  state, so it is left out and named in `hobo.resolver.drift.reason` ("Not
  compared: …") instead of turning the report into drift. For a machine reader
  the same keys are in `hobo.resolver.drift.notCompared`, a sorted JSON list
  present only when a key was left out.
- **No state of its own.** This driver threads no `physicalId`, so convergence
  rests entirely on each resolver's deterministic-name lookup. The visible
  consequence is that a re-apply reports `adopt` rather than `noop` — honest,
  since the run neither created the resource nor knew its id.
- **`destroy` refuses what it cannot route.** "Already gone" at the provider is
  success (the resolvers treat a 404 that way), but a teardown whose plan cannot
  be recovered throws rather than reporting a green no-op over a real, billed
  resource.
- **No credential material anywhere.** `credentialRef` is a locator the host
  resolves at call time; provider error text is redacted by the resolvers
  themselves (`redactCloudflareText` and the Vercel equivalent) and re-raised
  here rather than re-redacted.
- **Preflight reports the resolver lane separately from the backend.**
  `describeDeployTarget` returns `lane: "resolver"` for credentialed
  Cloudflare/Vercel. It does not model explicit
  Pulumi adapter overrides or `HOBO_PULUMI_LIVE=1`; use `selectIacProvider`
  precedence above to determine those paths. Credential presence and a
  preflight `live` flag do not establish provider authorization or readiness.

## Local server and guest execution checks

`serve control` removes both signal handlers when either shutdown signal fires,
and propagates close failures to the command rather than producing an unhandled
rejection. `test/serve-control-command.test.ts` exercises binding, shutdown on
either signal, and returned URLs; it does not directly assert listener counts
or inject a close failure. The WASM guest execution test also checks tenant
environment injection through the separately bundled guest entry, which host
typechecking cannot cover.

### Budget-required local fallback

If the configured Yard cannot collect a manifest, `hobo up` and its preview
refuse to fall back to the embedded local lane when a hosting budget is required.
The fallback cannot reserve or enforce that budget. The command also checks
runtime and flag requirements again while preparing local placement and before
startup. The local fallback snapshots project inputs before loading the Bindle,
binds their digest into placement, and refuses observed changes before startup.
The persistent worker checks the same fingerprint before serving.

The fingerprint covers the project files selected by
`fingerprintLocalDeployment`; it excludes `node_modules`, local control state,
temporary files and the configured HoBo home. Before placement, HoBo copies the
selected bytes and their read/execute mode into a read-only, content-addressed
execution tree and verifies that the copy has the approved digest. Placement
and local execution load that tree, so a later working-tree edit and Node's
module cache cannot substitute a different Bindle. Dependencies in
`node_modules`, absolute or dynamic file
reads, same-user tampering with `.hobo`, and the configured HoBo home remain
outside the snapshot. Direct callers that supply a digest are responsible for
its provenance.

The bounded fallback model projects the following flow. It hides 22 internal
steps and treats the Yard's own result as an external decision.

```mermaid
stateDiagram-v2
  s0: Deployment is requested
  s1: Local fallback considered
  s2: Yard evaluates the request
  s3: Budget requirement refuses the request
  s4: Remote placement continues
  s5: Local workload being prepared
  s6: Yard supplies its own result
  s7: Budgeted fallback considered
  s8: Local preview being prepared
  s9: Local workload starts
  s10: Budget now required before local start
  s11: Local preview is returned
  s12: Budget now required before preview
  [*] --> s0
  s0 --> s1: consider local fallback
  s0 --> s2: ask the Yard
  s0 --> s3: require budget authority
  s0 --> s4: use remote placement
  s1 --> s5: prepare local work
  s1 --> s7: a budget becomes required
  s2 --> s1: the Yard has no usable manifest
  s2 --> s6: use the Yard result
  s2 --> s7: the Yard has no usable manifest
  s1 --> s8: prepare the preview
  s5 --> s9: start local work
  s5 --> s10: a budget becomes required
  s7 --> s3: require budget authority
  s8 --> s11: return the preview
  s8 --> s12: a budget becomes required
  s10 --> s3: require budget authority
  s12 --> s3: require budget authority
```

### Approved local execution copy

The local execution-copy model includes both the in-process path and the
persistent worker. TLC explores 48 states. The projection hides 27 steps that
stay in one visible state and suppresses 15 repeated edit steps. A separate
mutant that starts from the working tree reaches a counterexample after the
final source check; the execution-copy path below keeps the launched digest
equal to the digest placement approved.

```mermaid
stateDiagram-v2
  s0: Local deployment is requested
  s1: Changed or unavailable inputs are refused
  s2: Project inputs are under review
  s3: Approved execution copy is being created
  s4: Placement is authorizing the copied work
  s5: Placement approved the copied work
  s6: Local startup is being prepared
  s7: Startup inputs were checked
  s8: Working files changed after the final check
  s9: Approved copied work starts locally
  s10: Worker is checking the execution copy
  s11: Worker verified the execution copy
  s12: Worker received a corrupted execution copy
  [*] --> s0
  s0 --> s1: refuse unavailable inputs
  s0 --> s2: capture input digest
  s2 --> s3: review the inputs
  s3 --> s4: copy exact input bytes
  s2 --> s1: refuse changed inputs
  s4 --> s5: approve the copied work
  s3 --> s1: refuse a changed copy source
  s5 --> s6: prepare local startup
  s5 --> s1: refuse changed inputs
  s6 --> s7: check startup inputs
  s7 --> s8: working files change
  s7 --> s9: start from the execution copy
  s7 --> s10: start from the execution copy
  s6 --> s1: refuse changed inputs
  s8 --> s9: start from the execution copy
  s8 --> s10: start from the execution copy
  s10 --> s11: verify the worker copy
  s10 --> s12: execution copy is corrupted
  s11 --> s9: start from the worker copy
  s12 --> s10: execution copy is corrupted
  s12 --> s1: refuse a corrupted execution copy
```

## Wiring: turning the built pieces on

`hobo ci serve` turns on three relay pieces of ADR-0183 only when asked:
relay mode follows the project's `.hobo/ci.json` `relayJobs.answer` (never
the shell), automatic retry needs `HOBO_CI_AUTO_RETRY=1`, and the dashboard
with its read API needs `HOBO_CI_DASHBOARD=1`. The pull-admission poller runs
relay mode's rescue and sweep after each poll without waiting for them, and
the serve supplies the `@hobo/ci-dashboard` route. See
[CI.md](CI.md#host-a-local-relay) and the
[relay wiring](../../packages/providers/ci/gh-actions/README.md#wiring-turning-the-built-pieces-on).
`test/ci-serve.test.ts` drives the serve and its poller with each flag on
and off. Built, not proven: no serve has claimed a check job from GitHub yet.

## Alchemy Auth & Better Auth Onboarding (`hobo login --setup | --resume | --revoke`)

`@hobo/cli` declares `@alchemy.run/better-auth`, `@alchemy.run/doppler`, `@alchemy.run/infisical` and `alchemy` as its own dependencies. `@hobo/iac-alchemy` lists them only as optional peers, and the `hobo-cli` release image installs just what `@hobo/cli` declares, so without them the CLI fails to start with `ERR_MODULE_NOT_FOUND`.

`src/alchemy-auth-bootstrap.ts` wires `@hobo/iac-alchemy/environments` (`HoboAuth` `AuthProvider`, `createHoboSecretProviders` with `Secrets.ProcessEnv({ disabled: true })`, `Stage`), `@hobo/identity-better-auth/alchemy` (`readHoboBetterAuthConfig`, Node `node:sqlite` Kysely dialect, migrations, 5-op `SecondaryStorage`), and `@hobo/iac-alchemy/domain/identity` + `@hobo/iac-alchemy/host/identity` (`AuthOnboarding` Alchemy Domain on SQLite) into `hobo login` and `hobo doctor`:

- **Initial setup (`hobo login --setup`):** resolves `owner://HOBO_AUTH_SECRET` from the owner's secret store via Alchemy Secrets (never from `.env` or ambient `process.env`), runs Better Auth migrations, drives `AuthOnboarding` (`BeginOnboarding` → `ConfigureBetterAuthIssuer` → `BootstrapAuthWorkspace` saga → `Ready` → `EstablishAuthSession`), and writes only non-secret metadata (`alchemyAuth`: workspace ID, `owner://` signing-key locator, `sha256:` key fingerprint and session handle digest, box ID, expiry) to `$HOBO_HOME/profile.json`.
- **Same-box restart & cross-box reuse (`hobo login --resume`):** re-resolves `owner://HOBO_AUTH_SECRET` from the owner's secret store, verifies the Better Auth session cookie and confirms its handle digest and principal match the active `AuthOnboarding` session before authorizing a new machine (`--authorize-box`) and committing `ResumeAuthSession`.
- **Cross-box revocation & rotation (`hobo login --revoke`):** forwards `--stage`, fails closed if the Better Auth cookie is absent or `/sign-out` returns non-2xx, and revokes the session in `AuthOnboarding` only after issuer sign-out succeeds so all boxes fail closed; rotating `owner://HOBO_AUTH_SECRET` invalidates existing sessions immediately.
- **Diagnostics (`hobo doctor`):** reports `data.alchemyAuth` readiness (`configured`, `authProvider`, `signingKeyLocator`, `boxId`, `allowCrossBoxReuse`, `sessionExpired`) without exposing secret values.
