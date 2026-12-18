---
type: Reference
title: "HoBo CLI verbs"
description: "The canonical first-level `hobo` verbs and the retired or rejected commands that `docs:cli-lint` enforces."
tags: [hobo, cli]
---

# HoBo CLI verbs

From the installed repository root, run `pnpm hobo --help` to check the
[`@hobo/cli`](../../apps/cli/package.json) workspace CLI. Use `pnpm hobo <verb>`
for the commands below. **Do not run `npx hobo`.** It selects another
project’s npm package.

The first-level verbs of the `hobo` binary. `npm run docs:cli-lint` reads both
tables: fenced command examples may use only canonical verbs, and package
summaries may not list a retired or rejected one.

An option that takes a value accepts both `--name value` and `--name=value`
(`hobo dev --port=8080`). An empty inline value is refused, and so is an
inline value on a switch such as `--once=true`.

## Canonical CLI Verbs

| Verb | Role | Semantics | Implementation issues |
|---|---|---|---|
| `up` | lifecycle | Build, plan, gate, provision and deploy the project Bindle. HoBo prepares local hosting automatically when needed. Use `--home <path>` to select the HoBo home and `hobo doctor` to check readiness. Desired State Reconciliation makes re-runs idempotent and applies changed declarations as upserts. `--what-if` (aliases `--dry-run`, `--preview`) previews changes without applying them. `--mode incremental` (default) keeps undeclared resources and `--mode complete` prunes them. `--camp`, `--strategy`, `--to`, `--rollback`, `--seed` and `--restore` select a target or revision. `--broker` or `--broker-uri` target a remote broker through discovery. `--anonymous` or `--temporary` request an ephemeral deploy when discovery advertises support. HoBo uses the local embedded broker unless a flag, environment setting or profile selects another broker. | HOBO-130, HOBO-164, HOBO-198, HOBO-203, HOBO-208, HOBO-213, HOBO-219, HOBO-224, ADR-0131 |
| `down` | lifecycle | Tear down what `up` realized, in reverse dependency order. `--what-if` (aliases `--dry-run`, `--preview`) lists what would be destroyed. A later `up` re-creates it. | HOBO-132 |
| `dev` | local loop | Run against `runtime-local` with hot reload, replay, codegen-in-watch, and honest fidelity labels. Every workload lane participates: wasm components in any supported language recompile in-watch and OCI-fallback services restart-on-change per the dev-loop matrix. | HOBO-122, HOBO-190, HOBO-198, HOBO-392, HOBO-612 |
| `new` | local loop | Scaffold a runnable SDK program. | HOBO-118, HOBO-198 |
| `login` | identity | Obtain a dev SVID through OIDC; never paste provider keys. Optional `--broker` / `--broker-uri` associates a default remote broker on the HOBO_HOME profile (identity plane; not placement). | HOBO-136, HOBO-184 |
| `connection` | identity | Manage durable Station-owned Connections (create/authorize/list/get/revoke/rotate). Scoped by `--station` / profile.defaultStation. | HOBO-connection, ADR-0131 |
| `identity` | identity | Observe identity migration (status/inspect), or manage auth.md agent registration, claim, scoped token exchange, rotation and revocation (`agent discover/register/status/claim/poll/token/rotate/revoke`). Agent identity, human login and infrastructure ownership remain separate. | ADR-0132 |
| `trails` | migration | Observe continuous migration Trails (`status`, `plan`, `inspect`). App-owned recipes; identity continuous stays zero Bindle config (`identity.continuous` compose). | ADR-0134 |
| `access` | identity | Request elevated or cross-env access / break-glass (short-lived capability; audited). | ADR-0133 |
| `feature` | delivery | OpenFeature flags, canary, and experiment observe (`list`, `eval`, `set`, `kill`, `canary`, `experiment`). Sole app evaluation API is OpenFeature; no vendor SDKs. | ADR-0044, ADR-0083 |
| `deploy` | delivery | HoBo.CD continuous delivery: Freight (`freight record/list/show/yank/approve`), sources (`source define/list/poll`), pipelines (`pipeline apply/show/list`, including `--file hobo.delivery.ts`), windows (`window define/list/override`), promotion (`promote`, `status`, `logs`, `rollback`, `reconcile`, `preview`, `verify show`, `metrics`), agents (`agent token/enroll/approve-key/accept/run/revoke`), publishers, fleet (`campset`, `camp`, `placement`, `scores report`, `fanout`, `failover`, `rebalance`) and `compliance show`. Subcommands of one verb, not new verbs; `--simulate` is the only fixture path and labels every result. Secret-free status; no ambient credentials; agent principals propose by default. Reference: `apps/cli/CD.md`. | ADR-0083, ADR-0008, ADR-0182 |
| `ci` | delivery | Connect a GitHub repository to isolated CI (`enable`, `connect` alias), inspect its connection (`status`), and manage Actions runs (`list`/`ls`, `inspect`, `logs`, `grep`, `rerun`). Works without a Bindle. **Lifecycle family:** `ci up` / `ci down` / `ci plan` converge the CI project through the same engine as `up`/`down`/`plan`. `deploy` is the legacy single-relay path: it deploys the hosted relay's own Bindle to Vercel from a git ref (preview by default, `--dry-run` sends nothing). [Setup and Vercel parity](../../apps/cli/CI.md). | ADR-0071, ADR-0083 |
| `cd` | delivery | **Lifecycle family** for the CD project: `cd up` / `cd down` / `cd plan` / `cd status` converge it through the same engine as `up`/`down`/`plan`. Any other subcommand is `deploy` (`hobo cd freight list` ≡ `hobo deploy freight list`). | ADR-0182 |
| `fleet` | control plane | HoBo Fleet: sign a person in to the fleet authority (`login`, `logout`), enroll this device (`enroll --token-file`, `--oidc` or `--fleet`), run the agent (`run`, `service install/uninstall/status`), and read or manage fleets, members, tokens, sessions (`connect`, `cp`), submitted work (`submit`, `work show/logs`), the audit chain (`audit verify/export`) and operator tasks (`ops provision/ceremony/rotate-key/backup/restore`). Works without a Bindle. Reference: [`@hobo/fleet-core`](../../packages/internal/fleet/core/README.md). | ADR-0181 |
| `incident` | delivery | CD failure disposition (`status` lists failed, rolled-back and rejected promotions and open failovers; `open` rolls the Camp back through the HoBo.CD gate, then A2H or sandboxed self-heal). Default A2H; self-heal only in ADR-0076 lane; an agent principal's rollback is a proposal. | ADR-0082, ADR-0094, ADR-0076, ADR-0182 |
| `claim` | identity | Bind an anonymous deployment to an account while preserving state and URL. Local: event-store rebind. Remote: `hobo claim <account> --broker <uri> --token <claimToken>` exchanges the claim token without re-provision. Provider ownership is a separate ceremony: `status` lists every claim item with its own deadline and outstanding obligations, `open <item>` redeems that item's one-time action, and `finalize <item>` verifies ownership and discharges obligations before the item may complete. | HOBO-136, HOBO-164, ADR-0151 |
| `recipes` | read-only | List and inspect deployment recipes (`list`, `show <recipe-id>`): Yards, placements, bootstrap classes, claim terms, and required consents, before any provider login. | ADR-0151 |
| `offer` | read-only | Compile the signed `DeploymentOffer` a human consents to before any effectful provider call: providers, realization, claim count and earliest deadline, custody, disclosures, sponsored cost cap, and portability. Read-only by construction. | ADR-0151 |
| `plan` | read-only | Dry-run the `up` decision: DeploymentPlan, Matching choices, cost, and warnings as an approvable diff. | HOBO-125, HOBO-203, HOBO-208 |
| `verify` | read-only | Optional preflight for the unified Gatekeeper decision. `up` still runs the same gate automatically before mutation. | HOBO-146, HOBO-227 |
| `can-deploy` | read-only | Compatibility-matrix diagnostic for producer/consumer skew; an input to `verify` and `up`. | HOBO-123, HOBO-146 |
| `inspect` | read-only | Render projections and time-travel views such as `run`, `deploy`, and `topology`. | HOBO-140, HOBO-216 |
| `logs` | read-only | Live-tail logs and streams through the Camp runtime Streamer. | HOBO-143, HOBO-216 |
| `doctor` | diagnostics | Check local hosting readiness and the selected deployment target. Use the same `--home <path>` as `hobo up` to inspect that installation. Report environment, credential, connectivity and portability hazards, toolchain drift against `mise.toml` and `package.json` pins, and findings from `mise doctor` and `pnpm doctor`. | HOBO-147, HOBO-184, HOBO-190, ADR-0131 |
| `messaging` | diagnostics | Inspect messaging capability + delivery-guarantee readiness (Kafka/Redpanda, optional Dapr Camp runtime); pure readiness section also surfaces in `hobo doctor`. | ADR-0138 |
| `codegen` | authoring | Regenerate checked-in `_generated/`; `--check` fails on drift. | HOBO-152 |
| `build` | authoring | Compile services to wasm components with an OCI fallback; fails on generated drift. | HOBO-156 |
| `collect` | authoring | Run resource collection and print the provider-agnostic manifest IR. | HOBO-160 |
| `stub` | authoring | Run with a contract-backed stub behind a WIT port while implementation is generated or deferred. | HOBO-160, HOBO-392 |
| `drift` | diagnostics | Report drift and route governed remediation through proposals or gated `up` convergence. | HOBO-216, HOBO-369 |
| `add` | distribution | Install a provider/listing as available to deterministic selection after signature, provenance, and conformance checks. | HOBO-362, HOBO-365 |
| `registry` | distribution | Registry administration subcommands, including signed offline bundle import for air-gapped Yards. `hobo registry add <manifest>` registers a provider described by a [provider manifest](../../packages/internal/manifest/provider/README.md) data file: held on the first run, approved for matching on the second. | HOBO-350, HOBO-383 |
| `import` | migration | Adopt an existing estate in place as adopted/external resources; never destroy/recreate on import. | HOBO-225, HOBO-369 |
| `generate` | generation | Request the provider-generation loop for a backend/capability; certification still passes through conformance and Registry. | HOBO-207, HOBO-348 |
| `sandbox` | test loop | Run a system-under-test in an isolated lane with out-of-scope boundaries served from contracts. | HOBO-190, HOBO-392 |
| `test` | test loop | Alias for the contract-backed sandbox test lane; not a replacement for project test runners. | HOBO-190, HOBO-392 |

