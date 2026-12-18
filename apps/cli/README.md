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

The `hobo deploy` binary opens the CD runtime directly. It retains owner-key
checks and process egress policy while leaving the default Yard, its provider
registry and its local event store unopened. Deployment and CI commands that
do not need the Yard use the command shell directly, so parsing their options
does not load the scaffolding or code generation factories.

The binary loads the owner keys required for the selected verb. Claim storage
and the Pulumi runtime read those keys from the same process-local vault in
`src/owner-key-vault.ts`. Neither consumer imports the command selector or
opens the owner's secret store to read a key.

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

## Serve a prebuilt website on a local Yard

If your checkout already has a folder of public files with `index.html`,
point HoBo at that folder. For example, from the checkout root run

```sh
hobo up --cwd ./dist
```

Open the printed loopback URL. HoBo wraps the files in a web Bindle in memory,
places it through the embedded broker and checks that HTTP GET returns 200
and the exact bytes of the approved index. Browser scripts stay in the browser.
HoBo runs no build, installs no application dependencies and publishes nothing
to a remote broker. Use a local component host. If hosting fails, run
`hobo doctor --cwd ./dist`.

| To | Run |
|---|---|
| Review files offline | `hobo inspect source --cwd ./dist --json` |
| Check the digest before starting a worker | `hobo up --cwd ./dist --what-if --json` |
| Recheck the same lease or replace it after files change | `hobo up --cwd ./dist --json` |
| Stop the local deployment | `hobo down --cwd ./dist` |

Read `data.staticSite` for the entry file, file count and total bytes.
Preview and deployment report `data.contentFingerprint`. A running deployment
also returns `data.primaryUrl`, `data.probe.status`, `data.reused`, the lease
in `data.deploymentId` and the selected Yard, provider, Camp and broker.
The worker serves a snapshot. Stop it before deleting the folder. Keep its
private `.hobo` state out of any public upload.

Use a dedicated output folder with a nonempty `index.html`. It can contain
HTML, CSS, JS, MJS, WASM, SVG, ICO, PNG, JPEG, WebP, AVIF, GIF, WOFF, WOFF2,
TTF, OTF, web manifests (`.webmanifest`) and a root `robots.txt`. A trailing
slash requests that directory's `index.html`. The limits are 4,096 entries,
16 directory levels, 16 MiB per file and 64 MiB total. Keep repository
metadata, hidden files, links, source maps, source directories, manifests
such as `package.json` and server configuration outside the folder. Check
the contents of the assets yourself for secrets.