| `attest` | governance | Produce signed OCSF, control, or model-card evidence exports from replayable audit facts for external GRC tools. | HOBO-175, HOBO-196, HOBO-282 |
| `erase` | governance | Request crypto-shred erasure and projection rebuild for a data subject without rewriting historical events. | HOBO-295 |
| `broker` | governance | The broker (the Conductor) on the CLI. Requires Station context when available (profile / `HOBO_STATION` / `--station`); receipts pin `stationId` + `railHash`. `broker config [--init]` scaffolds/validates `hobo.broker.json` (importable as a Rail under a Station); `broker up [--config --request]` assembles the Conductor against Station + active Rail + local-host catalog when no cloud config; `broker resolve --policies --request` runs one resolution; `broker matrix` prints the closed rejection-code catalog. App lifecycle stays `up`/`down`. | HOBO-521, HOBO-525, HOBO-528, HOBO-529 |
| `serve` | control plane (local) | **Local control-plane HTTP+SSE** for Station management (`hobo serve control`). Same management surface as station/connection verbs; default `127.0.0.1:8790`. `hobo serve cd` hosts the HoBo.CD service (tick loop, conductor reconciler, `/v1/cd/` read API and agent delivery feed, `/healthz`, `/readyz`; default `127.0.0.1:8791`). | ADR-0150 |
| `station` | control plane (ops/setup) | **Station occupancy setup/ops family — not a lifecycle verb.** `station init` creates a Station under `HOBO_HOME` with a sealed bootstrap Rail and sets `profile.defaultStation` (imports existing `hobo.broker.json` as an approved Rail when present); `station up` / `station down` start/stop occupancy (data retained on down); `station status` projects isolation, active Rail hash, bootstrap-active, Connection counts; `station rails` manages Rails (`list`, `publish`, `approve`, `activate`, `status`). Missing Station fails closed with remediation `hobo station init`. | ADR-0131 |
| `replay` | observability | **Session Replay** (DOM/session reconstruction on every **App Kit**) — subcommands `list`, `get`, `open`, `summarize`, `retention`, `doctor`. Distinct from control-plane event-log replay and auth `session.*`. Local dual fixtures default-on for all App Kits (not only `web`); production flag/sample gated; `HOBO_REPLAY=0` kill switch. MCP parity via CANONICAL_VERBS. | ADR-0137 |
| `derivative` | extensibility | Manage derived HoBo implementations; `derivative upgrade` checks descriptors, runs upcasters, and reruns conformance. | HOBO-36, HOBO-336, HOBO-386 |
| `runbook` | SRE | Execute or replay declarative incident runbooks; write actions still pass through policy obligations. | HOBO-260, HOBO-285 |

## Secret options

An option that carries a secret (a token, password, API key or credential)
never takes the secret itself. `@hobo/cli-shell` declares it with the
`secret` option kind, whose value is a file path or `-` for standard input:
`hobo deploy agent enroll --token-file agent.token`, or
`hobo deploy agent enroll --token-file -` and paste the token. The parser
returns a branded `SecretSource` (constrained in
`packages/internal/core/cli-shell/data-models/secret_source.cue`), the only
value `readSecretSource` reads. Passing the secret itself (`--token <value>`)
is refused without repeating it, because shell history and process listings
keep command lines. Commands that parse their own options declare a secret
option with `secretOption()` and parse its value with `parseSecretSource`.

## Retired or Rejected Commands

| Command | Replacement | Decision |
|---|---|---|
| `destroy` | `down` | Retired. Teardown is the inverse of `up`. |
| `ship` | `up` | Rejected synonym. Shipping is convergence via `up`; use canonical `deploy` for HoBo.CD promotion, observation and rollback. |
| `teardown` | `down` | Retired. Use the same destructive verb everywhere. |
| `rollback` | `up` | Retired as a verb. Use `hobo up --rollback` or `hobo up --to <revision>`. |
| `promote` | `up` | Retired as a verb. Use `hobo up --camp <target> --to <revision>`. |
| `forge` | `build` | Rejected. Build/componentization is `hobo build`. |
| `train` | `up` | Rejected. Training is declared in code and promoted through the same gate. |
| `crew` | `inspect` | Rejected. The Crew is SDK code plus dashboard/MCP surfaces, observed through projections. |