For an existing trusted Bindle, run `hobo up --what-if` and `hobo up` from
its project root. For an immutable app package, choose the destination with
`hobo deploy camp list --yard ./yard.ts` using your trusted operator module.
Record its Freight with `hobo deploy freight record --file freight.json --yard ./yard.ts` and
promote that exact version with `hobo deploy promote <freight> --camp <camp>
--yard ./yard.ts`. The [registered Yard guide](CD.md#delivering-through-registered-yards)
covers matching the package to an authorized Station, Junction and Yard.

## Deployment operations

Use `hobo access operate '{"intent":"diagnose"}' --json` for a deployment
selected by the authenticated host. The MCP tool is `access` with the same
two arguments, `operate` and the JSON command. Both return the service
result in `data`. A missing host returns `unsupported`. A project directory,
camp or caller-supplied identity cannot select another deployment.
Pass operation arguments inside the JSON. The CLI refuses deployment flags
such as `--target`, `--check` or `--force` on this command.

Pass a verified `ResourceCommandHost` from `@hobo-labs/platform-sdk/operators`
to `createComposedHoboCli({ operations })`. To mount the console and API in
`hobo serve control`, use `createComposedHoboCli({controlMounts:{operations: mount}})`
with a per-request resolver as described by `@hobo/ui-control-api`. The server
owns its listener and home settings. Mounts cannot override them.

Configure `composeHoboMcp({ operations, ... })` with
a function resolving a fresh host for the authenticated principal on every
call. The CLI owner session is never reused as an agent grant.
For signed workload access, use `createAgentOperationSession(host, identity, source)`
with the existing identity service and an in-memory SVID reader. It rechecks the
signature, audience, tenant, agent subject and tool capability on every CLI
call. MCP callers can supply the verified SVID subject from `resolveAuthContext`.
Direct caller IDs must match the authenticated subject. An agent may also
use its exact gateway subject as the principal ID, or its short ID if that
subject names the same tenant and agent. The binding rejects delegation.
The consumer test exhausts 128 combinations of tenant, principal kind,
subject and identity aliases for the owner and an agent.

Review the returned action and rollback before forwarding a proposal's
approval object to the owner. Approval and execution are separate requests.
The SDK reference documents the allowed actions, five-minute expiry,
spending cap in millionths and audit lookup. Use `inspect` with the original
operation ID after any interrupted delivery.

The TypeScript command handler shares the SDK’s generated Protobuf and CUE
parser. `test/operations.test.ts` replays one decision through the SDK,
CLI, MCP, console and API. It checks concurrent delivery and refusal paths
alongside the SDK, MCP and control API PACT fixtures. Set
`PLAYWRIGHT_CHROMIUM_PATH` to run the narrow-screen browser case on a
machine without a Playwright browser installation.

Composed binaries: `dist/bin/hobo-launcher.js` (product `hobo`, which loads `dist/bin/hobo.js` for a verb) and `dist/bin/hobo-mcp.js`; the `hobo-cli` image bundles all three.
`createDefaultYardRuntime()` without a `dataDir` keeps its throwaway event store in a
`hobo-yard-*` directory under `TMPDIR` that the process owns and removes when it exits,
an uncaught error included (`src/owned-temp-dir.ts`). The `hobo` binary instead passes a
persistent data directory under `HOBO_HOME`; `hobo-mcp` and `createComposedHoboCli()`
use the temporary default. Every command names the HoBo home by one rule,
`resolveHoboHome` from `@hobo/core/hobo-home` (`defaultHoboHome` here delegates to it):
`HOBO_HOME` when it is set and not blank, trimmed and with a leading `~` expanded, else
`.hobo` under the user's home. A relative `HOBO_HOME` is refused, and a blank one counts
as unset, so `HOBO_HOME= hobo station init` uses `~/.hobo`. The wasmtime probe looks
under that home's `tools/`, where `hobo add` installs it. `hobo dev` serves from the same
resolved home; no CLI source reads `HOBO_HOME` itself (`test/hobo-home-one-rule.test.ts`
holds that; `src/fleet-home.ts` keeps its own `~/.hobo/fleet` default). The `hobo` binary
prepares that home before a verb that composes the local Yard runs: it creates it, and a
directory `--home` names, readable by their owner only (`0700`); a directory that already
exists keeps the mode it has. `hobo doctor`, `hobo deploy`, `hobo fleet` and the relay
verbs of `hobo ci` compose no local Yard and create what they store themselves. A home
it cannot use ends the run with `hobo: cannot use a HoBo home:`, the reason, and what to
set. `hobo --help`, a usage error and a verb `hobo` does not have (`hobo bogus`) run no
verb and write nothing to the home, nor to a directory `--home` names; their runtime uses
the temporary default. A `dataDir` you pass is yours and is never removed. As entry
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
Canonical verb list: `CANONICAL_VERBS` in `@hobo/cli-shell` (`packages/internal/core/cli-shell/src/verbs.ts`).

### Owner store session over MCP

Setup refusals check and audit the caller’s tool authorization before returning handoff or argument guidance. These checks never invoke the CLI.

`hobo-mcp`'s `choose_secret_store` connects the owner's secret store when an agent
connects (`src/mcp-store-choice.ts`, `src/owner-store-session.ts`). It asks the owner
through MCP form elicitation or the `ui://hobo/store-choice` MCP App, never through tool
arguments, writes the choice to the owner's locator for the project `cwd`
(`ownerLocator` in `@hobo/ci`), and signs in with `signInOwnerStore` over the MCP
owner channel. Opened stores stay in the server's memory, keyed by project and CI/CD
family.

By default, call `choose_secret_store` for the other family in the same
project to reuse the current provider sign-in. HoBo opens that family's
store with its own write guard. Bitwarden uses the same project or collection
and 1Password uses the same vault. Folder-based stores retain the requested
family's folder. GitHub App reads use the connected CI store and require
linked access for CD. The second connection lives
only in memory and ends when the original sign-in is revoked or replaced.
The owner can select another account or vault through the same tool with
`reselect: true`. Existing choices take priority. Start the trusted server
with `hobo-mcp --separate-owner-stores` to require independent selections
for CI and CD. Embedders set `ownerAccess` to `"separate"`. Delegated CD
hosts always disable reuse. Tool requests cannot relax host policy.

Its `credentials(cwd)` is the `@hobo/cd-core` `CredentialResolver` that `hobo deploy` passes to
the CD runtime: `owner://<NAME>` reads the store's CD entry and is the only locator it
resolves; an `env://<NAME>` locator is refused with a pointer to `choose_secret_store`,
because the process environment never holds credentials. Hostinger's resolvers receive
the owner's `HOSTINGER_API_TOKEN` only in their request header. `choose_secret_store` tool results and `ownerSecretsStatus` carry only
`established`, an optional agent-vault summary, and an optional relay session hint —
never which third-party vault is selected. In the CLI, `hobo doctor --json`
reports the project's CI and CD connections separately under
`ownerStoreSessions.ci` and `ownerStoreSessions.cd`. Both fields contain only an
`established` boolean. The legacy `ownerStoreSession` still describes CD alone.
Doctor reports open connections without opening another one. To use the other
family, call `choose_secret_store` with that family. HoBo tries eligible access
first. Doctor suggests `choose_secret_store` only when it can check both
connections and neither is established. When a new sign-in requires private
input and the host cannot show a form or MCP App, HoBo returns
`secure-form-unavailable`. Standard hosts seal the original sign-in beside the
owner's write guard for later runs in the same scope. Browser pairing keeps
both connections in memory for the active session. A `sign-in-needed` result carries only a refusal code, not a vendor-specific
message.

`store_owner_entries` is the optional later step that joins a Hostinger fleet: it fills the store with the provider entries HoBo reads
(`HOSTINGER_API_TOKEN`, `HOSTINGER_ARC_KUBECONFIG`, `HOBO_CI_ACCOUNT_TOKEN`, in `mcp-owner-entries.ts`): one host form per missing entry,
each value checked for shape and written with the selected family's session. Pass
`family: "ci"` for the CI store; the default is `"cd"`. Values go to `entries(cwd).write`,
never returned. It needs form elicitation and an established session. The server
declares `tools.listChanged` and sends `notifications/tools/list_changed` after
`notifications/initialized`, so a host that reconnects to a restarted server lists
its current tools.

Each verb tool in `tools/list` carries a `title` and MCP `annotations` derived
from its role (`mcp-tool-annotations.ts`). Read-only, diagnostics, observer
and observability roles, and every tool of a monitoring server except operator
controls, declare `readOnlyHint: true`, so hosts can run and cache them without
a write confirmation. `down` and `erase` declare `destructiveHint: true`.

## Command session enforcement

Set `HOBO_SESSION_MODE=required` in the managed launcher after verifying owner
login is configured on the deployment. Until that rollout, leaving the setting
unset preserves the existing command behavior. An unrecognized mode fails
closed. Deployment authorization and broker checks always apply. A launcher
setting alone cannot secure a server against clients that it does not manage.

The binary starts owner sign-in on demand at `https://hobo-ci.vercel.app`.
`hobo login`, `hobo ci` and `hobo cd` accept an explicit `--relay` HTTPS
origin. Choose only a relay you trust. Complete GitHub approval in your own
browser. The link and code appear together on stderr. With `--json`, stdout
contains the final result. The pending command continues once after
approval. The relay session and its credentials live in the current process
and end on close or expiry. A separate invocation will need its own approval.
Use a configured OIDC issuer and `hobo login` for a reusable profile. Replace
legacy fixture profiles by signing in again. If discovery or verification
fails, restore issuer access before retrying. Remove the profile session
and revoke its token at the issuer to end OIDC access.

CI never waits for device approval. In required mode use a verified OIDC
profile or the configured project store with workload identity for CI and
CD. A failed store lookup or an unavailable relay prevents the command
from running. Help, source inspection, diagnostics, recipe discovery,
planning and agent token recovery remain available. Sessions grant no
model access by themselves. The embedding host authorizes each inference
turn separately. For managed `ci serve` with an agent block, inject
`ciAgentHost` with trusted configuration, engine authorization and a lazy
runner. If the owner supplies a `queueProfile`, it must permit the `relay`
host, the full engine chain, and the configured publishing and token limits.
A host using Codex can compose `codexAgentHost` with `inferenceGrant`.
Without a host, use `--no-agent` for deterministic CI. Repository configuration
alone cannot enable managed inference.

### Migrating CI engineering schedules

Existing `agent` blocks, including `mode: "apply"`, keep their queue behavior
when the host omits `engineering`. They grant no new review, stewardship,
analytics or issue permissions. To opt one installation in, bind the existing
`ci serve` host to its repository and `--installation-id`. Return a
`CiEngineeringSchedules` object on the trusted host ports, or pass it to
`codexAgentHost`. Keep the project configuration and independent owner
approval for the engine chain. An embedded host can start with this preview.

```ts
const engineering: CiEngineeringSchedules = {
  mode: "dry-run",
  queueEnabled: () => false,
  authorize: (role, target) => grants.permits(role, target),
  schedules: {
    review: { intervalMs: 60_000, enabled: () => flags.review, run: review },
    stewardship: { intervalMs: 120_000, enabled: () => flags.stewardship, run: stewardship },
    analytics: { intervalMs: 900_000, enabled: () => flags.analytics, run: analytics },
    issues: { intervalMs: 3_600_000, enabled: () => flags.issues, run: issues },
  },
};
const ciAgentHost: CiAgentHost = async (target) => ({
  ...await approvedQueuePorts(target),
  engineering,
});
```

The host supplies the grant lookup, flags and role callbacks. With no mode
specified, the service defaults to dry-run. It reads pull evidence and emits
`agent.preview` progress records with the role, PR number and head SHA.
No queue pass or role callback runs. The preview uses a separate journal
so an observed revision remains eligible after promotion.

For live operation, set `mode: "execute"` and enable only approved roles.
Use `queueEnabled: () => flags.queue` with an independent queue grant.
The relay's existing tick sets the polling resolution. Each role's interval
is between 10 seconds and 24 hours. An optional `events` port supplies the
GitHub App bot's numeric `ownActorId` and `subscribe(receive, signal)`.
Forward the original GitHub event name, raw body and `X-Hub-Signature-256`
to `receive`. Detach the listener when the signal aborts. Signed events for
this installation and repository trigger reconciliation on the next tick.
Self-events and duplicate deliveries are ignored. Periodic polling continues
without an event source.

Each callback receives evidence and an abort signal. Bind a separate,
least-privileged publisher to each role. Recheck the current head and grant
before publication and respect cancellation. Keep protected workflow changes
as proposals for human review. The scheduler hands out no credentials, shell
or repository mutation port. A failed callback emits `agent.schedule_failed`
with the role and waits one interval before retrying.

For an emergency pause, revoke the relevant grant or set its flag to false.
Stop the service to abort active callbacks. Restart with `--no-agent` to
keep deterministic CI running alone. To downgrade, stop the service, remove
`engineering` from the host, and restore the previous approved queue settings.
Keep the evidence journals under `HOBO_HOME/ci/serve/agent` for a later
upgrade. Legacy queue startup ignores them.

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

The embedded local-process proof covers HoBo service fees for process
hosting only. An OCI or Wasm workload needs separate authorization. The broker
checks both declared and inferred requirements, including during admission.
Machine costs and third-party charges remain the owner's responsibility.

### Approved local container Bindles

On Linux, a container-only Bindle can use Docker Engine and Compose v2 through
the same `hobo up` and `hobo down` lifecycle. Run `hobo doctor` in the project
to check local readiness. The embedded broker requires a distinct zero-fee
proof bound to the request, graph, project snapshot and private approval.
A local `container` declaration alone grants no Docker access.

Declare each service with `b.container`, declare its dependencies with
`.dependsOn`, and expose one HTTP endpoint. Provide `local.compose.json`
with the same services, images and dependencies, a health check for every
service and one matching port on 127.0.0.1. All private networks must be
internal or disabled. Review the full project, including all image sources,
before preparing an approval on a dedicated local host.

Keep the owner-only approval under
`$HOBO_HOME/local-containers/<sha256-of-canonical-project-path>.json`
outside the project. Its schema is `hobo.local-containers/v1`. It pins
the canonical project path, Compose digest, local image IDs, mounted file
digests, optional external assets and owner entry encodings. Relative file
mounts are read-only and served from the approved snapshot. A Docker socket
mount requires explicit approval of one private service. Even a read-only
socket mount gives that service control over the daemon. Treat that image
and every file it executes as trusted host code.

The worker launches without pulling or building images. HoBo generates
credentials in the selected CD owner store and refuses to replace missing
keys when data volumes exist. Container administrators can read the service
environment. Reapplying the same Bindle checks the authenticated lease,
container identities, health and HTTP response. Stop with `hobo down`
before changing the approved deployment. Named volumes and owner entries
survive shutdown. Keep backups of both.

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
See [auth.md CLI configuration](../../packages/internal/identity/auth-md/README.md#cli-integration).

Local launch, receipt, and lifecycle event payloads have executable
Protobuf/CUE contracts in `data-models/composition.*`. Credential material stays
in separate owner-only files; receipts and lifecycle facts contain references.
Live provider acceptance requires a reachable target and that provider's
credentials when applicable.

## Review an existing app before importing

Run `hobo import inspect --cwd ./checkout` to review an ordinary application
checkout. For a local Compose service export, use
`hobo import inspect --cwd ./checkout file=compose-export.json --json`.
Use the JSON format emitted by Compose. The preview reads the export as data
and shows each service, named volume, hostname and secret reference once.
Prepare a verified backup and restore before moving state. Keep ownership and
traffic at the source until the destination passes health checks. Unknown
data size and downtime remain explicit, and the preview does not apply changes.

For a sanitized Railway project inventory or Vercel deployment inventory,
supply `file=<path> source=railway` or `file=<path> source=vercel`. Normalize
the inventory to a JSON object with a matching `source`, a nonempty
`services` name list, and optional name lists for `volumes`, `databases`,
`environmentNames`, `domains` and `functions`. Include only reviewed
resource names. Keep secrets and sealed configuration out of the file.
For Railway, include attached volumes and check ownership in the project.
For Vercel, list external data stores and functions separately from the app.

Review the named plan and resolve its blockers before any cutover. The
assessment reads a local inventory. The source account, data transfer and
route changes remain owner-managed.

## Deployment and build execution

Without a selected live cloud backend, product `up` hosts the source Bindle in
a persistent self-hosted worker using the existing local Yard serving engine.
The CLI returns only after a real HTTP readiness probe. Authenticated loopback
control verifies lease and process identity for reuse and shutdown. Temporary
expiry closes the server and records teardown. No broker or relay account is
needed. `hobo dev --serve` remains the foreground development loop.

Run `hobo dev --devenv --devenv-profile backend` to enter the project's
`devenv.nix` shell with the declared `backend` profile before starting the
local loop. Omit the profile to use the base shell. This opt-in requires
the `devenv` executable on `PATH`. Plain `hobo dev` and `--no-devenv` require
no Nix installation. The local Yard still runs the project and reports its
existing service fidelity.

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

`hobo cd up` creates a missing CD journal member only after claiming it in the
owner store, so two concurrent runs create one Neon database. Infisical,
Bitwarden Secrets Manager, a Bitwarden vault and 1Password all offer the claim.
A store without it refuses with `HOBO_CD_JOURNAL_CLAIM_UNAVAILABLE`.

For a hosted Vercel release interrupted after submission, resume observation
of the original operation. HoBo checks the saved job identity, current production
revision and all approved aliases before clearing its project lock. A conflicting
job, a changed alias or an offline project keeps the release on hold.

For the HoBo.CD Vercel service, stage the production deployment upstream
without assigning domains. Supply its immutable identity and the current
production deployment to `hobo cd up` using the flags below.

```text
hobo cd up --staged-team team_ID --staged-project prj_ID --staged-deployment dpl_ID --staged-sha SHA --from dpl_PREVIOUS
```

Use the full lowercase commit SHA and `--from none` only for an empty
production target. The upstream build must bundle the owner-authorized CD
store binding. Its Vercel metadata must include `hoboSha` (the SHA),
`hoboFreight` (`hobo-cd-` followed by the SHA), and `hoboCdBindingSha256`
(the lowercase SHA-256 hex digest of the exact UTF-8 binding text).
For the direct owner's MCP setup call, start with `up --hand-off` and
supply the same five pairs in the same call. An agent with delegated
release access cannot use this setup flow.
Keep the binding itself private. CD checks these values, project, team,
readiness and predecessor before promotion, then verifies production by ID.
It never creates the project or runs a build. A preview returns
`BUILD_REQUIRED`. For recovery, select the previous verified production
deployment with its own metadata and supply the current ID as `--from`.
Resolve `UNKNOWN_OUTCOME` against the production pointer and original
operation before issuing any other change.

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

For [prebuilt applications](CD.md#delivering-through-registered-yards), register
the Station, Junction and provider Yards in one trusted module. CD resolves each
service against the destination Camp grant before the first write. Inspect
`trails` in the JSON deployment logs to follow each service through promotion
and rollback. Progressive traffic and data handover require their own registered
Station routing and fenced Trails connections. An embedder of
`openCdRuntime` can pass `importModule` to read those modules itself, as the
Yard tests do instead of replacing the shared default importer; like
`topology`, it is refused for an enrolled Yard.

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
`src/ci-relay-yard.ts`, which type-checks a TypeScript Yard module with
`typeCheckTypeScriptModule` before importing it and refuses it with
`HOBO_MODULE_TYPE_ERROR`, as `importTypeScriptModule` does for every TypeScript
Bindle and delivery module. The check runs `tsrs --noEmit` against the module's
nearest `tsconfig.json` and records a pass in `<HOBO_HOME>/cache/module-types`,
keyed by a hash of the module, its local imports and its tsconfig chain; for the
relay Yard it costs 0.29 s CPU cold and 0.09 s warm. The Yard names the provider, the project and repository;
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

For the hosted CI relay, run `hobo can-deploy` in the relay Bindle directory
through the same HoBo MCP session that selected the CI store with
`choose_secret_store`. This check reads the bound production folder, validates
the runtime configuration and checks the owner account and public origin.
Missing and invalid entries are reported by name only. A dry run describes
the plan without verifying that folder.

Live relay delivery checks the folder before calling Vercel, including when
staging a preview. If the owner channel supports private forms and authorized
writes, HoBo requests only the affected entries and a one-use writer sign-in.
It validates the proposed configuration, writes to the bound folder and reads
it again before proceeding. Use `hobo ci app create` for a new GitHub App.
Keep credentials out of chat, command arguments, project files and deployment
variables. If the store cannot be verified, reconnect in the owner session
and rerun `hobo can-deploy`.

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
[`@hobo/secrets-opensesame`](../../packages/internal/providers/secrets/opensesame/README.md)), reading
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

The `hobo` bin is `src/bin/hobo-launcher.ts`: it answers an invocation that names no verb (`hobo`, `--help`, a usage error) with `@hobo/commands` alone, whose output for those is the same, and imports the composed runtime in `src/bin/hobo.ts` only for a verb (and for `hobo fleet`, which parses its own arguments). That runtime registers its TypeScript loader (`src/typescript-loader.ts`, an in-thread `module.registerHooks` loader that strips types with the exact-pinned `oxc-transform`) for TypeScript bindle sources (`src/bindle.ts`) only when the verb is not asking for help; HoBo does not use `tsx`. `hobo-mcp`'s server registers the same loader before it serves, so `dev`, `plan` and `up` load a TypeScript Bindle through MCP as they do from the terminal. Child processes that run TypeScript (the local deployment worker, a relaunch from source) get the same loader with `--import`. In the `hobo-cli` image `hobo --help` takes about 0.14 s. The image's bundle names `dist/bin/hobo-launcher.js` as an entry beside `hobo.js` and `hobo-mcp.js`, because the image's `hobo` wrapper starts the launcher; esbuild's code splitting keeps the launcher's `import("./hobo.js")` pointing at the bundled runtime.

`hobo-mcp` relaunches the same way (its tools run the same verbs), stdin and stdout
passing through to the relaunched server, but only with `OPENSESAME_STORE_PASSWORD`
in its environment: its stdin is the MCP stream, which OpenSesame would otherwise
read the store passphrase from. Without it, it starts nothing and exits 1 with one
`hobo: OPENSESAME_STORE_PASSWORD_REQUIRED` line. The library entry points
(`createComposedHoboCli`, `createDefaultYardRuntime`, `openBareMetalYard`) never
relaunch; outside a proxied run they throw the typed `OpenSesameCredentialsError`
when the runtime is composed.

`test/mcp-cold-start.test.ts` starts `hobo-mcp` through the launcher registered in
`.cursor/mcp.json`, unchanged, from a fresh top-level Git checkout in a temporary
directory whose entries link to this repository. The launcher refuses a checkout
nested under another one ("HoBo MCP cannot select a nested Git checkout."), so the
test runs the same way from a top-level clone and from a worktree nested in
another checkout; `test/doctor-agent-tooling.test.ts` at the repository root
covers that refusal.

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
packages such as `packages/internal/providers/bindles/hono` (`pnpm add @hobo/bindles-hono`), and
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
messages. Flags, profile fields, plugin exports and other parsed records are read by
own property only, and records rebuilt from parsed input (CD wire output, the
Agent37 CI proposal) use null prototypes, so keys such as `__proto__` and
`constructor` stay data.

### Local hosting

Run `hobo up` from the application project to deploy its Bindle. For local
hosting, HoBo configures the local Yard, starts the embedded broker and prepares
runtime tools automatically. Existing local configuration is preserved.

Use `hobo doctor` to inspect local configuration, broker state and runtime
tools without installing anything. Pass the same `--home <path>` to both
commands to use a separate HoBo home. Use `hobo down` from the same project to
stop the deployment.

### Authorized doctor assistance

Plain `hobo doctor` runs the existing checks without invoking a harness.
Use `--offline` to exclude both assistance and repairs.

* `hobo doctor --fix --json` removes group and other permissions from the
  selected owner's `profile.json` on POSIX. It verifies the file again after
  the change. The direct CLI requires a current user profile verified against
  the configured HTTPS OIDC issuer. It never starts sign-in. Review potential
  prior disclosure and rotate any exposed credentials separately.
* `hobo doctor --assist --json` requires a host with an approved runner.
  The runner receives only a fixed instruction and known finding IDs. It
  prioritizes one issue within 30 seconds. HoBo supplies the recommendation.
  The standalone binary has no inference authority by default.
* Combine the flags to request both operations. The repair is fixed by
  `--fix`, independent of the selected priority. A refused or malformed
  answer stops the operation before any change. No repair installs tools,
  writes deployment settings or executes commands from a model.

Inspect `data.assistance` for initial findings, priority and the repair
outcome (`verified` or `unchanged`). On `HOBO_DOCTOR_UNAVAILABLE`, check
permissions and session validity, then rerun plain diagnostics. The host must
supply an absolute home path and bind the session project to the project
directory. Grant the `doctor` port on `profile` only for the requested verbs
(`assist`, `fix`). Advice additionally requires `inference` on the reviewed
adapter with verb `run`. Agent callers need current delegation for each grant.

For embedded clients inject `doctorHost` into `createComposedHoboCli`.
Bind each invocation to a trusted session, authority, inference use, current
eligibility review and a tool-free `HarnessRunner` factory that verifies its
account against the grant. Keep credentials and callback wiring outside the
project. For a previously signed-in Codex profile use the same trusted inputs
with `codexDoctorHost(access, { profile, executable })`. The profile must be
dedicated and owner-only. An absent or different account stops the request.

### Runtime hosts

Host runtimes are separate packages under `packages/internal/runtime/*`. The composition
root dispatches through `serveProjectOnHost` / `getRuntimeHost`.

| Surface | What HoBo runs | Package |
|---------|----------------|---------|
| local component host | bindle entrypoint as `(Request) => Response` | `@hobo/runtime-local` + `packages/internal/providers/bindles/hono` |
| wasm host | bundles `src/<name>.ts` to wasi:http in Wasmtime sandboxes | `@hobo/runtime-wasm` |
| oci host | WASM packed as OCI, scheduled on Kubernetes through kubectl | `@hobo/runtime-oci` |
| cloud-native host | local mock and the explicitly registered Cloudflare remote handler | `@hobo/runtime-cloud-native` |
| mesh env | `x-hobo-env-*` when a Camp injects configuration | Camp mesh |

Records built from entries, such as injected env, service discovery, metadata
and outputs, keep keys such as `__proto__` as data.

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
hobo up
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

The copy holds the project's own files. When a `tsconfig*.json` in the project
extends a file outside it, as a monorepo's shared base does, the copy also
holds that file and every file it extends in turn, under `.hobo-extends/`, and
the `extends` paths point there. Those files are part of the digest, so a
change to a shared base needs a new approval. A base outside the project that
sets a path option (`baseUrl`, `paths`, `typeRoots`, `rootDir`, `rootDirs`,
`outDir`, `include`, `files`, `exclude` or `references`) is refused, because
its paths would change meaning in the copy.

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
the shell), automatic retry needs `HOBO_CI_AUTO_RETRY=1`, and the authenticated
read API needs `HOBO_CI_READ_API=1`. The pull-admission poller starts relay
mode’s rescue and sweep after each poll without waiting for them. See
[CI.md](CI.md#host-a-local-relay) and the
[relay wiring](../../packages/internal/providers/ci/gh-actions/README.md#wiring-turning-the-built-pieces-on).
`test/ci-serve.test.ts` checks relay mode with the project setting on and off. Built, not proven: no serve has claimed a check job from GitHub yet.

## Signing out of HoBo

Run `hobo login --logout` from the project where you signed in. Add
`--home <path>` to select another HoBo home or `--json` for one machine-readable
result. Sign-out works offline, including in CI. It closes this process's relay
session, clears the selected profile session and removes the current project's
`.hobo/session.json` only when the token, principal and tenant match. A repeat
is safe. It preserves station, broker, rail and Alchemy settings.

Run `hobo fleet logout` separately to delete the local fleet person token.
Fleet help and logout work offline even after a HoBo session expires.

Sign-out does not revoke issuer tokens, log out another process, scan other
projects, or disconnect the owner's secret store. Revoke credentials at the
issuer to invalidate copies elsewhere. Use `hobo login --revoke` separately
for Alchemy sessions. Sign in again after changing issuers.

HoBo replaces profile and project session files atomically with private files
(mode `0600` on POSIX). Keep their directories under your account and remove
group or public write access. A linked or malformed session file can prevent
cleanup. Check ownership and file integrity before retrying.

## Alchemy Auth & Better Auth Onboarding (`hobo login --setup | --resume | --revoke`)

`@hobo/cli` declares `@alchemy.run/better-auth`, `@alchemy.run/doppler`, `@alchemy.run/infisical` and `alchemy` as its own dependencies. `@hobo/iac-alchemy` lists them only as optional peers, and the `hobo-cli` release image installs just what `@hobo/cli` declares, so without them the CLI fails to start with `ERR_MODULE_NOT_FOUND`.

`src/alchemy-auth-bootstrap.ts` wires `@hobo/iac-alchemy/environments` (`HoboAuth` `AuthProvider`, `createHoboSecretProviders` with `Secrets.ProcessEnv({ disabled: true })`, `Stage`), `@hobo/identity-better-auth/alchemy` (`readHoboBetterAuthConfig`, Node `node:sqlite` Kysely dialect, migrations, 5-op `SecondaryStorage`), and `@hobo/iac-alchemy/domain/identity` + `@hobo/iac-alchemy/host/identity` (`AuthOnboarding` Alchemy Domain on SQLite) into `hobo login` and `hobo doctor`:

- **Initial setup (`hobo login --setup`):** resolves `owner://HOBO_AUTH_SECRET` from the owner's secret store via Alchemy Secrets (never from `.env` or ambient `process.env`), runs Better Auth migrations, drives `AuthOnboarding` (`BeginOnboarding` → `ConfigureBetterAuthIssuer` → `BootstrapAuthWorkspace` saga → `Ready` → `EstablishAuthSession`), and writes only non-secret metadata (`alchemyAuth`: workspace ID, `owner://` signing-key locator, `sha256:` key fingerprint and session handle digest, box ID, expiry) to `$HOBO_HOME/profile.json`.
- **Same-box restart & cross-box reuse (`hobo login --resume`):** re-resolves `owner://HOBO_AUTH_SECRET` from the owner's secret store, verifies the Better Auth session cookie and confirms its handle digest and principal match the active `AuthOnboarding` session before authorizing a new machine (`--authorize-box`) and committing `ResumeAuthSession`.
- **Cross-box revocation & rotation (`hobo login --revoke`):** forwards `--stage`, fails closed if the Better Auth cookie is absent or `/sign-out` returns non-2xx, and revokes the session in `AuthOnboarding` only after issuer sign-out succeeds so all boxes fail closed; rotating `owner://HOBO_AUTH_SECRET` invalidates existing sessions immediately.
- **Diagnostics (`hobo doctor`):** reports `data.alchemyAuth` readiness (`configured`, `authProvider`, `signingKeyLocator`, `boxId`, `allowCrossBoxReuse`, `sessionExpired`) without exposing secret values.
- **Toolchain (`hobo doctor`):** in a project with `mise.toml`, `data.toolchain` compares the installed `node`, `pnpm` and `turbo` against their pins in `mise.toml` and the `package.json` `packageManager`/`turbo` entries, and runs `mise doctor` and `pnpm doctor`; each drift or reported problem becomes a remediation line.


### Provider terms at registration

GitHub Actions, Blacksmith, and Depot publish their recorded terms URL and
review date in the capabilities manifest. `hobo add` shows the reference at
installation and returns it as `data.terms` in JSON. The operator's own vendor
agreement governs usage. Older capabilities documents may omit the reference.

## Check a folder or pinned image without running it

Run `hobo inspect source --cwd ./checkout` before importing an existing
project. For a workspace, add `root=apps/web`. To inspect an image, supply
`image=registry.example/team/app@sha256:<digest> port=8080` with a real
64-digit SHA-256 digest. Tags cannot identify an immutable build.

`hobo inspect source --help` shows the project declaration and winning
settings for a staging example. Append `--json` for automation. This command
runs before account setup, runtime initialization or source execution.
If detection is incomplete, correct the reported inputs before building.

## Review a CD proposal

Use `hobo cd propose` with `--preview`, the release and target digests,
the expected version and a reason. The preview requests no approval and
performs no deployment. For example, with the identifiers from a scoped
release read, run

```sh
hobo cd propose --app "$APP" --subject "$RELEASE_ID" --target-id "$TARGET_ID" \
  --expected-version "$VERSION" --reason "$REASON" --preview --json
```

Review the returned plan, source, destination, policy and predecessor.
Then replace `--preview` with `--reviewed --idempotency-key "$KEY"`,
using the exact `preview.idempotencyKey` from that response. Keep the
other arguments and identity unchanged. The delegated MCP CD tool uses
the same arguments and requires the matching Camp and proposal grant.
An agent must use its own preview key. A stale plan requires a fresh
read and review. A lost write receipt should be retried with the original
arguments and key.

The authenticated operator listener accepts a read-only POST to
`/v1/cd/actions/preview-proposal` with a v1 proposal draft. Its inspected
receipt lists the derived key, plan, target, source, policy and predecessor
digests in that order. The preview uses the same request limits and
session checks as action submission. Bind the controller's
`proposalInventory` to a verified reader of current tenant, target,
state version, revision, exposure and promotion digests. Health counts
alone cannot establish exposure. Without that reader, preview and
agent proposals fail closed. Human bearer grants remain user-only.
Delegate an agent through a separately authenticated operator session.

`test/cd-production-graph.test.ts` drives this controller review end to
end: it prepares the review, dispatches and replays the first target, then
advances the graph. The case alone takes about 10 s, the default limit, so the review setup
and the case each allow 30 s, as the replay step already did.

## Monitoring transports and operator control

A trusted host can pass a restricted `AuthContext` from `@hobo/mcp` to
`serveMcpStdio` or use `handleMonitoringPost` with a verifier that checks
the request credential, audience, project, tenant and live role. The POST
adapter rejects local operator authority. It supports JSON-RPC POST and
cursor polling. There is no server-sent event stream. Discovery and
`hobo://monitoring/` resources reflect the current grant. See
[the MCP query limits](../mcp/README.md#scoped-monitoring).

`hobo-mcp --monitor <absolute project dir> [--camp <camp>]` serves one
project read-only under the `sre` monitoring profile. The Camp defaults to
`local`. It lists `deploy` (status and logs only) and three sources:

| Source | Rows |
|---|---|
| `monitoring-health` | One row for the `hobo up` lease in `.hobo/local-deployment.json`: `healthy` while its process runs, `unhealthy` once it stops. No deployment, no row. |
| `monitoring-releases` | Up to 200 CD promotions from the HoBo home journal, oldest request first. |
| `monitoring-incidents` | The failed, rolled-back and rejected promotions among them. |

A journal that cannot be opened makes the read fail. It never answers as
an empty page. Other tools are not served, so register this server beside
the full `hobo-mcp` rather than in place of it. The HoBo Claude app reads
from it as `hobo-monitor`.

Keep monitoring separate from `createAgentOperator`. A trusted host must
resolve the latest run, actor grant and independent human decision inside
an exclusive run and environment lease. The review service authenticates
a different human from the requesting agent and its owner, then grants
the selected action on the exact `operatorDigest` resource at
`hobo:agent-control` until the earlier of the approval and proposal expiry.
Never accept lease or reviewer fields from a tool request.

The supplied `consumeOnce` must atomically claim the current decision,
debit its rate budget and append audit evidence before dispatch. Preserve
that claim across restart. Invalidate `current()` on session revocation,
supersession or lease loss. Reconcile uncertain delivery by digest before
considering a new proposal. Set the role ceiling to observe when verification,
policy or tested recovery is unavailable. Human cancel, deny and quarantine
do not depend on model health. Resume requires a fresh decision.

Queue access cannot publish. A publisher cannot reverse a deployment.
Pass `operator.reversal(runId)` as the authorization callback to the
supervised delivery advisor for the exact current Set and predecessor.
The operator initiates a request only. Verify actual recovery independently
before closing an incident.

## Pair a browser for relay delivery

A trusted host can import `runOwnerDevice` from `@hobo/cli/owner-device`.
Supply an owner-only HTTPS `origin` forwarding to an isolated `port`, the
clean relay checkout’s `apps/relay` directory as `cwd`, and the 40-character
`revision` on main. The listener binds all interfaces. Block direct access
to the port and preserve Host and Origin. The host and HTTPS gateway must
be trusted to serve the browser code. Disable request recording and use a
dedicated process with isolated HoBo state. Never expose this on a public
tunnel or use an untrusted checkout.

Deliver the verification URI and user code from `announce` privately to
the requesting owner. Never log either. Pair within ten minutes and keep
the same tab open. Reloading it uses a rotating, single-use reconnect
ticket in sessionStorage. Treat the tab and origin as private. The host
retains the selected store, scoped vault and pending step in memory. A
reload replaces the previous transport without extending expiry or
replaying an answer. No provider credentials, PIN or form values are saved
in browser storage. If tab storage is disabled, stay on the original page.
Five incorrect attempts or a lost session require a new
invocation. Review the revision and targets before selecting the store.
This pairs HoBo’s MCP forms. Bitwarden still requires its own enrollment
and device approval. Provisioning can create a project or collection, grant
machine access and issue a one-day token that survives the session. Never enter a master password or MFA code in HoBo.

The host runs preview and then production with provisioning and the
existing CI delivery gates. Both use the same in-memory CI owner session.
Use `report` for status and result codes and `signal` for cancellation.
The session closes on exit, cancellation or after thirty minutes. Cancellation
prevents subsequent targets. A target already running may finish. Check the
delivery journal before retrying.

For a standalone browser, pass an optional `invite(url)` callback to
`runOwnerDevice`. Deliver that private link to the owner outside an iframe.
Opening it does not issue a code. The first same-origin **Start pairing**
submission starts the ten-minute window and calls `announce` immediately.
Deliver the code separately to the owner. Unused invitations expire after
thirty minutes. Without `invite`, the host announces a code immediately.
Keep links, codes and form contents out of logs. A paired browser still
requires deployment consent and a working store session. A `refused` report
means neither deployment started. Only share the public result code.

Before provider approval, **Back** discards the current form and returns
to store selection. **Try again** keeps the selected store after a
correctable sign-in or settings error if it is still offered. Neither step extends the paired
session or resubmits a deployment. Enter credentials again when prompted.
For Bitwarden cloud, select a region. Only select self-hosting if you run
your own server. Confirm Bitwarden organization membership before approval.

The owner host loads the same TypeScript support as the CLI and checks both
deployment plans before announcing a code. A successful store sign-in belongs
to the paired HoBo session for that project and CI family. A failed target
does not discard it. Keep the paired tab open. **Retry** is available only
for a failure known to precede dispatch. Recheck the pinned checkout and
store access before resuming just that target. HoBo requires a promoted
preview and the same Freight in production. An ambiguous response or an
existing delivery record blocks replay. Reconcile the journal with Vercel
before another run.

The result screen retains the in-memory connection until **End session**,
cancellation, revocation, process exit or the original session deadline.
By default, the store sign-in lasts only for this process. Use
`storePolicy: "remember"` on a private, trusted host only with the owner's
permission. The deployment review explains retention. HoBo seals the selected
provider's settings and approved sign-in together using the existing owner
sign-in cache. This is scoped to the canonical project directory, CI family
and current store selection on that host. Use the same private state directory
when starting a new host. A provider can expire or revoke its own sessions.

When the owner has declined any further login requests, set
`storePolicy: "reuse-only"`. A missing saved connection stops the host before
a pairing code is issued. A rejected connection stops delivery without
prompting for credentials. A valid connection still requires browser pairing
and deployment approval. Neither approval nor credentials are saved in browser
storage. Use `hasDeviceStore(cwd)` to check for a readable saved selection
and `forgetDeviceStore(cwd)` to remove it. Removing the saved selection does
not revoke a live connection or provider-issued access. A store selected in
another project or before reselection cannot restore this connection.

The host reports an `OwnerDeviceFailure` with a stable `code` when an
owner operation cannot proceed. A busy profile permits at most three
read attempts. Corrupt, expired, or inaccessible saved sign-ins stop the
operation and leave the record in place. A provider refusal never triggers a
second sign-in during recovery.

When a pairing response is lost, the browser can retrieve the same encrypted
reply only while that handshake is unacknowledged. A second identical
handshake submission requires a transport failure followed by a negative
lookup. A later interruption uses the current ticket and a fresh browser key
to check progress without resending the previous form. The ticket rotates
without extending the session deadline. If delivery is uncertain, check the
delivery journal. HoBo does not automatically retry that deployment.

### Reuse Bitwarden for Vercel relay delivery

On Linux, install the [persistent owner service](deploy/owner-host/README.md) to keep the private MCP session and reader together across terminal disconnects. The service restores compatible saved access without prompting and checks the completed production receipt before serving configuration.

A trusted, continuously running owner host can use one CI session for
deployment and runtime reads. Keep the existing private MCP transport and
mount only the read handler on a stable HTTPS origin. The operator supplies
the origin and Vercel project metadata through trusted host configuration.
Never take those values from a tool request.

```ts
import { composeHoboMcp } from "@hobo/cli/owner-host";

const owner = composeHoboMcp({
  projectDir: relayDirectory,
  output: privateTransportOutput,
  remote: true,
  bitwardenRelay: {
    kind: "bitwarden-oidc",
    endpoint: readerOrigin,
    vercelTeamId, vercelTeamSlug, vercelProjectId, vercelProjectName,
    environment: "production",
  },
});
if (!owner.bitwardenRelay) throw new Error("Missing relay reader");
router.get("/v1/hobo/relay-config", owner.bitwardenRelay);
```

Pass the original Fetch Request with the canonical public URL. Disable
caching and request and response logging on this route. Use one process
for this route and the private MCP server and session. Select Bitwarden
through the existing owner flow. The host uses that selection for the
canonical relay project only. A missing binding uses the supplied metadata
without a vault write. A conflicting Bitwarden entry or an access failure
blocks delivery. Use separate owner access to isolate CI from CD.

Run the prebuilt preview and promote the same receipt through this session.
A staged deployment cannot read production configuration. Promotion
authorizes its ID and verifies the production origin before retiring the
previous grant. A failed promotion revokes the candidate. For an uncertain
result inspect the journal and the active Vercel deployment before retrying.
A replacement preview can supersede a stranded, unauthorized preview.

Call `await owner.close()` when ending the session. This stops runtime
reads. Expiry, a change of vault or process loss also requires a fresh
qualification. Keep the reader available throughout production service.
Transient pairing pages and delegated CD processes cannot host it. See
[reader requirements](../relay/CONFIG-SERVICE.md#bitwarden-through-an-owner-operated-reader).
